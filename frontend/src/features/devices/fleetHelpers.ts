import type { DeviceRecord, DeviceRuntimeSnapshot } from "../../core/types";
import type { JumpHopNode } from "../../core/deviceAccent";

let cachedOnlineDevices: readonly DeviceRecord[] | null = null;
let cachedOnlineRuntimes: Record<string, DeviceRuntimeSnapshot> | null = null;
let cachedOnlineKey = "";

/**
 * Produces a stable string signature of currently online/warm/local device IDs.
 * Subscribing to this primitive string instead of the full `runtimes` record
 * prevents high-frequency latency/lease heartbeats from re-rendering FleetHub
 * and every robot card when online membership has not changed.
 * A 1-entry reference cache keeps unrelated store updates O(1) with zero allocation
 * even while FleetHub remains mounted in the background.
 */
export function buildOnlineDeviceKey(
  devices: readonly DeviceRecord[],
  runtimes: Record<string, DeviceRuntimeSnapshot>,
): string {
  if (devices === cachedOnlineDevices && runtimes === cachedOnlineRuntimes) {
    return cachedOnlineKey;
  }
  let key = "";
  for (const d of devices) {
    if (d.kind === "local") {
      key += `${d.id}\0`;
      continue;
    }
    const ph = runtimes[d.id]?.phase.phase;
    if (ph === "active" || ph === "warmIdle") {
      key += `${d.id}\0`;
    }
  }
  cachedOnlineDevices = devices;
  cachedOnlineRuntimes = runtimes;
  cachedOnlineKey = key;
  return key;
}

export function parseOnlineDeviceKey(key: string): Set<string> {
  if (!key) return new Set();
  const ids = key.split("\0");
  if (ids[ids.length - 1] === "") ids.pop();
  return new Set(ids);
}

/**
 * Resolves active jump-host chains for all host devices in a single O(N) map pass
 * instead of rebuilding a device lookup map inside every card render.
 * Omits direct/local devices with no hops so callers can share a single `EMPTY_HOPS`
 * reference and preserve `React.memo` stability.
 */
export function buildJumpHopsByDeviceId(
  devices: readonly DeviceRecord[],
): Map<string, JumpHopNode[]> {
  const byId = new Map<string, DeviceRecord>();
  for (const d of devices) {
    byId.set(d.id, d);
  }

  const out = new Map<string, JumpHopNode[]>();
  for (const device of devices) {
    if (device.kind === "local") continue;
    const activeRoute = device.routes.find((r) => r.isActive);
    let curJumpId: string | null | undefined = activeRoute
      ? activeRoute.jumpDeviceId
      : device.jumpDeviceId;

    if (!curJumpId) continue;

    const hopsReversed: JumpHopNode[] = [];
    const visited = new Set<string>([device.id]);
    while (curJumpId && !visited.has(curJumpId) && hopsReversed.length < 4) {
      visited.add(curJumpId);
      const hop = byId.get(curJumpId);
      if (!hop) break;
      hopsReversed.push({ id: hop.id, name: hop.name, host: hop.host });
      const hopActiveRoute = hop.routes.find((r) => r.isActive);
      curJumpId = hopActiveRoute ? hopActiveRoute.jumpDeviceId : hop.jumpDeviceId;
    }
    if (hopsReversed.length > 0) {
      out.set(device.id, hopsReversed.reverse());
    }
  }

  return out;
}
