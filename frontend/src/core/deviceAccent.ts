import type { DeviceRecord, LeaseKind } from "./types";

/**
 * Curated non-semantic hardware identity hues (HSL degrees).
 * Strictly avoids traffic-light status bands & neon magenta:
 *   - Red / Rose / Magenta (295..360, 0..20) reserved for Offline / Error or avoided for calm tone
 *   - Amber / Yellow (20..65) reserved for Connecting / Reconnecting / Warning
 *   - Green / Emerald (75..170) reserved for Connected / Live / Warm
 * All hues sit in the calm architectural mineral-to-indigo arc [196..284].
 */
export const DEVICE_ACCENT_HUES: readonly number[] = [
  215, // Sapphire / Cobalt Blue
  244, // Deep Indigo
  196, // Glacier Steel Cyan
  268, // Muted Amethyst Violet
  228, // Slate Cornflower
  284, // Calm Iris-Slate
];

/** Deterministic non-semantic hardware identity hue for a given device ID. */
export function getDeviceHue(deviceId: string | null | undefined): number {
  if (!deviceId) return DEVICE_ACCENT_HUES[0];
  let hash = 2166136261;
  for (let i = 0; i < deviceId.length; i += 1) {
    hash ^= deviceId.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  const idx = (hash >>> 0) % DEVICE_ACCENT_HUES.length;
  return DEVICE_ACCENT_HUES[idx];
}

/**
 * Parses a quick-edit endpoint string (`host`, `host:port`, `[ipv6]`, or `[ipv6]:port`)
 * into validated fields. Returns `null` for whitespace, empty hosts, or invalid ports.
 */
export function parseQuickHostInput(
  raw: string,
): { host: string; port?: number } | null {
  const trimmed = raw.trim();
  if (!trimmed || /\s/.test(trimmed)) return null;

  const parsePort = (portStr: string): number | null => {
    if (!/^\d+$/.test(portStr)) return null;
    const portNum = Number(portStr);
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) return null;
    return portNum;
  };

  // Bracketed IPv6: `[2001:db8::1]` or `[2001:db8::1]:2222`
  if (trimmed.startsWith("[")) {
    const closeIdx = trimmed.indexOf("]");
    if (closeIdx <= 1) return null;
    const hostPart = trimmed.slice(1, closeIdx);
    const rest = trimmed.slice(closeIdx + 1);
    if (!rest) return { host: hostPart };
    if (!rest.startsWith(":")) return null;
    const port = parsePort(rest.slice(1));
    if (port === null) return null;
    return { host: hostPart, port };
  }

  // Reject stray closing bracket
  if (trimmed.includes("]")) return null;

  const firstColon = trimmed.indexOf(":");
  const lastColon = trimmed.lastIndexOf(":");
  if (firstColon !== -1 && firstColon === lastColon) {
    // Single colon: must be `host:port` with both valid host and valid port
    const hostPart = trimmed.slice(0, lastColon);
    const port = parsePort(trimmed.slice(lastColon + 1));
    if (!hostPart || port === null) return null;
    return { host: hostPart, port };
  }

  // Hostname, IPv4, or bare IPv6 (multiple colons without port)
  return { host: trimmed };
}

export interface ComputeDockOptions {
  /** Unified ordered list of open topbar tabs (drag-reorderable, zero zone split) */
  tabOrder?: readonly string[];
  /** Legacy migration seeds (only read when `tabOrder` is empty) */
  legacyPinnedOrder?: readonly string[];
  legacyRecentSlots?: readonly string[];
  recentMru?: readonly string[];
  maxTabs?: number;
}

export const DEFAULT_MAX_OPEN_TABS = 12;

/**
 * Computes the unified, spatially stable ordered list of open topbar device tabs:
 * - No Pinned vs Normal split: all open tabs live in ONE drag-reorderable workset.
 * - Clicking any already-visible tab NEVER changes its position.
 * - On first upgrade (when `tabOrder` is empty), seamlessly seeds from legacy
 *   `pinnedOrder + favorite + recentSlots + recentMru` so zero user tabs vanish.
 */
