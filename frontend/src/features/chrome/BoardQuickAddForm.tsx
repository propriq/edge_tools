import { useEffect, useMemo, useRef, useState } from "react";
import { ArrowUpRight, BookmarkPlus, KeyRound, Settings2 } from "lucide-react";
import { parseQuickHostInput } from "../../core/deviceAccent";
import { adaptPathForUsername } from "../../core/devicePaths";
import type { DeviceRecord } from "../../core/types";
import { useWorkbenchStore } from "../../store/useWorkbenchStore";
import {
  buildUniqueBoardName,
  findMatchingBoardPreset,
  formatPresetEndpoint,
  rankBoardPresetsForHost,
  type QuickBoardPreset,
} from "./boardTopology";

export interface FullBoardModalDraft {
  role: string;
  host: string;
  port: number;
  username: string;
  password: string;
  logRoot: string;
  defaultDir: string;
}

interface BoardQuickAddFormProps {
  hostDevice: DeviceRecord;
  companions: readonly DeviceRecord[];
  onCancel: () => void;
  onCreated: () => void;
  onOpenFullModal: (draft: FullBoardModalDraft) => void;
  onManagePresets: () => void;
}

/**
 * In-place board slot creator rendered right inside the robot physical enclosure.
 * Explicitly binds `hostDeviceId` and `boardRole` without polluting `hostDevice.isJumpHost`.
 */
