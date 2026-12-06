import type { ITheme } from "@xterm/xterm";

export interface UiThemeDef {
  id: string;
  name: string;
  mode: "light" | "dark";
  defaultTerm: string;
  swatch: [string, string, string];
  vars: Record<string, string>;
}

export interface TermThemeDef {
  id: string;
  name: string;
  follow?: boolean;
  swatch: [string, string, string];
  vars?: Record<string, string>;
  xterm?: ITheme;
}

const uiRegistry: UiThemeDef[] = [];
const termRegistry: TermThemeDef[] = [];

export function registerUiTheme(def: UiThemeDef): void {
  const idx = uiRegistry.findIndex((t) => t.id === def.id);
  if (idx >= 0) uiRegistry[idx] = def;
  else uiRegistry.push(def);
}

export function registerTermTheme(def: TermThemeDef): void {
  const idx = termRegistry.findIndex((t) => t.id === def.id);
  if (idx >= 0) termRegistry[idx] = def;
  else termRegistry.push(def);
}

export function getUiThemes(): readonly UiThemeDef[] {
  return uiRegistry;
}

export function getTermThemes(): readonly TermThemeDef[] {
  return termRegistry;
}

export function resolveUiTheme(id: string): UiThemeDef {
  return uiRegistry.find((t) => t.id === id) || uiRegistry[0];
}

export function resolveTermTheme(termId: string, uiId: string): TermThemeDef {
  const ui = resolveUiTheme(uiId);
  const picked = termRegistry.find((t) => t.id === termId) || termRegistry[0];
  if (picked.follow) {
    return termRegistry.find((t) => t.id === ui.defaultTerm) || termRegistry[1];
  }
  return picked;
}

export function applyThemes(uiId: string, termId: string): TermThemeDef {
  const ui = resolveUiTheme(uiId);
  const term = resolveTermTheme(termId, uiId);
  if (typeof document === "undefined") return term;
  const el = document.documentElement;
  el.dataset.theme = ui.id;
  el.dataset.themeMode = ui.mode;
  el.style.colorScheme = ui.mode;
  for (const [k, v] of Object.entries(ui.vars)) {
    el.style.setProperty(k, v);
  }
  if (term.vars) {
    for (const [k, v] of Object.entries(term.vars)) {
      el.style.setProperty(k, v);
    }
  }
  return term;
}

/* ---------- Built-in UI Themes ---------- */

registerUiTheme({
  id: "warm-light",
  name: "柔和浅色",
  mode: "light",
  defaultTerm: "soft-light",
  swatch: ["#ecebe7", "#ffffff", "#3b6ff0"],
  vars: {
    "--bg": "#f3f2ef",
    "--bg-side": "#ecebe7",
    "--bg-panel": "#f7f6f3",
    "--bg-surface": "#ffffff",
    "--bg-muted": "#efeee9",
    "--bg-hover": "rgba(28, 30, 38, 0.055)",
    "--line": "rgba(28, 30, 38, 0.085)",
    "--line-strong": "rgba(28, 30, 38, 0.15)",
    "--fg": "#1c1e25",
    "--fg-2": "#5a606e",
    "--fg-3": "#8e94a2",
    "--accent": "#3b6ff0",
    "--accent-hover": "#2f61dc",
    "--accent-soft": "rgba(59, 111, 240, 0.1)",
    "--accent-line": "rgba(59, 111, 240, 0.36)",
    "--ok": "#1e9a60",
    "--ok-soft": "rgba(30, 154, 96, 0.12)",
    "--warn": "#c07812",
    "--warn-soft": "rgba(192, 120, 18, 0.13)",
    "--amber": "#a87900",
    "--amber-soft": "rgba(217, 165, 16, 0.16)",
    "--err": "#d3443f",
    "--err-soft": "rgba(211, 68, 63, 0.1)",
    "--teal": "#11847b",
    "--teal-soft": "rgba(17, 132, 123, 0.12)",
    "--cyan": "#0b7ea8",
    "--cyan-soft": "rgba(11, 126, 168, 0.12)",
    "--info": "#2f6fd0",
    "--info-soft": "rgba(47, 111, 208, 0.1)",
    "--indigo": "#4f46cc",
    "--indigo-soft": "rgba(79, 70, 204, 0.11)",
    "--purple": "#7b52d6",
    "--purple-soft": "rgba(123, 82, 214, 0.11)",
    "--pink": "#c43b7f",
    "--pink-soft": "rgba(196, 59, 127, 0.11)",
    "--q": "rgba(255, 196, 0, 0.42)",
    "--shadow-1": "0 1px 2px rgba(20, 22, 30, 0.05)",
    "--shadow-2": "0 8px 24px rgba(20, 22, 30, 0.09), 0 1px 3px rgba(20, 22, 30, 0.05)",
    "--shadow-3": "0 16px 36px rgba(20, 22, 30, 0.16), 0 3px 10px rgba(20, 22, 30, 0.07)",
    "--backdrop": "rgba(24, 26, 32, 0.26)",
  },
});