export function computeDockDeviceIds(
  devices: readonly DeviceRecord[],
  activeDeviceId: string | null,
  options: ComputeDockOptions = {},
): string[] {
  if (devices.length === 0) return [];

  const {
    tabOrder = [],
    legacyPinnedOrder = [],
    legacyRecentSlots = [],
    recentMru = [],
    maxTabs = DEFAULT_MAX_OPEN_TABS,
  } = options;

  const byId = new Map(devices.map((d) => [d.id, d]));
  const tabs: string[] = [];
  const pushUnique = (id: string | null | undefined) => {
    if (!id || tabs.length >= maxTabs) return;
    if (byId.has(id) && !tabs.includes(id)) {
      tabs.push(id);
    }
  };

  if (tabOrder.length > 0) {
    for (const id of tabOrder) pushUnique(id);
  } else {
    // One-time seamless seed from legacy pinned + favorite + recent lists
    for (const id of legacyPinnedOrder) pushUnique(id);
    const favs = devices
      .filter((d) => d.favorite)
      .sort((a, b) => a.sortOrder - b.sortOrder || a.name.localeCompare(b.name));
    for (const d of favs) pushUnique(d.id);
    for (const id of legacyRecentSlots) pushUnique(id);
    if (tabs.length === 0) {
      for (const id of recentMru.slice(0, Math.min(4, maxTabs))) pushUnique(id);
    }
  }

  // Ensure active device is always visible without reshuffling other tabs
  if (activeDeviceId && byId.has(activeDeviceId) && !tabs.includes(activeDeviceId)) {
    if (tabs.length < maxTabs) {
      tabs.push(activeDeviceId);
    } else if (tabs.length > 0) {
      const evictIdx = pickLruSlotIndex(tabs, recentMru);
      tabs[evictIdx] = activeDeviceId;
    }
  }

  // Fallback on first launch with no history: show first few devices for 1-click access
  if (tabs.length === 0) {
    const fallback = [...devices]
      .sort((a, b) => a.sortOrder - b.sortOrder || a.name.localeCompare(b.name))
      .slice(0, Math.min(4, maxTabs));
    for (const d of fallback) pushUnique(d.id);
  }

  return tabs;
}

export interface PickInitialBootDeviceOptions {
  dockEligible: readonly DeviceRecord[];
  lastActiveDeviceId?: string | null;
  lastActiveHostId?: string | null;
  dockTabOrder?: readonly string[];
  legacyPinnedOrder?: readonly string[];
  legacyRecentSlots?: readonly string[];
  recentMru?: readonly string[];
}

/**
 * Picks which device should be focused on app startup without resurrecting tabs the user
 * previously closed from the top-bar dock:
 * 1. Restore `lastActiveDeviceId` if it still exists and its host capsule is still in the dock.
 * 2. Otherwise pick the first device currently visible in the user's open dock tabs.
 * 3. Only fall back to `favorite` / first device when the dock itself is empty.
 */
export function pickInitialBootDeviceId(
  allDevices: readonly DeviceRecord[],
  options: PickInitialBootDeviceOptions,
): string | null {
  if (allDevices.length === 0) return null;
  const allById = new Map(allDevices.map((d) => [d.id, d]));

  const visibleTabs = computeDockDeviceIds(options.dockEligible, null, {
    tabOrder: options.dockTabOrder,
    legacyPinnedOrder:
      !options.dockTabOrder || options.dockTabOrder.length === 0
        ? options.legacyPinnedOrder
        : undefined,
    legacyRecentSlots:
      !options.dockTabOrder || options.dockTabOrder.length === 0
        ? options.legacyRecentSlots
        : undefined,
    recentMru: options.recentMru,
  });

  if (options.lastActiveDeviceId && allById.has(options.lastActiveDeviceId)) {
    const hostId = options.lastActiveHostId || options.lastActiveDeviceId;
    if (visibleTabs.includes(hostId)) {
      return options.lastActiveDeviceId;
    }
  }

  if (visibleTabs.length > 0 && allById.has(visibleTabs[0])) {
    return visibleTabs[0];
  }

  return allDevices.find((d) => d.favorite)?.id ?? allDevices[0]?.id ?? null;
}

/**
 * Updates the unified stable open-tabs list (`tabOrder`) when opening a device:
 * - If the device is ALREADY visible in `currentTabs`, returns the exact same order (no jump!).
 * - Otherwise appends it (if under capacity) or replaces the least-recently-used slot in-place.
 */
