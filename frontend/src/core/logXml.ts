/**
 * Lightweight, fault-tolerant XML detection, pretty-formatting, syntax tokenization,
 * and long URL / long string folding helpers for the virtualized log viewer.
 *
 * Design constraints:
 * - Zero heavy DOMParser dependency (handles non-standard headers like `<?1.0?>` from
 *   BehaviorTree.CPP / tinyxml2 and incomplete / truncated streaming XML gracefully).
 * - Fast-path O(1) rejection for plain log lines without `<` or `://`.
 * - Preserves exact monospace line metrics for inline rendering (no layout-shifting markup).
 */

const LEADING_TS_RE =
  /^(\[?\d{4}[-/]\d{2}[-/]\d{2}[ T]\d{2}:\d{2}:\d{2}(?:[.,]\d{1,6})?\]?|\[\d{2}:\d{2}:\d{2}(?:[.,]\d{1,6})?\]|\d{2}:\d{2}:\d{2}(?:[.,]\d{1,6})?)\s*/;

const XML_TAG_NAME_RE = /^[A-Za-z_][A-Za-z0-9_.-]*(?::[A-Za-z_][A-Za-z0-9_.-]*)?$/;

const MAX_XML_BLOCK_LINES = 600;
const MAX_XML_BLOCK_CHARS = 128 * 1024;
const INLINE_XML_CACHE_LIMIT = 4096;

export type XmlTokenKind =
  | "punct"
  | "tag"
  | "attr"
  | "val"
  | "pi"
  | "comment"
  | "cdata"
  | "text";

export interface XmlToken {
  kind: XmlTokenKind;
  text: string;
}

export interface XmlInlineSpan {
  start: number;
  end: number;
  kind: XmlTokenKind;
}

export interface XmlRowBadge {
  /** Compact button label, e.g. `"XML"` or `"XML · 18行"` */
  label: string;
  /** Whether this spans multiple consecutive lines */
  multiLine: boolean;
  /** Number of lines included in the detected XML block */
  lineCount: number;
}

export interface ExtractedXmlBlock {
  raw: string;
  rootTag: string | null;
  lineCount: number;
  multiLine: boolean;
  closed: boolean;
  truncated: boolean;
  summary: string;
}

export interface FormatXmlOptions {
  /** Break tags with >=3 attributes or long lines onto aligned multi-line attributes */
  wrapAttributes?: boolean;
  /** Spaces per indentation level (default: 2) */
  indentSize?: number;
  /** Threshold width above which multi-attribute tags wrap onto multiple lines */
  maxSingleLineTagWidth?: number;
}

export interface LogLineAccessor {
  length: number;
  getLine: (index: number) => string;
}

const inlineXmlSyntaxCache = new Map<string, boolean>();

function rememberInlineXmlSyntax(line: string, value: boolean): boolean {
  if (inlineXmlSyntaxCache.size >= INLINE_XML_CACHE_LIMIT) {
    const toDrop = INLINE_XML_CACHE_LIMIT >>> 2;
    let dropped = 0;
    for (const k of inlineXmlSyntaxCache.keys()) {
      inlineXmlSyntaxCache.delete(k);
      dropped += 1;
      if (dropped >= toDrop) break;
    }
  }
  inlineXmlSyntaxCache.set(line, value);
  return value;
}

function isTagNameStart(ch: string | undefined): boolean {
  if (!ch) return false;
  const c = ch.charCodeAt(0);
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95;
}

function isTagNameChar(ch: string | undefined): boolean {
  if (!ch) return false;
  const c = ch.charCodeAt(0);
  return (
    (c >= 65 && c <= 90) ||
    (c >= 97 && c <= 122) ||
    (c >= 48 && c <= 57) ||
    c === 95 ||
    c === 45 ||
    c === 46 ||
    c === 58
  );
}

/**
 * Find closing `>` of a tag starting at `start`, respecting single and double quotes.
 * Returns -1 if unclosed on this string.
 */
function findTagClose(text: string, start: number): number {
  let quote: string | null = null;
  for (let i = start + 1; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === ">") {
      return i;
    }
  }
  return -1;
}

/**
 * Parse a valid XML tag name starting at `offset`, rejecting C++ `::` namespaces.
 */
function readTagName(text: string, offset: number): { name: string; end: number } | null {
  if (!isTagNameStart(text[offset])) return null;
  let i = offset + 1;
  while (i < text.length && isTagNameChar(text[i])) {
    i += 1;
  }
  const name = text.slice(offset, i);
  if (!XML_TAG_NAME_RE.test(name)) return null;
  return { name, end: i };
}

function isProcessingInstructionLine(trimmed: string): boolean {
  return trimmed.startsWith("<?") && trimmed.endsWith("?>") && trimmed.length >= 5;
}

function isCommentStartLine(trimmed: string): boolean {
  return trimmed.startsWith("<!--");
}

function isClosingTagLine(trimmed: string): boolean {
  if (!trimmed.startsWith("</")) return false;
  const parsed = readTagName(trimmed, 2);
  if (!parsed) return false;
  const rest = trimmed.slice(parsed.end).trim();
  return rest === ">";
}

interface ParsedTagHead {
  name: string;
  isClosing: boolean;
  isSelfClosing: boolean;
  attrCount: number;
  endIndex: number;
}

