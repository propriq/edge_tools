import { useEffect, useMemo, useState } from "react";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import {
  AlertCircle,
  CheckCircle2,
  Dices,
  Eye,
  EyeOff,
  Loader2,
  Plug,
  Server,
  X,
} from "lucide-react";
import { api, extractErrorMessage } from "../../core/ipc";
import { ModalDialog } from "../../core/ModalDialog";
import type {
  MqttBrokerRecord,
  MqttBrokerTestResult,
  MqttProtocolVersion,
  MqttTransport,
} from "../../core/types";
import { BrokerAdvancedSection } from "./BrokerAdvancedSection";
import { BrokerListSidebar } from "./BrokerListSidebar";
import {
  buildBrokerCloneName,
  defaultPortForTransport,
  formatBrokerEndpoint,
  generateRandomClientId,
  removeBrokerFromList,
  resolveDefaultBroker,
} from "./mqttHelpers";

interface BrokerModalProps {
  open: boolean;
  brokers: MqttBrokerRecord[];
  initialBrokerId?: string | null;
  activeDeviceId?: string;
  activeDeviceName?: string;
  onClose: () => void;
  onSaved: (broker: MqttBrokerRecord, options?: { connectNow?: boolean }) => void;
  onSetDefault: (brokerId: string) => void;
  onDeleted: (brokerId: string) => void;
  onToast: (title: string, desc?: string, tone?: "info" | "ok" | "warn") => void;
}

const DEFAULT_PORTS = new Set(["1883", "8883", "8083", "8084"]);

