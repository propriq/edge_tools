import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { HelpCircle, X } from "lucide-react";
import { formatShortcutHint } from "../../core/terminalHelpers";
import { isLikelyDangerousCommand } from "../../core/terminalTemplates";
import type { DeviceGroup, DeviceRecord, SnippetExecMode, SnippetScopeType } from "../../core/types";

export interface SnippetEditorDraft {
  id: string | null;
  label: string;
  command: string;
  description?: string;
  category?: string;
  scopeType: SnippetScopeType;
  scopeId?: string | null;
  execMode: SnippetExecMode;
  cwd: string;
  skipDeviceInit: boolean;
  confirmBeforeRun: boolean;
}

interface TerminalCommandEditorProps {
  draft: SnippetEditorDraft;
  device: DeviceRecord | null;
  group: DeviceGroup | null;
  saving: boolean;
  onChange: (next: SnippetEditorDraft) => void;
  onSave: () => void;
  onCancel: () => void;
}

const EXEC_MODE_LABELS: Array<{ id: SnippetExecMode; label: string }> = [
  { id: "run", label: "当前执行" },
  { id: "insert", label: "仅填入" },
  { id: "new_tab", label: "新标签" },
  { id: "split_right", label: "右侧分屏" },
];

interface TipPosition {
  left: number;
  width: number;
  top?: number;
  bottom?: number;
}

function FieldHintTip({ title, body }: { title: string; body: string }) {
  const btnRef = useRef<HTMLSpanElement>(null);
  const [pos, setPos] = useState<TipPosition | null>(null);

  const show = () => {
    const el = btnRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const width = Math.min(272, window.innerWidth - 24);
    const left = Math.max(
      12,
      Math.min(rect.left + rect.width / 2 - width / 2, window.innerWidth - width - 12),
    );
    if (rect.top > 116) {
      setPos({ left, width, bottom: window.innerHeight - rect.top + 8 });
    } else {
      setPos({ left, width, top: rect.bottom + 8 });
    }
  };

  return (
    <>
      <span
        ref={btnRef}
        className="tpal-help-ic"
        tabIndex={0}
        role="button"
        aria-label={`${title}说明`}
        onMouseEnter={show}
        onMouseLeave={() => setPos(null)}
        onFocus={show}
        onBlur={() => setPos(null)}
        onClick={(e) => {
          e.preventDefault();
          e.stopPropagation();
          if (pos) setPos(null);
          else show();
        }}
      >
        <HelpCircle className="ic xs" />
      </span>
      {pos &&
        typeof document !== "undefined" &&
        createPortal(
          <div
            className="tpal-tip"
            role="tooltip"
            style={{
              left: pos.left,
              width: pos.width,
              top: pos.top,
              bottom: pos.bottom,
            }}
          >
            <b>{title}</b>
            <p>{body}</p>
          </div>,
          document.body,
        )}
    </>
  );
}