registerUiTheme({
  id: "mist-blue",
  name: "清透灰蓝",
  mode: "light",
  defaultTerm: "soft-light",
  swatch: ["#e7edf5", "#fcfdff", "#2b6cb0"],
  vars: {
    "--bg": "#eef2f7",
    "--bg-side": "#e6ecf4",
    "--bg-panel": "#f4f7fb",
    "--bg-surface": "#ffffff",
    "--bg-muted": "#eaf0f7",
    "--bg-hover": "rgba(24, 42, 70, 0.055)",
    "--line": "rgba(24, 42, 70, 0.09)",
    "--line-strong": "rgba(24, 42, 70, 0.16)",
    "--fg": "#182230",
    "--fg-2": "#516075",
    "--fg-3": "#8494aa",
    "--accent": "#2b6cb0",
    "--accent-hover": "#225893",
    "--accent-soft": "rgba(43, 108, 176, 0.11)",
    "--accent-line": "rgba(43, 108, 176, 0.36)",
    "--ok": "#1e9a60",
    "--ok-soft": "rgba(30, 154, 96, 0.12)",
    "--warn": "#b97312",
    "--warn-soft": "rgba(185, 115, 18, 0.13)",
    "--amber": "#9f7200",
    "--amber-soft": "rgba(210, 158, 12, 0.16)",
    "--err": "#cf4440",
    "--err-soft": "rgba(207, 68, 64, 0.1)",
    "--teal": "#0f7f78",
    "--teal-soft": "rgba(15, 127, 120, 0.12)",
    "--cyan": "#0d7aa3",
    "--cyan-soft": "rgba(13, 122, 163, 0.12)",
    "--info": "#2b6cb0",
    "--info-soft": "rgba(43, 108, 176, 0.11)",
    "--indigo": "#4944c4",
    "--indigo-soft": "rgba(73, 68, 196, 0.11)",
    "--purple": "#7354cf",
    "--purple-soft": "rgba(115, 84, 207, 0.11)",
    "--pink": "#be3c7c",
    "--pink-soft": "rgba(190, 60, 124, 0.11)",
    "--q": "rgba(255, 196, 0, 0.4)",
    "--shadow-1": "0 1px 2px rgba(20, 32, 52, 0.05)",
    "--shadow-2": "0 8px 24px rgba(20, 32, 52, 0.09), 0 1px 3px rgba(20, 32, 52, 0.05)",
    "--shadow-3": "0 16px 36px rgba(20, 32, 52, 0.16), 0 3px 10px rgba(20, 32, 52, 0.07)",
    "--backdrop": "rgba(20, 30, 46, 0.26)",
  },
});

