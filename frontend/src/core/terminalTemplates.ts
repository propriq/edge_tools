import type { DeviceRecord, SnippetExecMode, TerminalSnippet } from "./types";

export interface TemplateVariableDef {
  name: string;
  defaultValue: string;
  options: string[];
}

export type TerminalCommandStep =
  | { kind: "write"; data: string }
  | { kind: "wait"; ms: number };

export interface RankedSnippet {
  snippet: TerminalSnippet;
  tier: 0 | 1 | 2; // 0 = device, 1 = group, 2 = global
}

const BUILTIN_VAR_NAMES = new Set([
  "host",
  "user",
  "name",
  "default_dir",
  "log_root",
]);

const PLACEHOLDER_RE = /\{\{\s*([a-zA-Z0-9_.-]+)(?::([^}]*))?\s*\}\}/g;
const MIN_WAIT_MS = 50;
const MAX_WAIT_MS = 15_000;

const DANGEROUS_PATTERNS: RegExp[] = [
  /(?:^|[;&|\s])(?:sudo\s+)?(?:reboot|poweroff|shutdown|halt)\b/i,
  /(?:^|[;&|\s])(?:sudo\s+)?rm\s+-[^\s]*r[^\s]*f/i,
  /(?:^|[;&|\s])(?:sudo\s+)?rm\s+-[^\s]*f[^\s]*r/i,
  /(?:^|[;&|\s])(?:sudo\s+)?(?:mkfs|dd\s+if=)/i,
  /(?:^|[;&|\s])(?:sudo\s+)?systemctl\s+(?:stop|restart|disable)\b/i,
];

export function resolveBuiltinVariables(
  device?: DeviceRecord | null,
): Record<string, string> {
  if (!device) {
    return {
      host: "",
      user: "",
      name: "",
      default_dir: "",
      log_root: "",
    };
  }
  const activeRoute = device.routes.find((r) => r.isActive);
  return {
    host: (activeRoute?.host || device.host || "").trim(),
    user: (activeRoute?.username || device.username || "").trim(),
    name: (device.name || "").trim(),
    default_dir: (device.defaultDir || "").trim(),
    log_root: (device.logRoot || "").trim(),
  };
}

/**
 * Extracts interactive template placeholders from a command string.
 * Supports `{{var}}`, `{{var:default}}`, and `{{var:optA|optB|optC}}`.
 * Built-in device context variables (`{{host}}`, `{{user}}`, etc.) are resolved automatically and omitted.
 */
export function extractTemplateVariables(command: string): TemplateVariableDef[] {
  const seen = new Set<string>();
  const vars: TemplateVariableDef[] = [];
  for (const match of command.matchAll(PLACEHOLDER_RE)) {
    const name = match[1]?.trim();
    if (!name || BUILTIN_VAR_NAMES.has(name) || seen.has(name)) continue;
    seen.add(name);
    const spec = (match[2] ?? "").trim();
    if (spec.includes("|")) {
      const options = spec
        .split("|")
        .map((s) => s.trim())
        .filter(Boolean);
      vars.push({
        name,
        defaultValue: options[0] ?? "",
        options,
      });
    } else {
      vars.push({
        name,
        defaultValue: spec,
        options: [],
      });
    }
  }
  return vars;
}

/**
 * Renders a command template using built-in device context variables and interactive values.
 */
export function renderTerminalTemplate(
  command: string,
  device?: DeviceRecord | null,
  values?: Record<string, string>,
): string {
  const builtins = resolveBuiltinVariables(device);
  return command.replace(PLACEHOLDER_RE, (_full, rawName: string, rawSpec?: string) => {
    const name = rawName.trim();
    if (BUILTIN_VAR_NAMES.has(name)) {
      return builtins[name] ?? "";
    }
    if (values && Object.prototype.hasOwnProperty.call(values, name)) {
      return values[name];
    }
    const spec = (rawSpec ?? "").trim();
    if (spec.includes("|")) {
      return spec.split("|")[0]?.trim() ?? "";
    }
    return spec;
  });
}

function parseWaitDirectiveMs(trimmed: string): number | null {
  const lower = trimmed.toLowerCase();
  let rest: string | null = null;
  if (lower.startsWith("#wait")) {
    rest = lower.slice(5).trim();
  } else if (lower.startsWith("#sleep")) {
    rest = lower.slice(6).trim();
  }
  if (!rest) return null;
  const numStr = rest.endsWith("ms") ? rest.slice(0, -2).trim() : rest;
  if (!/^\d+$/.test(numStr)) return null;
  const ms = Number(numStr);
  return Math.max(MIN_WAIT_MS, Math.min(MAX_WAIT_MS, ms));
}

/**
 * Resolves the effective value for an interactive template variable against cached values.
 * For enumerated options (`{{var:optA|optB}}`), rejects cached values outside `options`.
 */
export function resolveTemplateVarValue(
  variable: TemplateVariableDef,
  cachedValues: Record<string, string>,
): string {
  const cached = cachedValues[variable.name];
  if (variable.options.length > 0) {
    if (cached !== undefined && variable.options.includes(cached)) {
      return cached;
    }
    return variable.defaultValue;
  }
  return cached !== undefined ? cached : variable.defaultValue;
}

