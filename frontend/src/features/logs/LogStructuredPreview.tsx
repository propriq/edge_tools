import { memo, useMemo, useState } from "react";
import { Copy, ExternalLink, WrapText } from "lucide-react";
import { type ExtractedJson, tokenizePrettyJson } from "../../core/logJson";
import {
  type ExtractedXmlBlock,
  formatXml,
  inspectStructuredValue,
  tokenizePrettyXml,
} from "../../core/logXml";

interface StructuredQuotedValueProps {
  tokenText: string;
  baseClass: string;
  isJsonString?: boolean;
  onCopy: (text: string, label: string) => void;
  onOpenUrl: (url: string) => void;
}

/**
 * Renders an XML attribute value or JSON string token inside structured preview cards.
 * - Normal short strings render as zero-overhead plain spans.
 * - Long URLs / paths / opaque strings collapse cleanly with smart middle ellipsis (click to toggle full).
 * - HTTP(S) URLs expose compact inline Copy + Open External Browser actions.
 */
const StructuredQuotedValue = memo(function StructuredQuotedValue({
  tokenText,
  baseClass,
  isJsonString = false,
  onCopy,
  onOpenUrl,
}: StructuredQuotedValueProps) {
  const [expanded, setExpanded] = useState(false);

  const info = useMemo(() => {
    if (tokenText.length < 12) return null;
    const quote = tokenText[0];
    if ((quote !== '"' && quote !== "'") || tokenText[tokenText.length - 1] !== quote) {
      return null;
    }
    let unquoted: string;
    if (isJsonString) {
      try {
        const parsed: unknown = JSON.parse(tokenText);
        if (typeof parsed !== "string") return null;
        unquoted = parsed;
      } catch {
        unquoted = tokenText.slice(1, -1);
      }
    } else {
      unquoted = tokenText.slice(1, -1);
    }
    const inspected = inspectStructuredValue(unquoted);
    if (!inspected) return null;
    return { quote, inspected };
  }, [tokenText, isJsonString]);

  if (!info) {
    return <span className={baseClass}>{tokenText}</span>;
  }

  const { quote, inspected } = info;
  const shown = inspected.shouldFold && !expanded ? inspected.compact : inspected.rawValue;
  const isHttp = inspected.canOpenExternal;

  return (
    <span className={`sv-val-wrap ${expanded ? "is-expanded" : ""}`}>
      {inspected.shouldFold ? (
        <button
          type="button"
          className={`sv-val-btn ${baseClass} ${isHttp ? "is-url" : ""}`}
          title={
            expanded
              ? "点击折叠长内容"
              : `${inspected.rawValue}\n\n点击展开完整内容 (${inspected.rawValue.length} 字符)`
          }
          onClick={() => setExpanded((v) => !v)}
        >
          {quote}
          {shown}
          {quote}
        </button>
      ) : (
        <span
          className={`${baseClass} ${isHttp ? "sv-url-text" : ""}`}
          title={inspected.rawValue}
        >
          {quote}
          {shown}
          {quote}
        </span>
      )}

      <span className="sv-val-ops">
        {inspected.shouldFold && (
          <button
            type="button"
            className="sv-op-btn"
            title={expanded ? "折叠为首尾省略" : "展开完整内容"}
            onClick={() => setExpanded((v) => !v)}
          >
            {expanded ? "收起" : `${inspected.rawValue.length}字`}
          </button>
        )}
        <button
          type="button"
          className="sv-op-btn is-icon"
          title={isHttp ? "复制链接" : "复制完整值"}
          onClick={() => onCopy(inspected.rawValue, isHttp ? "链接地址" : "完整属性值")}
        >
          <Copy className="ic xs" />
        </button>
        {isHttp && (
          <button
            type="button"
            className="sv-op-btn is-icon is-open"
            title="在系统浏览器打开链接"
            onClick={() => onOpenUrl(inspected.rawValue)}
          >
            <ExternalLink className="ic xs" />
          </button>
        )}
      </span>
    </span>
  );
});