registerUiTheme({
  id: "sage-paper",
  name: "松烟护眼",
  mode: "light",
  defaultTerm: "paper-warm",
  swatch: ["#eaece6", "#f7f8f4", "#2d7a5e"],
  vars: {
    "--bg": "#eff1ec",
    "--bg-side": "#e6e9e1",
    "--bg-panel": "#f4f6f1",
    "--bg-surface": "#fbfcf9",
    "--bg-muted": "#e9ede4",
    "--bg-hover": "rgba(24, 42, 34, 0.055)",
    "--line": "rgba(24, 42, 34, 0.085)",
    "--line-strong": "rgba(24, 42, 34, 0.15)",
    "--fg": "#1e2722",
    "--fg-2": "#54635a",
    "--fg-3": "#84948a",
    "--accent": "#2d7a5e",
    "--accent-hover": "#23634c",
    "--accent-soft": "rgba(45, 122, 94, 0.11)",
    "--accent-line": "rgba(45, 122, 94, 0.36)",
    "--ok": "#1e8e5a",
    "--ok-soft": "rgba(30, 142, 90, 0.12)",
    "--warn": "#b57214",
    "--warn-soft": "rgba(181, 114, 20, 0.13)",
    "--amber": "#9e7204",
    "--amber-soft": "rgba(205, 154, 14, 0.16)",
    "--err": "#c9433e",
    "--err-soft": "rgba(201, 67, 62, 0.11)",
    "--teal": "#127d75",
    "--teal-soft": "rgba(18, 125, 117, 0.12)",
    "--cyan": "#0e799e",
    "--cyan-soft": "rgba(14, 121, 158, 0.12)",
    "--info": "#2b6cb0",
    "--info-soft": "rgba(43, 108, 176, 0.11)",
    "--indigo": "#4e47c2",
    "--indigo-soft": "rgba(78, 71, 194, 0.11)",
    "--purple": "#7350c9",
    "--purple-soft": "rgba(115, 80, 201, 0.11)",
    "--pink": "#b83b78",
    "--pink-soft": "rgba(184, 59, 120, 0.11)",
    "--q": "rgba(246, 194, 24, 0.4)",
    "--shadow-1": "0 1px 2px rgba(20, 32, 26, 0.05)",
    "--shadow-2": "0 8px 24px rgba(20, 32, 26, 0.09), 0 1px 3px rgba(20, 32, 26, 0.05)",
    "--shadow-3": "0 16px 36px rgba(20, 32, 26, 0.15), 0 3px 10px rgba(20, 32, 26, 0.07)",
    "--backdrop": "rgba(20, 28, 24, 0.25)",
  },
});

registerUiTheme({
  id: "soft-dark",
  name: "柔和深色",
  mode: "dark",
  defaultTerm: "slate-dark",
  swatch: ["#1b1e24", "#23272f", "#5d8ff8"],
  vars: {
    "--bg": "#16181d",
    "--bg-side": "#1b1e24",
    "--bg-panel": "#1f2229",
    "--bg-surface": "#23272f",
    "--bg-muted": "#2a2f38",
    "--bg-hover": "rgba(255, 255, 255, 0.055)",
    "--line": "rgba(255, 255, 255, 0.075)",
    "--line-strong": "rgba(255, 255, 255, 0.14)",
    "--fg": "#e9ecf2",
    "--fg-2": "#a3aab8",
    "--fg-3": "#6f778a",
    "--accent": "#5d8ff8",
    "--accent-hover": "#73a0fa",
    "--accent-soft": "rgba(93, 143, 248, 0.15)",
    "--accent-line": "rgba(93, 143, 248, 0.45)",
    "--ok": "#3cc580",
    "--ok-soft": "rgba(60, 197, 128, 0.15)",
    "--warn": "#eba640",
    "--warn-soft": "rgba(235, 166, 64, 0.15)",
    "--amber": "#f2cc5a",
    "--amber-soft": "rgba(242, 204, 90, 0.16)",
    "--err": "#f06a66",
    "--err-soft": "rgba(240, 106, 102, 0.15)",
    "--teal": "#45d1bd",
    "--teal-soft": "rgba(69, 209, 189, 0.15)",
    "--cyan": "#57c4eb",
    "--cyan-soft": "rgba(87, 196, 235, 0.15)",
    "--info": "#6aa6ff",
    "--info-soft": "rgba(106, 166, 255, 0.14)",
    "--indigo": "#8c8eff",
    "--indigo-soft": "rgba(140, 142, 255, 0.16)",
    "--purple": "#a88bfa",
    "--purple-soft": "rgba(168, 139, 250, 0.15)",
    "--pink": "#f07ab3",
    "--pink-soft": "rgba(240, 122, 179, 0.15)",
    "--q": "rgba(255, 196, 0, 0.3)",
    "--shadow-1": "0 1px 2px rgba(0, 0, 0, 0.3)",
    "--shadow-2": "0 10px 28px rgba(0, 0, 0, 0.38)",
    "--shadow-3": "0 16px 36px rgba(0, 0, 0, 0.48), 0 3px 10px rgba(0, 0, 0, 0.24)",
    "--backdrop": "rgba(5, 6, 10, 0.55)",
  },
});

