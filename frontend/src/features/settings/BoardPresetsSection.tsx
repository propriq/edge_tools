import { useState } from "react";
import {
  ArrowDown,
  ArrowUp,
  Check,
  ChevronDown,
  ChevronRight,
  Eye,
  EyeOff,
  FolderOpen,
  KeyRound,
  Pencil,
  Plus,
  RotateCcw,
  Trash2,
  X,
} from "lucide-react";
import { parseQuickHostInput } from "../../core/deviceAccent";
import type { BoardPresetRecord } from "../../core/types";
import { formatPresetEndpoint } from "../chrome/boardTopology";
import { useWorkbenchStore } from "../../store/useWorkbenchStore";

interface PresetDraft {
  role: string;
  hostInput: string;
  username: string;
  password: string;
  logRoot: string;
  defaultDir: string;
  note: string;
}

const EMPTY_DRAFT: PresetDraft = {
  role: "",
  hostInput: "",
  username: "",
  password: "",
  logRoot: "",
  defaultDir: "",
  note: "",
};

function draftFromPreset(p: BoardPresetRecord): PresetDraft {
  return {
    role: p.role,
    hostInput: formatPresetEndpoint(p.host, p.port),
    username: p.username,
    password: p.password ?? "",
    logRoot: p.logRoot ?? "",
    defaultDir: p.defaultDir ?? "",
    note: p.note ?? "",
  };
}

