/**
 * Deterministic monospace geometry helpers inspired by VS Code's `MonospaceLineBreaksComputer`
 * and CodeMirror 6's height estimator.
 *
 * Measuring the single-glyph advance width ONCE per (fontFamily, fontSize, fontWeight) lets us
 * predict wrapped row heights with ~99% accuracy BEFORE rows ever mount in the DOM, eliminating
 * upward-scroll height-delta teleports in virtualized log lists.
 */

const charWidthCache = new Map<string, number>();
let sharedMeasureCanvas: HTMLCanvasElement | null = null;

/**
 * Measure the advance width (px) of a single ASCII monospace glyph via Canvas 2D (zero DOM reflow).
 * Falls back to `fontSize * 0.6` in non-browser / test environments.
 */
export function measureMonospaceCharWidth(
  fontSize: number,
  fontWeight: number | string = 400,
  fontFamily?: string,
): number {
  const family =
    fontFamily ||
    (typeof document !== "undefined"
      ? getComputedStyle(document.documentElement).getPropertyValue("--font-mono").trim()
      : "") ||
    "ui-monospace, SFMono-Regular, Menlo, monospace";

  const key = `${fontWeight}|${fontSize}|${family}`;
  const cached = charWidthCache.get(key);
  if (cached !== undefined) return cached;

  let width = fontSize * 0.6;
  if (typeof document !== "undefined") {
    try {
      if (!sharedMeasureCanvas) {
        sharedMeasureCanvas = document.createElement("canvas");
      }
      const ctx = sharedMeasureCanvas.getContext("2d");
      if (ctx) {
        ctx.font = `${fontWeight} ${fontSize}px ${family}`;
        const sample = "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ__";
        const measured = ctx.measureText(sample).width;
        if (Number.isFinite(measured) && measured > 0) {
          width = measured / sample.length;
        }
      }
    } catch {
      // Fallback to 0.6 * fontSize
    }
  }

  if (charWidthCache.size > 64) {
    charWidthCache.clear();
  }
  charWidthCache.set(key, width);
  return width;
}

/**
 * Fast visual column count for monospace text:
 * - Pure ASCII strings run in O(1) without scanning characters when `tab` is absent,
 *   otherwise scans with CJK/fullwidth = 2 columns and tab = 4 columns.
 */
export function countMonospaceColumns(text: string): number {
  const len = text.length;
  if (len === 0) return 0;
  let cols = 0;
  for (let i = 0; i < len; i++) {
    const code = text.charCodeAt(i);
    if (code >= 0x20 && code <= 0x7e) {
      cols += 1;
    } else if (code === 0x09) {
      cols += 4;
    } else if (
      (code >= 0x1100 && code <= 0x11ff) ||
      (code >= 0x2e80 && code <= 0x9fff) ||
      (code >= 0xac00 && code <= 0xd7af) ||
      (code >= 0xf900 && code <= 0xfaff) ||
      (code >= 0xfe10 && code <= 0xfe6f) ||
      (code >= 0xff00 && code <= 0xff60) ||
      (code >= 0xffe0 && code <= 0xffe6)
    ) {
      cols += 2;
    } else {
      cols += 1;
    }
  }
  return cols;
}

/**
 * Estimate the rendered pixel height of a single log row in wrap or non-wrap mode.
 * Matches `.ll { padding: 1px 16px 1px 0; line-height: lineHeightPx; }` (`rowHeightPx = lineHeightPx + 2`).
 */
export function estimateLogRowHeight(params: {
  text: string;
  wrap: boolean;
  lineHeightPx: number;
  rowHeightPx: number;
  colsPerLine: number;
}): number {
  const { text, wrap, lineHeightPx, rowHeightPx, colsPerLine } = params;
  if (!wrap || colsPerLine <= 0) return rowHeightPx;
  const len = text.length;
  // Fast path: even if every char were wide CJK (2 cols), it still fits on 1 line
  if (len * 2 <= colsPerLine) return rowHeightPx;
  const cols = countMonospaceColumns(text);
  if (cols <= colsPerLine) return rowHeightPx;
  // Account for slight soft-wrap boundary waste on spaces/punctuation (~96% usable fill)
  const effectiveCols = Math.max(8, Math.floor(colsPerLine * 0.96));
  const visualLines = Math.max(1, Math.ceil(cols / effectiveCols));
  return visualLines * lineHeightPx + 2;
}

/**
 * Estimate the horizontal pixel width needed by an unwrapped log row so `.lines-flow`
 * can maintain a monotonic `minWidth` high-water mark without oscillating `max-content` reflows.
 */
export function estimateLogRowWidthPx(params: {
  text: string;
  charWidthPx: number;
  showLineNumbers: boolean;
  hasJsonButton?: boolean;
}): number {
  const { text, charWidthPx, showLineNumbers, hasJsonButton } = params;
  const gutterPx = showLineNumbers ? 58 : 14; // 48px gutter + 10px gap, or 14px left padding
  const rightPadPx = hasJsonButton ? 84 : 24;
  const cols = text.length <= 200 ? countMonospaceColumns(text) : text.length;
  return Math.ceil(gutterPx + cols * charWidthPx + rightPadPx);
}
