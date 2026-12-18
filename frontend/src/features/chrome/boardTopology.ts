import {
  getDownstreamDevices,
  resolveJumpChain,
} from "../../core/deviceAccent";
import type { BoardPresetRecord, DeviceRecord } from "../../core/types";

export interface RobotBoardGroup {
  /** The host board owning the single top-bar capsule and external connection profiles */
  host: DeviceRecord;
  /** Internal companion boards explicitly attached to `host` via `hostDeviceId` */
  companions: DeviceRecord[];
  /** Ordered list `[host, ...companions]` */
  boards: DeviceRecord[];
  /** Independent downstream devices hopping through the active device (e.g. robots behind a bastion jump host) */
  independentDownstream: DeviceRecord[];
}

export interface QuickBoardPreset {
  id: string;
  label: string;
  role: string;
  host: string;
  port: number;
  username: string;
  password: string;
  logRoot: string;
  defaultDir: string;
  note: string;
  /** True when the host itself or an already-attached companion shares this endpoint */
  alreadyUsed?: boolean;
  matchesHost?: boolean;
}

/**
 * Returns true when `device` is an explicitly attached internal companion board
 * (`hostDeviceId` points to an existing host device in `allDevices`).
 * Completely decoupled from `jumpDeviceId` and `favorite` so switching external
 * jump routes never teleports devices across capsules.
 */
export function isCompanionBoard(
  device: DeviceRecord | undefined,
  allDevices: readonly DeviceRecord[],
): boolean {
  if (!device || device.kind === "local") return false;
  const hostId = device.hostDeviceId?.trim();
  if (!hostId || hostId === device.id) return false;
  return allDevices.some((d) => d.id === hostId && d.kind !== "local");
}

/**
 * Projects any device ID to the ID of the host owning its top-bar capsule.
 * For standalone, local, or bastion-child devices this returns `deviceId`.
 * For internal companion boards this returns `hostDeviceId`.
 */
export function resolveDockHostId(
  deviceId: string | null | undefined,
  allDevices: readonly DeviceRecord[],
): string | null {
  if (!deviceId) return null;
  const byId = new Map(allDevices.map((d) => [d.id, d]));
  const cur = byId.get(deviceId);
  if (!cur) return deviceId;
  const hostId = cur.hostDeviceId?.trim();
  if (hostId && hostId !== cur.id && byId.has(hostId)) {
    return hostId;
  }
  return cur.id;
}

/**
 * Resolves the physical robot enclosure group around `activeDevice` (`[host, ...companions]`)
 * plus any independent downstream devices hopping through `activeDevice`.
 */
export function resolveRobotBoardGroup(
  activeDevice: DeviceRecord,
  allDevices: readonly DeviceRecord[],
): RobotBoardGroup {
  const byId = new Map(allDevices.map((d) => [d.id, d]));
  const hostId = resolveDockHostId(activeDevice.id, allDevices) ?? activeDevice.id;
  const host = byId.get(hostId) ?? activeDevice;

  const companions: DeviceRecord[] = [];
  if (host.kind !== "local") {
    for (const candidate of allDevices) {
      if (candidate.id === host.id) continue;
      if (candidate.hostDeviceId === host.id) {
        companions.push(candidate);
      }
    }
    companions.sort(
      (a, b) => a.sortOrder - b.sortOrder || a.name.localeCompare(b.name),
    );
  }

  const companionIds = new Set(companions.map((c) => c.id));
  const independentDownstream =
    activeDevice.kind === "local"
      ? []
      : getDownstreamDevices(activeDevice.id, allDevices).filter(
          (d) => d.id !== host.id && !companionIds.has(d.id),
        );

  return {
    host,
    companions,
    boards: [host, ...companions],
    independentDownstream,
  };
}

/**
 * Computes all device IDs that would form a cycle if chosen as an external jump host for `selfId`.
 */