export function placeInStableDockTabs(
  currentTabs: readonly string[],
  deviceId: string,
  validDeviceIds: ReadonlySet<string>,
  recentMru: readonly string[],
  maxSlots = DEFAULT_MAX_OPEN_TABS,
): string[] {
  const cleaned: string[] = [];
  for (const id of currentTabs) {
    if (cleaned.length >= maxSlots) break;
    if (validDeviceIds.has(id) && !cleaned.includes(id)) {
      cleaned.push(id);
    }
  }

  if (!validDeviceIds.has(deviceId)) {
    return cleaned;
  }

  // Already visible in the top bar -> NEVER move it!
  if (cleaned.includes(deviceId)) {
    return cleaned;
  }

  if (cleaned.length < maxSlots) {
    return [...cleaned, deviceId];
  }

  if (maxSlots <= 0) return [];

  const evictIdx = pickLruSlotIndex(cleaned, recentMru);
  const next = [...cleaned];
  next[evictIdx] = deviceId;
  return next;
}

function pickLruSlotIndex(slots: readonly string[], recentMru: readonly string[]): number {
  let worstIdx = slots.length - 1;
  let worstRank = -1;
  for (let i = 0; i < slots.length; i += 1) {
    const rank = recentMru.indexOf(slots[i]);
    const effectiveRank = rank === -1 ? Number.MAX_SAFE_INTEGER : rank;
    if (effectiveRank > worstRank) {
      worstRank = effectiveRank;
      worstIdx = i;
    }
  }
  return worstIdx;
}

export interface JumpHopNode {
  id: string;
  name: string;
  host: string;
}

/**
 * Resolves the ordered jump-host chain (outermost bastion -> innermost relay)
 * starting from an explicit `jumpDeviceId`, safely guarding against cycles.
 */
export function resolveChainFromJumpId(
  jumpDeviceId: string | null | undefined,
  devices: readonly DeviceRecord[],
  excludeDeviceId?: string | null,
): JumpHopNode[] {
  if (!jumpDeviceId) return [];
  const byId = new Map(devices.map((d) => [d.id, d]));
  let curJumpId: string | null | undefined = jumpDeviceId;

  const hopsReversed: JumpHopNode[] = [];
  const visited = new Set<string>();
  if (excludeDeviceId) visited.add(excludeDeviceId);

  while (curJumpId && !visited.has(curJumpId) && hopsReversed.length < 4) {
    visited.add(curJumpId);
    const hop = byId.get(curJumpId);
    if (!hop) break;
    hopsReversed.push({ id: hop.id, name: hop.name, host: hop.host });
    const hopActiveRoute = hop.routes.find((r) => r.isActive);
    curJumpId = hopActiveRoute ? hopActiveRoute.jumpDeviceId : hop.jumpDeviceId;
  }

  return hopsReversed.reverse();
}

/**
 * Resolves the ordered jump-host chain (outermost bastion -> innermost relay)
 * for a device's active connection route, safely guarding against cycles.
 */
export function resolveJumpChain(
  device: DeviceRecord | undefined,
  devices: readonly DeviceRecord[],
): JumpHopNode[] {
  if (!device || device.kind === "local") return [];
  const activeRoute = device.routes.find((r) => r.isActive);
  const firstJumpId = activeRoute ? activeRoute.jumpDeviceId : device.jumpDeviceId;
  return resolveChainFromJumpId(firstJumpId, devices, device.id);
}

/**
 * Returns downstream devices whose active route (or primary jump host) hops through `deviceId`.
 */
export function getDownstreamDevices(
  deviceId: string | null | undefined,
  devices: readonly DeviceRecord[],
): DeviceRecord[] {
  if (!deviceId) return [];
  return devices
    .filter((d) => {
      if (d.id === deviceId || d.kind === "local") return false;
      const activeRoute = d.routes.find((r) => r.isActive);
      const jumpId = activeRoute ? activeRoute.jumpDeviceId : d.jumpDeviceId;
      return jumpId === deviceId;
    })
    .sort((a, b) => a.sortOrder - b.sortOrder || a.name.localeCompare(b.name));
}

export interface HierarchicalDeviceRow {
  device: DeviceRecord;
  /** Visual nesting depth within the same group (0 = root, 1..2 = child under same-group jump host) */
  depth: number;
  /** Non-null when routed via a jump host living in another group (for quiet inline hint) */
  externalJumpName: string | null;
}