registerUiTheme({
  id: "tokyo-night",
  name: "东京夜色",
  mode: "dark",
  defaultTerm: "tokyo-night",
  swatch: ["#16161e", "#1f2335", "#7aa2f7"],
  vars: {
    "--bg": "#16161e",
    "--bg-side": "#1a1b26",
    "--bg-panel": "#1d202f",
    "--bg-surface": "#24283b",
    "--bg-muted": "#292e42",
    "--bg-hover": "rgba(122, 162, 247, 0.08)",
    "--line": "rgba(169, 177, 214, 0.09)",
    "--line-strong": "rgba(169, 177, 214, 0.17)",
    "--fg": "#c0caf5",
    "--fg-2": "#9aa5ce",
    "--fg-3": "#565f89",
    "--accent": "#7aa2f7",
    "--accent-hover": "#8db0fa",
    "--accent-soft": "rgba(122, 162, 247, 0.16)",
    "--accent-line": "rgba(122, 162, 247, 0.45)",
    "--ok": "#9ece6a",
    "--ok-soft": "rgba(158, 206, 106, 0.15)",
    "--warn": "#e0af68",
    "--warn-soft": "rgba(224, 175, 104, 0.15)",
    "--amber": "#f0c674",
    "--amber-soft": "rgba(240, 198, 116, 0.16)",
    "--err": "#f7768e",
    "--err-soft": "rgba(247, 118, 142, 0.15)",
    "--teal": "#73daca",
    "--teal-soft": "rgba(115, 218, 202, 0.15)",
    "--cyan": "#7dcfff",
    "--cyan-soft": "rgba(125, 207, 255, 0.15)",
    "--info": "#7aa2f7",
    "--info-soft": "rgba(122, 162, 247, 0.15)",
    "--indigo": "#9d7cd8",
    "--indigo-soft": "rgba(157, 124, 216, 0.16)",
    "--purple": "#bb9af7",
    "--purple-soft": "rgba(187, 154, 247, 0.16)",
    "--pink": "#ff757f",
    "--pink-soft": "rgba(255, 117, 127, 0.15)",
    "--q": "rgba(224, 175, 104, 0.34)",
    "--shadow-1": "0 1px 2px rgba(6, 7, 14, 0.4)",
    "--shadow-2": "0 10px 28px rgba(6, 7, 14, 0.48)",
    "--shadow-3": "0 16px 36px rgba(6, 7, 14, 0.56), 0 3px 10px rgba(6, 7, 14, 0.28)",
    "--backdrop": "rgba(6, 7, 14, 0.58)",
  },
});

