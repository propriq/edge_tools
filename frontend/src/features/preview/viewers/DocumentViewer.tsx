import { useEffect, useMemo, useState } from "react";
import { Pencil } from "lucide-react";
import type { PreviewInspectResult } from "../../../core/types";

export interface DocumentViewerProps {
  inspect: PreviewInspectResult;
  streamUrl: string;
  onOpenEditor?: () => void;
  onLoaded?: () => void;
}

type MdBlock =
  | { kind: "h"; level: number; text: string }
  | { kind: "code"; lang: string; code: string }
  | { kind: "quote"; text: string }
  | { kind: "ul"; items: string[] }
  | { kind: "hr" }
  | { kind: "p"; text: string };

/** Lightweight zero-dependency, XSS-safe Markdown block parser (renders as React nodes). */
function parseMarkdownBlocks(src: string): MdBlock[] {
  const lines = src.replace(/\r\n/g, "\n").split("\n");
  const blocks: MdBlock[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) {
      i++;
      continue;
    }
    if (line.trimStart().startsWith("```")) {
      const lang = line.trim().slice(3).trim();
      const buf: string[] = [];
      i++;
      while (i < lines.length && !lines[i].trimStart().startsWith("```")) {
        buf.push(lines[i]);
        i++;
      }
      i++; // closing fence
      blocks.push({ kind: "code", lang, code: buf.join("\n") });
      continue;
    }
    const h = line.match(/^(#{1,6})\s+(.*)$/);
    if (h) {
      blocks.push({ kind: "h", level: h[1].length, text: h[2] });
      i++;
      continue;
    }
    if (/^\s*(?:---|\*\*\*|___)\s*$/.test(line)) {
      blocks.push({ kind: "hr" });
      i++;
      continue;
    }
    if (line.trimStart().startsWith("> ")) {
      const q: string[] = [];
      while (i < lines.length && lines[i].trimStart().startsWith("> ")) {
        q.push(lines[i].trimStart().slice(2));
        i++;
      }
      blocks.push({ kind: "quote", text: q.join("\n") });
      continue;
    }
    if (/^\s*[-*+]\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^\s*[-*+]\s+/, ""));
        i++;
      }
      blocks.push({ kind: "ul", items });
      continue;
    }
    const para: string[] = [];
    while (
      i < lines.length &&
      lines[i].trim() &&
      !lines[i].trimStart().startsWith("```") &&
      !/^#{1,6}\s+/.test(lines[i]) &&
      !/^\s*[-*+]\s+/.test(lines[i]) &&
      !lines[i].trimStart().startsWith("> ")
    ) {
      para.push(lines[i]);
      i++;
    }
    blocks.push({ kind: "p", text: para.join(" ") });
  }
  return blocks;
}

function renderInline(text: string): React.ReactNode[] {
  const parts = text.split(/(`[^`]+`|\*\*[^*]+\*\*)/g);
  return parts.map((seg, idx) => {
    if (seg.startsWith("`") && seg.endsWith("`") && seg.length > 2) {
      return (
        <code key={idx} className="ql-md-inline-code">
          {seg.slice(1, -1)}
        </code>
      );
    }
    if (seg.startsWith("**") && seg.endsWith("**") && seg.length > 4) {
      return <strong key={idx}>{seg.slice(2, -2)}</strong>;
    }
    return seg;
  });
}

export function DocumentViewer({
  inspect,
  streamUrl,
  onOpenEditor,
  onLoaded,
}: DocumentViewerProps) {
  const [text, setText] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (inspect.category !== "markdown") return;
    const ctrl = new AbortController();
    setText(null);
    setError(null);
    void fetch(streamUrl, { signal: ctrl.signal })
      .then((r) => {
        if (!r.ok) throw new Error(`读取失败 (${r.status})`);
        return r.text();
      })
      .then((t) => {
        if (ctrl.signal.aborted) return;
        setText(t);
        onLoaded?.();
      })
      .catch((err) => {
        if (ctrl.signal.aborted) return;
        setError(err instanceof Error ? err.message : String(err));
      });
    return () => ctrl.abort();
  }, [inspect.category, streamUrl, onLoaded]);

  const blocks = useMemo(() => (text !== null ? parseMarkdownBlocks(text) : []), [text]);

  if (inspect.category === "pdf") {
    return (
      <div className="ql-pdf-stage">
        <iframe
          src={streamUrl}
          title={inspect.name}
          className="ql-pdf-frame"
          onLoad={() => onLoaded?.()}
        />
      </div>
    );
  }

  return (
    <div className="ql-doc-shell">
      <div className="ql-md-scroll">
        {error && <div className="ql-center-state ql-err">加载文档失败：{error}</div>}
        {text === null && !error && <div className="ql-center-state muted">正在读取文档…</div>}
        {text !== null && (
          <article className="ql-md-body">
            {blocks.map((b, i) => {
              if (b.kind === "h") {
                const Tag = (`h${Math.min(4, b.level)}` as "h1" | "h2" | "h3" | "h4");
                return <Tag key={i}>{renderInline(b.text)}</Tag>;
              }
              if (b.kind === "code") {
                return (
                  <pre key={i} className="ql-md-pre">
                    <code>{b.code}</code>
                  </pre>
                );
              }
              if (b.kind === "quote") {
                return <blockquote key={i}>{renderInline(b.text)}</blockquote>;
              }
              if (b.kind === "ul") {
                return (
                  <ul key={i}>
                    {b.items.map((it, j) => (
                      <li key={j}>{renderInline(it)}</li>
                    ))}
                  </ul>
                );
              }
              if (b.kind === "hr") {
                return <hr key={i} />;
              }
              return <p key={i}>{renderInline(b.text)}</p>;
            })}
          </article>
        )}
      </div>

      {onOpenEditor && (
        <div className="ql-dock">
          <button
            type="button"
            className="ql-dock-btn is-primary"
            onClick={(e) => {
              e.currentTarget.blur();
              onOpenEditor();
            }}
          >
            <Pencil className="ic xs" />
            <span>在编辑器中修改</span>
          </button>
        </div>
      )}
    </div>
  );
}