export function collectJumpCycleBlockedIds(
  devices: readonly DeviceRecord[],
  selfId: string | undefined,
): Set<string> {
  const blocked = new Set<string>();
  if (!selfId) return blocked;
  blocked.add(selfId);

  const byId = new Map(devices.map((d) => [d.id, d]));
  for (const d of devices) {
    let cur: string | null = d.jumpDeviceId;
    const seen = new Set<string>([d.id]);
    while (cur) {
      if (cur === selfId) {
        blocked.add(d.id);
        break;
      }
      if (seen.has(cur)) break;
      seen.add(cur);
      cur = byId.get(cur)?.jumpDeviceId ?? null;
    }
  }
  return blocked;
}

/**
 * Splits valid external jump-host candidates for `selfId` into prioritized jump hosts
 * and ordinary standalone devices. Strictly excludes local devices, cycle-forming devices,
 * and internal companion boards (`hostDeviceId != null`).
 * Also avoids auto-promoting an edge host just because it owns internal companion boards.
 */
export function partitionExternalJumpCandidates(
  devices: readonly DeviceRecord[],
  selfId: string | undefined,
): { jumpHosts: DeviceRecord[]; otherDevices: DeviceRecord[] } {
  const blocked = collectJumpCycleBlockedIds(devices, selfId);

  // Only count external jump references (ignore companion board -> host internal bus links)
  const externalReferencedIds = new Set<string>();
  for (const d of devices) {
    if (!d.hostDeviceId && d.jumpDeviceId) {
      externalReferencedIds.add(d.jumpDeviceId);
    }
    if (!d.hostDeviceId) {
      for (const r of d.routes) {
        if (r.jumpDeviceId) externalReferencedIds.add(r.jumpDeviceId);
      }
    }
  }

  const jumpHosts: DeviceRecord[] = [];
  const otherDevices: DeviceRecord[] = [];
  for (const d of devices) {
    if (d.kind === "local" || blocked.has(d.id) || d.hostDeviceId) continue;
    if (d.isJumpHost || d.kind === "jump" || externalReferencedIds.has(d.id)) {
      jumpHosts.push(d);
    } else {
      otherDevices.push(d);
    }
  }
  return { jumpHosts, otherDevices };
}

/**
 * Clean board role / short label for top-bar capsule badges, log canvas switcher,
 * and inside the physical robot enclosure.
 * Never falls back to legacy numeric `shortCode` IP tails.
 */
export function getBoardShortLabel(
  board: DeviceRecord,
  hostDevice: DeviceRecord,
): string {
  const explicitRole = board.boardRole?.trim();
  if (explicitRole) return explicitRole;

  if (board.id === hostDevice.id) {
    if (/\bunitree\b/i.test(board.name)) return "Unitree";
    if (/\berc\b/i.test(board.name)) return "ERC";
    return "主控";
  }

  const hostName = hostDevice.name.trim();
  const rawName = board.name.trim();
  if (hostName && rawName.toLowerCase().startsWith(hostName.toLowerCase())) {
    const rest = rawName
      .slice(hostName.length)
      .replace(/^[\s·•/\-_—:：]+/, "")
      .trim();
    if (rest) return rest;
  }

  return rawName || "子板";
}

/**
 * Generates a collision-free canonical `name` (respecting SQLite UNIQUE on `devices.name`)
 * alongside a clean `boardRole` so multiple factory robots can each have a `Unitree` board at
 * `192.168.123.18` without ever colliding.
 */
export function buildUniqueBoardName(
  parentName: string,
  rawRole: string,
  existingDevices: readonly DeviceRecord[],
): { name: string; boardRole: string } {
  const cleanParent = parentName.trim();
  const cleanRole = rawRole.trim();
  const existingLower = new Set(
    existingDevices.map((d) => d.name.trim().toLowerCase()),
  );

  let boardRole = cleanRole;
  if (
    cleanParent &&
    cleanRole.toLowerCase().startsWith(cleanParent.toLowerCase())
  ) {
    const tail = cleanRole
      .slice(cleanParent.length)
      .replace(/^[\s·•/\-_—:：]+/, "")
      .trim();
    if (tail) boardRole = tail;
  }

  const baseName =
    cleanParent &&
    !cleanRole.toLowerCase().startsWith(cleanParent.toLowerCase())
      ? `${cleanParent} · ${cleanRole}`
      : cleanRole;

  let candidate = baseName;
  let seq = 2;
  while (existingLower.has(candidate.toLowerCase())) {
    candidate = `${baseName} #${seq}`;
    seq += 1;
  }

  return { name: candidate, boardRole };
}