registerUiTheme({
  id: "catppuccin-mocha",
  name: "摩卡微醺",
  mode: "dark",
  defaultTerm: "catppuccin-mocha",
  swatch: ["#181825", "#1e1e2e", "#cba6f7"],
  vars: {
    "--bg": "#181825",
    "--bg-side": "#1e1e2e",
    "--bg-panel": "#232334",
    "--bg-surface": "#29293d",
    "--bg-muted": "#313244",
    "--bg-hover": "rgba(203, 166, 247, 0.08)",
    "--line": "rgba(205, 214, 244, 0.085)",
    "--line-strong": "rgba(205, 214, 244, 0.16)",
    "--fg": "#cdd6f4",
    "--fg-2": "#a6adc8",
    "--fg-3": "#6c7086",
    "--accent": "#b4befe",
    "--accent-hover": "#c6ceff",
    "--accent-soft": "rgba(180, 190, 254, 0.16)",
    "--accent-line": "rgba(180, 190, 254, 0.44)",
    "--ok": "#a6e3a1",
    "--ok-soft": "rgba(166, 227, 161, 0.15)",
    "--warn": "#fab387",
    "--warn-soft": "rgba(250, 179, 135, 0.15)",
    "--amber": "#f9e2af",
    "--amber-soft": "rgba(249, 226, 175, 0.16)",
    "--err": "#f38ba8",
    "--err-soft": "rgba(243, 139, 168, 0.15)",
    "--teal": "#94e2d5",
    "--teal-soft": "rgba(148, 226, 213, 0.15)",
    "--cyan": "#89dceb",
    "--cyan-soft": "rgba(137, 220, 235, 0.15)",
    "--info": "#89b4fa",
    "--info-soft": "rgba(137, 180, 250, 0.15)",
    "--indigo": "#b4befe",
    "--indigo-soft": "rgba(180, 190, 254, 0.16)",
    "--purple": "#cba6f7",
    "--purple-soft": "rgba(203, 166, 247, 0.16)",
    "--pink": "#f5c2e7",
    "--pink-soft": "rgba(245, 194, 231, 0.15)",
    "--q": "rgba(249, 226, 175, 0.32)",
    "--shadow-1": "0 1px 2px rgba(8, 8, 16, 0.38)",
    "--shadow-2": "0 10px 28px rgba(8, 8, 16, 0.48)",
    "--shadow-3": "0 16px 36px rgba(8, 8, 16, 0.56), 0 3px 10px rgba(8, 8, 16, 0.28)",
    "--backdrop": "rgba(8, 8, 16, 0.58)",
  },
});

/* ---------- Built-in Decoupled Terminal Color Schemes ---------- */

registerTermTheme({
  id: "follow",
  name: "跟随界面",
  follow: true,
  swatch: ["#f5f4f0", "#1e2128", "#3b6ff0"],
});

registerTermTheme({
  id: "soft-light",
  name: "柔和浅色",
  swatch: ["#f7f6f3", "#1f232c", "#2d60d4"],
  vars: {
    "--term-bg": "#f7f6f3",
    "--term-bar": "#eeede8",
    "--term-fg": "#1f232c",
    "--term-fg-2": "#666d7c",
    "--term-border": "rgba(28, 30, 38, 0.09)",
    "--term-hover": "rgba(28, 30, 38, 0.06)",
    "--term-active": "#ffffff",
    "--term-pill": "rgba(28, 30, 38, 0.06)",
    "--term-ok": "#178652",
    "--term-warn": "#b56c0d",
    "--term-accent": "#2d60d4",
    "--term-placeholder": "rgba(28, 30, 38, 0.32)",
  },
  xterm: {
    background: "#f7f6f3",
    foreground: "#1f232c",
    cursor: "#2d60d4",
    selectionBackground: "rgba(59, 111, 240, 0.22)",
    black: "#2b2f3a",
    red: "#c93b37",
    green: "#178652",
    yellow: "#b56c0d",
    blue: "#2d60d4",
    magenta: "#7b52d6",
    cyan: "#197e8c",
    white: "#dfe2e8",
    brightBlack: "#666d7c",
    brightRed: "#df534f",
    brightGreen: "#1e9a60",
    brightYellow: "#c88218",
    brightBlue: "#3b6ff0",
    brightMagenta: "#9067e8",
    brightCyan: "#2495a5",
    brightWhite: "#ffffff",
  },
});

registerTermTheme({
  id: "paper-warm",
  name: "暖纸护眼",
  swatch: ["#fbf6e9", "#363126", "#27699c"],
  vars: {
    "--term-bg": "#fbf6e9",
    "--term-bar": "#f2ead7",
    "--term-fg": "#363126",
    "--term-fg-2": "#7b7361",
    "--term-border": "rgba(54, 49, 38, 0.1)",
    "--term-hover": "rgba(54, 49, 38, 0.06)",
    "--term-active": "#fffdf7",
    "--term-pill": "rgba(54, 49, 38, 0.07)",
    "--term-ok": "#258059",
    "--term-warn": "#b36b11",
    "--term-accent": "#27699c",
    "--term-placeholder": "rgba(54, 49, 38, 0.34)",
  },
  xterm: {
    background: "#fbf6e9",
    foreground: "#363126",
    cursor: "#27699c",
    selectionBackground: "rgba(39, 105, 156, 0.2)",
    black: "#363126",
    red: "#c23b32",
    green: "#258059",
    yellow: "#b36b11",
    blue: "#27699c",
    magenta: "#7e4fb8",
    cyan: "#1e7c76",
    white: "#e9e0ca",
    brightBlack: "#7b7361",
    brightRed: "#d8554c",
    brightGreen: "#33996d",
    brightYellow: "#c97f1d",
    brightBlue: "#3680b8",
    brightMagenta: "#9569cf",
    brightCyan: "#2c968f",
    brightWhite: "#fffdf7",
  },
});