export function BrokerModal({
  open,
  brokers,
  initialBrokerId,
  activeDeviceId,
  activeDeviceName,
  onClose,
  onSaved,
  onSetDefault,
  onDeleted,
  onToast,
}: BrokerModalProps) {
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [host, setHost] = useState("");
  const [port, setPort] = useState("1883");
  const [clientId, setClientId] = useState("");
  const [protocolVersion, setProtocolVersion] = useState<MqttProtocolVersion>("3.1.1");
  const [transport, setTransport] = useState<MqttTransport>("tcp");
  const [wsPath, setWsPath] = useState("/mqtt");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [clearPassword, setClearPassword] = useState(false);
  const [viaDeviceSsh, setViaDeviceSsh] = useState(false);
  const [cleanSession, setCleanSession] = useState(true);
  const [keepAliveSecs, setKeepAliveSecs] = useState("30");
  const [tlsInsecure, setTlsInsecure] = useState(false);
  const [caCertPath, setCaCertPath] = useState("");
  const [clientCertPath, setClientCertPath] = useState("");
  const [clientKeyPath, setClientKeyPath] = useState("");
  const [isDefault, setIsDefault] = useState(false);

  const [advOpen, setAdvOpen] = useState(false);
  const [fieldError, setFieldError] = useState<string | null>(null);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<MqttBrokerTestResult | null>(null);
  const [saving, setSaving] = useState(false);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  const hydrate = (b: MqttBrokerRecord | null) => {
    setConfirmDeleteId(null);
    setFieldError(null);
    setTestResult(null);
    setShowPassword(false);
    if (!b) {
      setSelectedId(null);
      setName("");
      setHost("");
      setPort("1883");
      setClientId("");
      setProtocolVersion("3.1.1");
      setTransport("tcp");
      setWsPath("/mqtt");
      setUsername("");
      setPassword("");
      setClearPassword(false);
      setViaDeviceSsh(false);
      setCleanSession(true);
      setKeepAliveSecs("30");
      setTlsInsecure(false);
      setCaCertPath("");
      setClientCertPath("");
      setClientKeyPath("");
      setIsDefault(brokers.length === 0);
      setAdvOpen(false);
    } else {
      const tr: MqttTransport = b.transport || (b.useTls ? "tls" : "tcp");
      setSelectedId(b.id);
      setName(b.name);
      setHost(b.host);
      setPort(String(b.port));
      setClientId(b.clientId || "");
      setProtocolVersion(b.protocolVersion === "5.0" ? "5.0" : "3.1.1");
      setTransport(tr);
      setWsPath(b.wsPath || "/mqtt");
      setUsername(b.username);
      setPassword("");
      setClearPassword(false);
      setViaDeviceSsh(b.viaDeviceSsh);
      setCleanSession(b.cleanSession);
      setKeepAliveSecs(String(b.keepAliveSecs || 30));
      setTlsInsecure(Boolean(b.tlsInsecure));
      setCaCertPath(b.caCertPath || "");
      setClientCertPath(b.clientCertPath || "");
      setClientKeyPath(b.clientKeyPath || "");
      setIsDefault(Boolean(b.isDefault));
      setAdvOpen(
        Boolean(
          b.viaDeviceSsh ||
            b.tlsInsecure ||
            b.caCertPath ||
            b.clientCertPath ||
            b.clientKeyPath ||
            !b.cleanSession ||
            (b.keepAliveSecs && b.keepAliveSecs !== 30),
        ),
      );
    }
  };

  useEffect(() => {
    if (!open) return;
    const found =
      (initialBrokerId ? brokers.find((b) => b.id === initialBrokerId) : null) ||
      resolveDefaultBroker(brokers);
    hydrate(found);
  }, [open, initialBrokerId]); // eslint-disable-line react-hooks/exhaustive-deps

  const editing = selectedId ? brokers.find((b) => b.id === selectedId) || null : null;
  const editingIsDefault = Boolean(editing && resolveDefaultBroker(brokers)?.id === editing.id);

  useEffect(() => {
    if (!open || !editing) return;
    setIsDefault(editingIsDefault);
  }, [open, editing?.id, editingIsDefault]);
  const isTls = transport === "tls" || transport === "wss";
  const isWs = transport === "ws" || transport === "wss";
  const parsedPort = Number(port);

  const liveEndpoint = useMemo(
    () =>
      formatBrokerEndpoint({
        transport,
        useTls: isTls,
        host: host.trim() || "127.0.0.1",
        port: Number.isInteger(parsedPort) && parsedPort > 0 ? parsedPort : defaultPortForTransport(transport),
        wsPath,
      }),
    [transport, isTls, host, parsedPort, wsPath],
  );

  const advSummary = useMemo(() => {
    const parts: string[] = [];
    if (viaDeviceSsh) parts.push("SSH 隧道");
    if (isTls && tlsInsecure) parts.push("跳过证书校验");
    if (isTls && caCertPath.trim()) parts.push("自定义 CA");
    if (isTls && clientCertPath.trim()) parts.push("mTLS");
    if (!cleanSession) parts.push("持久会话");
    const ka = Number(keepAliveSecs) || 30;
    if (ka !== 30) parts.push(`心跳 ${ka}s`);
    return parts.length > 0 ? parts.join(" · ") : "SSH 隧道 / TLS 证书 / 会话";
  }, [viaDeviceSsh, isTls, tlsInsecure, caCertPath, clientCertPath, cleanSession, keepAliveSecs]);

  const handleSelectTransport = (next: MqttTransport) => {
    setTransport(next);
    setTestResult(null);
    if (!port.trim() || DEFAULT_PORTS.has(port.trim())) {
      setPort(String(defaultPortForTransport(next)));
    }
  };

  const handleCloneBroker = (b: MqttBrokerRecord) => {
    hydrate(b);
    setSelectedId(null);
    setName(buildBrokerCloneName(b.name, new Set(brokers.map((x) => x.name))));
    setClientId("");
    setPassword("");
    setClearPassword(false);
    setIsDefault(false);
    setTestResult(null);
  };

  const pickPemFile = async (title: string, onPicked: (path: string) => void) => {
    try {
      const picked = await openDialog({
        title,
        multiple: false,
        filters: [{ name: "PEM / Cert", extensions: ["pem", "crt", "cer", "key", "ca"] }],
      });
      if (typeof picked === "string" && picked) onPicked(picked);
    } catch {
      // user cancelled or dialog unavailable
    }
  };

  const validateForm = (): string | null => {
    if (!host.trim()) return "请填写 Broker 主机地址或域名";
    if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
      return "端口需为 1 - 65535 之间的整数";
    }
    if (isTls && (Boolean(clientCertPath.trim()) !== Boolean(clientKeyPath.trim()))) {
      return "双向 TLS (mTLS) 需要同时填写客户端证书与私钥路径";
    }
    return null;
  };

  const handleTest = async () => {
    const err = validateForm();
    setFieldError(err);
    if (err) return;
    setTesting(true);
    setTestResult(null);
    try {
      const res = await api.mqttTestBroker({
        brokerId: selectedId,
        deviceId: activeDeviceId || null,
        host: host.trim(),
        port: parsedPort,
        clientId: clientId.trim(),
        protocolVersion,
        transport,
        wsPath: wsPath.trim() || "/mqtt",
        username: username.trim(),
        password: password || undefined,
        clearPassword,
        useTls: isTls,
        tlsInsecure,
        caCertPath: caCertPath.trim(),
        clientCertPath: clientCertPath.trim(),
        clientKeyPath: clientKeyPath.trim(),
        viaDeviceSsh,
        keepAliveSecs: Math.max(5, Math.min(3600, Number(keepAliveSecs) || 30)),
        cleanSession,
        isDefault,
      });
      setTestResult(res);
    } catch (e) {
      setTestResult({
        ok: false,
        latencyMs: 0,
        protocolVersion,
        transport,
        resolvedClientId: clientId.trim(),
        message: extractErrorMessage(e),
      });
    } finally {
      setTesting(false);
    }
  };

  const handleSave = async (connectNow: boolean) => {
    const err = validateForm();
    setFieldError(err);
    if (err) return;
    const cleanHost = host.trim();
    const cleanName = name.trim() || `${cleanHost}:${parsedPort}`;
    setSaving(true);
    try {
      const saved = await api.mqttUpsertBroker({
        id: selectedId,
        name: cleanName,
        host: cleanHost,
        port: parsedPort,
        clientId: clientId.trim(),
        protocolVersion,
        transport,
        wsPath: wsPath.trim() || "/mqtt",
        username: username.trim(),
        password: password || undefined,
        clearPassword,
        useTls: isTls,
        tlsInsecure,
        caCertPath: caCertPath.trim(),
        clientCertPath: clientCertPath.trim(),
        clientKeyPath: clientKeyPath.trim(),
        viaDeviceSsh,
        keepAliveSecs: Math.max(5, Math.min(3600, Number(keepAliveSecs) || 30)),
        cleanSession,
        isDefault,
      });
      onSaved(saved, { connectNow });
      if (connectNow) {
        onClose();
      } else {
        hydrate(saved);
        onToast("Broker 已保存", `${saved.name} · ${formatBrokerEndpoint(saved)}`, "ok");
      }
    } catch (e) {
      setFieldError(extractErrorMessage(e));
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async (b: MqttBrokerRecord) => {
    try {
      await api.mqttDeleteBroker(b.id);
      onDeleted(b.id);
      const remaining = removeBrokerFromList(brokers, b.id);
      hydrate(resolveDefaultBroker(remaining));
      onToast("已删除 Broker", b.name, "info");
    } catch (e) {
      onToast("删除失败", extractErrorMessage(e), "warn");
    }
  };

  const hasSidebar = brokers.length > 0;

  return (
    <ModalDialog
      open={open}
      onClose={onClose}
      canDismiss={!saving && !testing}
      style={{ width: hasSidebar ? 752 : 536, maxWidth: "94vw" }}
      ariaLabel="MQTT Broker 配置"
    >
      <div className="modal-h">
        <h3>
          <Server className="ic sm" />
          <span>{hasSidebar ? "MQTT Broker 档案" : "新建 MQTT Broker"}</span>
        </h3>
        <button type="button" className="icon-btn sm" onClick={onClose}>
          <X className="ic sm" />
        </button>
      </div>

      <div className={`mq-bm-body ${hasSidebar ? "has-list" : "is-single"}`}>
        {hasSidebar && (
          <BrokerListSidebar
            brokers={brokers}
            selectedId={selectedId}
            confirmDeleteId={confirmDeleteId}
            onSelect={hydrate}
            onCreateNew={() => hydrate(null)}
            onSetDefault={(b) => onSetDefault(b.id)}
            onClone={handleCloneBroker}
            onAskDelete={setConfirmDeleteId}
            onConfirmDelete={(b) => void handleDelete(b)}
          />
        )}

        <div className="mq-bm-form">
          {/* Live Route Preview */}
          <div className="mq-bm-route mono">
            <span className="mq-bm-rnode">本机</span>
            <span className="mq-bm-rwire" />
            {viaDeviceSsh && (
              <>
                <span className="mq-bm-rnode is-ssh">
                  SSH · {activeDeviceName || "当前设备"}
                </span>
                <span className="mq-bm-rwire" />
              </>
            )}
            <span className="mq-bm-rendpoint">{liveEndpoint}</span>
            <span className="mq-bm-rproto">MQTT {protocolVersion}</span>
          </div>

          {/* Row 1: Name + Protocol Version */}
          <div className="form-grid mq-bm-row-name">
            <label className="field">
              <span>名称</span>
              <input
                autoFocus
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="如：测试场 Broker / 机载本地"
              />
            </label>
            <div className="field">
              <span>协议版本</span>
              <div className="seg mq-bm-seg">
                {(["3.1.1", "5.0"] as const).map((ver) => (
                  <button
                    key={ver}
                    type="button"
                    className={protocolVersion === ver ? "is-on" : ""}
                    onClick={() => {
                      setProtocolVersion(ver);
                      setTestResult(null);
                    }}
                  >
                    MQTT {ver}
                  </button>
                ))}
              </div>
            </div>
          </div>

          {/* Row 2: Transport + Host/Port (+ optional WS path) */}
          <div className="mq-bm-conn-row">
            <div className="field">
              <span>传输</span>
              <div className="seg mq-bm-seg">
                {(
                  [
                    ["tcp", "TCP"],
                    ["tls", "TLS"],
                    ["ws", "WS"],
                    ["wss", "WSS"],
                  ] as const
                ).map(([val, label]) => (
                  <button
                    key={val}
                    type="button"
                    className={transport === val ? "is-on" : ""}
                    onClick={() => handleSelectTransport(val)}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>
            {isWs && (
              <label className="field mq-bm-wspath">
                <span>WS 路径</span>
                <input
                  className="mono"
                  value={wsPath}
                  onChange={(e) => setWsPath(e.target.value)}
                  placeholder="/mqtt"
                />
              </label>
            )}
          </div>

          <div className="form-host-port mq-bm-host-port">
            <label className="field">
              <span>主机地址 / 域名</span>
              <input
                className="mono"
                value={host}
                onChange={(e) => {
                  setHost(e.target.value);
                  setFieldError(null);
                }}
                placeholder={viaDeviceSsh ? "127.0.0.1 或设备内网 IP" : "10.0.0.108 或 broker.example.com"}
              />
            </label>
            <label className="field">
              <span>端口</span>
              <input
                className="mono"
                type="number"
                min={1}
                max={65535}
                value={port}
                onChange={(e) => {
                  setPort(e.target.value);
                  setFieldError(null);
                }}
              />
            </label>
          </div>

          {/* Row 3: Client ID */}
          <div className="field">
            <span>
              Client ID <em>（留空连接时自动生成唯一 ID）</em>
            </span>
            <div className="mq-input-addon">
              <input
                className="mono"
                value={clientId}
                onChange={(e) => setClientId(e.target.value)}
                placeholder="例如：edgetools-dev01（留空自动生成）"
              />
              <button
                type="button"
                className="btn xs ghost mq-addon-btn"
                title="生成随机 Client ID"
                onClick={() => setClientId(generateRandomClientId("edgetools"))}
              >
                <Dices className="ic xs" />
                <span>随机</span>
              </button>
            </div>
          </div>

          {/* Row 4: Username + Password */}
          <div className="form-grid">
            <label className="field">
              <span>
                用户名 <em>（可选）</em>
              </span>
              <input
                value={username}
                onChange={(e) => setUsername(e.target.value)}
                placeholder="留空匿名连接"
              />
            </label>
            <div className="field">
              <span className="mq-pw-label">
                <span>
                  密码
                  {editing?.hasPassword && !clearPassword && (
                    <em className="mq-pw-saved"> · 已加密保存</em>
                  )}
                </span>
                {editing?.hasPassword && (
                  <button
                    type="button"
                    className={`mq-pw-clear ${clearPassword ? "is-on" : ""}`}
                    onClick={() => {
                      setClearPassword((v) => !v);
                      if (!clearPassword) setPassword("");
                    }}
                  >
                    {clearPassword ? "已标记清除" : "清除密码"}
                  </button>
                )}
              </span>
              <div className="mq-input-addon">
                <input
                  type={showPassword ? "text" : "password"}
                  value={password}
                  onChange={(e) => {
                    setPassword(e.target.value);
                    if (clearPassword) setClearPassword(false);
                  }}
                  placeholder={
                    clearPassword
                      ? "保存后将清除已存密码"
                      : editing?.hasPassword
                        ? "留空保持原密码不变"
                        : "Broker 密码（可选）"
                  }
                />
                <button
                  type="button"
                  className="mini mq-addon-ic"
                  title={showPassword ? "隐藏密码" : "显示密码"}
                  onClick={() => setShowPassword((v) => !v)}
                >
                  {showPassword ? <EyeOff className="ic xs" /> : <Eye className="ic xs" />}
                </button>
              </div>
            </div>
          </div>

          <label
            className={`mq-bm-default-toggle ${editingIsDefault || brokers.length === 0 ? "is-locked" : ""}`}
          >
            <input
              type="checkbox"
              checked={isDefault}
              disabled={editingIsDefault || brokers.length === 0}
              onChange={(e) => setIsDefault(e.target.checked)}
            />
            <span>
              设为默认 Broker
              <em>
                {brokers.length === 0
                  ? "（首个 Broker 将自动设为默认）"
                  : editingIsDefault
                    ? "（当前默认，可在左侧列表将其他档案设为默认）"
                    : "（新建或未指定 Broker 的设备将优先使用）"}
              </em>
            </span>
          </label>

          <BrokerAdvancedSection
            open={advOpen}
            summary={advSummary}
            isTls={isTls}
            protocolVersion={protocolVersion}
            activeDeviceName={activeDeviceName}
            viaDeviceSsh={viaDeviceSsh}
            cleanSession={cleanSession}
            keepAliveSecs={keepAliveSecs}
            tlsInsecure={tlsInsecure}
            caCertPath={caCertPath}
            clientCertPath={clientCertPath}
            clientKeyPath={clientKeyPath}
            onToggleOpen={() => setAdvOpen((v) => !v)}
            onChangeViaDeviceSsh={(next) => {
              setViaDeviceSsh(next);
              if (next && !host.trim()) setHost("127.0.0.1");
            }}
            onChangeCleanSession={setCleanSession}
            onChangeKeepAliveSecs={setKeepAliveSecs}
            onChangeTlsInsecure={setTlsInsecure}
            onChangeCaCertPath={setCaCertPath}
            onChangeClientCertPath={setClientCertPath}
            onChangeClientKeyPath={setClientKeyPath}
            onPickPemFile={(title, cb) => void pickPemFile(title, cb)}
          />

          {/* Inline Validation / Connection Test Feedback */}
          {fieldError && (
            <div className="mq-bm-feedback is-err">
              <AlertCircle className="ic xs" />
              <span>{fieldError}</span>
            </div>
          )}

          {testResult && (
            <div className={`mq-bm-feedback ${testResult.ok ? "is-ok" : "is-err"}`}>
              {testResult.ok ? (
                <CheckCircle2 className="ic xs" />
              ) : (
                <AlertCircle className="ic xs" />
              )}
              <span>{testResult.message}</span>
            </div>
          )}
        </div>
      </div>

      <div className="modal-f">
        <button
          type="button"
          className="btn sm"
          disabled={testing || saving}
          onClick={() => void handleTest()}
        >
          {testing ? <Loader2 className="ic xs spin" /> : <Plug className="ic xs" />}
          <span>{testing ? "测试中…" : "测试连接"}</span>
        </button>
        <span className="grow" />
        <button type="button" className="btn ghost" disabled={saving} onClick={onClose}>
          取消
        </button>
        <button
          type="button"
          className="btn"
          disabled={saving || testing}
          onClick={() => void handleSave(false)}
        >
          {saving ? "保存中…" : editing ? "保存修改" : "仅保存"}
        </button>
        <button
          type="button"
          className="btn primary"
          disabled={saving || testing || !activeDeviceId}
          onClick={() => void handleSave(true)}
          title={activeDeviceId ? "保存并立即连接到当前设备" : "请先选择一台设备"}
        >
          保存并连接
        </button>
      </div>
    </ModalDialog>
  );
}