function parseTagAt(text: string, start: number): ParsedTagHead | null {
  if (text[start] !== "<") return null;
  const next = text[start + 1];
  if (!next || next === "?" || next === "!") return null;

  const isClosing = next === "/";
  const nameStart = isClosing ? start + 2 : start + 1;
  const parsedName = readTagName(text, nameStart);
  if (!parsedName) return null;

  // Next char after name must be whitespace, `/`, or `>`
  const afterName = text[parsedName.end];
  if (
    afterName !== undefined &&
    afterName !== ">" &&
    afterName !== "/" &&
    !/\s/.test(afterName)
  ) {
    return null;
  }

  const closeIdx = findTagClose(text, start);
  if (closeIdx === -1) return null;

  const inner = text.slice(parsedName.end, closeIdx);
  if (isClosing) {
    if (inner.trim().length > 0) return null;
    return {
      name: parsedName.name,
      isClosing: true,
      isSelfClosing: false,
      attrCount: 0,
      endIndex: closeIdx,
    };
  }

  const trimmedInner = inner.trimEnd();
  const isSelfClosing = trimmedInner.endsWith("/");
  const attrSlice = isSelfClosing ? trimmedInner.slice(0, -1) : trimmedInner;

  // Validate attributes quickly: if there's non-whitespace content, it must look like attr="val" or attr='val'
  let attrCount = 0;
  let i = 0;
  while (i < attrSlice.length) {
    while (i < attrSlice.length && /\s/.test(attrSlice[i])) i += 1;
    if (i >= attrSlice.length) break;
    const attrName = readTagName(attrSlice, i);
    if (!attrName) return null;
    i = attrName.end;
    while (i < attrSlice.length && /\s/.test(attrSlice[i])) i += 1;
    if (attrSlice[i] !== "=") return null;
    i += 1;
    while (i < attrSlice.length && /\s/.test(attrSlice[i])) i += 1;
    const q = attrSlice[i];
    if (q !== '"' && q !== "'") return null;
    const qEnd = attrSlice.indexOf(q, i + 1);
    if (qEnd === -1) return null;
    attrCount += 1;
    i = qEnd + 1;
  }

  return {
    name: parsedName.name,
    isClosing: false,
    isSelfClosing,
    attrCount,
    endIndex: closeIdx,
  };
}

/**
 * Checks whether a trimmed line (with no leading log timestamp) is a standalone XML line:
 * PI (`<?1.0?>`), comment (`<!--...-->`), closing tag (`</root>`), or opening/self-closing tag.
 */
export function isStandaloneXmlLine(rawLine: string): boolean {
  if (!rawLine.includes("<")) return false;
  if (LEADING_TS_RE.test(rawLine)) return false;
  const trimmed = rawLine.trim();
  if (!trimmed.startsWith("<")) return false;
  if (isProcessingInstructionLine(trimmed)) return true;
  if (isCommentStartLine(trimmed)) return true;
  if (isClosingTagLine(trimmed)) return true;
  const tag = parseTagAt(trimmed, 0);
  return tag !== null;
}

/**
 * Detect embedded single-line XML fragment inside a log line (e.g. `INFO| xml=<root a="1"><b/></root>`).
 * Returns the substring slice `[start, end)` or `null` if no meaningful embedded XML exists.
 */
export function findEmbeddedXmlSpan(line: string): { start: number; end: number; rootTag: string } | null {
  if (!line.includes("<") || !line.includes(">")) return null;

  let i = 0;
  const n = line.length;
  while (i < n) {
    const lt = line.indexOf("<", i);
    if (lt === -1) break;

    // Optional leading processing instruction `<?...?>` immediately followed by `<Tag`
    let blockStart = lt;
    let scanPos = lt;
    if (line.startsWith("<?", lt)) {
      const piEnd = line.indexOf("?>", lt + 2);
      if (piEnd !== -1) {
        let afterPi = piEnd + 2;
        while (afterPi < n && /\s/.test(line[afterPi])) afterPi += 1;
        if (line[afterPi] === "<") {
          scanPos = afterPi;
        }
      }
    }

    const firstTag = parseTagAt(line, scanPos);
    if (!firstTag || firstTag.isClosing) {
      i = lt + 1;
      continue;
    }

    // Single self-closing tag: meaningful if it has >= 2 attributes (or >= 1 long attribute)
    if (firstTag.isSelfClosing) {
      const spanLen = firstTag.endIndex + 1 - blockStart;
      if (firstTag.attrCount >= 2 || (firstTag.attrCount >= 1 && spanLen >= 48)) {
        return { start: blockStart, end: firstTag.endIndex + 1, rootTag: firstTag.name };
      }
      i = firstTag.endIndex + 1;
      continue;
    }

    // Opening tag: scan forward on this line to match the closing root tag
    const stack: string[] = [firstTag.name];
    let pos = firstTag.endIndex + 1;
    let hasInnerElement = false;

    while (pos < n && stack.length > 0) {
      const nextLt = line.indexOf("<", pos);
      if (nextLt === -1) break;

      if (line.startsWith("<!--", nextLt)) {
        const cEnd = line.indexOf("-->", nextLt + 4);
        if (cEnd === -1) break;
        pos = cEnd + 3;
        continue;
      }
      if (line.startsWith("<![CDATA[", nextLt)) {
        const cdEnd = line.indexOf("]]>", nextLt + 9);
        if (cdEnd === -1) break;
        pos = cdEnd + 3;
        continue;
      }

      const t = parseTagAt(line, nextLt);
      if (!t) {
        pos = nextLt + 1;
        continue;
      }
      if (t.isClosing) {
        // Pop matching tag tolerantly
        const matchIdx = stack.lastIndexOf(t.name);
        if (matchIdx !== -1) {
          stack.length = matchIdx;
        }
      } else if (!t.isSelfClosing) {
        hasInnerElement = true;
        stack.push(t.name);
      } else {
        hasInnerElement = true;
      }
      pos = t.endIndex + 1;
    }

    if (stack.length === 0) {
      const spanLen = pos - blockStart;
      if (hasInnerElement || firstTag.attrCount >= 1 || spanLen >= 24) {
        return { start: blockStart, end: pos, rootTag: firstTag.name };
      }
    }

    i = firstTag.endIndex + 1;
  }

  return null;
}