export const PrettyJsonBlock = memo(function PrettyJsonBlock({
  fragments,
  onCopy,
  onOpenUrl,
}: {
  fragments: ExtractedJson[];
  onCopy: (text: string, label?: string) => void;
  onOpenUrl: (url: string) => void;
}) {
  const tokenized = useMemo(
    () => fragments.map((frag) => ({ frag, tokens: tokenizePrettyJson(frag.formatted) })),
    [fragments],
  );

  return (
    <div className="ll-json-wrap" onClick={(e) => e.stopPropagation()}>
      {tokenized.map(({ frag, tokens }, idx) => (
        <div key={idx} className="ll-json-card">
          <div className="ll-json-head">
            <span className="ll-json-tag">{frag.summary}</span>
            <div className="ll-json-actions">
              <button
                type="button"
                className="ll-json-copy"
                onClick={() => onCopy(frag.formatted, "格式化 JSON")}
              >
                <Copy className="ic xs" /> 复制格式化 JSON
              </button>
            </div>
          </div>
          <pre className="ll-json-pre">
            {tokens.map((tk, ti) =>
              tk.kind === "str" ? (
                <StructuredQuotedValue
                  key={ti}
                  tokenText={tk.text}
                  baseClass="jt-str"
                  isJsonString
                  onCopy={(txt, label) => onCopy(txt, label)}
                  onOpenUrl={onOpenUrl}
                />
              ) : (
                <span key={ti} className={`jt-${tk.kind}`}>
                  {tk.text}
                </span>
              ),
            )}
          </pre>
        </div>
      ))}
    </div>
  );
});

export const PrettyXmlBlock = memo(function PrettyXmlBlock({
  block,
  onCopy,
  onOpenUrl,
}: {
  block: ExtractedXmlBlock;
  onCopy: (text: string, label?: string) => void;
  onOpenUrl: (url: string) => void;
}) {
  const [wrapAttrs, setWrapAttrs] = useState(true);

  const formatted = useMemo(
    () => formatXml(block.raw, { wrapAttributes: wrapAttrs }),
    [block.raw, wrapAttrs],
  );

  const tokens = useMemo(() => tokenizePrettyXml(formatted), [formatted]);

  return (
    <div className="ll-json-wrap ll-xml-wrap" onClick={(e) => e.stopPropagation()}>
      <div className="ll-json-card ll-xml-card">
        <div className="ll-json-head">
          <span className="ll-json-tag">
            {block.summary}
            {block.truncated && <span className="ll-xml-note">（已截断前 600 行）</span>}
          </span>
          <div className="ll-json-actions">
            <button
              type="button"
              className={`ll-json-copy ${wrapAttrs ? "is-active" : ""}`}
              title={wrapAttrs ? "当前：多属性自动换行对齐（点击切为紧凑单行）" : "当前：紧凑单行标签（点击切为属性换行）"}
              onClick={() => setWrapAttrs((v) => !v)}
            >
              <WrapText className="ic xs" /> {wrapAttrs ? "属性换行" : "紧凑标签"}
            </button>
            <button
              type="button"
              className="ll-json-copy"
              onClick={() => onCopy(formatted, "格式化 XML")}
            >
              <Copy className="ic xs" /> 复制格式化 XML
            </button>
          </div>
        </div>
        <pre className="ll-json-pre ll-xml-pre">
          {tokens.map((tk, ti) =>
            tk.kind === "val" ? (
              <StructuredQuotedValue
                key={ti}
                tokenText={tk.text}
                baseClass="xt-val"
                onCopy={(txt, label) => onCopy(txt, label)}
                onOpenUrl={onOpenUrl}
              />
            ) : (
              <span key={ti} className={`xt-${tk.kind}`}>
                {tk.text}
              </span>
            ),
          )}
        </pre>
      </div>
    </div>
  );
});