registerTermTheme({
  id: "slate-dark",
  name: "柔和深灰",
  swatch: ["#1d2027", "#e4e7ee", "#4ccf8a"],
  vars: {
    "--term-bg": "#1d2027",
    "--term-bar": "#242832",
    "--term-fg": "#e4e7ee",
    "--term-fg-2": "#8b93a7",
    "--term-border": "rgba(255, 255, 255, 0.07)",
    "--term-hover": "rgba(255, 255, 255, 0.07)",
    "--term-active": "rgba(255, 255, 255, 0.11)",
    "--term-pill": "rgba(255, 255, 255, 0.06)",
    "--term-ok": "#4ccf8a",
    "--term-warn": "#f0b354",
    "--term-accent": "#77a8ff",
    "--term-placeholder": "rgba(255, 255, 255, 0.26)",
  },
  xterm: {
    background: "#1d2027",
    foreground: "#e4e7ee",
    cursor: "#77a8ff",
    selectionBackground: "rgba(119, 168, 255, 0.26)",
    black: "#282c36",
    red: "#f07178",
    green: "#4ccf8a",
    yellow: "#f0b354",
    blue: "#77a8ff",
    magenta: "#b896ff",
    cyan: "#5ccfe6",
    white: "#d5dae4",
    brightBlack: "#677084",
    brightRed: "#ff8890",
    brightGreen: "#6be2a3",
    brightYellow: "#ffd078",
    brightBlue: "#93bdff",
    brightMagenta: "#cfb4ff",
    brightCyan: "#7fe0f4",
    brightWhite: "#ffffff",
  },
});

registerTermTheme({
  id: "nord-dark",
  name: "Nord 蓝灰",
  swatch: ["#252b36", "#d8dee9", "#88c0d0"],
  vars: {
    "--term-bg": "#252b36",
    "--term-bar": "#2d3442",
    "--term-fg": "#d8dee9",
    "--term-fg-2": "#8d99ae",
    "--term-border": "rgba(216, 222, 233, 0.08)",
    "--term-hover": "rgba(216, 222, 233, 0.07)",
    "--term-active": "rgba(216, 222, 233, 0.12)",
    "--term-pill": "rgba(216, 222, 233, 0.07)",
    "--term-ok": "#a3be8c",
    "--term-warn": "#ebcb8b",
    "--term-accent": "#88c0d0",
    "--term-placeholder": "rgba(216, 222, 233, 0.28)",
  },
  xterm: {
    background: "#252b36",
    foreground: "#d8dee9",
    cursor: "#88c0d0",
    selectionBackground: "rgba(136, 192, 208, 0.25)",
    black: "#3b4252",
    red: "#bf616a",
    green: "#a3be8c",
    yellow: "#ebcb8b",
    blue: "#81a1c1",
    magenta: "#b48ead",
    cyan: "#88c0d0",
    white: "#e5e9f0",
    brightBlack: "#616e88",
    brightRed: "#d0727c",
    brightGreen: "#b5d19d",
    brightYellow: "#f5d79c",
    brightBlue: "#95b5d4",
    brightMagenta: "#c8a3c1",
    brightCyan: "#9dd4e3",
    brightWhite: "#eceff4",
  },
});