export function BoardQuickAddForm({
  hostDevice,
  companions,
  onCancel,
  onCreated,
  onOpenFullModal,
  onManagePresets,
}: BoardQuickAddFormProps) {
  const devices = useWorkbenchStore((s) => s.devices);
  const boardPresets = useWorkbenchStore((s) => s.boardPresets);
  const createDevice = useWorkbenchStore((s) => s.createDevice);
  const upsertBoardPreset = useWorkbenchStore((s) => s.upsertBoardPreset);
  const toast = useWorkbenchStore((s) => s.toast);

  const presets = useMemo(
    () => rankBoardPresetsForHost(hostDevice, companions, boardPresets),
    [hostDevice, companions, boardPresets],
  );

  // Only pre-fill an unattached preset; if every preset is already used, start clean
  const initialPreset = presets.find((p) => !p.alreadyUsed) ?? null;

  const [roleName, setRoleName] = useState(initialPreset?.role || "");
  const [hostInput, setHostInput] = useState(
    initialPreset ? formatPresetEndpoint(initialPreset.host, initialPreset.port) : "",
  );
  const [username, setUsername] = useState(
    initialPreset?.username || hostDevice.username || "root",
  );
  const [password, setPassword] = useState(initialPreset?.password || "");
  const [passwordAutoFilled, setPasswordAutoFilled] = useState(
    Boolean(initialPreset?.password),
  );
  const [selectedPresetId, setSelectedPresetId] = useState<string | null>(
    initialPreset?.id ?? null,
  );
  const [saving, setSaving] = useState(false);
  const [savingPreset, setSavingPreset] = useState(false);

  const hostInputRef = useRef<HTMLInputElement>(null);
  const roleInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const raf = requestAnimationFrame(() => {
      if (initialPreset) {
        hostInputRef.current?.focus();
        hostInputRef.current?.select();
      } else {
        roleInputRef.current?.focus();
      }
    });
    return () => cancelAnimationFrame(raf);
  }, []);

  const parsedHost = useMemo(() => parseQuickHostInput(hostInput), [hostInput]);

  const matchedPreset = useMemo(() => {
    if (!parsedHost?.host) return null;
    return findMatchingBoardPreset(presets, {
      role: roleName,
      host: parsedHost.host,
      port: parsedHost.port ?? 22,
      username,
    });
  }, [presets, roleName, parsedHost, username]);

  const activePreset = useMemo(() => {
    if (matchedPreset) return matchedPreset;
    if (selectedPresetId) {
      return presets.find((p) => p.id === selectedPresetId) ?? null;
    }
    return null;
  }, [matchedPreset, presets, selectedPresetId]);

  const canSaveAsPreset = Boolean(
    roleName.trim() &&
      parsedHost?.host &&
      !parsedHost.host.endsWith(".") &&
      !matchedPreset,
  );

  const detachFromPresetIdentity = () => {
    setSelectedPresetId(null);
    if (passwordAutoFilled) {
      setPassword("");
      setPasswordAutoFilled(false);
    }
  };

  const applyPreset = (preset: QuickBoardPreset) => {
    setRoleName(preset.role);
    setHostInput(formatPresetEndpoint(preset.host, preset.port));
    setUsername(preset.username);
    setPassword(preset.password || "");
    setPasswordAutoFilled(Boolean(preset.password));
    setSelectedPresetId(preset.id);
    hostInputRef.current?.focus();
  };

  const handleSaveAsPreset = async () => {
    if (!canSaveAsPreset || !parsedHost || savingPreset) return;
    setSavingPreset(true);
    try {
      const saved = await upsertBoardPreset({
        role: roleName.trim(),
        host: parsedHost.host,
        port: parsedHost.port ?? 22,
        username: username.trim() || "root",
        password,
      });
      if (saved) {
        setSelectedPresetId(saved.id);
        setPasswordAutoFilled(Boolean(saved.password));
        toast(
          "已存为板卡预置",
          `${saved.role} (${formatPresetEndpoint(saved.host, saved.port)})`,
          "ok",
        );
      }
    } finally {
      setSavingPreset(false);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (saving) return;
    const cleanRole = roleName.trim();
    const parsed = parseQuickHostInput(hostInput);
    if (!cleanRole || !parsed || !parsed.host || parsed.host.endsWith(".")) {
      toast("请填写板卡名和完整内网 IP", "例如：Unitree / 192.168.123.18", "warn");
      return;
    }

    const { name, boardRole } = buildUniqueBoardName(
      hostDevice.name,
      cleanRole,
      devices,
    );

    setSaving(true);
    try {
      const finalUsername = username.trim() || "root";
      const presetLogRoot = matchedPreset?.logRoot?.trim();
      const presetDefaultDir = matchedPreset?.defaultDir?.trim();
      const created = await createDevice({
        name,
        kind: "edge",
        groupId: hostDevice.groupId,
        host: parsed.host,
        port: parsed.port ?? 22,
        username: finalUsername,
        authType: "password",
        password: password || undefined,
        keyPath: "",
        jumpDeviceId: hostDevice.id,
        hostDeviceId: hostDevice.id,
        boardRole,
        isJumpHost: false,
        logRoot:
          presetLogRoot ||
          adaptPathForUsername(hostDevice.logRoot, finalUsername, "edge", "logs"),
        defaultDir:
          presetDefaultDir ||
          adaptPathForUsername(hostDevice.defaultDir, finalUsername, "edge", "workspace"),
        webPort: null,
      });
      if (created) {
        onCreated();
      }
    } finally {
      setSaving(false);
    }
  };

  const handleEsc = (e: React.KeyboardEvent) => {
    if (e.key === "Escape") {
      e.stopPropagation();
      onCancel();
    }
  };

  const usingPresetPwd = Boolean(
    password && matchedPreset?.password && password === matchedPreset.password,
  );
  const baseHint = activePreset?.note?.trim()
    ? activePreset.note.trim()
    : "经宿主转发由本机直连认证子板，可填写密码或提前部署本机公钥。";
  const hintText = usingPresetPwd ? `已自动填入预置密码 · ${baseHint}` : baseHint;

  return (
    <form className="tp-draft-board" onSubmit={(e) => void handleSubmit(e)}>
      <div className="tp-draft-head">
        <div className="tp-presets">
          {presets.length > 0 ? (
            presets.map((p) => {
              const isSelected = matchedPreset?.id === p.id;
              const ep = formatPresetEndpoint(p.host, p.port);
              const tipParts = [`${p.username}@${ep}`];
              if (p.password) tipParts.push("含默认密码");
              if (p.matchesHost) tipParts.push("与当前宿主同地址");
              else if (p.alreadyUsed) tipParts.push("当前机身已挂接此地址");
              if (p.note) tipParts.push(p.note);
              return (
                <button
                  key={p.id}
                  type="button"
                  className={`tp-preset-chip ${isSelected ? "is-on" : ""} ${
                    p.alreadyUsed ? "is-used" : ""
                  }`}
                  title={tipParts.join(" · ")}
                  onClick={() => applyPreset(p)}
                >
                  <span>{p.label}</span>
                  {p.password && <KeyRound className="tp-preset-key" aria-hidden="true" />}
                </button>
              );
            })
          ) : (
            <span className="tp-presets-empty">暂无板卡预置</span>
          )}
        </div>
        <div className="tp-draft-head-ops">
          <button
            type="button"
            className="tp-qadd-icon"
            onClick={onManagePresets}
            title="管理板卡预置模板（新增 / 编辑 / 默认密码 / 排序）"
            aria-label="管理板卡预置"
          >
            <Settings2 className="ic xs" />
          </button>
          <button
            type="button"
            className="tp-qadd-full"
            onClick={() =>
              onOpenFullModal({
                role: roleName.trim(),
                host: parsedHost?.host || hostInput.trim(),
                port: parsedHost?.port ?? 22,
                username: username.trim(),
                password,
                logRoot: matchedPreset?.logRoot ?? "",
                defaultDir: matchedPreset?.defaultDir ?? "",
              })
            }
            title="打开完整表单（SSH 端口、私钥、日志目录等）"
          >
            <span>完整表单</span>
            <ArrowUpRight className="ic xs" />
          </button>
        </div>
      </div>

      <div className="tp-qadd-grid">
        <input
          ref={roleInputRef}
          className="tp-host-in"
          value={roleName}
          onChange={(e) => {
            setRoleName(e.target.value);
            detachFromPresetIdentity();
          }}
          placeholder="板卡名，如 Unitree"
          onKeyDown={handleEsc}
        />
        <input
          ref={hostInputRef}
          className="tp-host-in"
          value={hostInput}
          onChange={(e) => {
            setHostInput(e.target.value);
            detachFromPresetIdentity();
          }}
          placeholder="内网 IP 或 host:port"
          onKeyDown={handleEsc}
        />
        <input
          className="tp-host-in"
          value={username}
          onChange={(e) => {
            setUsername(e.target.value);
            detachFromPresetIdentity();
          }}
          placeholder="用户名"
          onKeyDown={handleEsc}
        />
        <input
          type="password"
          className="tp-host-in"
          value={password}
          onChange={(e) => {
            setPassword(e.target.value);
            setPasswordAutoFilled(false);
          }}
          placeholder="SSH 密码（留空走本机密钥）"
          onKeyDown={handleEsc}
        />
      </div>

      <div className="tp-qadd-hint">{hintText}</div>

      <div className="tp-qadd-foot">
        {canSaveAsPreset && (
          <button
            type="button"
            className="tp-qadd-save-preset"
            disabled={savingPreset}
            onClick={() => void handleSaveAsPreset()}
            title="将当前板卡名、地址、用户名与密码存为常用预置"
          >
            <BookmarkPlus className="ic xs" />
            <span>{savingPreset ? "保存中…" : "存为预置"}</span>
          </button>
        )}
        <span className="grow" />
        <button type="button" className="btn xs ghost" onClick={onCancel}>
          取消
        </button>
        <button
          type="submit"
          className="btn xs primary"
          disabled={saving || !roleName.trim() || !hostInput.trim()}
        >
          {saving ? "挂接中…" : "挂接直通"}
        </button>
      </div>
    </form>
  );
}