/**
 * Fast cached check: does this log body merit inline lightweight XML syntax coloring?
 */
export function hasInlineXmlSyntax(body: string): boolean {
  if (!body.includes("<") || !body.includes(">")) return false;
  const cached = inlineXmlSyntaxCache.get(body);
  if (cached !== undefined) return cached;

  const trimmed = body.trim();
  if (trimmed.startsWith("<")) {
    if (
      isProcessingInstructionLine(trimmed) ||
      isCommentStartLine(trimmed) ||
      isClosingTagLine(trimmed)
    ) {
      return rememberInlineXmlSyntax(body, true);
    }
    if (parseTagAt(trimmed, 0) !== null) {
      return rememberInlineXmlSyntax(body, true);
    }
  }

  // Also color embedded single-line XML in timestamped lines
  const embedded = findEmbeddedXmlSpan(body);
  return rememberInlineXmlSyntax(body, embedded !== null);
}

/**
 * Tokenize XML syntax spans inside a single log body with exact `[start, end)` offsets,
 * so they can be cleanly merged with search highlights and highlight rules.
 */
export function tokenizeXmlInlineSpans(body: string): XmlInlineSpan[] {
  const spans: XmlInlineSpan[] = [];
  const n = body.length;
  let pos = 0;

  // If this is a non-standalone line, only syntax-color inside its embedded XML span
  const trimmed = body.trim();
  let rangeStart = 0;
  let rangeEnd = n;
  if (!trimmed.startsWith("<")) {
    const emb = findEmbeddedXmlSpan(body);
    if (!emb) return spans;
    rangeStart = emb.start;
    rangeEnd = emb.end;
  }

  pos = rangeStart;
  while (pos < rangeEnd) {
    const lt = body.indexOf("<", pos);
    if (lt === -1 || lt >= rangeEnd) break;

    if (body.startsWith("<?", lt)) {
      const piEnd = body.indexOf("?>", lt + 2);
      const end = piEnd !== -1 && piEnd + 2 <= rangeEnd ? piEnd + 2 : rangeEnd;
      spans.push({ start: lt, end, kind: "pi" });
      pos = end;
      continue;
    }

    if (body.startsWith("<!--", lt)) {
      const cEnd = body.indexOf("-->", lt + 4);
      const end = cEnd !== -1 && cEnd + 3 <= rangeEnd ? cEnd + 3 : rangeEnd;
      spans.push({ start: lt, end, kind: "comment" });
      pos = end;
      continue;
    }

    if (body.startsWith("<![CDATA[", lt)) {
      const cdEnd = body.indexOf("]]>", lt + 9);
      const end = cdEnd !== -1 && cdEnd + 3 <= rangeEnd ? cdEnd + 3 : rangeEnd;
      spans.push({ start: lt, end, kind: "cdata" });
      pos = end;
      continue;
    }

    const tag = parseTagAt(body, lt);
    if (!tag || tag.endIndex >= rangeEnd) {
      pos = lt + 1;
      continue;
    }

    if (tag.isClosing) {
      spans.push({ start: lt, end: lt + 2, kind: "punct" }); // </
      spans.push({ start: lt + 2, end: lt + 2 + tag.name.length, kind: "tag" });
      spans.push({ start: tag.endIndex, end: tag.endIndex + 1, kind: "punct" }); // >
      pos = tag.endIndex + 1;
      continue;
    }

    // Opening or self-closing tag
    spans.push({ start: lt, end: lt + 1, kind: "punct" }); // <
    const nameEnd = lt + 1 + tag.name.length;
    spans.push({ start: lt + 1, end: nameEnd, kind: "tag" });

    // Tokenize attributes inside `[nameEnd, tag.endIndex)`
    const closeTokenStart = tag.isSelfClosing ? tag.endIndex - 1 : tag.endIndex;
    let cur = nameEnd;
    while (cur < closeTokenStart) {
      while (cur < closeTokenStart && /\s/.test(body[cur])) cur += 1;
      if (cur >= closeTokenStart) break;
      const aName = readTagName(body, cur);
      if (!aName) break;
      spans.push({ start: cur, end: aName.end, kind: "attr" });
      cur = aName.end;

      while (cur < closeTokenStart && /\s/.test(body[cur])) cur += 1;
      if (body[cur] === "=") {
        spans.push({ start: cur, end: cur + 1, kind: "punct" });
        cur += 1;
      }
      while (cur < closeTokenStart && /\s/.test(body[cur])) cur += 1;
      const q = body[cur];
      if (q === '"' || q === "'") {
        const qEnd = body.indexOf(q, cur + 1);
        if (qEnd !== -1 && qEnd < closeTokenStart) {
          spans.push({ start: cur, end: qEnd + 1, kind: "val" });
          cur = qEnd + 1;
        } else {
          break;
        }
      }
    }

    spans.push({ start: closeTokenStart, end: tag.endIndex + 1, kind: "punct" }); // > or />
    pos = tag.endIndex + 1;
  }

  return spans;
}

