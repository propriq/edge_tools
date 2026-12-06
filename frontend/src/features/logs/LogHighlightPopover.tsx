import { useRef, useState } from "react";
import { Highlighter, Plus, Settings2, Trash2 } from "lucide-react";
import { Popover } from "../../core/Popover";
import type { HighlightTone } from "../../core/types";
import { useWorkbenchStore } from "../../store/useWorkbenchStore";

const QUICK_TONES: ReadonlyArray<{ id: HighlightTone; label: string }> = [
  { id: "err", label: "珊瑚红" },
  { id: "warn", label: "琥珀橙" },
  { id: "amber", label: "暖黄" },
  { id: "ok", label: "翠绿" },
  { id: "teal", label: "青绿" },
  { id: "cyan", label: "天青" },
  { id: "info", label: "钴蓝" },
  { id: "indigo", label: "靛青" },
  { id: "purple", label: "紫罗兰" },
  { id: "pink", label: "玫红" },
];

export function LogHighlightPopover() {
  const highlightRules = useWorkbenchStore((s) => s.highlightRules);
  const upsertHighlightRule = useWorkbenchStore((s) => s.upsertHighlightRule);
  const deleteHighlightRule = useWorkbenchStore((s) => s.deleteHighlightRule);
  const setSettingsOpen = useWorkbenchStore((s) => s.setSettingsOpen);
  const toast = useWorkbenchStore((s) => s.toast);

  const [open, setOpen] = useState(false);
  const [draftKeyword, setDraftKeyword] = useState("");
  const [draftTone, setDraftTone] = useState<HighlightTone>("info");
  const btnRef = useRef<HTMLButtonElement>(null);

  const enabledCount = highlightRules.filter((r) => r.enabled).length;

  const handleQuickAdd = async () => {
    const kw = draftKeyword.trim();
    if (!kw) return;
    await upsertHighlightRule(kw, draftTone, true, false);
    setDraftKeyword("");
    toast("已添加高亮关键字", kw, "ok");
  };

  return (
    <>
      <button
        ref={btnRef}
        type="button"
        className={`pt-tog ${open ? "is-on" : ""}`}
        title={`关键字高亮规则（已启用 ${enabledCount} 条）`}
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <Highlighter className="ic xs" />
        <span>高亮</span>
        {enabledCount > 0 && <em className="pt-tog-cnt">{enabledCount}</em>}
      </button>

      <Popover
        open={open}
        anchorRef={btnRef}
        onClose={() => setOpen(false)}
        width={296}
        align="right"
      >
        <div className="log-pop-sec">
          <div className="log-pop-sub">快速添加高亮关键字</div>
          <div className="log-hl-add">
            <input
              className="log-hl-in"
              value={draftKeyword}
              placeholder="输入关键字（支持 | 分隔或 * 通配）"
              onChange={(e) => setDraftKeyword(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  void handleQuickAdd();
                }
              }}
            />
            <button
              type="button"
              className="btn xs primary"
              disabled={!draftKeyword.trim()}
              onClick={() => void handleQuickAdd()}
              title="添加高亮规则"
            >
              <Plus className="ic xs" />
            </button>
          </div>
          <div className="tone-dots log-hl-tones" role="radiogroup" aria-label="选择高亮颜色">
            {QUICK_TONES.map((t) => (
              <button
                key={t.id}
                type="button"
                className={`tone-dot sm t-${t.id} ${draftTone === t.id ? "is-on" : ""}`}
                title={t.label}
                aria-checked={draftTone === t.id}
                role="radio"
                onClick={() => setDraftTone(t.id)}
              />
            ))}
          </div>
        </div>

        <div className="pop-sep" />

        <div className="log-hl-list">
          {highlightRules.length === 0 ? (
            <div className="pop-empty">暂无高亮规则</div>
          ) : (
            highlightRules.map((rule) => (
              <div
                key={rule.id}
                className={`log-hl-item ${rule.enabled ? "" : "is-off"}`}
              >
                <button
                  type="button"
                  className={`switch sm ${rule.enabled ? "is-on" : ""}`}
                  title={rule.enabled ? "点击暂停此规则" : "点击启用此规则"}
                  onClick={() =>
                    void upsertHighlightRule(
                      rule.keyword,
                      rule.tone,
                      !rule.enabled,
                      rule.isRegex,
                      rule.id,
                      { caseSensitive: rule.caseSensitive, wholeWord: rule.wholeWord },
                    )
                  }
                >
                  <i />
                </button>
                <span className="log-hl-kw" title={rule.keyword}>
                  <mark className={`hl hl-${rule.tone}`}>{rule.keyword}</mark>
                </span>
                <button
                  type="button"
                  className="log-hl-del"
                  title="删除此规则"
                  onClick={() => void deleteHighlightRule(rule.id)}
                >
                  <Trash2 className="ic xs" />
                </button>
              </div>
            ))
          )}
        </div>

        <div className="pop-sep" />

        <button
          type="button"
          className="pop-item"
          onClick={() => {
            setOpen(false);
            setSettingsOpen(true, "highlights");
          }}
        >
          <Settings2 className="ic xs" />
          <span>全部规则与正则设置…</span>
        </button>
      </Popover>
    </>
  );
}
