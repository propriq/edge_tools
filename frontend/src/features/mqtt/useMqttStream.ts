import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api } from "../../core/ipc";
import type { MqttDeviceSummary, MqttMessageRecord } from "../../core/types";
import { filterMessagesByStreamTarget } from "./mqttHelpers";

const DEFAULT_FETCH_LIMIT = 500;
const MAX_FETCH_LIMIT = 2000;

export interface UseMqttStreamParams {
  enabled: boolean;
  deviceId: string;
  groupIds: string[];
  subtopic: string | null;
  mutedKeys: string[];
  summary?: MqttDeviceSummary;
  paused: boolean;
  fetchLimit?: number;
}

export interface MqttStreamState {
  messages: MqttMessageRecord[];
  totalCount: number;
  bufferedCount: number;
  latestSeq: number;
  pausedPendingCount: number;
  resetLocal: () => void;
}

/**
 * Isolated incremental stream fetcher backed by Rust's per-subtopic ring buffers.
 * Guarantees strict single-subtopic isolation (zero cross-topic bleed or race conditions
 * when rapidly switching subtopics or during high-frequency bursts).
 */
export function useMqttStream({
  enabled,
  deviceId,
  groupIds,
  subtopic,
  mutedKeys,
  summary,
  paused,
  fetchLimit = DEFAULT_FETCH_LIMIT,
}: UseMqttStreamParams): MqttStreamState {
  const [rawMessages, setRawMessages] = useState<MqttMessageRecord[]>([]);
  const [stats, setStats] = useState({ totalCount: 0, bufferedCount: 0, latestSeq: 0 });
  const [catchupTick, setCatchupTick] = useState(0);

  const requestGenRef = useRef(0);
  const snapshotReadyRef = useRef(false);
  const latestSeqRef = useRef(0);
  const pausedRef = useRef(paused);
  pausedRef.current = paused;
  const pausedBaselineTotalRef = useRef<number | null>(null);
  const pullInFlightRef = useRef(false);

  const clampedLimit = Math.max(400, Math.min(MAX_FETCH_LIMIT, Math.round(fetchLimit || DEFAULT_FETCH_LIMIT)));
  const groupsKey = groupIds.join(",");
  const effectiveMutedKeys = useMemo(() => (subtopic !== null ? [] : mutedKeys), [subtopic, mutedKeys]);
  const mutedKey = effectiveMutedKeys.join("|");

  // Compute max lastSeq & live totalCount for ONLY the watched groups/subtopic
  const { targetLastSeq, targetLiveTotal } = useMemo(() => {
    if (!enabled || !summary || groupIds.length === 0) {
      return { targetLastSeq: 0, targetLiveTotal: 0 };
    }
    const idSet = new Set(groupIds);
    const mutedSet = new Set(effectiveMutedKeys);
    let maxSeq = 0;
    let total = 0;
    for (const g of summary.groups) {
      if (!idSet.has(g.groupId)) continue;
      if (subtopic !== null) {
        const st = g.subtopics.find((x) => x.subtopic === subtopic);
        if (st) {
          if (st.lastSeq > maxSeq) maxSeq = st.lastSeq;
          total += st.totalCount;
        }
      } else {
        for (const st of g.subtopics) {
          if (mutedSet.has(st.subtopic) || mutedSet.has(`${g.groupId}\0${st.subtopic}`)) {
            continue;
          }
          if (st.lastSeq > maxSeq) maxSeq = st.lastSeq;
          total += st.totalCount;
        }
      }
    }
    return { targetLastSeq: maxSeq, targetLiveTotal: total };
  }, [enabled, summary, groupIds, subtopic, effectiveMutedKeys]);

  const targetLastSeqRef = useRef(targetLastSeq);
  targetLastSeqRef.current = targetLastSeq;
  const targetLiveTotalRef = useRef(targetLiveTotal);
  targetLiveTotalRef.current = targetLiveTotal;

  // Track pending count accrued while paused (either global pause or scrolled-away freeze)
  useEffect(() => {
    if (paused) {
      if (
        pausedBaselineTotalRef.current === null ||
        targetLiveTotal < pausedBaselineTotalRef.current
      ) {
        pausedBaselineTotalRef.current = targetLiveTotal;
      }
    } else {
      pausedBaselineTotalRef.current = null;
    }
  }, [paused, targetLiveTotal]);

  const pausedPendingCount =
    paused && pausedBaselineTotalRef.current !== null
      ? Math.max(0, targetLiveTotal - pausedBaselineTotalRef.current)
      : 0;

  // Full snapshot reload whenever target identity changes
  useEffect(() => {
    let cancelled = false;
    const gen = ++requestGenRef.current;
    snapshotReadyRef.current = false;
    latestSeqRef.current = 0;
    pullInFlightRef.current = false;
    pausedBaselineTotalRef.current = pausedRef.current ? targetLiveTotalRef.current : null;

    // Immediately clear stale messages from any previous topic so they NEVER mix or flash
    setRawMessages([]);
    setStats({ totalCount: 0, bufferedCount: 0, latestSeq: 0 });

    if (!enabled || !deviceId || groupIds.length === 0) {
      return;
    }

    void (async () => {
      try {
        const page = await api.mqttGetStreamMessages(deviceId, groupIds, {
          subtopic,
          mutedKeys: effectiveMutedKeys,
          afterSeq: 0,
          limit: clampedLimit,
        });
        if (cancelled || gen !== requestGenRef.current) return;
        const filtered = filterMessagesByStreamTarget(
          page.messages,
          groupIds,
          subtopic,
          effectiveMutedKeys,
        );
        latestSeqRef.current = page.latestSeq;
        snapshotReadyRef.current = true;
        if (pausedRef.current) {
          pausedBaselineTotalRef.current = Math.max(page.totalCount, targetLiveTotalRef.current);
        }
        setRawMessages(filtered);
        setStats({
          totalCount: page.totalCount,
          bufferedCount: page.bufferedCount,
          latestSeq: page.latestSeq,
        });
        if (!pausedRef.current && targetLastSeqRef.current > page.latestSeq) {
          setCatchupTick((n) => n + 1);
        }
      } catch {
        if (!cancelled && gen === requestGenRef.current) {
          snapshotReadyRef.current = true;
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [enabled, deviceId, groupsKey, subtopic, mutedKey, clampedLimit]); // eslint-disable-line react-hooks/exhaustive-deps

  // Incremental delta pull on coalesced summary updates (ONLY after initial snapshot is ready)
  useEffect(() => {
    if (!enabled || !deviceId || groupIds.length === 0 || paused) return;
    if (!snapshotReadyRef.current) return;
    if (targetLastSeq <= latestSeqRef.current) return;
    if (pullInFlightRef.current) return;

    let cancelled = false;
    const gen = requestGenRef.current;
    pullInFlightRef.current = true;
    const afterSeq = latestSeqRef.current;

    void (async () => {
      try {
        const page = await api.mqttGetStreamMessages(deviceId, groupIds, {
          subtopic,
          mutedKeys: effectiveMutedKeys,
          afterSeq,
          limit: clampedLimit,
        });
        if (cancelled || pausedRef.current || gen !== requestGenRef.current) return;
        const filtered = filterMessagesByStreamTarget(
          page.messages,
          groupIds,
          subtopic,
          effectiveMutedKeys,
        );
        latestSeqRef.current = Math.max(latestSeqRef.current, page.latestSeq);
        setStats({
          totalCount: page.totalCount,
          bufferedCount: page.bufferedCount,
          latestSeq: page.latestSeq,
        });
        if (afterSeq === 0 || page.truncated) {
          setRawMessages(filtered);
        } else if (filtered.length > 0) {
          setRawMessages((prev) => {
            const lastSeq = prev.length > 0 ? prev[prev.length - 1].seq : 0;
            const fresh = lastSeq > 0 ? filtered.filter((m) => m.seq > lastSeq) : filtered;
            if (fresh.length === 0) return prev;
            const combined = [...prev, ...fresh];
            return combined.length > clampedLimit
              ? combined.slice(combined.length - clampedLimit)
              : combined;
          });
        }
      } catch {
        // ignore transient errors
      } finally {
        if (gen === requestGenRef.current) {
          pullInFlightRef.current = false;
          if (!cancelled && !pausedRef.current && targetLastSeqRef.current > latestSeqRef.current) {
            setCatchupTick((n) => n + 1);
          }
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [enabled, deviceId, groupsKey, subtopic, mutedKey, paused, targetLastSeq, catchupTick, clampedLimit]); // eslint-disable-line react-hooks/exhaustive-deps

  const resetLocal = useCallback(() => {
    requestGenRef.current += 1;
    latestSeqRef.current = 0;
    pullInFlightRef.current = false;
    snapshotReadyRef.current = true;
    pausedBaselineTotalRef.current = pausedRef.current ? 0 : null;
    setRawMessages([]);
    setStats({ totalCount: 0, bufferedCount: 0, latestSeq: 0 });
    setCatchupTick((n) => n + 1);
  }, []);

  // Defense-in-depth strict filter so foreign subtopics can NEVER be rendered
  const messages = useMemo(
    () => filterMessagesByStreamTarget(rawMessages, groupIds, subtopic, effectiveMutedKeys),
    [rawMessages, groupIds, subtopic, effectiveMutedKeys],
  );

  return {
    messages,
    totalCount: stats.totalCount,
    bufferedCount: stats.bufferedCount,
    latestSeq: stats.latestSeq,
    pausedPendingCount,
    resetLocal,
  };
}