/**
 * Scan tags on a single XML line and update the open-tag stack.
 * Returns whether at least one opening root tag was encountered.
 */
function updateTagStackFromLine(
  line: string,
  stack: string[],
  state: { rootTag: string | null; sawRoot: boolean },
): void {
  let pos = 0;
  const n = line.length;
  while (pos < n) {
    const lt = line.indexOf("<", pos);
    if (lt === -1) break;
    if (line.startsWith("<?", lt)) {
      const piEnd = line.indexOf("?>", lt + 2);
      pos = piEnd === -1 ? n : piEnd + 2;
      continue;
    }
    if (line.startsWith("<!--", lt)) {
      const cEnd = line.indexOf("-->", lt + 4);
      pos = cEnd === -1 ? n : cEnd + 3;
      continue;
    }
    if (line.startsWith("<![CDATA[", lt)) {
      const cdEnd = line.indexOf("]]>", lt + 9);
      pos = cdEnd === -1 ? n : cdEnd + 3;
      continue;
    }
    const tag = parseTagAt(line, lt);
    if (!tag) {
      pos = lt + 1;
      continue;
    }
    if (tag.isClosing) {
      const idx = stack.lastIndexOf(tag.name);
      if (idx !== -1) stack.length = idx;
    } else if (tag.isSelfClosing) {
      if (!state.sawRoot) {
        state.sawRoot = true;
        state.rootTag = tag.name;
      }
    } else {
      if (!state.sawRoot) {
        state.sawRoot = true;
        state.rootTag = tag.name;
      }
      stack.push(tag.name);
    }
    pos = tag.endIndex + 1;
  }
}

function isPrevLinePartOfSameXmlBlock(accessor: LogLineAccessor, index: number): boolean {
  // Walk back skipping at most 1 blank line to see if previous line is already XML
  for (let back = 1; back <= 2 && index - back >= 0; back++) {
    const prev = accessor.getLine(index - back);
    const trimmed = prev.trim();
    if (trimmed.length === 0) continue;
    if (!isStandaloneXmlLine(prev)) return false;

    // If previous line is a processing instruction (`<?1.0?>`), current line belongs to its block
    if (isProcessingInstructionLine(trimmed)) return true;

    // If previous line is a closing root tag at indent 0 (e.g. `</root>`), a new root may follow
    if (isClosingTagLine(trimmed) && prev.length - prev.trimStart().length === 0) {
      return false;
    }
    return true;
  }
  return false;
}

/**
 * Lightweight per-visible-row probe to decide whether to show an inline `</> XML` button.
 * Only triggers on the START line of a multi-line XML block OR a standalone single-line XML fragment.
 */
export function detectXmlBadgeAtRow(
  accessor: LogLineAccessor,
  index: number,
): XmlRowBadge | null {
  const line = accessor.getLine(index);
  if (!line || !line.includes("<") || !line.includes(">")) return null;

  // Case 1: Standalone XML line (could be multi-line block start or filtered single-line tag)
  if (isStandaloneXmlLine(line)) {
    const trimmed = line.trim();
    if (isClosingTagLine(trimmed) || isCommentStartLine(trimmed)) return null;

    // Suppress duplicate buttons on child lines inside a multi-line XML block
    if (isPrevLinePartOfSameXmlBlock(accessor, index)) return null;

    // If it's a processing instruction (`<?1.0?>`), verify an XML tag follows on the next non-empty line
    if (isProcessingInstructionLine(trimmed)) {
      let hasFollowingTag = false;
      for (let j = index + 1; j < Math.min(accessor.length, index + 4); j++) {
        const next = accessor.getLine(j);
        if (!next.trim()) continue;
        hasFollowingTag = isStandaloneXmlLine(next);
        break;
      }
      if (!hasFollowingTag) return null;
    }

    const block = scanMultiLineXmlBlock(accessor, index);
    if (!block) return null;
    if (block.multiLine) {
      return {
        label: `XML · ${block.lineCount}行`,
        multiLine: true,
        lineCount: block.lineCount,
      };
    }

    // Single standalone tag line: show button if it has >= 2 attributes or nested tags
    const firstTag = parseTagAt(trimmed, 0);
    if (
      firstTag &&
      (firstTag.attrCount >= 2 ||
        trimmed.length >= 64 ||
        (!firstTag.isSelfClosing && trimmed.includes(`</${firstTag.name}>`)))
    ) {
      return {
        label: "XML",
        multiLine: false,
        lineCount: 1,
      };
    }
    return null;
  }

  // Case 2: Timestamped / prefixed log line with embedded single-line XML
  const embedded = findEmbeddedXmlSpan(line);
  if (!embedded) return null;
  return {
    label: "XML",
    multiLine: false,
    lineCount: 1,
  };
}

