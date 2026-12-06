export interface DiffLine {
  kind: "same" | "add" | "del";
  oldLine: number | null;
  newLine: number | null;
  text: string;
}

/** Lightweight line-by-line LCS diff (bounded cleanly for config/script files). */
export function diffLines(before: string, after: string): DiffLine[] {
  const a = before.split("\n");
  const b = after.split("\n");
  const n = a.length;
  const m = b.length;

  // Guard against huge files causing O(N*M) memory blowup
  if (n * m > 400_000) {
    const fallback: DiffLine[] = [];
    const maxLen = Math.max(n, m);
    for (let i = 0; i < maxLen; i++) {
      if (i < n && i < m && a[i] === b[i]) {
        fallback.push({ kind: "same", oldLine: i + 1, newLine: i + 1, text: a[i] });
      } else {
        if (i < n) fallback.push({ kind: "del", oldLine: i + 1, newLine: null, text: a[i] });
        if (i < m) fallback.push({ kind: "add", oldLine: null, newLine: i + 1, text: b[i] });
      }
    }
    return fallback;
  }

  const dp: Int32Array[] = Array.from({ length: n + 1 }, () => new Int32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }

  const out: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      out.push({ kind: "same", oldLine: i + 1, newLine: j + 1, text: a[i] });
      i++;
      j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      out.push({ kind: "del", oldLine: i + 1, newLine: null, text: a[i] });
      i++;
    } else {
      out.push({ kind: "add", oldLine: null, newLine: j + 1, text: b[j] });
      j++;
    }
  }
  while (i < n) {
    out.push({ kind: "del", oldLine: i + 1, newLine: null, text: a[i] });
    i++;
  }
  while (j < m) {
    out.push({ kind: "add", oldLine: null, newLine: j + 1, text: b[j] });
    j++;
  }
  return out;
}

export function validateSyntax(path: string, content: string): { ok: boolean; message: string } {
  const lower = path.toLowerCase();
  if (lower.endsWith(".json")) {
    try {
      JSON.parse(content);
      return { ok: true, message: "JSON 语法校验通过" };
    } catch (e) {
      return { ok: false, message: `JSON 语法错误: ${(e as Error).message}` };
    }
  }
  if (lower.endsWith(".yaml") || lower.endsWith(".yml")) {
    const lines = content.split("\n");
    for (let idx = 0; idx < lines.length; idx++) {
      if (/^\t/.test(lines[idx])) {
        return { ok: false, message: `YAML 第 ${idx + 1} 行包含 Tab 缩进，请改为空格` };
      }
    }
    return { ok: true, message: "YAML 基础缩进检查通过" };
  }
  return { ok: true, message: `${content.split("\n").length} 行 · UTF-8` };
}