registerTermTheme({
  id: "tokyo-night",
  name: "东京夜色",
  swatch: ["#1a1b26", "#c0caf5", "#7aa2f7"],
  vars: {
    "--term-bg": "#1a1b26",
    "--term-bar": "#24283b",
    "--term-fg": "#c0caf5",
    "--term-fg-2": "#787c99",
    "--term-border": "rgba(169, 177, 214, 0.1)",
    "--term-hover": "rgba(122, 162, 247, 0.1)",
    "--term-active": "rgba(122, 162, 247, 0.16)",
    "--term-pill": "rgba(169, 177, 214, 0.08)",
    "--term-ok": "#9ece6a",
    "--term-warn": "#e0af68",
    "--term-accent": "#7aa2f7",
    "--term-placeholder": "rgba(169, 177, 214, 0.3)",
  },
  xterm: {
    background: "#1a1b26",
    foreground: "#c0caf5",
    cursor: "#7aa2f7",
    selectionBackground: "rgba(122, 162, 247, 0.28)",
    black: "#15161e",
    red: "#f7768e",
    green: "#9ece6a",
    yellow: "#e0af68",
    blue: "#7aa2f7",
    magenta: "#bb9af7",
    cyan: "#7dcfff",
    white: "#a9b1d6",
    brightBlack: "#565f89",
    brightRed: "#ff899d",
    brightGreen: "#b9f27c",
    brightYellow: "#ffba7b",
    brightBlue: "#8db0fa",
    brightMagenta: "#c7a9ff",
    brightCyan: "#a4daff",
    brightWhite: "#c0caf5",
  },
});

registerTermTheme({
  id: "catppuccin-mocha",
  name: "摩卡深色",
  swatch: ["#1e1e2e", "#cdd6f4", "#cba6f7"],
  vars: {
    "--term-bg": "#1e1e2e",
    "--term-bar": "#26263a",
    "--term-fg": "#cdd6f4",
    "--term-fg-2": "#9399b2",
    "--term-border": "rgba(205, 214, 244, 0.09)",
    "--term-hover": "rgba(203, 166, 247, 0.1)",
    "--term-active": "rgba(203, 166, 247, 0.16)",
    "--term-pill": "rgba(205, 214, 244, 0.08)",
    "--term-ok": "#a6e3a1",
    "--term-warn": "#fab387",
    "--term-accent": "#cba6f7",
    "--term-placeholder": "rgba(205, 214, 244, 0.3)",
  },
  xterm: {
    background: "#1e1e2e",
    foreground: "#cdd6f4",
    cursor: "#cba6f7",
    selectionBackground: "rgba(203, 166, 247, 0.26)",
    black: "#45475a",
    red: "#f38ba8",
    green: "#a6e3a1",
    yellow: "#f9e2af",
    blue: "#89b4fa",
    magenta: "#cba6f7",
    cyan: "#94e2d5",
    white: "#bac2de",
    brightBlack: "#6c7086",
    brightRed: "#f38ba8",
    brightGreen: "#a6e3a1",
    brightYellow: "#f9e2af",
    brightBlue: "#89b4fa",
    brightMagenta: "#f5c2e7",
    brightCyan: "#89dceb",
    brightWhite: "#cdd6f4",
  },
});

/* ---------- Unified Cross-Surface Monospace Font Presets (Logs / Editor / Terminal) ---------- */

export interface MonoFontPreset {
  id: string;
  name: string;
  desc: string;
  family: string;
  /** True when shipped offline inside the app bundle (100% identical on macOS / Windows / Linux). */
  bundled?: boolean;
}

const CJK_FALLBACK = '"PingFang SC", "Microsoft YaHei UI", "Noto Sans CJK SC", monospace';

export const MONO_FONT_PRESETS: readonly MonoFontPreset[] = [
  {
    id: "default",
    name: "JetBrains Mono",
    desc: "三端内置 · 精密清晰，数字辨识极佳",
    family: `"JetBrains Mono Variable", "JetBrains Mono", ${CJK_FALLBACK}`,
    bundled: true,
  },
  {
    id: "fira",
    name: "Fira Code",
    desc: "三端内置 · 紧凑干练，单屏信息密度高",
    family: `"Fira Code Variable", "Fira Code", ${CJK_FALLBACK}`,
    bundled: true,
  },
  {
    id: "source-code",
    name: "Source Code Pro",
    desc: "三端内置 · 圆润舒展，长行与 JSON 舒适",
    family: `"Source Code Pro Variable", "Source Code Pro", ${CJK_FALLBACK}`,
    bundled: true,
  },
  {
    id: "roboto-mono",
    name: "Roboto Mono",
    desc: "三端内置 · 几何稳重，久看柔和护眼",
    family: `"Roboto Mono Variable", "Roboto Mono", ${CJK_FALLBACK}`,
    bundled: true,
  },
  {
    id: "inconsolata",
    name: "Inconsolata",
    desc: "三端内置 · 修长人文，超长日志更省宽",
    family: `"Inconsolata Variable", Inconsolata, ${CJK_FALLBACK}`,
    bundled: true,
  },
  {
    id: "system",
    name: "系统原生等宽",
    desc: "跟随操作系统自带等宽字体",
    family: `ui-monospace, "SF Mono", "Cascadia Mono", Consolas, Menlo, "Ubuntu Mono", "DejaVu Sans Mono", ${CJK_FALLBACK}`,
  },
];