function scanMultiLineXmlBlock(
  accessor: LogLineAccessor,
  startIndex: number,
): ExtractedXmlBlock | null {
  const lines: string[] = [];
  const stack: string[] = [];
  const state: { rootTag: string | null; sawRoot: boolean } = {
    rootTag: null,
    sawRoot: false,
  };

  let totalChars = 0;
  let truncated = false;
  const limit = Math.min(accessor.length, startIndex + MAX_XML_BLOCK_LINES);

  for (let i = startIndex; i < limit; i++) {
    const line = accessor.getLine(i);
    if (i > startIndex) {
      // Stop immediately when a new timestamped log entry starts
      if (LEADING_TS_RE.test(line)) break;
      const trimmed = line.trim();
      if (trimmed.length > 0 && !trimmed.startsWith("<")) {
        // Allow plain text content inside an open element (not a new log entry like `INFO| ...`)
        if (stack.length === 0 || /\b(?:INFO|WARN|WARNING|ERROR|FATAL|DEBUG)\s*[|:\]]/.test(line)) {
          break;
        }
      }
      // Blank line after root closed or before root opened terminates cleanly
      if (trimmed.length === 0 && state.sawRoot && stack.length === 0) break;
    }

    if (totalChars + line.length > MAX_XML_BLOCK_CHARS) {
      truncated = true;
      break;
    }

    lines.push(line);
    totalChars += line.length + 1;
    updateTagStackFromLine(line, stack, state);

    if (state.sawRoot && stack.length === 0) {
      break;
    }
  }

  if (lines.length >= MAX_XML_BLOCK_LINES && stack.length > 0) {
    truncated = true;
  }

  // Trim trailing blank lines
  while (lines.length > 1 && lines[lines.length - 1].trim().length === 0) {
    lines.pop();
  }

  if (!state.sawRoot) return null;

  const closed = stack.length === 0 && !truncated;
  const lineCount = lines.length;
  const multiLine = lineCount > 1;
  const tagLabel = state.rootTag ? `<${state.rootTag}>` : "XML";
  const summary = multiLine
    ? `XML ${tagLabel} · ${lineCount} 行${closed ? "" : " · 未闭合"}`
    : `XML ${tagLabel}`;

  return {
    raw: lines.join("\n"),
    rootTag: state.rootTag,
    lineCount,
    multiLine,
    closed,
    truncated,
    summary,
  };
}

/**
 * Extract the full XML block (multi-line or embedded single-line) anchored at `index`.
 */
export function extractXmlBlockAtRow(
  accessor: LogLineAccessor,
  index: number,
): ExtractedXmlBlock | null {
  const line = accessor.getLine(index);
  if (!line || !line.includes("<")) return null;

  if (isStandaloneXmlLine(line)) {
    return scanMultiLineXmlBlock(accessor, index);
  }

  const emb = findEmbeddedXmlSpan(line);
  if (!emb) return null;
  const raw = line.slice(emb.start, emb.end);
  return {
    raw,
    rootTag: emb.rootTag,
    lineCount: 1,
    multiLine: false,
    closed: true,
    truncated: false,
    summary: `XML <${emb.rootTag}>`,
  };
}

interface ParsedXmlAttr {
  name: string;
  quote: '"' | "'";
  value: string;
}

type XmlNodePiece =
  | { kind: "pi"; raw: string }
  | { kind: "comment"; raw: string }
  | { kind: "cdata"; raw: string }
  | { kind: "text"; text: string }
  | { kind: "close"; name: string }
  | { kind: "open"; name: string; attrs: ParsedXmlAttr[]; selfClosing: boolean };

function parseAttributesFromSlice(attrSlice: string): ParsedXmlAttr[] {
  const attrs: ParsedXmlAttr[] = [];
  let i = 0;
  const n = attrSlice.length;
  while (i < n) {
    while (i < n && /\s/.test(attrSlice[i])) i += 1;
    if (i >= n) break;
    const nameMatch = readTagName(attrSlice, i);
    if (!nameMatch) break;
    i = nameMatch.end;
    while (i < n && /\s/.test(attrSlice[i])) i += 1;
    if (attrSlice[i] !== "=") break;
    i += 1;
    while (i < n && /\s/.test(attrSlice[i])) i += 1;
    const q = attrSlice[i];
    if (q !== '"' && q !== "'") break;
    const qEnd = attrSlice.indexOf(q, i + 1);
    if (qEnd === -1) break;
    attrs.push({
      name: nameMatch.name,
      quote: q,
      value: attrSlice.slice(i + 1, qEnd),
    });
    i = qEnd + 1;
  }
  return attrs;
}

