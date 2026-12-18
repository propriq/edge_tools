import { useEffect, useMemo, useRef, useState } from "react";
import {
  Check,
  Copy,
  Cpu,
  Laptop,
  Plus,
  RefreshCw,
  Settings2,
  Unplug,
  X,
} from "lucide-react";
import { writeClipboardText } from "../../core/clipboard";
import {
  formatLeaseSummary,
  getDeviceHue,
  parseQuickHostInput,
} from "../../core/deviceAccent";
import { describeRuntime } from "../../core/runtimeHelpers";
import { collectLeaves } from "../../core/splitTree";
import type { DeviceRecord } from "../../core/types";
import { useWorkbenchStore } from "../../store/useWorkbenchStore";
import { JumpHostPicker } from "../devices/JumpHostPicker";
import {
  buildSshCommand,
  findSameEndpointDevices,
  getBoardShortLabel,
  partitionExternalJumpCandidates,
  resolveRobotBoardGroup,
} from "./boardTopology";
import { TopologyDiagram } from "./TopologyDiagram";

interface ConnectionControlCardProps {
  device: DeviceRecord;
  onClose?: () => void;
}

function statusDotClass(dotClass: string): string {
  if (dotClass === "ok") return "live";
  if (dotClass === "idle") return "cool";
  return dotClass;
}

