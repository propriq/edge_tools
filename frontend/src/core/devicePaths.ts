const DEFAULT_LOGS_SUBPATH = "workspace/logs";
const DEFAULT_WORK_SUBPATH = "workspace";

/**
 * Derive the home directory prefix for a device from its SSH username.
 * - Local devices keep `~` (OS-native home on macOS/Windows/Linux).
 * - Remote `root` maps to `/root`.
 * - Any other non-empty username maps to `/home/<username>` (e.g. `/home/unitree`, `/home/erc2500`).
 * - Empty username falls back to `~`.
 */
export function homeDirForUsername(
  username?: string | null,
  kind?: string,
): string {
  if (kind === "local") return "~";
  const user = (username || "").trim();
  if (!user) return "~";
  if (user === "root") return "/root";
  return `/home/${user}`;
}

export function defaultLogRootForUser(
  username?: string | null,
  kind?: string,
): string {
  return `${homeDirForUsername(username, kind)}/${DEFAULT_LOGS_SUBPATH}`;
}

export function defaultWorkDirForUser(
  username?: string | null,
  kind?: string,
): string {
  return `${homeDirForUsername(username, kind)}/${DEFAULT_WORK_SUBPATH}`;
}

/**
 * Returns true if the path is anchored to a user's home directory (`~`, `~/...`, `/home/<user>...`, `/root...`).
 * Non-home global paths (e.g. `/var/log/robot`, `/opt/logs`) return false and are never rewritten.
 */
export function isHomeScopedPath(rawPath?: string | null): boolean {
  const p = (rawPath || "").trim();
  if (!p) return true;
  if (p === "~" || p.startsWith("~/")) return true;
  if (p === "/root" || p.startsWith("/root/")) return true;
  return /^\/home\/[^/]+(\/|$)/.test(p);
}

/**
 * Adapt a home-scoped path (e.g. inherited from a host board or edited when changing SSH username)
 * so its home prefix matches `targetUsername` while preserving any custom subdirectory suffix.
 *
 * Examples:
 * - `("/home/erc2500/workspace/logs", "unitree")` -> `"/home/unitree/workspace/logs"`
 * - `("/home/erc2500/robot_ws/logs", "unitree")` -> `"/home/unitree/robot_ws/logs"`
 * - `("~/workspace/logs", "unitree")` -> `"/home/unitree/workspace/logs"`
 * - `("/var/log/robot", "unitree")` -> `"/var/log/robot"` (non-home path preserved)
 */
export function adaptPathForUsername(
  rawPath: string | null | undefined,
  targetUsername?: string | null,
  kind?: string,
  fallbackKind: "logs" | "workspace" = "logs",
): string {
  const defaultSub = fallbackKind === "logs" ? DEFAULT_LOGS_SUBPATH : DEFAULT_WORK_SUBPATH;
  const targetHome = homeDirForUsername(targetUsername, kind);
  const p = (rawPath || "").trim();

  if (kind === "local") {
    if (!p) return `~/${defaultSub}`;
    if (p === "/root" || p.startsWith("/root/")) {
      return `~${p.slice("/root".length)}`;
    }
    const homeMatch = /^\/home\/[^/]+(\/.*)?$/.exec(p);
    if (homeMatch) {
      return `~${homeMatch[1] ?? ""}`;
    }
    return p;
  }

  if (!p) {
    return `${targetHome}/${defaultSub}`;
  }
  if (p === "~") {
    return targetHome;
  }
  if (p.startsWith("~/")) {
    return `${targetHome}${p.slice(1)}`;
  }
  if (p === "/root" || p.startsWith("/root/")) {
    return `${targetHome}${p.slice("/root".length)}`;
  }
  const homeMatch = /^\/home\/[^/]+(\/.*)?$/.exec(p);
  if (homeMatch) {
    return `${targetHome}${homeMatch[1] ?? ""}`;
  }
  return p;
}

export function isDefaultUserLogRoot(
  rawPath?: string | null,
  username?: string | null,
  kind?: string,
): boolean {
  const p = (rawPath || "").trim();
  if (!p || p === "~/workspace/logs") return true;
  return p === defaultLogRootForUser(username, kind);
}
