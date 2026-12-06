import {
  getDownstreamDevices,
  resolveJumpChain,
} from "../../core/deviceAccent";
import type { DeviceRecord } from "../../core/types";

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
  username: string;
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

/**
 * Context-aware symmetric quick presets when adding an internal companion board:
 * - From an ERC / outer host: offers Unitree 123-subnet boards first.
 * - From a direct 123-subnet Unitree host: offers internal ERC first.
 */
export function suggestQuickBoardPresets(
  parentDevice: DeviceRecord,
): QuickBoardPreset[] {
  const activeRoute = parentDevice.routes.find((r) => r.isActive);
  const host = (activeRoute?.host || parentDevice.host || "").trim();
  const looksLikeUnitree =
    host.startsWith("192.168.123.") || /unitree/i.test(parentDevice.name);

  if (looksLikeUnitree) {
    return [
      {
        id: "erc",
        label: "ERC 内网",
        role: "ERC",
        host: "192.168.123.162",
        username: "erc",
      },
      {
        id: "orin",
        label: "Orin 感知",
        role: "Orin",
        host: "192.168.123.161",
        username: "unitree",
      },
    ];
  }

  return [
    {
      id: "unitree-mcu",
      label: "Unitree .123.18",
      role: "Unitree",
      host: "192.168.123.18",
      username: "unitree",
    },
    {
      id: "unitree-orin",
      label: "Orin .123.161",
      role: "Orin",
      host: "192.168.123.161",
      username: "unitree",
    },
  ];
}