/**
 * Finds other remote devices sharing the exact same effective `host:port`
 * (e.g. multiple factory Unitree boards at `192.168.123.18:22`).
 */
export function findSameEndpointDevices(
  device: DeviceRecord,
  allDevices: readonly DeviceRecord[],
): DeviceRecord[] {
  if (device.kind === "local") return [];
  const effective = (d: DeviceRecord): string => {
    const activeRoute = d.routes.find((r) => r.isActive);
    const host = (activeRoute?.host || d.host || "").trim().toLowerCase();
    const port = activeRoute?.port ?? d.port ?? 22;
    return host ? `${host}:${port}` : "";
  };
  const key = effective(device);
  if (!key) return [];
  return allDevices.filter(
    (other) => other.id !== device.id && other.kind !== "local" && effective(other) === key,
  );
}

/**
 * Formats a copy-ready `ssh` / `ssh -J` command for the device's active route chain.
 */
export function buildSshCommand(
  device: DeviceRecord,
  allDevices: readonly DeviceRecord[],
): string {
  if (device.kind === "local") return "";
  const activeRoute = device.routes.find((r) => r.isActive);
  const host = (activeRoute?.host || device.host || "").trim();
  const port = activeRoute?.port ?? device.port ?? 22;
  const user = (activeRoute?.username || device.username || "root").trim();
  if (!host) return "";

  const hops = resolveJumpChain(device, allDevices);
  const byId = new Map(allDevices.map((d) => [d.id, d]));

  const jumpSpecs = hops
    .map((h) => {
      const hd = byId.get(h.id);
      const hr = hd?.routes.find((r) => r.isActive);
      const hHost = (hr?.host || hd?.host || h.host).trim();
      const hPort = hr?.port ?? hd?.port ?? 22;
      const hUser = (hr?.username || hd?.username || "root").trim();
      if (!hHost) return "";
      return hPort !== 22 ? `${hUser}@${hHost}:${hPort}` : `${hUser}@${hHost}`;
    })
    .filter(Boolean);

  const parts = ["ssh"];
  if (jumpSpecs.length > 0) {
    parts.push("-J", jumpSpecs.join(","));
  }
  if (port !== 22) {
    parts.push("-p", String(port));
  }
  parts.push(`${user}@${host}`);
  return parts.join(" ");
}

function normalizeEndpointKey(host: string, port?: number | null): string {
  const cleanHost = host.trim().replace(/^\[|\]$/g, "").toLowerCase();
  if (!cleanHost) return "";
  const effectivePort = port && port > 0 ? port : 22;
  return `${cleanHost}:${effectivePort}`;
}

export function formatPresetEndpoint(host: string, port?: number | null): string {
  const cleanHost = host.trim().replace(/^\[|\]$/g, "");
  const effectivePort = port && port > 0 ? port : 22;
  if (effectivePort === 22) return cleanHost;
  return cleanHost.includes(":") ? `[${cleanHost}]:${effectivePort}` : `${cleanHost}:${effectivePort}`;
}

function deviceEndpointKey(device: DeviceRecord): string {
  const activeRoute = device.routes.find((r) => r.isActive);
  const host = (activeRoute?.host || device.host || "").trim();
  const port = activeRoute?.port ?? device.port ?? 22;
  return normalizeEndpointKey(host, port);
}

/**
 * Formats a compact, readable preset chip label without truncating into cryptic `.tail` only.
 * Shows `role` alone when unique, or `role · host` when multiple presets share the same role name.
 */
function buildPresetChipLabel(
  preset: Pick<BoardPresetRecord, "role" | "host" | "port">,
  roleCounts: Map<string, number>,
): string {
  const role = preset.role.trim();
  const duplicateRole = (roleCounts.get(role.toLowerCase()) ?? 0) > 1;
  if (!duplicateRole) return role;
  return `${role} · ${formatPresetEndpoint(preset.host, preset.port)}`;
}

/**
 * Ranks user-configured board presets for a specific host device:
 * - Preserves the user's configured order among unused presets.
 * - Softly demotes presets matching the host's own endpoint or an already-attached companion board
 *   so the default pre-fill naturally selects the next unattached board without hiding any preset.
 */
