import { useEffect, useMemo, useRef, useState } from "react";
import { ArrowUpRight } from "lucide-react";
import { parseQuickHostInput } from "../../core/deviceAccent";
import { adaptPathForUsername } from "../../core/devicePaths";
import type { DeviceRecord } from "../../core/types";
import { useWorkbenchStore } from "../../store/useWorkbenchStore";
import {
  buildUniqueBoardName,
  suggestQuickBoardPresets,
  type QuickBoardPreset,
} from "./boardTopology";

interface BoardQuickAddFormProps {
  hostDevice: DeviceRecord;
  onCancel: () => void;
  onCreated: () => void;
  onOpenFullModal: (draftRole: string, draftHost: string) => void;
}

/**
 * In-place board slot creator rendered right inside the robot physical enclosure.
 * Explicitly binds `hostDeviceId` and `boardRole` without polluting `hostDevice.isJumpHost`.
 */
export function BoardQuickAddForm({
  hostDevice,
  onCancel,
  onCreated,
  onOpenFullModal,
}: BoardQuickAddFormProps) {
  const devices = useWorkbenchStore((s) => s.devices);
  const createDevice = useWorkbenchStore((s) => s.createDevice);
  const toast = useWorkbenchStore((s) => s.toast);

  const presets = useMemo(
    () => suggestQuickBoardPresets(hostDevice),
    [hostDevice],
  );

  const [roleName, setRoleName] = useState(presets[0]?.role || "Unitree");
  const [hostInput, setHostInput] = useState(presets[0]?.host || "192.168.123.18");
  const [username, setUsername] = useState(
    presets[0]?.username || hostDevice.username || "unitree",
  );
  const [password, setPassword] = useState("");
  const [saving, setSaving] = useState(false);

  const hostInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const raf = requestAnimationFrame(() => {
      hostInputRef.current?.focus();
      hostInputRef.current?.select();
    });
    return () => cancelAnimationFrame(raf);
  }, []);

  const applyPreset = (preset: QuickBoardPreset) => {
    setRoleName(preset.role);
    setHostInput(preset.host);
    setUsername(preset.username);
    hostInputRef.current?.focus();
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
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
      const finalUsername = username.trim() || "unitree";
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
        logRoot: adaptPathForUsername(hostDevice.logRoot, finalUsername, "edge", "logs"),
        defaultDir: adaptPathForUsername(hostDevice.defaultDir, finalUsername, "edge", "workspace"),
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

  return (
    <form className="tp-draft-board" onSubmit={(e) => void handleSubmit(e)}>
      <div className="tp-draft-head">
        <div className="tp-presets">
          {presets.map((p) => (
            <button
              key={p.id}
              type="button"
              className="tp-preset-chip"
              onClick={() => applyPreset(p)}
            >
              {p.label}
            </button>
          ))}
        </div>
        <button
          type="button"
          className="tp-qadd-full"
          onClick={() => onOpenFullModal(roleName.trim(), hostInput.trim())}
          title="打开完整表单（SSH 端口、私钥、日志目录等）"
        >
          <span>完整表单</span>
          <ArrowUpRight className="ic xs" />
        </button>
      </div>

      <div className="tp-qadd-grid">
        <input
          className="tp-host-in"
          value={roleName}
          onChange={(e) => setRoleName(e.target.value)}
          placeholder="板卡名，如 Unitree"
          onKeyDown={handleEsc}
        />
        <input
          ref={hostInputRef}
          className="tp-host-in"
          value={hostInput}
          onChange={(e) => setHostInput(e.target.value)}
          placeholder="内网 IP 或 host:port"
          onKeyDown={handleEsc}
        />
        <input
          className="tp-host-in"
          value={username}
          onChange={(e) => setUsername(e.target.value)}
          placeholder="用户名"
          onKeyDown={handleEsc}
        />
        <input
          type="password"
          className="tp-host-in"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          placeholder="SSH 密码"
          onKeyDown={handleEsc}
        />
      </div>

      <div className="tp-qadd-hint">
        经宿主转发由本机直连认证子板，请填写子板密码（Unitree 常见默认 <code>123</code>）或提前部署本机公钥。
      </div>

      <div className="tp-qadd-foot">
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
