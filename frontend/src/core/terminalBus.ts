type DataListener = (bytes: Uint8Array, seq: number) => void;
type ExitListener = (reason: string, recoverable: boolean) => void;
type ActivityListener = (sessionId: string) => void;

const dataListeners = new Map<string, Set<DataListener>>();
const exitListeners = new Map<string, Set<ExitListener>>();
const activityListeners = new Set<ActivityListener>();

interface PendingChunk {
  bytes: Uint8Array;
  seq: number;
}

interface PendingSessionBatch {
  chunks: PendingChunk[];
  totalBytes: number;
  maxSeq: number;
}
const pendingBatches = new Map<string, PendingSessionBatch>();
const pausedSessions = new Set<string>();
let flushScheduled = false;
let flushRafId: number | null = null;
let flushFallbackTimer: ReturnType<typeof setTimeout> | null = null;
const BACKGROUND_FLUSH_FALLBACK_MS = 120;
const MAX_PAUSED_CHUNKS = 512;

function cancelScheduledFlush(): void {
  if (flushRafId !== null && typeof cancelAnimationFrame === "function") {
    cancelAnimationFrame(flushRafId);
    flushRafId = null;
  }
  if (flushFallbackTimer !== null) {
    clearTimeout(flushFallbackTimer);
    flushFallbackTimer = null;
  }
}

function deliverSessionBatch(sessionId: string, batch: PendingSessionBatch): void {
  const set = dataListeners.get(sessionId);
  if (!set || set.size === 0 || batch.chunks.length === 0) return;
  let payload: Uint8Array;
  if (batch.chunks.length === 1) {
    payload = batch.chunks[0].bytes;
  } else {
    payload = new Uint8Array(batch.totalBytes);
    let offset = 0;
    for (const c of batch.chunks) {
      payload.set(c.bytes, offset);
      offset += c.bytes.length;
    }
  }
  for (const fn of set) {
    try {
      fn(payload, batch.maxSeq);
    } catch (err) {
      console.error("[terminalBus] listener error", sessionId, err);
    }
  }
}

function flushPendingTerminalData(): void {
  flushScheduled = false;
  cancelScheduledFlush();
  if (pendingBatches.size === 0) return;
  const ready: Array<[string, PendingSessionBatch]> = [];
  for (const [sessionId, batch] of pendingBatches.entries()) {
    if (pausedSessions.has(sessionId)) continue;
    ready.push([sessionId, batch]);
    pendingBatches.delete(sessionId);
  }
  for (const [sessionId, batch] of ready) {
    deliverSessionBatch(sessionId, batch);
  }
}

/**
 * Holds per-chunk `seq` boundaries in `pendingBatches` while a pane is awaiting and replaying
 * its backend scrollback snapshot. Prevents rAF coalescing from merging an already-hydrated
 * chunk (`seq <= snap.seq`) with a newer chunk (`seq > snap.seq`), which would duplicate output.
 */
export function pauseTerminalSession(sessionId: string): void {
  pausedSessions.add(sessionId);
}

/**
 * Drops all buffered chunks already covered by `hydratedSeq`, lifts the hydration pause, and
 * immediately delivers any strictly newer chunks (`seq > hydratedSeq`) in FIFO order.
 */
export function resumeTerminalSession(sessionId: string, hydratedSeq: number): void {
  if (hydratedSeq > 0) {
    dropPendingTerminalDataUpTo(sessionId, hydratedSeq);
  }
  pausedSessions.delete(sessionId);
  const batch = pendingBatches.get(sessionId);
  if (!batch) return;
  pendingBatches.delete(sessionId);
  deliverSessionBatch(sessionId, batch);
}

/**
 * Drops queued pre-frame chunks already included in a scrollback snapshot (`seq <= maxSeq`),
 * preventing MOTD / prompt duplication when chunks straddle the hydration boundary within one rAF.
 */
