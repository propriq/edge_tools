import { useMemo, useRef, useState } from "react";
import {
  Braces,
  Check,
  ChevronDown,
  Copy,
  Database,
  Diff,
  Link2,
  Lock,
  PanelLeft,
  Pause,
  Play,
  Plug,
  RefreshCw,
  Search,
  Send,
  Settings2,
  Star,
  Unplug,
  X,
} from "lucide-react";
import { Popover } from "../../core/Popover";
import { formatBytes } from "../../core/runtimeHelpers";
import type {
  DeviceGroup,
  DeviceMqttProfile,
  DeviceRecord,
  MqttBrokerRecord,
  MqttDeviceSummary,
} from "../../core/types";
import { MqttTypographyPopover } from "./MqttTypographyPopover";
import {
  formatBrokerEndpoint,
  resolveDefaultBroker,
  type MqttJsonFoldMode,
  type MqttLayoutMode,
} from "./mqttHelpers";

interface MqttHeaderProps {
  devices: DeviceRecord[];
  deviceGroups: DeviceGroup[];
  activeDevice: DeviceRecord | null;
  connectedDeviceIds: Set<string>;
  summaryByDev?: Record<string, MqttDeviceSummary>;
  brokers: MqttBrokerRecord[];
  activeProfile?: DeviceMqttProfile;
  effectiveBrokerId: string;
  activeSummary?: MqttDeviceSummary;
  followMainDevice: boolean;
  autoConnectOnSwitch: boolean;
  railOpen: boolean;
  layoutMode: MqttLayoutMode;
  paused: boolean;
  pausedPendingCount: number;
  prettyJson: boolean;
  jsonFoldMode: MqttJsonFoldMode;
  diffEnabled: boolean;
  publishOpen: boolean;
  runningPeriodicCount: number;
  connecting: boolean;
  msgFontSize: number;
  railFontSize: number;
  fontWeight: number;
  monoFont: string;
  onChangeMsgFontSize: (size: number) => void;
  onChangeRailFontSize: (size: number) => void;
  onChangeFontWeight: (weight: number) => void;
  onChangeMonoFont: (fontId: string) => void;
  onChangeJsonFoldMode: (mode: MqttJsonFoldMode) => void;
  onResetTypography: () => void;
  onOpenHistoryModal: () => void;
  onToggleRail: () => void;
  onSelectDevice: (deviceId: string) => void;
  onToggleFollowMain: () => void;
  onToggleAutoConnect: () => void;
  onSelectBrokerAndApply: (brokerId: string) => void;
  onSetDefaultBroker: (brokerId: string) => void;
  onSaveClientId: (clientId: string, reconnectNow?: boolean) => void;
  onToggleConnect: () => void;
  onToggleDeviceConnection?: (deviceId: string, currentlyConnected: boolean) => void;
  onDisconnectAll?: () => void;
  onOpenBrokerModal: () => void;
  onChangeLayoutMode: (mode: MqttLayoutMode) => void;
  onTogglePrettyJson: () => void;
  onTogglePaused: () => void;
  onToggleDiff: () => void;
  onTogglePublish: () => void;
  onOpenPeriodicTasks: () => void;
  onStopAllPeriodic: () => void;
  onCopy: (text: string, label: string) => void;
}