function lexXmlPieces(raw: string): XmlNodePiece[] {
  const pieces: XmlNodePiece[] = [];
  let pos = 0;
  const n = raw.length;

  while (pos < n) {
    const lt = raw.indexOf("<", pos);
    if (lt === -1) {
      const tail = raw.slice(pos).trim();
      if (tail) pieces.push({ kind: "text", text: tail });
      break;
    }

    if (lt > pos) {
      const between = raw.slice(pos, lt).trim();
      if (between) pieces.push({ kind: "text", text: between });
    }

    if (raw.startsWith("<?", lt)) {
      const piEnd = raw.indexOf("?>", lt + 2);
      const end = piEnd === -1 ? n : piEnd + 2;
      pieces.push({ kind: "pi", raw: raw.slice(lt, end).trim() });
      pos = end;
      continue;
    }

    if (raw.startsWith("<!--", lt)) {
      const cEnd = raw.indexOf("-->", lt + 4);
      const end = cEnd === -1 ? n : cEnd + 3;
      pieces.push({ kind: "comment", raw: raw.slice(lt, end).trim() });
      pos = end;
      continue;
    }

    if (raw.startsWith("<![CDATA[", lt)) {
      const cdEnd = raw.indexOf("]]>", lt + 9);
      const end = cdEnd === -1 ? n : cdEnd + 3;
      pieces.push({ kind: "cdata", raw: raw.slice(lt, end) });
      pos = end;
      continue;
    }

    const tag = parseTagAt(raw, lt);
    if (!tag) {
      // Tolerant fallback: treat stray `<` as literal text until next `<`
      const nextLt = raw.indexOf("<", lt + 1);
      const end = nextLt === -1 ? n : nextLt;
      const txt = raw.slice(lt, end).trim();
      if (txt) pieces.push({ kind: "text", text: txt });
      pos = end;
      continue;
    }

    if (tag.isClosing) {
      pieces.push({ kind: "close", name: tag.name });
      pos = tag.endIndex + 1;
      continue;
    }

    const innerStart = lt + 1 + tag.name.length;
    const innerEnd = tag.isSelfClosing ? tag.endIndex - 1 : tag.endIndex;
    const attrs = parseAttributesFromSlice(raw.slice(innerStart, innerEnd));
    pieces.push({
      kind: "open",
      name: tag.name,
      attrs,
      selfClosing: tag.isSelfClosing,
    });
    pos = tag.endIndex + 1;
  }

  return pieces;
}

/**
 * Pretty-format XML with fault-tolerance for non-standard headers (`<?1.0?>`)
 * and unclosed streaming snippets, with optional smart multi-line attribute wrapping.
 */
export function formatXml(raw: string, options?: FormatXmlOptions): string {
  const wrapAttributes = options?.wrapAttributes ?? true;
  const indentSize = options?.indentSize ?? 2;
  const maxSingleLineTagWidth = options?.maxSingleLineTagWidth ?? 86;

  const pieces = lexXmlPieces(raw);
  const outLines: string[] = [];
  let depth = 0;

  const pad = (lvl: number) => " ".repeat(Math.max(0, lvl) * indentSize);

  const renderOpenTag = (
    name: string,
    attrs: ParsedXmlAttr[],
    selfClosing: boolean,
    lvl: number,
  ): string => {
    const indent = pad(lvl);
    const closeSuffix = selfClosing ? "/>" : ">";
    if (attrs.length === 0) {
      return `${indent}<${name}${closeSuffix}`;
    }

    const inlineAttrs = attrs.map((a) => `${a.name}=${a.quote}${a.value}${a.quote}`).join(" ");
    const singleLine = `${indent}<${name} ${inlineAttrs}${closeSuffix}`;

    const shouldWrap =
      wrapAttributes && (attrs.length >= 3 || (attrs.length >= 2 && singleLine.length > maxSingleLineTagWidth));

    if (!shouldWrap) {
      return singleLine;
    }

    const attrIndent = pad(lvl + 1);
    const lines = [`${indent}<${name}`];
    for (const a of attrs) {
      lines.push(`${attrIndent}${a.name}=${a.quote}${a.value}${a.quote}`);
    }
    lines.push(`${indent}${closeSuffix}`);
    return lines.join("\n");
  };

  for (let i = 0; i < pieces.length; i++) {
    const piece = pieces[i];
    if (piece.kind === "pi" || piece.kind === "comment" || piece.kind === "cdata") {
      outLines.push(`${pad(depth)}${piece.raw}`);
      continue;
    }

    if (piece.kind === "text") {
      outLines.push(`${pad(depth)}${piece.text}`);
      continue;
    }

    if (piece.kind === "close") {
      depth = Math.max(0, depth - 1);
      outLines.push(`${pad(depth)}</${piece.name}>`);
      continue;
    }

    // piece.kind === "open"
    if (piece.selfClosing) {
      outLines.push(renderOpenTag(piece.name, piece.attrs, true, depth));
      continue;
    }

    // Compact inline `<Tag ...>short text</Tag>` when immediately followed by short text + matching close
    const next1 = pieces[i + 1];
    const next2 = pieces[i + 2];
    if (
      next1?.kind === "text" &&
      next2?.kind === "close" &&
      next2.name === piece.name &&
      !next1.text.includes("\n") &&
      next1.text.length <= 64 &&
      piece.attrs.length <= 2
    ) {
      const openPart = renderOpenTag(piece.name, piece.attrs, false, depth);
      if (!openPart.includes("\n") && openPart.length + next1.text.length + piece.name.length + 3 <= 110) {
        outLines.push(`${openPart}${next1.text}</${piece.name}>`);
        i += 2;
        continue;
      }
    }

    // Compact empty `<Tag></Tag>`
    if (next1?.kind === "close" && next1.name === piece.name && piece.attrs.length <= 2) {
      const openPart = renderOpenTag(piece.name, piece.attrs, false, depth);
      if (!openPart.includes("\n")) {
        outLines.push(`${openPart}</${piece.name}>`);
        i += 1;
        continue;
      }
    }

    outLines.push(renderOpenTag(piece.name, piece.attrs, false, depth));
    depth += 1;
  }

  return outLines.join("\n");
}

