export interface ParsedBrowserTarget {
  scheme: "http" | "https";
  host: string;
  port: number;
  path: string;
}

export type ParseBrowserAddressResult =
  | {
      ok: true;
      value: ParsedBrowserTarget;
      inferredFromPortOnly: boolean;
      defaultPortApplied: boolean;
    }
  | {
      ok: false;
      error: string;
    };

export function defaultPortForScheme(scheme: "http" | "https"): number {
  return scheme === "https" ? 443 : 80;
}

export function normalizeWebHost(host: string): string {
  const trimmed = host.trim().replace(/^\[|\]$/g, "");
  const lower = trimmed.toLowerCase();
  if (
    !trimmed ||
    lower === "localhost" ||
    lower === "device.edge-local" ||
    lower === "localhost.edge-local"
  ) {
    return "127.0.0.1";
  }
  return trimmed;
}

export function normalizeWebPath(path?: string | null): string {
  const trimmed = (path ?? "").trim();
  if (!trimmed) return "/";
  return trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
}

export function isLoopbackWebHost(host: string): boolean {
  const h = normalizeWebHost(host);
  return h === "127.0.0.1" || h === "::1" || h === "0.0.0.0";
}

/**
 * Strips an explicit `http://` or `https://` prefix when the user pastes a full URL
 * into the omni-bar, returning the detected scheme and the clean remainder.
 */
export function extractExplicitScheme(raw: string): {
  scheme: "http" | "https" | null;
  rest: string;
} {
  const trimmed = raw.trim();
  if (/^https:\/\//i.test(trimmed)) {
    return { scheme: "https", rest: trimmed.slice(8) };
  }
  if (/^http:\/\//i.test(trimmed)) {
    return { scheme: "http", rest: trimmed.slice(7) };
  }
  return { scheme: null, rest: raw };
}

/**
 * Parses a browser-style omni-bar input into `(scheme, host, port, path)`.
 *
 * Examples:
 * - `""` -> `http://127.0.0.1:80/`
 * - `"192.168.123.161"` -> `http://192.168.123.161:80/`
 * - `"https://192.168.1.64/live?cam=1"` -> `https://192.168.1.64:443/live?cam=1`
 * - `":8080/ui"` or `"8080"` -> `http://127.0.0.1:8080/ui` / `/`
 */
export function parseBrowserAddress(
  rawInput: string,
  fallbackScheme: "http" | "https" = "http",
): ParseBrowserAddressResult {
  const trimmed = rawInput.trim();
  const baseScheme: "http" | "https" = fallbackScheme === "https" ? "https" : "http";

  if (!trimmed) {
    return {
      ok: true,
      value: {
        scheme: baseScheme,
        host: "127.0.0.1",
        port: defaultPortForScheme(baseScheme),
        path: "/",
      },
      inferredFromPortOnly: false,
      defaultPortApplied: true,
    };
  }

  // Port-only digits: e.g. "8080"
  if (/^\d+$/.test(trimmed)) {
    const port = Number(trimmed);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      return { ok: false, error: "端口号必须在 1 - 65535 之间" };
    }
    return {
      ok: true,
      value: {
        scheme: baseScheme,
        host: "127.0.0.1",
        port,
        path: "/",
      },
      inferredFromPortOnly: true,
      defaultPortApplied: false,
    };
  }

  // Leading colon shorthand: e.g. ":8080" or ":8080/dashboard?v=1"
  let inferredFromPortOnly = false;
  let candidate = trimmed;
  if (candidate.startsWith(":")) {
    inferredFromPortOnly = true;
    candidate = `${baseScheme}://127.0.0.1${candidate}`;
  } else if (candidate.startsWith("/")) {
    candidate = `${baseScheme}://127.0.0.1${candidate}`;
  } else if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(candidate)) {
    candidate = `${baseScheme}://${candidate}`;
  }

  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    return { ok: false, error: "地址格式无效，例如 192.168.1.10 或 :8080/live" };
  }

  const rawProto = parsed.protocol.replace(/:$/, "").toLowerCase();
  if (rawProto !== "http" && rawProto !== "https") {
    return { ok: false, error: "仅支持 http:// 或 https:// 协议" };
  }
  const scheme: "http" | "https" = rawProto;

  if (!parsed.hostname) {
    return { ok: false, error: "请输入有效的目标主机 IP 或域名" };
  }

  let port: number;
  let defaultPortApplied = false;
  if (parsed.port) {
    port = Number(parsed.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      return { ok: false, error: "端口号必须在 1 - 65535 之间" };
    }
  } else {
    // Reject explicit `:0` or invalid trailing colon stripped by URL parser
    const authority = candidate.slice(candidate.indexOf("://") + 3).split(/[/?#]/)[0] ?? "";
    if (/:0$/.test(authority)) {
      return { ok: false, error: "端口号必须在 1 - 65535 之间" };
    }
    port = defaultPortForScheme(scheme);
    defaultPortApplied = true;
  }

  const host = normalizeWebHost(parsed.hostname);
  const path = `${parsed.pathname || "/"}${parsed.search || ""}${parsed.hash || ""}`;

  return {
    ok: true,
    value: {
      scheme,
      host,
      port,
      path,
    },
    inferredFromPortOnly,
    defaultPortApplied,
  };
}

/**
 * Formats a target into a clean address string (omits default :80/:443 and bare trailing `/`).
 */
export function formatCompactAddress(
  target: Partial<ParsedBrowserTarget>,
  options?: { includeScheme?: boolean; compactLoopback?: boolean },
): string {
  const scheme: "http" | "https" = target.scheme === "https" ? "https" : "http";
  const host = normalizeWebHost(target.host ?? "127.0.0.1");
  const port = target.port ?? defaultPortForScheme(scheme);
  const path = normalizeWebPath(target.path);

  const omitPort =
    (scheme === "http" && port === 80) || (scheme === "https" && port === 443);
  const pathPart = path === "/" ? "" : path;

  let hostPart = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
  if (options?.compactLoopback && host === "127.0.0.1") {
    hostPart = omitPort ? "本机" : "";
  }

  const authority =
    hostPart === "本机"
      ? `本机${omitPort ? "" : `:${port}`}`
      : omitPort
        ? hostPart
        : `${hostPart}:${port}`;

  if (options?.includeScheme && hostPart !== "本机" && hostPart !== "") {
    return `${scheme}://${authority}${pathPart}`;
  }
  return `${authority}${pathPart}`;
}

export function targetsMatch(
  a: Partial<ParsedBrowserTarget> | null | undefined,
  b: Partial<ParsedBrowserTarget> | null | undefined,
): boolean {
  if (!a || !b) return false;
  const sa = a.scheme === "https" ? "https" : "http";
  const sb = b.scheme === "https" ? "https" : "http";
  const pa = a.port ?? defaultPortForScheme(sa);
  const pb = b.port ?? defaultPortForScheme(sb);
  return (
    sa === sb &&
    normalizeWebHost(a.host ?? "127.0.0.1") === normalizeWebHost(b.host ?? "127.0.0.1") &&
    pa === pb &&
    normalizeWebPath(a.path) === normalizeWebPath(b.path)
  );
}