/**
 * Parses a command or multi-line snippet into executable PTY write / wait steps.
 * In insert-only mode (`appendEnter = false`), `#wait` directives are stripped and the
 * payload is returned without a trailing newline so the user can edit before running.
 */
export function parseTerminalCommandSteps(
  script: string,
  appendEnter = true,
  eol: "\n" | "\r" = "\n",
): TerminalCommandStep[] {
  const lines = script.replace(/\r\n/g, "\n").split("\n");
  if (!appendEnter) {
    const runnable = lines
      .map((line) => line.replace(/\r$/, ""))
      .filter((line) => {
        const trimmed = line.trim();
        return trimmed.length > 0 && parseWaitDirectiveMs(trimmed) === null;
      });
    if (runnable.length === 0) return [];
    return [{ kind: "write", data: runnable.join(" && ") }];
  }

  const steps: TerminalCommandStep[] = [];
  for (const raw of lines) {
    const line = raw.replace(/\r$/, "");
    const trimmed = line.trim();
    if (!trimmed) continue;
    const waitMs = parseWaitDirectiveMs(trimmed);
    if (waitMs !== null) {
      steps.push({ kind: "wait", ms: waitMs });
    } else {
      steps.push({ kind: "write", data: `${line}${eol}` });
    }
  }
  return steps;
}

/**
 * Filters and ranks snippets for the active device:
 * Device-scoped (0) -> Group-scoped (1) -> Global (2), matching optional search query.
 */
export function rankSnippetsForDevice(
  snippets: readonly TerminalSnippet[],
  device: DeviceRecord | null | undefined,
  query = "",
): RankedSnippet[] {
  const q = query.trim().toLowerCase();
  const ranked: RankedSnippet[] = [];

  for (const snippet of snippets) {
    let tier: 0 | 1 | 2 | null = null;
    if (snippet.scopeType === "device") {
      if (device && snippet.scopeId === device.id) tier = 0;
    } else if (snippet.scopeType === "group") {
      if (device && snippet.scopeId && snippet.scopeId === device.groupId) tier = 1;
    } else {
      tier = 2;
    }
    if (tier === null) continue;

    if (q) {
      const hay =
        `${snippet.label} ${snippet.command} ${snippet.category} ${snippet.description}`.toLowerCase();
      if (!hay.includes(q)) continue;
    }

    ranked.push({ snippet, tier });
  }

  ranked.sort((a, b) => {
    if (a.tier !== b.tier) return a.tier - b.tier;
    if (a.snippet.sortOrder !== b.snippet.sortOrder) {
      return a.snippet.sortOrder - b.snippet.sortOrder;
    }
    return a.snippet.label.localeCompare(b.snippet.label, "zh-CN");
  });

  return ranked;
}

export function isLikelyDangerousCommand(command: string): boolean {
  return DANGEROUS_PATTERNS.some((re) => re.test(command));
}

export function normalizeSnippetExecMode(mode?: string | null): SnippetExecMode {
  if (mode === "insert" || mode === "new_tab" || mode === "split_right") {
    return mode;
  }
  return "run";
}

/**
 * Resolves the effective startup `cwd` and `initCmd` passed to `api.openTerminal`.
 */
export function resolveDeviceTerminalStartup(params: {
  device?: DeviceRecord | null;
  explicitCwd?: string;
  explicitInitCmd?: string;
  skipDeviceInit?: boolean;
  isReconnect?: boolean;
}): { cwd?: string; initCmd?: string } {
  const { device, explicitCwd, explicitInitCmd, skipDeviceInit, isReconnect } = params;

  const trimmedExplicitCwd = explicitCwd?.trim() || undefined;
  const effectiveCwd =
    trimmedExplicitCwd ??
    (!skipDeviceInit && device?.termAutoCdDefault && device.defaultDir?.trim()
      ? device.defaultDir.trim()
      : undefined);

  const allowDeviceInit = Boolean(
    !skipDeviceInit &&
      device?.termInitCmd?.trim() &&
      (!isReconnect || device.termReinitOnReconnect !== false),
  );
  const devInit = allowDeviceInit ? device!.termInitCmd.trim() : "";
  const taskInit = !isReconnect ? explicitInitCmd?.trim() || "" : "";

  let effectiveInit: string | undefined;
  if (devInit && taskInit) {
    effectiveInit = `${devInit}\n#wait 150\n${taskInit}`;
  } else if (taskInit) {
    effectiveInit = taskInit;
  } else if (devInit) {
    effectiveInit = devInit;
  }

  return { cwd: effectiveCwd, initCmd: effectiveInit };
}

export function formatSnippetCommandPreview(command: string): string {
  const firstLine = command
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((l) => l.trim())
    .find((l) => l.length > 0 && parseWaitDirectiveMs(l) === null);
  const lineCount = command
    .replace(/\r\n/g, "\n")
    .split("\n")
    .filter((l) => l.trim().length > 0).length;
  if (!firstLine) return command.trim();
  return lineCount > 1 ? `${firstLine}  (+${lineCount - 1}行)` : firstLine;
}