export function dropPendingTerminalDataUpTo(sessionId: string, maxSeq: number): void {
  if (maxSeq <= 0) return;
  const batch = pendingBatches.get(sessionId);
  if (!batch) return;
  const kept: PendingChunk[] = [];
  let totalBytes = 0;
  let nextMaxSeq = 0;
  for (const chunk of batch.chunks) {
    if (chunk.seq === 0 || chunk.seq > maxSeq) {
      kept.push(chunk);
      totalBytes += chunk.bytes.length;
      if (chunk.seq > nextMaxSeq) nextMaxSeq = chunk.seq;
    }
  }
  if (kept.length === 0) {
    pendingBatches.delete(sessionId);
  } else {
    batch.chunks = kept;
    batch.totalBytes = totalBytes;
    batch.maxSeq = nextMaxSeq;
  }
}

export function decodeBase64ToBytes(b64: string): Uint8Array {
  if (!b64) return new Uint8Array(0);
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

export function subscribeTerminalData(sessionId: string, fn: DataListener): () => void {
  let set = dataListeners.get(sessionId);
  if (!set) {
    set = new Set();
    dataListeners.set(sessionId, set);
  }
  set.add(fn);
  return () => {
    set?.delete(fn);
    if (set && set.size === 0) {
      dataListeners.delete(sessionId);
      pendingBatches.delete(sessionId);
      pausedSessions.delete(sessionId);
    }
  };
}

export function subscribeTerminalExit(sessionId: string, fn: ExitListener): () => void {
  let set = exitListeners.get(sessionId);
  if (!set) {
    set = new Set();
    exitListeners.set(sessionId, set);
  }
  set.add(fn);
  return () => {
    set?.delete(fn);
    if (set && set.size === 0) exitListeners.delete(sessionId);
  };
}

export function subscribeTerminalActivity(fn: ActivityListener): () => void {
  activityListeners.add(fn);
  return () => {
    activityListeners.delete(fn);
  };
}

export function dispatchTerminalData(sessionId: string, dataB64: string, seq = 0): void {
  if (dataB64 && activityListeners.size > 0) {
    for (const fn of activityListeners) {
      try {
        fn(sessionId);
      } catch {
        // ignore activity observer error
      }
    }
  }
  const set = dataListeners.get(sessionId);
  if (!set || set.size === 0) return;
  const bytes = decodeBase64ToBytes(dataB64);
  if (bytes.length === 0) return;

  // Coalesce burst terminal chunks per session into one merged Uint8Array per frame
  // so 4 concurrent high-output split panes never flood xterm.js with redundant parse/render passes.
  let batch = pendingBatches.get(sessionId);
  if (!batch) {
    batch = { chunks: [{ bytes, seq }], totalBytes: bytes.length, maxSeq: seq };
    pendingBatches.set(sessionId, batch);
  } else if (!pausedSessions.has(sessionId) || batch.chunks.length < MAX_PAUSED_CHUNKS) {
    batch.chunks.push({ bytes, seq });
    batch.totalBytes += bytes.length;
    if (seq > batch.maxSeq) batch.maxSeq = seq;
  }

  if (pausedSessions.has(sessionId)) {
    return;
  }

  if (!flushScheduled) {
    flushScheduled = true;
    if (typeof requestAnimationFrame === "function") {
      flushRafId = requestAnimationFrame(flushPendingTerminalData);
      // Fallback ensures hidden/occluded WKWebView windows (where rAF pauses) still drain
      // background TUI bursts instead of hoarding megabytes until the window is reopened.
      flushFallbackTimer = setTimeout(flushPendingTerminalData, BACKGROUND_FLUSH_FALLBACK_MS);
    } else {
      flushFallbackTimer = setTimeout(flushPendingTerminalData, 0);
    }
  }
}

export function dispatchTerminalExit(
  sessionId: string,
  reason: string,
  recoverable = false,
): void {
  // Flush any buffered bytes before emitting exit banner so final output isn't lost or reordered
  pausedSessions.delete(sessionId);
  const exitBatch = pendingBatches.get(sessionId);
  if (exitBatch) {
    pendingBatches.delete(sessionId);
    deliverSessionBatch(sessionId, exitBatch);
  }
  const set = exitListeners.get(sessionId);
  if (!set || set.size === 0) return;
  for (const fn of set) {
    fn(reason, recoverable);
  }
}