export function BoardPresetsSection() {
  const boardPresets = useWorkbenchStore((s) => s.boardPresets);
  const upsertBoardPreset = useWorkbenchStore((s) => s.upsertBoardPreset);
  const deleteBoardPreset = useWorkbenchStore((s) => s.deleteBoardPreset);
  const reorderBoardPresets = useWorkbenchStore((s) => s.reorderBoardPresets);
  const resetDefaultBoardPresets = useWorkbenchStore((s) => s.resetDefaultBoardPresets);
  const toast = useWorkbenchStore((s) => s.toast);

  const [editingId, setEditingId] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState<PresetDraft>(EMPTY_DRAFT);
  const [showEditPwd, setShowEditPwd] = useState(false);

  const [newDraft, setNewDraft] = useState<PresetDraft>(EMPTY_DRAFT);
  const [showNewPwd, setShowNewPwd] = useState(false);
  const [showNewAdv, setShowNewAdv] = useState(false);
  const [saving, setSaving] = useState(false);
  const [resetting, setResetting] = useState(false);

  const startEdit = (preset: BoardPresetRecord) => {
    setEditingId(preset.id);
    setEditDraft(draftFromPreset(preset));
    setShowEditPwd(false);
  };

  const cancelEdit = () => {
    setEditingId(null);
    setEditDraft(EMPTY_DRAFT);
    setShowEditPwd(false);
  };

  const submitDraft = async (draft: PresetDraft, existingId?: string): Promise<boolean> => {
    const cleanRole = draft.role.trim();
    const parsed = parseQuickHostInput(draft.hostInput);
    if (!cleanRole || !parsed || !parsed.host || parsed.host.endsWith(".")) {
      toast("请填写板卡名称和完整内网地址", "例如：RK3588 / 192.168.123.18 或 192.168.10.20:2222", "warn");
      return false;
    }
    setSaving(true);
    try {
      const saved = await upsertBoardPreset({
        id: existingId ?? null,
        role: cleanRole,
        host: parsed.host,
        port: parsed.port ?? 22,
        username: draft.username.trim() || "root",
        password: draft.password,
        logRoot: draft.logRoot.trim(),
        defaultDir: draft.defaultDir.trim(),
        note: draft.note.trim(),
      });
      return Boolean(saved);
    } finally {
      setSaving(false);
    }
  };

  const handleSaveEdit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingId || saving) return;
    const ok = await submitDraft(editDraft, editingId);
    if (ok) {
      cancelEdit();
      toast("已更新板卡预置", editDraft.role.trim(), "ok");
    }
  };

  const handleAddNew = async (e: React.FormEvent) => {
    e.preventDefault();
    if (saving) return;
    const ok = await submitDraft(newDraft);
    if (ok) {
      toast("已添加板卡预置", newDraft.role.trim(), "ok");
      setNewDraft(EMPTY_DRAFT);
      setShowNewPwd(false);
    }
  };

  const handleResetDefaults = async () => {
    if (resetting) return;
    setResetting(true);
    try {
      await resetDefaultBoardPresets();
    } finally {
      setResetting(false);
    }
  };

  const handleMove = (index: number, delta: -1 | 1) => {
    const target = index + delta;
    if (target < 0 || target >= boardPresets.length) return;
    const ids = boardPresets.map((p) => p.id);
    const [moved] = ids.splice(index, 1);
    ids.splice(target, 0, moved);
    void reorderBoardPresets(ids);
  };

  return (
    <div className="set-sec">
      <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
        <div className="set-sec-h">
          机内板卡预置模板（连接控制卡与挂接子板表单共享）
        </div>
        <span className="grow" />
        <button
          type="button"
          className="btn xs ghost"
          disabled={resetting}
          onClick={() => void handleResetDefaults()}
          title="补回默认 Unitree / Orin / ERC 预置（保留已有自定义项）"
        >
          <RotateCcw className="ic xs" /> {resetting ? "恢复中…" : "恢复默认"}
        </button>
      </div>
      <div className="small muted" style={{ lineHeight: 1.5, marginTop: -4 }}>
        点击预置即可一键填入板卡名、内网地址、用户名、默认密码与目录；排在最前的未挂接预置将自动作为默认首选项。
        默认密码使用本机密钥加密保存，团队配置导出时自动脱敏不含密码。
      </div>

      <div className="bp-list">
        {boardPresets.length === 0 ? (
          <div className="pop-empty">
            暂无板卡预置 · 可点击右上角「恢复默认」或在下方新增常用机内板卡模板
          </div>
        ) : (
          boardPresets.map((preset, idx) => {
            const isEditing = editingId === preset.id;
            const endpoint = formatPresetEndpoint(preset.host, preset.port);
            const hasPwd = Boolean(preset.password);
            const hasPaths = Boolean(preset.logRoot || preset.defaultDir);

            if (isEditing) {
              return (
                <form
                  key={preset.id}
                  className="bp-editor"
                  onSubmit={(e) => void handleSaveEdit(e)}
                >
                  <div className="bp-editor-grid">
                    <label className="bp-field">
                      <span>板卡名 *</span>
                      <input
                        value={editDraft.role}
                        onChange={(e) =>
                          setEditDraft((d) => ({ ...d, role: e.target.value }))
                        }
                        placeholder="如 Unitree / Orin / RK3588"
                        autoFocus
                      />
                    </label>
                    <label className="bp-field">
                      <span>内网 IP 或 host:port *</span>
                      <input
                        className="mono"
                        value={editDraft.hostInput}
                        onChange={(e) =>
                          setEditDraft((d) => ({ ...d, hostInput: e.target.value }))
                        }
                        placeholder="192.168.123.18 或 host:2222"
                      />
                    </label>
                    <label className="bp-field">
                      <span>用户名（留空默认 root）</span>
                      <input
                        className="mono"
                        value={editDraft.username}
                        onChange={(e) =>
                          setEditDraft((d) => ({ ...d, username: e.target.value }))
                        }
                        placeholder="unitree / root"
                      />
                    </label>
                    <label className="bp-field">
                      <span>默认 SSH 密码（留空则清除）</span>
                      <div className="bp-pwd-wrap">
                        <input
                          type={showEditPwd ? "text" : "password"}
                          className="mono"
                          value={editDraft.password}
                          onChange={(e) =>
                            setEditDraft((d) => ({ ...d, password: e.target.value }))
                          }
                          placeholder="留空不自动填密码"
                        />
                        <button
                          type="button"
                          className="bp-eye"
                          onClick={() => setShowEditPwd((v) => !v)}
                          title={showEditPwd ? "隐藏密码" : "显示密码"}
                        >
                          {showEditPwd ? <EyeOff className="ic xs" /> : <Eye className="ic xs" />}
                        </button>
                      </div>
                    </label>
                  </div>

                  <div className="bp-editor-adv">
                    <label className="bp-field">
                      <span>日志目录（可选）</span>
                      <input
                        className="mono"
                        value={editDraft.logRoot}
                        onChange={(e) =>
                          setEditDraft((d) => ({ ...d, logRoot: e.target.value }))
                        }
                        placeholder="留空自动按用户名推导"
                      />
                    </label>
                    <label className="bp-field">
                      <span>默认目录（可选）</span>
                      <input
                        className="mono"
                        value={editDraft.defaultDir}
                        onChange={(e) =>
                          setEditDraft((d) => ({ ...d, defaultDir: e.target.value }))
                        }
                        placeholder="留空自动按用户名推导"
                      />
                    </label>
                    <label className="bp-field">
                      <span>备注（可选）</span>
                      <input
                        value={editDraft.note}
                        onChange={(e) =>
                          setEditDraft((d) => ({ ...d, note: e.target.value }))
                        }
                        placeholder="显示在快捷添加提示栏"
                      />
                    </label>
                  </div>

                  <div className="bp-editor-foot">
                    <span className="grow" />
                    <button
                      type="button"
                      className="btn xs ghost"
                      onClick={cancelEdit}
                    >
                      <X className="ic xs" /> 取消
                    </button>
                    <button
                      type="submit"
                      className="btn xs primary"
                      disabled={saving || !editDraft.role.trim() || !editDraft.hostInput.trim()}
                    >
                      <Check className="ic xs" /> 保存修改
                    </button>
                  </div>
                </form>
              );
            }

            return (
              <div key={preset.id} className="bp-row">
                <div className="bp-order">
                  <button
                    type="button"
                    className="mini"
                    disabled={idx === 0}
                    onClick={() => handleMove(idx, -1)}
                    title="上移（靠前优先作为默认预置）"
                  >
                    <ArrowUp className="ic xs" />
                  </button>
                  <button
                    type="button"
                    className="mini"
                    disabled={idx === boardPresets.length - 1}
                    onClick={() => handleMove(idx, 1)}
                    title="下移"
                  >
                    <ArrowDown className="ic xs" />
                  </button>
                </div>

                <div className="bp-main">
                  <div className="bp-top">
                    <b>{preset.role}</b>
                    {idx === 0 && <span className="bp-tag is-pri">首选</span>}
                    <code className="bp-endpoint">
                      {preset.username}@{endpoint}
                    </code>
                    {hasPwd && (
                      <span
                        className="bp-tag is-pwd"
                        title="已配置默认密码，选用时自动填入"
                      >
                        <KeyRound className="ic xs" />
                        <span>已设密码</span>
                      </span>
                    )}
                    {hasPaths && (
                      <span
                        className="bp-tag"
                        title={[
                          preset.logRoot ? `日志目录：${preset.logRoot}` : "",
                          preset.defaultDir ? `默认目录：${preset.defaultDir}` : "",
                        ]
                          .filter(Boolean)
                          .join("\n")}
                      >
                        <FolderOpen className="ic xs" />
                        <span>自定义目录</span>
                      </span>
                    )}
                  </div>
                  {(preset.note || hasPaths) && (
                    <div className="bp-sub">
                      {preset.note && <span className="bp-note">{preset.note}</span>}
                      {preset.logRoot && (
                        <code className="bp-path">日志: {preset.logRoot}</code>
                      )}
                      {preset.defaultDir && (
                        <code className="bp-path">工作区: {preset.defaultDir}</code>
                      )}
                    </div>
                  )}
                </div>

                <div className="bp-ops">
                  <button
                    type="button"
                    className="mini"
                    onClick={() => startEdit(preset)}
                    title="编辑预置"
                  >
                    <Pencil className="ic xs" />
                  </button>
                  <button
                    type="button"
                    className="mini"
                    onClick={() => void deleteBoardPreset(preset.id)}
                    title="删除预置"
                  >
                    <Trash2 className="ic xs" />
                  </button>
                </div>
              </div>
            );
          })
        )}
      </div>

      {/* Add new preset form */}
      <form className="bp-add-card" onSubmit={(e) => void handleAddNew(e)}>
        <div className="bp-add-grid">
          <input
            value={newDraft.role}
            onChange={(e) => setNewDraft((d) => ({ ...d, role: e.target.value }))}
            placeholder="板卡名（如 RK3588）"
          />
          <input
            className="mono"
            value={newDraft.hostInput}
            onChange={(e) => setNewDraft((d) => ({ ...d, hostInput: e.target.value }))}
            placeholder="内网 IP[:端口]"
          />
          <input
            className="mono"
            value={newDraft.username}
            onChange={(e) => setNewDraft((d) => ({ ...d, username: e.target.value }))}
            placeholder="用户名（如 unitree）"
          />
          <div className="bp-pwd-wrap">
            <input
              type={showNewPwd ? "text" : "password"}
              className="mono"
              value={newDraft.password}
              onChange={(e) => setNewDraft((d) => ({ ...d, password: e.target.value }))}
              placeholder="默认密码（可选）"
            />
            <button
              type="button"
              className="bp-eye"
              onClick={() => setShowNewPwd((v) => !v)}
              title={showNewPwd ? "隐藏密码" : "显示密码"}
            >
              {showNewPwd ? <EyeOff className="ic xs" /> : <Eye className="ic xs" />}
            </button>
          </div>
          <button
            type="submit"
            className="btn sm primary"
            disabled={saving || !newDraft.role.trim() || !newDraft.hostInput.trim()}
          >
            <Plus className="ic xs" /> 添加
          </button>
        </div>

        <button
          type="button"
          className="bp-adv-toggle"
          onClick={() => setShowNewAdv((v) => !v)}
        >
          {showNewAdv ? <ChevronDown className="ic xs" /> : <ChevronRight className="ic xs" />}
          <span>高级可选项（日志目录 / 默认目录 / 备注）</span>
        </button>

        {showNewAdv && (
          <div className="bp-editor-adv">
            <input
              className="mono"
              value={newDraft.logRoot}
              onChange={(e) => setNewDraft((d) => ({ ...d, logRoot: e.target.value }))}
              placeholder="日志目录（留空自动推导）"
            />
            <input
              className="mono"
              value={newDraft.defaultDir}
              onChange={(e) => setNewDraft((d) => ({ ...d, defaultDir: e.target.value }))}
              placeholder="默认目录（留空自动推导）"
            />
            <input
              value={newDraft.note}
              onChange={(e) => setNewDraft((d) => ({ ...d, note: e.target.value }))}
              placeholder="备注（如：默认端口/用途说明）"
            />
          </div>
        )}
      </form>
    </div>
  );
}