export function rankBoardPresetsForHost(
  hostDevice: DeviceRecord,
  companions: readonly DeviceRecord[],
  presets: readonly BoardPresetRecord[],
): QuickBoardPreset[] {
  const hostKey = deviceEndpointKey(hostDevice);
  const companionKeys = new Set(companions.map(deviceEndpointKey).filter(Boolean));
  const roleCounts = new Map<string, number>();
  for (const p of presets) {
    const key = p.role.trim().toLowerCase();
    roleCounts.set(key, (roleCounts.get(key) ?? 0) + 1);
  }

  const enriched: QuickBoardPreset[] = presets.map((p) => {
    const endpointKey = normalizeEndpointKey(p.host, p.port);
    const matchesHost = Boolean(endpointKey && endpointKey === hostKey);
    const alreadyUsed = Boolean(endpointKey && (matchesHost || companionKeys.has(endpointKey)));
    return {
      id: p.id,
      label: buildPresetChipLabel(p, roleCounts),
      role: p.role,
      host: p.host,
      port: p.port || 22,
      username: p.username,
      password: p.password ?? "",
      logRoot: p.logRoot ?? "",
      defaultDir: p.defaultDir ?? "",
      note: p.note ?? "",
      alreadyUsed,
      matchesHost,
    };
  });

  const unused = enriched.filter((item) => !item.alreadyUsed);
  const used = enriched.filter((item) => item.alreadyUsed);
  return [...unused, ...used];
}

/**
 * Finds a preset whose role + endpoint + username matches the current quick-add draft.
 */
export function findMatchingBoardPreset(
  presets: readonly QuickBoardPreset[],
  draft: { role: string; host: string; port?: number; username: string },
): QuickBoardPreset | null {
  const cleanRole = draft.role.trim().toLowerCase();
  const cleanUser = (draft.username.trim() || "root").toLowerCase();
  const endpointKey = normalizeEndpointKey(draft.host, draft.port ?? 22);
  if (!cleanRole || !endpointKey) return null;
  return (
    presets.find(
      (p) =>
        p.role.trim().toLowerCase() === cleanRole &&
        normalizeEndpointKey(p.host, p.port) === endpointKey &&
        (p.username.trim() || "root").toLowerCase() === cleanUser,
    ) ?? null
  );
}

/**
 * Fallback helper kept for unit tests and contexts where user presets are not passed.
 */
export function suggestQuickBoardPresets(
  parentDevice: DeviceRecord,
  userPresets?: readonly BoardPresetRecord[],
  companions: readonly DeviceRecord[] = [],
): QuickBoardPreset[] {
  if (userPresets) {
    return rankBoardPresetsForHost(parentDevice, companions, userPresets);
  }
  const activeRoute = parentDevice.routes.find((r) => r.isActive);
  const host = (activeRoute?.host || parentDevice.host || "").trim();
  const looksLikeUnitree =
    host.startsWith("192.168.123.") || /unitree/i.test(parentDevice.name);

  if (looksLikeUnitree) {
    return [
      {
        id: "bp-def-erc",
        label: "ERC",
        role: "ERC",
        host: "192.168.123.162",
        port: 22,
        username: "erc",
        password: "",
        logRoot: "",
        defaultDir: "",
        note: "",
      },
      {
        id: "bp-def-orin",
        label: "Orin",
        role: "Orin",
        host: "192.168.123.161",
        port: 22,
        username: "unitree",
        password: "",
        logRoot: "",
        defaultDir: "",
        note: "",
      },
    ];
  }

  return [
    {
      id: "bp-def-unitree",
      label: "Unitree",
      role: "Unitree",
      host: "192.168.123.18",
      port: 22,
      username: "unitree",
      password: "",
      logRoot: "",
      defaultDir: "",
      note: "",
    },
    {
      id: "bp-def-orin",
      label: "Orin",
      role: "Orin",
      host: "192.168.123.161",
      port: 22,
      username: "unitree",
      password: "",
      logRoot: "",
      defaultDir: "",
      note: "",
    },
  ];
}