export function TerminalCommandEditor({
  draft,
  device,
  group,
  saving,
  onChange,
  onSave,
  onCancel,
}: TerminalCommandEditorProps) {
  const labelRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const id = requestAnimationFrame(() => labelRef.current?.focus());
    return () => cancelAnimationFrame(id);
  }, []);

  const isLaunchMode = draft.execMode === "new_tab" || draft.execMode === "split_right";
  const hasRealGroup = Boolean(group && group.id !== "ungrouped");
  const canSave = !saving && Boolean(draft.label.trim()) && Boolean(draft.command.trim());

  return (
    <div
      className="tpal-form"
      onKeyDown={(e) => {
        if (e.nativeEvent.isComposing || e.keyCode === 229) return;
        if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          onCancel();
        } else if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
          e.preventDefault();
          e.stopPropagation();
          if (canSave) onSave();
        }
      }}
    >
      <div className="tpal-form-h">
        <b>{draft.id ? "编辑快捷指令" : "新建快捷指令"}</b>
        <button
          type="button"
          className="tpal-icon-btn"
          onClick={onCancel}
          title="返回"
        >
          <X className="ic xs" />
        </button>
      </div>

      <div className="tpal-form-b">
        <input
          ref={labelRef}
          className="tpal-input"
          placeholder="指令名称（如 进主控容器、查服务日志）"
          value={draft.label}
          onChange={(e) => onChange({ ...draft, label: e.target.value })}
        />

        <textarea
          className="tpal-textarea"
          rows={3}
          placeholder={"支持多行、#wait 500 延时、{{变量:默认值}} 或 {{host}}"}
          value={draft.command}
          onChange={(e) => {
            const cmd = e.target.value;
            onChange({
              ...draft,
              command: cmd,
              confirmBeforeRun: draft.id
                ? draft.confirmBeforeRun
                : draft.confirmBeforeRun || isLikelyDangerousCommand(cmd),
            });
          }}
        />

        <div className="tpal-opt-row">
          <span className="tpal-opt-lbl">作用域</span>
          <div className="tpal-seg">
            {device && (
              <button
                type="button"
                className={draft.scopeType === "device" ? "is-on" : ""}
                onClick={() =>
                  onChange({ ...draft, scopeType: "device", scopeId: device.id })
                }
              >
                当前设备
              </button>
            )}
            {hasRealGroup && group && (
              <button
                type="button"
                className={draft.scopeType === "group" ? "is-on" : ""}
                onClick={() =>
                  onChange({ ...draft, scopeType: "group", scopeId: group.id })
                }
              >
                当前分组
              </button>
            )}
            <button
              type="button"
              className={draft.scopeType === "global" ? "is-on" : ""}
              onClick={() => onChange({ ...draft, scopeType: "global", scopeId: null })}
            >
              全局
            </button>
          </div>
        </div>

        <div className="tpal-opt-row">
          <span className="tpal-opt-lbl">默认动作</span>
          <div className="tpal-seg">
            {EXEC_MODE_LABELS.map((item) => (
              <button
                key={item.id}
                type="button"
                className={draft.execMode === item.id ? "is-on" : ""}
                onClick={() => onChange({ ...draft, execMode: item.id })}
              >
                {item.label}
              </button>
            ))}
          </div>
        </div>

        {isLaunchMode && (
          <div className="tpal-input-wrap">
            <input
              className="tpal-input mono"
              placeholder="启动后自动进入目录（可选，留空跟随设备默认）"
              value={draft.cwd}
              onChange={(e) => onChange({ ...draft, cwd: e.target.value })}
            />
            <FieldHintTip
              title="启动目录"
              body="新标签或分屏打开后自动进入该目录：SSH 会在 shell 就绪后静默执行 cd（不污染历史），本机终端直接以该目录启动；留空则跟随设备默认配置。"
            />
          </div>
        )}

        <div className="tpal-checks">
          <label className="tpal-chk">
            <input
              type="checkbox"
              checked={draft.confirmBeforeRun}
              onChange={(e) => onChange({ ...draft, confirmBeforeRun: e.target.checked })}
            />
            <span>执行前二次确认</span>
          </label>
          {isLaunchMode && (
            <span className="tpal-chk-wrap">
              <label className="tpal-chk">
                <input
                  type="checkbox"
                  checked={draft.skipDeviceInit}
                  onChange={(e) => onChange({ ...draft, skipDeviceInit: e.target.checked })}
                />
                <span>跳过设备启动初始化</span>
              </label>
              <FieldHintTip
                title="跳过设备启动初始化"
                body="忽略设备配置的「启动自动注入命令」与「自动进入默认目录」，打开纯净终端后仅执行当前指令。适合设备默认自动进容器、但此指令需留在宿主机执行的场景。"
              />
            </span>
          )}
        </div>
      </div>

      <div className="tpal-form-f">
        <span className="tpal-form-hint">{formatShortcutHint("⌘↵", "Ctrl+↵")} 保存</span>
        <button type="button" className="btn xs ghost" onClick={onCancel}>
          取消
        </button>
        <button
          type="button"
          className="btn xs primary"
          disabled={!canSave}
          onClick={onSave}
        >
          {saving ? "保存中…" : "保存"}
        </button>
      </div>
    </div>
  );
}