export function ConnectionControlCard({
  device,
  onClose,
}: ConnectionControlCardProps) {
  const devices = useWorkbenchStore((s) => s.devices);
  const boardPresets = useWorkbenchStore((s) => s.boardPresets);
  const runtimes = useWorkbenchStore((s) => s.runtimes);
  const poolStats = useWorkbenchStore((s) => s.poolStats);
  const rt = runtimes[device.id];

  const activateRoute = useWorkbenchStore((s) => s.activateRoute);
  const upsertRoute = useWorkbenchStore((s) => s.upsertRoute);
  const selectDevice = useWorkbenchStore((s) => s.selectDevice);
  const retryDevice = useWorkbenchStore((s) => s.retryDevice);
  const disconnectDevice = useWorkbenchStore((s) => s.disconnectDevice);
  const updateDevice = useWorkbenchStore((s) => s.updateDevice);
  const setDeviceModal = useWorkbenchStore((s) => s.setDeviceModal);
  const setSettingsOpen = useWorkbenchStore((s) => s.setSettingsOpen);
  const createTerminalTab = useWorkbenchStore((s) => s.createTerminalTab);
  const splitTerminalPane = useWorkbenchStore((s) => s.splitTerminalPane);
  const focusTerminalPane = useWorkbenchStore((s) => s.focusTerminalPane);
  const toggleTerminal = useWorkbenchStore((s) => s.toggleTerminal);
  const toast = useWorkbenchStore((s) => s.toast);

  const [addingProfile, setAddingProfile] = useState(false);
  const [profName, setProfName] = useState("");
  const [profHost, setProfHost] = useState("");
  const [profJumpId, setProfJumpId] = useState("");
  const [profSaving, setProfSaving] = useState(false);
  const [copiedSsh, setCopiedSsh] = useState(false);

  const profNameRef = useRef<HTMLInputElement>(null);

  const boardGroup = useMemo(
    () => resolveRobotBoardGroup(device, devices),
    [device, devices],
  );
  const { host } = boardGroup;

  const sameEndpointOthers = useMemo(
    () => findSameEndpointDevices(device, devices),
    [device, devices],
  );
  const sshCommand = useMemo(
    () => buildSshCommand(device, devices),
    [device, devices],
  );
  const { jumpHosts } = useMemo(
    () => partitionExternalJumpCandidates(devices, host.id),
    [devices, host.id],
  );

  useEffect(() => {
    setAddingProfile(false);
    setCopiedSsh(false);
  }, [host.id]);

  useEffect(() => {
    if (!addingProfile) return undefined;
    const raf = requestAnimationFrame(() => profNameRef.current?.focus());
    return () => cancelAnimationFrame(raf);
  }, [addingProfile]);

  const display = describeRuntime(device, rt);
  const hue = getDeviceHue(host.id);
  const isCompanionActive = device.id !== host.id;
  const currentBoardLabel = getBoardShortLabel(device, host);
  const isConnecting =
    rt?.phase.phase === "connecting" || rt?.phase.phase === "reconnecting";
  const isFlowing = display.isLive || isConnecting;
  const hasMultiProfiles = host.kind !== "local" && host.routes.length >= 2;

  const statusSummary =
    rt?.phase.phase === "active" && rt.phase.latencyMs > 0
      ? `已连接 · ${rt.phase.latencyMs}ms`
      : display.shortText;

  const leaseSummary = formatLeaseSummary(rt?.leases, rt?.connEpoch ?? 0);

  const activeRoute = device.routes.find((r) => r.isActive);
  const currentHostText = (activeRoute?.host || device.host || "").trim();
  const failureReason =
    rt?.phase.phase === "offline"
      ? rt.phase.reason
      : rt?.phase.phase === "reconnecting"
        ? rt.phase.reason
        : null;

  const startAddProfile = () => {
    const hostActive = host.routes.find((r) => r.isActive);
    const defaultHostIp = (hostActive?.host || host.host || "").trim();
    const defaultJump =
      !host.jumpDeviceId && jumpHosts[0] ? jumpHosts[0].id : "";
    setProfName(defaultJump && jumpHosts[0] ? `经 ${jumpHosts[0].name}` : "备用直连");
    setProfHost(defaultHostIp);
    setProfJumpId(defaultJump);
    setAddingProfile(true);
  };

  const handleSaveProfile = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanName = profName.trim();
    const parsed = parseQuickHostInput(profHost);
    if (!cleanName || !parsed || !parsed.host) {
      toast("请填写方案名和完整 IP", "例如：经办公跳板 / 192.168.1.100", "warn");
      return;
    }
    setProfSaving(true);
    try {
      const saved = await upsertRoute({
        deviceId: host.id,
        name: cleanName,
        host: parsed.host,
        port: parsed.port ?? host.port ?? 22,
        username: host.username,
        authType: host.authType,
        keyPath: host.authType === "key" ? host.keyPath : "",
        jumpDeviceId: profJumpId || null,
        isActive: true,
      });
      if (saved) {
        setAddingProfile(false);
      }
    } finally {
      setProfSaving(false);
    }
  };

  const handleChangeHostJump = async (nextJumpId: string | null) => {
    await updateDevice(host.id, { jumpDeviceId: nextJumpId }, true);
    const jumpName = nextJumpId
      ? devices.find((d) => d.id === nextJumpId)?.name || "跳板机"
      : null;
    toast(
      jumpName ? `已切换为经 ${jumpName}` : "已切换为直连",
      `${host.name}${boardGroup.companions.length > 0 ? " 及机内子板已同步更新链路" : ""}`,
      "ok",
    );
  };

  const handleSaveBoardIp = async (board: DeviceRecord, rawInput: string) => {
    const parsed = parseQuickHostInput(rawInput);
    if (!parsed) return;
    const bRoute = board.routes.find((r) => r.isActive);
    const prevHost = (bRoute?.host || board.host || "").trim();
    const prevPort = bRoute?.port ?? board.port ?? 22;
    const hostChanged = parsed.host !== prevHost;
    const portChanged = parsed.port !== undefined && parsed.port !== prevPort;
    if (!hostChanged && !portChanged) return;

    const patch: { host: string; port?: number } = { host: parsed.host };
    if (parsed.port !== undefined) patch.port = parsed.port;
    await updateDevice(board.id, patch, true);
    toast(
      "已更新地址并重连",
      `${getBoardShortLabel(board, host)} → ${parsed.port ? `${parsed.host}:${parsed.port}` : parsed.host}`,
      "ok",
    );
  };

  const handleCopySsh = () => {
    if (!sshCommand) return;
    void writeClipboardText(sshCommand)
      .then(() => {
        setCopiedSsh(true);
        toast("已复制 SSH 命令", sshCommand, "ok");
        window.setTimeout(() => setCopiedSsh(false), 1800);
      })
      .catch(() => toast("复制失败", "剪贴板权限受限", "warn"));
  };

  const openSideBySideTerminal = (targetBoard: DeviceRecord) => {
    const ownerId = device.id;
    let tw = useWorkbenchStore.getState().termWorkspaces[ownerId];
    if (!tw || tw.tabs.length === 0) {
      createTerminalTab(ownerId);
      tw = useWorkbenchStore.getState().termWorkspaces[ownerId];
    }
    const tab = tw?.tabs.find((t) => t.id === tw.activeTabId) || tw?.tabs[0];
    if (tw && tab) {
      const leaves = collectLeaves(tab.root);
      const existing = leaves.find((l) => l.deviceId === targetBoard.id);
      if (existing) {
        if (!tw.open) toggleTerminal(ownerId);
        focusTerminalPane(ownerId, tab.id, existing.id);
      } else {
        const anchorLeaf =
          leaves.find((l) => l.id === tab.focusPaneId) || leaves[leaves.length - 1];
        if (anchorLeaf) {
          splitTerminalPane(ownerId, tab.id, anchorLeaf.id, "right", targetBoard.id);
        }
      }
    }
    toast(
      "已并排打开终端",
      `${getBoardShortLabel(device, host)} ｜ ${getBoardShortLabel(targetBoard, host)}`,
      "ok",
    );
    onClose?.();
  };

  return (
    <div
      className={`topo-card ${isConnecting ? "is-ing" : ""} ${
        !isFlowing ? "is-still" : ""
      }`}
      style={{ ["--dh" as string]: hue }}
    >
      {/* Header: Robot title + optional "+ 备用方案" trigger + live status pill */}
      <div className="tp-head">
        <span className={`st-dot ${statusDotClass(display.dotClass)}`} />
        <span className="tp-name" title={device.name}>
          {isCompanionActive ? `${host.name} · ${currentBoardLabel}` : host.name}
        </span>
        {host.kind !== "local" && !hasMultiProfiles && !addingProfile && (
          <button
            type="button"
            className="tp-hd-prof-btn"
            title="为整机新增一套独立的备用连接方案（如直连 / 跳板切换）"
            onClick={startAddProfile}
          >
            <Plus className="ic xs" />
            <span>备用方案</span>
          </button>
        )}
        <span className={`tp-status-pill tone-${display.dotClass}`}>
          {statusSummary}
        </span>
      </div>

      {/* Top Independent Connection Profile Switcher (owned by host, only visible when >= 2 routes) */}
      {hasMultiProfiles && (
        <div className="tp-prof-bar" role="radiogroup" aria-label="整机外部连接方案">
          <div className="tp-prof-tabs">
            {host.routes.map((route) => {
              const jName = route.jumpDeviceId
                ? devices.find((x) => x.id === route.jumpDeviceId)?.name
                : null;
              return (
                <button
                  key={route.id}
                  type="button"
                  role="radio"
                  aria-checked={route.isActive}
                  className={`tp-prof-tab ${route.isActive ? "is-on" : ""}`}
                  title={`${route.name} · ${jName ? `经 ${jName}` : "直连"} · ${route.host}:${route.port}`}
                  onClick={() => {
                    if (!route.isActive) {
                      void activateRoute(host.id, route.id);
                    }
                  }}
                >
                  <span className="tp-prof-dot" aria-hidden="true" />
                  <span>{route.name}</span>
                </button>
              );
            })}
          </div>
          {!addingProfile && (
            <button
              type="button"
              className="tp-prof-add"
              title="新增独立连接方案"
              onClick={startAddProfile}
            >
              <Plus className="ic xs" />
              <span>方案</span>
            </button>
          )}
        </div>
      )}

      {/* In-Place Backup Profile Adder right below header / profile bar */}
      {addingProfile && host.kind !== "local" && (
        <form
          className="tp-prof-form"
          onSubmit={(e) => void handleSaveProfile(e)}
        >
          <input
            ref={profNameRef}
            className="tp-ip-in"
            style={{ flex: "0.95 1 0" }}
            value={profName}
            onChange={(e) => setProfName(e.target.value)}
            placeholder="方案名，如 经跳板"
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                e.stopPropagation();
                setAddingProfile(false);
              }
            }}
          />
          <input
            className="tp-ip-in"
            style={{ flex: "1.05 1 0" }}
            value={profHost}
            onChange={(e) => setProfHost(e.target.value)}
            placeholder="主控 IP"
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                e.stopPropagation();
                setAddingProfile(false);
              }
            }}
          />
          <div className="tp-prof-jump">
            <JumpHostPicker
              value={profJumpId}
              onChange={setProfJumpId}
              devices={devices}
              excludeDeviceId={host.id}
              compact
              zIndex={95}
              align="right"
              width={260}
            />
          </div>
          <button
            type="submit"
            className="tp-ip-act is-ok"
            disabled={profSaving || !profName.trim() || !profHost.trim()}
            title="保存并启用此方案"
          >
            <Check className="ic xs" />
          </button>
          <button
            type="button"
            className="tp-ip-act"
            title="取消"
            onClick={() => setAddingProfile(false)}
          >
            <X className="ic xs" />
          </button>
        </form>
      )}

      {/* Main Single Unified Diagram */}
      {device.kind === "local" ? (
        <div className="tp-local-card">
          <div className="tp-local-box">
            <Laptop className="ic xs" />
          </div>
          <div className="tp-wdirect">
            <div className="tp-wsolid is-flow" />
          </div>
          <div className="tp-bnode is-act" style={{ flex: 1, cursor: "default" }}>
            <Cpu className="ic xs" />
            <div className="tp-bnode-col">
              <div className="tp-bnode-top">
                <span className="tp-bnode-name">localhost</span>
                <span className="tp-bnode-badge">本机</span>
              </div>
              <div className="tp-bnode-sub">本机日志与终端环境</div>
            </div>
          </div>
        </div>
      ) : (
        <TopologyDiagram
          activeDevice={device}
          boardGroup={boardGroup}
          allDevices={devices}
          boardPresets={boardPresets}
          runtimes={runtimes}
          isFlowing={isFlowing}
          isConnecting={isConnecting}
          onChangeHostJump={handleChangeHostJump}
          onSaveBoardIp={handleSaveBoardIp}
          onSelectDevice={(targetId, closeAfter) => {
            if (closeAfter) onClose?.();
            void selectDevice(targetId);
          }}
          onEditDevice={(targetId, opts) => {
            onClose?.();
            setDeviceModal({
              open: true,
              editId: targetId,
              openAdvanced: opts?.openAdvanced,
            });
          }}
          onOpenSideBySideTerminal={openSideBySideTerminal}
          onBoardCreated={() => onClose?.()}
          onOpenFullAddBoard={(draft) => {
            onClose?.();
            setDeviceModal({
              open: true,
              defaultGroupId: host.groupId,
              defaultHostDeviceId: host.id,
              defaultBoardRole: draft.role,
              defaultHost: draft.host,
              defaultPort: draft.port,
              defaultUsername: draft.username,
              defaultPassword: draft.password,
              defaultLogRoot: draft.logRoot,
              defaultDefaultDir: draft.defaultDir,
            });
          }}
          onManageBoardPresets={() => {
            onClose?.();
            setSettingsOpen(true, "boardPresets");
          }}
        />
      )}

      {/* Clear failure / reconnect diagnostic banner so hop/auth/forwarding issues are immediately actionable */}
      {failureReason && (
        <div
          className={`tp-err-note ${rt?.phase.phase === "reconnecting" ? "is-warn" : ""}`}
          title={failureReason}
        >
          {failureReason}
        </div>
      )}

      {/* Quiet same-IP hardware isolation note for factory 192.168.123.x fleets */}
      {sameEndpointOthers.length > 0 && currentHostText && (
        <div className="tp-iso-hint">
          另有 {sameEndpointOthers.length} 台设备同用 {currentHostText}，会话与凭据按设备隔离；插拔换机点「重连」即可刷新。
        </div>
      )}

      {/* Clean Bottom Action Bar */}
      <div className="tp-actions">
        <button
          type="button"
          className="topo-btn"
          title="强制重新建立 SSH 连接（换插同 IP 机器时可立即刷新）"
          onClick={() => {
            onClose?.();
            void retryDevice(device.id);
          }}
        >
          <RefreshCw className="ic xs" />
          <span>重连</span>
        </button>

        {rt?.hasTransport && (
          <button
            type="button"
            className="topo-btn"
            onClick={() => {
              onClose?.();
              void disconnectDevice(device.id);
            }}
            title="释放连接资源"
          >
            <Unplug className="ic xs" />
            <span>释放</span>
          </button>
        )}

        {sshCommand && (
          <button
            type="button"
            className={`topo-btn icon-only ${copiedSsh ? "is-ok" : ""}`}
            title={`复制命令行：${sshCommand}`}
            onClick={handleCopySsh}
          >
            {copiedSsh ? <Check className="ic xs" /> : <Copy className="ic xs" />}
          </button>
        )}

        <button
          type="button"
          className="topo-btn icon-only"
          title="编辑完整设备配置"
          onClick={() => {
            onClose?.();
            setDeviceModal({ open: true, editId: device.id });
          }}
        >
          <Settings2 className="ic xs" />
        </button>
      </div>

      {/* Whisper-quiet footer */}
      <div className="tp-foot">
        <span className="tp-foot-lease" title={leaseSummary}>
          {leaseSummary}
        </span>
        <button
          type="button"
          className="tp-pool-link"
          onClick={() => {
            onClose?.();
            setSettingsOpen(true, "connection");
          }}
          title="调整连接池与保活策略"
        >
          活跃 {poolStats.activeCount} · 保温 {poolStats.warmCount}/{poolStats.maxWarmDevices}
          {poolStats.coolCount > 0 ? ` · 休眠 ${poolStats.coolCount}` : ""}
        </button>
      </div>
    </div>
  );
}