/**
 * Syntax tokenizer for pretty-printed XML preview cards.
 */
export function tokenizePrettyXml(formatted: string): XmlToken[] {
  const tokens: XmlToken[] = [];
  const n = formatted.length;
  let pos = 0;

  while (pos < n) {
    const lt = formatted.indexOf("<", pos);
    if (lt === -1) {
      tokens.push({ kind: "text", text: formatted.slice(pos) });
      break;
    }
    if (lt > pos) {
      tokens.push({ kind: "text", text: formatted.slice(pos, lt) });
    }

    if (formatted.startsWith("<?", lt)) {
      const piEnd = formatted.indexOf("?>", lt + 2);
      const end = piEnd === -1 ? n : piEnd + 2;
      tokens.push({ kind: "pi", text: formatted.slice(lt, end) });
      pos = end;
      continue;
    }

    if (formatted.startsWith("<!--", lt)) {
      const cEnd = formatted.indexOf("-->", lt + 4);
      const end = cEnd === -1 ? n : cEnd + 3;
      tokens.push({ kind: "comment", text: formatted.slice(lt, end) });
      pos = end;
      continue;
    }

    if (formatted.startsWith("<![CDATA[", lt)) {
      const cdEnd = formatted.indexOf("]]>", lt + 9);
      const end = cdEnd === -1 ? n : cdEnd + 3;
      tokens.push({ kind: "cdata", text: formatted.slice(lt, end) });
      pos = end;
      continue;
    }

    const tag = parseTagAt(formatted, lt);
    if (!tag) {
      tokens.push({ kind: "text", text: "<" });
      pos = lt + 1;
      continue;
    }

    if (tag.isClosing) {
      tokens.push({ kind: "punct", text: "</" });
      tokens.push({ kind: "tag", text: tag.name });
      tokens.push({ kind: "punct", text: ">" });
      pos = tag.endIndex + 1;
      continue;
    }

    tokens.push({ kind: "punct", text: "<" });
    tokens.push({ kind: "tag", text: tag.name });

    const closeStart = tag.isSelfClosing ? tag.endIndex - 1 : tag.endIndex;
    let cur = lt + 1 + tag.name.length;

    while (cur < closeStart) {
      const wsStart = cur;
      while (cur < closeStart && /\s/.test(formatted[cur])) cur += 1;
      if (cur > wsStart) {
        tokens.push({ kind: "text", text: formatted.slice(wsStart, cur) });
      }
      if (cur >= closeStart) break;

      const aName = readTagName(formatted, cur);
      if (!aName) {
        tokens.push({ kind: "text", text: formatted.slice(cur, closeStart) });
        cur = closeStart;
        break;
      }
      tokens.push({ kind: "attr", text: aName.name });
      cur = aName.end;

      const eqStart = cur;
      while (cur < closeStart && /\s/.test(formatted[cur])) cur += 1;
      if (formatted[cur] === "=") {
        cur += 1;
        tokens.push({ kind: "punct", text: formatted.slice(eqStart, cur) });
      }
      const preVal = cur;
      while (cur < closeStart && /\s/.test(formatted[cur])) cur += 1;
      if (cur > preVal) {
        tokens.push({ kind: "text", text: formatted.slice(preVal, cur) });
      }
      const q = formatted[cur];
      if (q === '"' || q === "'") {
        const qEnd = formatted.indexOf(q, cur + 1);
        if (qEnd !== -1 && qEnd < closeStart) {
          tokens.push({ kind: "val", text: formatted.slice(cur, qEnd + 1) });
          cur = qEnd + 1;
        }
      }
    }

    tokens.push({ kind: "punct", text: formatted.slice(closeStart, tag.endIndex + 1) });
    pos = tag.endIndex + 1;
  }

  return tokens;
}

// ---------------------------------------------------------------------------
// Long URL / Long Path / Long String Detection & Smart Middle Ellipsis
// ---------------------------------------------------------------------------

export interface UrlSpan {
  start: number;
  end: number;
  url: string;
}

