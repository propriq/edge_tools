import { useState } from "react";
import { Check, ChevronDown, GitBranch, Pencil, Plus, Trash2 } from "lucide-react";
import type { DeviceRecord, DeviceRoute, UpsertRouteInput } from "../../core/types";
import { JumpHostPicker } from "./JumpHostPicker";

interface DeviceRoutesSectionProps {
  device: DeviceRecord;
  devices: DeviceRecord[];
  open: boolean;
  onToggleOpen: () => void;
  defaultHost: string;
  defaultPort: string;
  defaultUsername: string;
  defaultAuthType: string;
  defaultKeyPath: string;
  onUpsertRoute: (input: UpsertRouteInput) => Promise<DeviceRecord | null>;
  onActivateRoute: (deviceId: string, routeId: string) => Promise<void>;
  onDeleteRoute: (deviceId: string, routeId: string) => Promise<void>;
}

/**
 * Multi-connection profile / alternate route manager for standalone / host devices.
 * Companion boards follow their host device's active external route and never mount this section.
 */
export function DeviceRoutesSection({
  device,
  devices,
  open,
  onToggleOpen,
  defaultHost,
  defaultPort,
  defaultUsername,
  defaultAuthType,
  defaultKeyPath,
  onUpsertRoute,
  onActivateRoute,
  onDeleteRoute,
}: DeviceRoutesSectionProps) {
  const [routeFormOpen, setRouteFormOpen] = useState(false);
  const [editingRouteId, setEditingRouteId] = useState<string | null>(null);
  const [rtName, setRtName] = useState("");
  const [rtHost, setRtHost] = useState("");
  const [rtPort, setRtPort] = useState("22");
  const [rtUser, setRtUser] = useState("");
  const [rtAuthType, setRtAuthType] = useState("password");
  const [rtPassword, setRtPassword] = useState("");
  const [rtKeyPath, setRtKeyPath] = useState("~/.ssh/id_ed25519");
  const [rtJumpId, setRtJumpId] = useState("");
  const [rtActivateNow, setRtActivateNow] = useState(false);
  const [rtSaving, setRtSaving] = useState(false);

  const deviceNameById = new Map(devices.map((d) => [d.id, d.name]));

  const openAddRouteForm = () => {
    setEditingRouteId(null);
    setRtName("");
    setRtHost(defaultHost);
    setRtPort(defaultPort || "22");
    setRtUser(defaultUsername);
    setRtAuthType(defaultAuthType);
    setRtPassword("");
    setRtKeyPath(defaultKeyPath || "~/.ssh/id_ed25519");
    setRtJumpId("");
    setRtActivateNow(false);
    setRouteFormOpen(true);
  };

  const openEditRouteForm = (r: DeviceRoute) => {
    setEditingRouteId(r.id);
    setRtName(r.name);
    setRtHost(r.host);
    setRtPort(String(r.port || 22));
    setRtUser(r.username);
    setRtAuthType(r.authType || "password");
    setRtPassword("");
    setRtKeyPath(r.keyPath || "~/.ssh/id_ed25519");
    setRtJumpId(r.jumpDeviceId || "");
    setRtActivateNow(r.isActive);
    setRouteFormOpen(true);
  };

  const handleSaveRoute = async () => {
    if (!rtName.trim() || !rtHost.trim()) return;
    setRtSaving(true);
    try {
      const saved = await onUpsertRoute({
        id: editingRouteId ?? undefined,
        deviceId: device.id,
        name: rtName.trim(),
        host: rtHost.trim(),
        port: Number(rtPort) || 22,
        username: rtUser.trim(),
        authType: rtAuthType,
        keyPath: rtAuthType === "key" ? rtKeyPath.trim() : "",
        password: rtPassword || undefined,
        jumpDeviceId: rtJumpId || null,
        isActive: rtActivateNow,
      });
      if (saved) {
        setRouteFormOpen(false);
        setEditingRouteId(null);
      }
    } finally {
      setRtSaving(false);
    }
  };

  return (
    <div className={`adv-box ${open ? "is-open" : ""}`}>
      <button type="button" className="adv-toggle" onClick={onToggleOpen}>
        <GitBranch className="ic xs" />
        <b>多连接方案 / 备用链路</b>
        <span className="adv-summary">
          {device.routes.length > 0
            ? `已配置 ${device.routes.length} 套方案 · 悬浮卡可一键切换`
            : "如 20网段直连 / 经跳板机切换"}
        </span>
        <ChevronDown className="ic xs adv-chev" />
      </button>

      <div className={`acc-body ${open ? "is-open" : ""}`}>
        <div className="acc-inner">
          <div className="adv-content">
            {device.routes.length > 0 ? (
              <div className="route-list">
                {device.routes.map((r) => {
                  const jName = r.jumpDeviceId
                    ? deviceNameById.get(r.jumpDeviceId) || "跳板机"
                    : null;
                  return (
                    <div
                      key={r.id}
                      className={`route-row ${r.isActive ? "is-active" : ""}`}
                    >
                      <span
                        className={`dot ${r.isActive ? "ok" : "idle"}`}
                        title={r.isActive ? "当前生效方案" : "备用方案"}
                      />
                      <div className="route-info">
                        <div className="route-title">
                          <b>{r.name}</b>
                          {r.isActive && <span className="route-cur-tag">当前</span>}
                        </div>
                        <div className="route-sub">
                          <code>
                            {r.username ? `${r.username}@` : ""}
                            {r.host}:{r.port}
                          </code>
                          <span>· {jName ? `经 ${jName}` : "直连"}</span>
                        </div>
                      </div>
                      <div className="route-ops">
                        {!r.isActive && (
                          <button
                            type="button"
                            className="btn xs"
                            onClick={() => void onActivateRoute(device.id, r.id)}
                          >
                            切换
                          </button>
                        )}
                        <button
                          type="button"
                          className="mini"
                          title="编辑方案"
                          onClick={() => openEditRouteForm(r)}
                        >
                          <Pencil className="ic xs" />
                        </button>
                        <button
                          type="button"
                          className="mini"
                          title="删除方案"
                          onClick={() => void onDeleteRoute(device.id, r.id)}
                        >
                          <Trash2 className="ic xs" />
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            ) : (
              <div className="small muted">
                同一台整机可保存多套独立外部连接方案（如「办公网直连」「经跳板机」），切换时整机及名下机内子板自动同步走新链路。
              </div>
            )}

            {routeFormOpen ? (
              <div className="route-form">
                <div className="form-grid">
                  <label className="field">
                    <span>方案名称</span>
                    <input
                      value={rtName}
                      onChange={(e) => setRtName(e.target.value)}
                      placeholder="如 20网段直连 / 经跳板"
                    />
                  </label>
                  <div className="form-host-port">
                    <label className="field">
                      <span>主机 IP / 域名</span>
                      <input
                        value={rtHost}
                        onChange={(e) => setRtHost(e.target.value)}
                        placeholder="192.168.1.100"
                      />
                    </label>
                    <label className="field">
                      <span>端口</span>
                      <input
                        type="number"
                        min={1}
                        max={65535}
                        value={rtPort}
                        onChange={(e) => setRtPort(e.target.value)}
                      />
                    </label>
                  </div>
                </div>
                <div className="form-grid">
                  <label className="field">
                    <span>用户名</span>
                    <input
                      value={rtUser}
                      onChange={(e) => setRtUser(e.target.value)}
                      placeholder="erc2500"
                    />
                  </label>
                  <label className="field">
                    <span>
                      独立密码 <em>（留空沿用主凭据）</em>
                    </span>
                    <input
                      type="password"
                      value={rtPassword}
                      onChange={(e) => setRtPassword(e.target.value)}
                      placeholder="可选"
                    />
                  </label>
                </div>
                <div className="field">
                  <span>经由外部跳板机</span>
                  <JumpHostPicker
                    value={rtJumpId}
                    onChange={setRtJumpId}
                    devices={devices}
                    excludeDeviceId={device.id}
                  />
                </div>
                <div className="route-form-foot">
                  <label className="route-check">
                    <input
                      type="checkbox"
                      checked={rtActivateNow}
                      onChange={(e) => setRtActivateNow(e.target.checked)}
                    />
                    <span>保存后立即切换到此方案</span>
                  </label>
                  <span className="grow" />
                  <button
                    type="button"
                    className="btn xs"
                    onClick={() => {
                      setRouteFormOpen(false);
                      setEditingRouteId(null);
                    }}
                  >
                    取消
                  </button>
                  <button
                    type="button"
                    className="btn xs primary"
                    disabled={rtSaving || !rtName.trim() || !rtHost.trim()}
                    onClick={() => void handleSaveRoute()}
                  >
                    <Check className="ic xs" /> {rtSaving ? "保存中…" : "保存方案"}
                  </button>
                </div>
              </div>
            ) : (
              <button
                type="button"
                className="btn xs"
                style={{ alignSelf: "flex-start" }}
                onClick={openAddRouteForm}
              >
                <Plus className="ic xs" /> 添加备用连接方案
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