const LEGACY_MONO_FONT_ALIASES: Record<string, string> = {
  jetbrains: "default",
  cascadia: "system",
  menlo: "system",
  monaco: "system",
  "pt-mono": "system",
  courier: "system",
  meslo: "system",
  maple: "default",
};

export function normalizeMonoFontId(id: string): string {
  const trimmed = (id || "").trim();
  if (!trimmed) return "default";
  return LEGACY_MONO_FONT_ALIASES[trimmed] ?? trimmed;
}

export function getAvailableMonoFontPresets(): readonly MonoFontPreset[] {
  return MONO_FONT_PRESETS;
}

export function resolveMonoFontFamily(idOrCustom: string): string {
  const normalized = normalizeMonoFontId(idOrCustom);
  const preset = MONO_FONT_PRESETS.find((p) => p.id === normalized);
  if (preset) return preset.family;
  // Support custom installed OS font name (e.g. "Iosevka" or "Hack Nerd Font")
  return `"${normalized.replace(/"/g, "")}", ${MONO_FONT_PRESETS[0].family}`;
}

export function applyMonoFont(idOrCustom: string): string {
  const family = resolveMonoFontFamily(idOrCustom);
  if (typeof document !== "undefined") {
    document.documentElement.style.setProperty("--font-mono", family);
  }
  return family;
}

export interface WindowAppearancePrefs {
  uiTheme: string;
  termTheme: string;
  fontSize?: number;
}

export interface LogFontWeightPreset {
  value: 400 | 500 | 600;
  label: string;
}

export const LOG_FONT_WEIGHT_PRESETS: readonly LogFontWeightPreset[] = [
  { value: 400, label: "常规" },
  { value: 500, label: "适中" },
  { value: 600, label: "偏粗" },
];

export function applyLogFontSize(fontSize: number): void {
  if (typeof document !== "undefined" && Number.isFinite(fontSize) && fontSize > 0) {
    document.documentElement.style.setProperty("--log-fs", `${fontSize}px`);
  }
}

export function applyLogFontWeight(weight: number): void {
  if (typeof document !== "undefined" && Number.isFinite(weight) && weight >= 300 && weight <= 700) {
    document.documentElement.style.setProperty("--log-fw", String(Math.round(weight)));
  }
}

/**
 * Shared appearance sync helper for all desktop windows (main + MQTT):
 * applies UI/terminal theme tokens, log font size, and optional mono font family/weight.
 */
export function applyWindowAppearance(
  prefs: WindowAppearancePrefs,
  monoFont?: string,
  logFontWeight?: number,
): TermThemeDef {
  const term = applyThemes(prefs.uiTheme, prefs.termTheme);
  if (typeof prefs.fontSize === "number") {
    applyLogFontSize(prefs.fontSize);
  }
  if (typeof monoFont === "string") {
    applyMonoFont(monoFont);
  }
  if (typeof logFontWeight === "number") {
    applyLogFontWeight(logFontWeight);
  }
  return term;
}

/**
 * Keeps secondary windows' monospace font in sync when main window updates localStorage.
 */
export function subscribeMonoFontStorageSync(
  storageKey: string,
  readFont: () => string,
): () => void {
  if (typeof window === "undefined") return () => {};
  const onStorage = (e: StorageEvent) => {
    if (e.key === null || e.key === storageKey) {
      applyMonoFont(readFont());
    }
  };
  window.addEventListener("storage", onStorage);
  return () => window.removeEventListener("storage", onStorage);
}