/**
 * Orders devices inside a sidebar group into a calm, cycle-safe parent -> child jump tree:
 * - If a device's active jump host is in the SAME group, it renders directly under its parent
 *   with a delicate visual indent (capped at depth 2 for narrow sidebars).
 * - If its jump host lives in another group, it stays at root level with `externalJumpName`.
 */
export function orderGroupDevicesWithHierarchy(
  members: readonly DeviceRecord[],
  allDevices: readonly DeviceRecord[],
): HierarchicalDeviceRow[] {
  if (members.length === 0) return [];

  const sorted = [...members].sort(
    (a, b) => a.sortOrder - b.sortOrder || a.name.localeCompare(b.name),
  );
  const memberIds = new Set(sorted.map((d) => d.id));
  const allById = new Map(allDevices.map((d) => [d.id, d]));

  const activeJumpOf = (d: DeviceRecord): string | null => {
    if (d.kind === "local") return null;
    const activeRoute = d.routes.find((r) => r.isActive);
    return activeRoute ? activeRoute.jumpDeviceId : d.jumpDeviceId;
  };

  // Detect any parent cycles within the group so we never drop cyclic nodes
  const inGroupParent = new Map<string, string>();
  for (const d of sorted) {
    const jid = activeJumpOf(d);
    if (jid && jid !== d.id && memberIds.has(jid)) {
      inGroupParent.set(d.id, jid);
    }
  }

  // Break cycles cleanly by detaching back-edges
  const childrenByParent = new Map<string, DeviceRecord[]>();
  const roots: DeviceRecord[] = [];

  for (const d of sorted) {
    const parentId = inGroupParent.get(d.id);
    if (!parentId) {
      roots.push(d);
      continue;
    }
    // Walk ancestors to verify no cycle back to d.id
    let cur: string | undefined = parentId;
    let cyclic = false;
    const seen = new Set<string>([d.id]);
    while (cur) {
      if (seen.has(cur)) {
        cyclic = true;
        break;
      }
      seen.add(cur);
      cur = inGroupParent.get(cur);
    }
    if (cyclic) {
      roots.push(d);
    } else {
      const list = childrenByParent.get(parentId) ?? [];
      list.push(d);
      childrenByParent.set(parentId, list);
    }
  }

  const out: HierarchicalDeviceRow[] = [];
  const emitted = new Set<string>();

  const visit = (d: DeviceRecord, depth: number) => {
    if (emitted.has(d.id)) return;
    emitted.add(d.id);
    const jid = activeJumpOf(d);
    const externalJumpName =
      jid && !memberIds.has(jid) ? allById.get(jid)?.name ?? null : null;
    out.push({
      device: d,
      depth: Math.min(2, depth),
      externalJumpName,
    });
    const children = childrenByParent.get(d.id);
    if (children) {
      for (const child of children) {
        visit(child, depth + 1);
      }
    }
  };

  for (const r of roots) {
    visit(r, 0);
  }
  // Safety fallback if any device was unreachable
  for (const d of sorted) {
    if (!emitted.has(d.id)) visit(d, 0);
  }

  return out;
}

const LEASE_LABELS: Record<string, string> = {
  activeTerminal: "终端",
  activeTransfer: "传输",
  comparePane: "分屏对比",
  portForward: "端口转发",
  deviceBrowser: "网页转发",
};

/**
 * Collapses raw runtime leases into a concise, single-line human summary
 * (e.g. `终端 ×4 · 端口转发`), deduplicating repeated terminal/transfer leases.
 */
export function formatLeaseSummary(
  leases: readonly LeaseKind[] | undefined,
  fallbackEpoch = 0,
): string {
  if (!leases || leases.length === 0) {
    return fallbackEpoch > 0 ? `连接 #${fallbackEpoch}` : "空闲";
  }

  const counts = new Map<string, number>();
  let hasForeground = false;

  for (const lease of leases) {
    if (lease.kind === "foreground") {
      hasForeground = true;
      continue;
    }
    const label = LEASE_LABELS[lease.kind] || lease.kind;
    counts.set(label, (counts.get(label) || 0) + 1);
  }

  if (counts.size === 0) {
    return hasForeground ? "前台活跃" : `连接 #${fallbackEpoch}`;
  }

  return Array.from(counts.entries())
    .map(([label, n]) => (n > 1 ? `${label} ×${n}` : label))
    .join(" · ");
}
