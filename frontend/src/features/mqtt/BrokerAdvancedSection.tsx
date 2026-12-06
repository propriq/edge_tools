import {
  ChevronDown,
  ChevronRight,
  FolderOpen,
  ShieldAlert,
  SlidersHorizontal,
} from "lucide-react";
import type { MqttProtocolVersion } from "../../core/types";

interface BrokerAdvancedSectionProps {
  open: boolean;
  summary: string;
  isTls: boolean;
  protocolVersion: MqttProtocolVersion;
  activeDeviceName?: string;
  viaDeviceSsh: boolean;
  cleanSession: boolean;
  keepAliveSecs: string;
  tlsInsecure: boolean;
  caCertPath: string;
  clientCertPath: string;
  clientKeyPath: string;
  onToggleOpen: () => void;
  onChangeViaDeviceSsh: (next: boolean) => void;
  onChangeCleanSession: (next: boolean) => void;
  onChangeKeepAliveSecs: (next: string) => void;
  onChangeTlsInsecure: (next: boolean) => void;
  onChangeCaCertPath: (next: string) => void;
  onChangeClientCertPath: (next: string) => void;
  onChangeClientKeyPath: (next: string) => void;
  onPickPemFile: (title: string, onPicked: (path: string) => void) => void;
}

export function BrokerAdvancedSection({
  open,
  summary,
  isTls,
  protocolVersion,
  activeDeviceName,
  viaDeviceSsh,
  cleanSession,
  keepAliveSecs,
  tlsInsecure,
  caCertPath,
  clientCertPath,
  clientKeyPath,
  onToggleOpen,
  onChangeViaDeviceSsh,
  onChangeCleanSession,
  onChangeKeepAliveSecs,
  onChangeTlsInsecure,
  onChangeCaCertPath,
  onChangeClientCertPath,
  onChangeClientKeyPath,
  onPickPemFile,
}: BrokerAdvancedSectionProps) {
  return (
    <div className="mq-bm-adv">
      <button type="button" className="mq-bm-adv-trig" onClick={onToggleOpen}>
        {open ? <ChevronDown className="ic xs" /> : <ChevronRight className="ic xs" />}
        <SlidersHorizontal className="ic xs" />
        <span>高级选项</span>
        <span className="mq-bm-adv-sum">{summary}</span>
      </button>

      {open && (
        <div className="mq-bm-adv-body">
          <div className="mq-bm-checks">
            <label className="route-check">
              <input
                type="checkbox"
                checked={viaDeviceSsh}
                onChange={(e) => onChangeViaDeviceSsh(e.target.checked)}
              />
              <span>
                经当前设备 SSH 隧道转发
                {activeDeviceName ? `（${activeDeviceName}）` : ""}
              </span>
            </label>
            <label className="route-check">
              <input
                type="checkbox"
                checked={cleanSession}
                onChange={(e) => onChangeCleanSession(e.target.checked)}
              />
              <span>
                {protocolVersion === "5.0" ? "Clean Start" : "Clean Session"}
                （关闭则尝试恢复离线会话队列）
              </span>
            </label>
          </div>

          <div className="form-grid mq-bm-ka-row">
            <label className="field">
              <span>Keep-Alive (秒)</span>
              <input
                className="mono"
                type="number"
                min={5}
                max={3600}
                value={keepAliveSecs}
                onChange={(e) => onChangeKeepAliveSecs(e.target.value)}
              />
            </label>
            <div className="field" />
          </div>

          {isTls && (
            <div className="mq-bm-tls-box">
              <label className="route-check">
                <input
                  type="checkbox"
                  checked={tlsInsecure}
                  onChange={(e) => onChangeTlsInsecure(e.target.checked)}
                />
                <ShieldAlert className="ic xs" />
                <span>允许自签名证书（跳过服务端证书校验）</span>
              </label>

              <div className="field">
                <span>
                  CA 证书 PEM <em>（可选，留空使用系统信任库）</em>
                </span>
                <div className="mq-input-addon">
                  <input
                    className="mono"
                    value={caCertPath}
                    onChange={(e) => onChangeCaCertPath(e.target.value)}
                    placeholder="/path/to/ca.crt"
                  />
                  <button
                    type="button"
                    className="mini mq-addon-ic"
                    title="浏览选择 CA 证书"
                    onClick={() => onPickPemFile("选择 CA 证书", onChangeCaCertPath)}
                  >
                    <FolderOpen className="ic xs" />
                  </button>
                </div>
              </div>

              <div className="form-grid">
                <div className="field">
                  <span>
                    客户端证书 <em>（mTLS 可选）</em>
                  </span>
                  <div className="mq-input-addon">
                    <input
                      className="mono"
                      value={clientCertPath}
                      onChange={(e) => onChangeClientCertPath(e.target.value)}
                      placeholder="/path/to/client.crt"
                    />
                    <button
                      type="button"
                      className="mini mq-addon-ic"
                      title="选择客户端证书"
                      onClick={() => onPickPemFile("选择客户端证书", onChangeClientCertPath)}
                    >
                      <FolderOpen className="ic xs" />
                    </button>
                  </div>
                </div>
                <div className="field">
                  <span>
                    客户端私钥 <em>（mTLS 可选）</em>
                  </span>
                  <div className="mq-input-addon">
                    <input
                      className="mono"
                      value={clientKeyPath}
                      onChange={(e) => onChangeClientKeyPath(e.target.value)}
                      placeholder="/path/to/client.key"
                    />
                    <button
                      type="button"
                      className="mini mq-addon-ic"
                      title="选择客户端私钥"
                      onClick={() => onPickPemFile("选择客户端私钥", onChangeClientKeyPath)}
                    >
                      <FolderOpen className="ic xs" />
                    </button>
                  </div>
                </div>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