export function MqttHeader({
  devices,
  deviceGroups,
  activeDevice,
  connectedDeviceIds,
  summaryByDev,
  brokers,
  activeProfile,
  effectiveBrokerId,
  activeSummary,
  followMainDevice,
  autoConnectOnSwitch,
  railOpen,
  layoutMode,
  paused,
  pausedPendingCount,
  prettyJson,
  jsonFoldMode,
  diffEnabled,
  publishOpen,
  runningPeriodicCount,
  connecting,
  msgFontSize,
  railFontSize,
  fontWeight,
  monoFont,
  onChangeMsgFontSize,
  onChangeRailFontSize,
  onChangeFontWeight,
  onChangeMonoFont,
  onChangeJsonFoldMode,
  onResetTypography,
  onOpenHistoryModal,
  onToggleRail,
  onSelectDevice,
  onToggleFollowMain,
  onToggleAutoConnect,
  onSelectBrokerAndApply,
  onSetDefaultBroker,
  onSaveClientId,
  onToggleConnect,
  onToggleDeviceConnection,
  onDisconnectAll,
  onOpenBrokerModal,
  onChangeLayoutMode,
  onTogglePrettyJson,
  onTogglePaused,
  onToggleDiff,
  onTogglePublish,
  onOpenPeriodicTasks,
  onStopAllPeriodic,
  onCopy,
}: MqttHeaderProps) {
  const [devPickerOpen, setDevPickerOpen] = useState(false);
  const [devSearch, setDevSearch] = useState("");
  const devBtnRef = useRef<HTMLButtonElement>(null);

  const [connCardOpen, setConnCardOpen] = useState(false);
  const connBtnRef = useRef<HTMLButtonElement>(null);
  const [clientIdDraft, setClientIdDraft] = useState("");

  const activeBroker = brokers.find((b) => b.id === effectiveBrokerId) || null;
  const defaultBrokerId = resolveDefaultBroker(brokers)?.id || "";
  const isConnActive =
    activeSummary?.state === "connected" ||
    activeSummary?.state === "connecting" ||
    activeSummary?.state === "reconnecting";

  const connDotClass =
    activeSummary?.state === "connected"
      ? "ok"
      : activeSummary?.state === "connecting" || activeSummary?.state === "reconnecting"
        ? "connecting"
        : activeSummary?.state === "error"
          ? "err"
          : "idle";

  const connLabel =
    activeSummary?.state === "connected"
      ? "已连接"
      : activeSummary?.state === "connecting"
        ? "连接中…"
        : activeSummary?.state === "reconnecting"
          ? "重连中…"
          : activeSummary?.state === "error"
            ? "连接错误"
            : "未连接";

  const groupNameById = useMemo(
    () => new Map(deviceGroups.map((g) => [g.id, g.name])),
    [deviceGroups],
  );

  const sortedFilteredDevices = useMemo(() => {
    const q = devSearch.trim().toLowerCase();
    const list = q
      ? devices.filter((d) =>
          `${d.name} ${d.host} ${d.boardRole} ${groupNameById.get(d.groupId) || ""}`
            .toLowerCase()
            .includes(q),
        )
      : devices;
    return [...list].sort((a, b) => {
      const aLive = connectedDeviceIds.has(a.id) ? 0 : 1;
      const bLive = connectedDeviceIds.has(b.id) ? 0 : 1;
      return aLive - bLive;
    });
  }, [devices, devSearch, groupNameById, connectedDeviceIds]);

  const savedClientId = (activeProfile?.clientId || "").trim();
  const clientIdDirty = clientIdDraft.trim() !== savedClientId;

  const handleBrokerButtonClick = () => {
    if (brokers.length === 0) {
      onOpenBrokerModal();
      return;
    }
    setClientIdDraft(activeProfile?.clientId || "");
    setConnCardOpen((v) => !v);
  };

  return (
    <header className="mq-header">
      <div className="mq-h-left">
        <button
          type="button"
          className={`mq-hbtn is-icon ${railOpen ? "is-on" : ""}`}
          onClick={onToggleRail}
          title={railOpen ? "收起左侧订阅轨 (⌘\\)" : "展开左侧订阅轨 (⌘\\)"}
        >
          <PanelLeft className="ic xs" />
        </button>

        <button
          ref={devBtnRef}
          type="button"
          className={`mq-dev-btn ${devPickerOpen ? "is-open" : ""}`}
          onClick={() => setDevPickerOpen((v) => !v)}
          title="切换或管理多设备并发 MQTT 连接（关闭窗口或切设备仍保持后台收包）"
        >
          <span className="mq-dev-name">{activeDevice?.name || "选择设备"}</span>
          {connectedDeviceIds.size > 1 && (
            <span className="mq-dev-live-cnt mono" title={`当前共 ${connectedDeviceIds.size} 台设备同时在线收包`}>
              {connectedDeviceIds.size}在线
            </span>
          )}
          <ChevronDown className="ic xs muted" />
        </button>

        <button
          type="button"
          className={`mq-follow-btn ${followMainDevice ? "" : "is-locked"}`}
          onClick={onToggleFollowMain}
          title={
            followMainDevice
              ? "已开启跟随主窗口切换设备（点击切回独立多设备模式）"
              : "独立多设备模式：主窗口切设备不打断当前 MQTT 视图（点击可开启跟随主窗口）"
          }
        >
          {followMainDevice ? <Link2 className="ic xs" /> : <Lock className="ic xs" />}
          {followMainDevice && <span>跟随中</span>}
        </button>

        <Popover
          open={devPickerOpen}
          anchorRef={devBtnRef}
          onClose={() => {
            setDevPickerOpen(false);
            setDevSearch("");
          }}
          width={344}
          align="left"
        >
          <div className="mq-dev-pop-head">
            <span className="mq-dev-pop-stat">
              <span
                className={`dot ${connectedDeviceIds.size > 0 ? "ok" : "idle"}`}
                style={{ width: 6, height: 6 }}
              />
              <span>
                {connectedDeviceIds.size > 0
                  ? `${connectedDeviceIds.size} 台设备正在后台收包`
                  : "暂无活跃 MQTT 连接"}
              </span>
            </span>
            {connectedDeviceIds.size > 0 && onDisconnectAll && (
              <button
                type="button"
                className="mq-dev-discall"
                onClick={() => onDisconnectAll()}
                title="断开全部后台 MQTT 连接"
              >
                <Unplug className="ic xs" />
                <span>全部断开</span>
              </button>
            )}
          </div>
          <div className="jump-search">
            <Search className="ic xs" />
            <input
              autoFocus
              value={devSearch}
              onChange={(e) => setDevSearch(e.target.value)}
              placeholder="搜索设备名称 / IP / 分组…"
            />
            {devSearch && (
              <button type="button" className="mini" onClick={() => setDevSearch("")}>
                <X className="ic xs" />
              </button>
            )}
          </div>
          <div className="jump-list">
            {sortedFilteredDevices.length === 0 ? (
              <div className="pop-empty">无匹配设备</div>
            ) : (
              sortedFilteredDevices.map((d) => {
                const isCur = d.id === activeDevice?.id;
                const isLive = connectedDeviceIds.has(d.id);
                const devSummary = summaryByDev?.[d.id];
                const buffered = devSummary?.retainedMsgs ?? 0;
                return (
                  <div key={d.id} className={`mq-dev-row ${isCur ? "is-on" : ""}`}>
                    <button
                      type="button"
                      className="mq-dev-row-main"
                      onClick={() => {
                        setDevPickerOpen(false);
                        setDevSearch("");
                        onSelectDevice(d.id);
                      }}
                    >
                      <span
                        className={`dot ${isLive ? "ok" : "idle"}`}
                        style={{ width: 6, height: 6 }}
                      />
                      <span className="jump-item-name">{d.name}</span>
                      {buffered > 0 ? (
                        <span className="mq-dev-row-meta mono" title={`已缓冲 ${buffered} 条`}>
                          {buffered}条
                        </span>
                      ) : (
                        <code>{d.host || "本机"}</code>
                      )}
                      {isCur && <Check className="ic xs" />}
                    </button>
                    {onToggleDeviceConnection && (
                      <button
                        type="button"
                        className={`mq-dev-row-act ${isLive ? "is-live" : ""}`}
                        title={
                          isLive
                            ? `断开 ${d.name} 的 MQTT 连接`
                            : `后台连接 ${d.name} 并持续收包（不切换当前视图）`
                        }
                        onClick={(e) => {
                          e.stopPropagation();
                          onToggleDeviceConnection(d.id, isLive);
                        }}
                      >
                        {isLive ? <Unplug className="ic xs" /> : <Plug className="ic xs" />}
                      </button>
                    )}
                  </div>
                );
              })
            )}
          </div>
        </Popover>

        <span className="mq-h-sep" aria-hidden="true" />

        <button
          ref={connBtnRef}
          type="button"
          className={`mq-broker-trigger ${connCardOpen ? "is-open" : ""}`}
          onClick={handleBrokerButtonClick}
          title={
            activeSummary?.error ||
            (brokers.length === 0
              ? "新建 MQTT Broker 档案"
              : "展开 Broker 连接控制卡（切换 Broker / Client ID / 自动连接）")
          }
        >
          <span className={`dot ${connDotClass}`} style={{ width: 6.5, height: 6.5 }} />
          <span className="mq-broker-name">
            {activeBroker ? activeBroker.name : "配置 Broker"}
          </span>
          {activeBroker && (
            <span className="mq-broker-addr mono">
              {activeBroker.host}:{activeBroker.port}
            </span>
          )}
          {activeBroker?.viaDeviceSsh && <span className="mq-ssh-tag">SSH</span>}
          {activeBroker?.protocolVersion === "5.0" && (
            <span className="mq-bm-badge is-v5">v5</span>
          )}
          {activeSummary?.state === "reconnecting" && (
            <span className="mq-conn-hint">重连中…</span>
          )}
          <ChevronDown className="ic xs muted" />
        </button>

        {activeBroker && !isConnActive && (
          <button
            type="button"
            className="mq-connect-quick"
            disabled={connecting || !activeDevice}
            onClick={onToggleConnect}
            title="连接当前 Broker"
          >
            <Plug className="ic xs" />
            <span>{connecting ? "连接中…" : "连接"}</span>
          </button>
        )}

        <Popover
          open={connCardOpen}
          anchorRef={connBtnRef}
          onClose={() => setConnCardOpen(false)}
          width={356}
          align="left"
        >
          <div className="mq-conn-card">
            <div className="mq-cc-head">
              <span className="mq-cc-title">
                <span className={`dot ${connDotClass}`} style={{ width: 6.5, height: 6.5 }} />
                <span>{connLabel}</span>
                {activeBroker && (
                  <span className="muted small">
                    · MQTT {activeBroker.protocolVersion || "3.1.1"}
                  </span>
                )}
              </span>
              <button
                type="button"
                className="mq-hbtn"
                onClick={() => {
                  setConnCardOpen(false);
                  onOpenBrokerModal();
                }}
              >
                <Settings2 className="ic xs" />
                <span>管理档案</span>
              </button>
            </div>

            {activeBroker && (
              <div className="mq-cc-topo mono">
                <span>本机</span>
                <span className={`mq-cc-line ${isConnActive ? "is-live" : ""}`} />
                {activeBroker.viaDeviceSsh && (
                  <>
                    <span className="mq-cc-hop">SSH · {activeDevice?.name || "设备"}</span>
                    <span className={`mq-cc-line ${isConnActive ? "is-live" : ""}`} />
                  </>
                )}
                <span className="mq-cc-dst">{formatBrokerEndpoint(activeBroker)}</span>
              </div>
            )}

            {activeSummary?.error && (
              <div className="mq-cc-err">{activeSummary.error}</div>
            )}

            {activeSummary?.activeClientId && isConnActive && (
              <div className="mq-cc-active-cid">
                <span className="muted small">当前 Client ID</span>
                <button
                  type="button"
                  className="mq-cc-cid-copy mono"
                  title="点击复制实际连接使用的 Client ID"
                  onClick={() => onCopy(activeSummary.activeClientId!, "Client ID")}
                >
                  <span>{activeSummary.activeClientId}</span>
                  <Copy className="ic xs" />
                </button>
              </div>
            )}

            <div className="mq-cc-list">
              {brokers.map((b) => {
                const isCur = b.id === effectiveBrokerId;
                const isDef = b.id === defaultBrokerId;
                return (
                  <div key={b.id} className={`mq-cc-row ${isCur ? "is-on" : ""}`}>
                    <button
                      type="button"
                      className="mq-cc-row-main"
                      onClick={() => {
                        setConnCardOpen(false);
                        onSelectBrokerAndApply(b.id);
                      }}
                    >
                      <span className="mq-cc-row-name">
                        <span className="mq-cc-row-label">{b.name}</span>
                        {isDef && <span className="mq-default-tag">默认</span>}
                        {b.viaDeviceSsh && <span className="mq-ssh-tag">SSH</span>}
                      </span>
                      <code>
                        {b.host}:{b.port}
                      </code>
                      {isCur && <Check className="ic xs mq-cc-row-check" />}
                    </button>
                    {brokers.length > 1 && (
                      <button
                        type="button"
                        className={`mq-cc-row-star ${isDef ? "is-default" : ""}`}
                        disabled={isDef}
                        title={
                          isDef
                            ? "当前默认 Broker（新设备优先使用）"
                            : "设为默认 Broker（新设备优先使用）"
                        }
                        onClick={(e) => {
                          e.stopPropagation();
                          onSetDefaultBroker(b.id);
                        }}
                      >
                        <Star className="ic xs" fill={isDef ? "currentColor" : "none"} />
                      </button>
                    )}
                  </div>
                );
              })}
            </div>

            <div className="mq-cc-cid">
              <label>设备 Client ID</label>
              <input
                value={clientIdDraft}
                onChange={(e) => setClientIdDraft(e.target.value)}
                placeholder={
                  activeBroker?.clientId
                    ? `默认继承：${activeBroker.clientId}`
                    : "留空自动生成"
                }
                onKeyDown={(e) => {
                  if (e.key === "Enter" && clientIdDirty) {
                    onSaveClientId(clientIdDraft.trim(), isConnActive);
                  }
                }}
              />
              {clientIdDirty && (
                <button
                  type="button"
                  className="btn xs soft"
                  title={isConnActive ? "保存并立即重连生效" : "保存此设备的 Client ID 覆盖"}
                  onClick={() => onSaveClientId(clientIdDraft.trim(), isConnActive)}
                >
                  {isConnActive ? <RefreshCw className="ic xs" /> : <Check className="ic xs" />}
                  <span>{isConnActive ? "重连" : "保存"}</span>
                </button>
              )}
            </div>

            <div className="mq-cc-foot">
              <label className="route-check" title="切换设备时若已配置 Broker 自动连接">
                <input
                  type="checkbox"
                  checked={autoConnectOnSwitch}
                  onChange={onToggleAutoConnect}
                />
                <span>切设备自动连接</span>
              </label>
              <button
                type="button"
                className={`btn xs ${isConnActive ? "" : "primary"}`}
                disabled={connecting || !activeDevice}
                onClick={() => {
                  setConnCardOpen(false);
                  onToggleConnect();
                }}
              >
                {isConnActive ? (
                  <>
                    <Unplug className="ic xs" /> 断开
                  </>
                ) : (
                  <>
                    <Plug className="ic xs" /> {connecting ? "连接中…" : "连接"}
                  </>
                )}
              </button>
            </div>
          </div>
        </Popover>
      </div>

      <div className="mq-h-right">
        <div className="mq-mode-tabs" role="tablist" aria-label="视图模式">
          {(
            [
              ["split", "双栏", "通道 A 与通道 B 并排对照"],
              ["merged", "合流", "按时间顺序合并展示所有订阅消息"],
              ["down", "仅 A", "全宽只看通道 A"],
              ["up", "仅 B", "全宽只看通道 B"],
            ] as const
          ).map(([mode, label, tip]) => (
            <button
              key={mode}
              type="button"
              role="tab"
              aria-selected={layoutMode === mode}
              className={`mq-mode-tab ${layoutMode === mode ? "is-on" : ""}`}
              onClick={() => onChangeLayoutMode(mode)}
              title={tip}
            >
              {label}
            </button>
          ))}
        </div>

        <span className="mq-h-sep" aria-hidden="true" />

        <button
          type="button"
          className={`mq-hbtn ${prettyJson ? "is-on" : ""}`}
          onClick={onTogglePrettyJson}
          title={
            prettyJson
              ? `当前为 JSON 展开视图（折叠策略：${
                  jsonFoldMode === "all"
                    ? "全部展开"
                    : jsonFoldMode === "compact"
                      ? "紧凑 20 行"
                      : "智能仅折超长字段"
                }，可在 Aa 中切换；点击切为单行紧凑）`
              : "当前为单行紧凑视图（点击展开 JSON）"
          }
        >
          <Braces className="ic xs" />
          <span>JSON</span>
        </button>

        <button
          type="button"
          className={`mq-hbtn ${diffEnabled ? "is-diff-on" : ""}`}
          onClick={onToggleDiff}
          title="对比上一条同子话题消息，高亮变化字段"
        >
          <Diff className="ic xs" />
          <span>Diff</span>
        </button>

        <button
          type="button"
          className={`mq-hbtn ${paused ? "is-warn" : ""}`}
          onClick={onTogglePaused}
          title={paused ? "恢复界面实时刷新" : "暂停界面刷新（后台持续缓冲）"}
        >
          {paused ? <Play className="ic xs" /> : <Pause className="ic xs" />}
          <span>{paused ? (pausedPendingCount > 0 ? `+${pausedPendingCount}` : "继续") : "暂停"}</span>
        </button>

        <button
          type="button"
          className="mq-hbtn"
          onClick={onOpenHistoryModal}
          title={
            activeSummary?.retainedBytes
              ? `历史消息与缓冲管理（当前缓冲 ${activeSummary.retainedMsgs ?? 0} 条 · ${formatBytes(activeSummary.retainedBytes)}）`
              : "历史消息与缓冲管理（配额 / 按子话题清理 / 导出文件）"
          }
        >
          <Database className="ic xs" />
          <span>历史</span>
        </button>

        <MqttTypographyPopover
          msgFontSize={msgFontSize}
          railFontSize={railFontSize}
          fontWeight={fontWeight}
          monoFont={monoFont}
          jsonFoldMode={jsonFoldMode}
          onChangeMsgFontSize={onChangeMsgFontSize}
          onChangeRailFontSize={onChangeRailFontSize}
          onChangeFontWeight={onChangeFontWeight}
          onChangeMonoFont={onChangeMonoFont}
          onChangeJsonFoldMode={onChangeJsonFoldMode}
          onReset={onResetTypography}
        />

        {runningPeriodicCount > 0 ? (
          <div className={`mq-loop-hpill ${publishOpen ? "is-on" : ""}`}>
            <button
              type="button"
              className="mq-loop-hpill-main"
              onClick={onOpenPeriodicTasks}
              title={`当前有 ${runningPeriodicCount} 路后台循环发送运行中（点击管理循环任务）`}
            >
              <span className="mq-loop-dot is-run" aria-hidden="true" />
              <span>循环中 · {runningPeriodicCount} 路</span>
            </button>
            <button
              type="button"
              className="mq-loop-hpill-stop"
              onClick={onStopAllPeriodic}
              title="一键停止当前设备全部循环任务"
            >
              全停
            </button>
          </div>
        ) : (
          <button
            type="button"
            className={`mq-hbtn ${publishOpen ? "is-on" : ""}`}
            onClick={onTogglePublish}
            title="打开或收起底部消息发送面板"
          >
            <Send className="ic xs" />
            <span>发送</span>
          </button>
        )}
      </div>
    </header>
  );
}