const HTTP_URL_RE = /https?:\/\/[^\s"'<>`\\]+/g;

function trimTrailingUrlPunct(raw: string): string {
  let s = raw;
  while (s.length > 0) {
    const last = s[s.length - 1];
    if (last === "." || last === "," || last === ";" || last === ":" || last === "!" || last === "?") {
      s = s.slice(0, -1);
      continue;
    }
    if (last === ")" && countChar(s, "(") < countChar(s, ")")) {
      s = s.slice(0, -1);
      continue;
    }
    if (last === "]" && countChar(s, "[") < countChar(s, "]")) {
      s = s.slice(0, -1);
      continue;
    }
    if (last === "}" && countChar(s, "{") < countChar(s, "}")) {
      s = s.slice(0, -1);
      continue;
    }
    break;
  }
  return s;
}

function countChar(s: string, ch: string): number {
  let c = 0;
  for (let i = 0; i < s.length; i++) {
    if (s[i] === ch) c += 1;
  }
  return c;
}

/**
 * Find all `http://` or `https://` URLs inside a text string.
 * Fast-paths out immediately if `"://"` is absent.
 */
export function findHttpUrlSpans(text: string): UrlSpan[] {
  if (!text.includes("://")) return [];
  const spans: UrlSpan[] = [];
  HTTP_URL_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = HTTP_URL_RE.exec(text)) !== null) {
    const cleaned = trimTrailingUrlPunct(m[0]);
    if (cleaned.length >= 10) {
      spans.push({
        start: m.index,
        end: m.index + cleaned.length,
        url: cleaned,
      });
    }
  }
  return spans;
}

export function extractHttpUrlAtOffset(text: string, offset: number): string | null {
  const spans = findHttpUrlSpans(text);
  for (const sp of spans) {
    if (offset >= sp.start && offset <= sp.end) {
      return sp.url;
    }
  }
  return null;
}

export function extractFirstHttpUrl(text: string): string | null {
  const spans = findHttpUrlSpans(text);
  return spans.length > 0 ? spans[0].url : null;
}

export function normalizeSelectedHttpUrl(selected: string): string | null {
  const trimmed = trimTrailingUrlPunct(selected.trim());
  if (!/^https?:\/\/[^\s"'<>`\\]+$/.test(trimmed)) return null;
  return trimmed;
}

export interface LongValueInfo {
  kind: "http-url" | "scheme-url" | "path" | "long-string";
  rawValue: string;
  compact: string;
  shouldFold: boolean;
  canOpenExternal: boolean;
}

/**
 * Smart middle-ellipsis that preserves the recognizable prefix (scheme+host or root dir)
 * and the meaningful suffix (filename / query tail / ID suffix).
 */
export function smartMiddleEllipsis(value: string, maxLen = 64): string {
  if (value.length <= maxLen) return value;

  // For URLs, keep scheme + host + beginning of path, plus tail segment
  const schemeIdx = value.indexOf("://");
  if (schemeIdx !== -1 && schemeIdx <= 10) {
    const hostEnd = value.indexOf("/", schemeIdx + 3);
    const minHead = hostEnd !== -1 ? Math.min(hostEnd + 10, Math.floor(maxLen * 0.6)) : Math.floor(maxLen * 0.55);
    const headLen = Math.max(20, Math.min(minHead, maxLen - 18));
    const tailLen = Math.max(12, maxLen - headLen - 1);
    return `${value.slice(0, headLen)}…${value.slice(value.length - tailLen)}`;
  }

  // For file paths, keep leading segments and the full basename when possible
  if (value.startsWith("/") || /^[A-Za-z]:\\/.test(value)) {
    const sep = value.includes("\\") ? "\\" : "/";
    const lastSep = value.lastIndexOf(sep);
    if (lastSep > 0) {
      const tail = value.slice(lastSep);
      if (tail.length <= maxLen - 16) {
        const headLen = Math.max(12, maxLen - tail.length - 1);
        return `${value.slice(0, headLen)}…${tail}`;
      }
    }
  }

  const headLen = Math.ceil((maxLen - 1) * 0.58);
  const tailLen = maxLen - 1 - headLen;
  return `${value.slice(0, headLen)}…${value.slice(value.length - tailLen)}`;
}

/**
 * Inspect an unquoted attribute/string value (from XML or JSON preview cards)
 * to decide whether it should get URL actions and/or smart middle folding.
 */
export function inspectStructuredValue(rawValue: string): LongValueInfo | null {
  if (!rawValue) return null;

  if (/^https?:\/\/\S+$/.test(rawValue)) {
    const shouldFold = rawValue.length > 64;
    return {
      kind: "http-url",
      rawValue,
      compact: shouldFold ? smartMiddleEllipsis(rawValue, 64) : rawValue,
      shouldFold,
      canOpenExternal: true,
    };
  }

  if (/^(?:wss?|rtsp|mqtts?|ftp|file):\/\/\S+$/.test(rawValue)) {
    const shouldFold = rawValue.length > 64;
    return {
      kind: "scheme-url",
      rawValue,
      compact: shouldFold ? smartMiddleEllipsis(rawValue, 64) : rawValue,
      shouldFold,
      canOpenExternal: false,
    };
  }

  if (rawValue.length > 68 && (/^\/[\w./@+-]+$/.test(rawValue) || /^[A-Za-z]:\\/.test(rawValue))) {
    return {
      kind: "path",
      rawValue,
      compact: smartMiddleEllipsis(rawValue, 64),
      shouldFold: true,
      canOpenExternal: false,
    };
  }

  if (rawValue.length > 84) {
    return {
      kind: "long-string",
      rawValue,
      compact: smartMiddleEllipsis(rawValue, 68),
      shouldFold: true,
      canOpenExternal: false,
    };
  }

  return null;
}
