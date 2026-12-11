import { memo } from "react";
import {
  ArrowUpCircle,
  Download,
  Folder,
  Globe,
  PanelLeft,
  Radio,
  RotateCw,
  Settings,
  Terminal,
} from "lucide-react";
import { getDeviceHue } from "../../core/deviceAccent";
import { api, extractErrorMessage, isTauriRuntime } from "../../core/ipc";
import { collectLeaves } from "../../core/splitTree";
import { formatTransferPair, formatTransferSpeed } from "../transfer/transferFormat";
import { useWorkbenchStore } from "../../store/useWorkbenchStore";
import { DeviceDock } from "./DeviceDock";

export const TitleBar = memo(function TitleBar() {
  const activeDeviceId = useWorkbenchStore((s) => s.activeDeviceId);
  const device = useWorkbenchStore((s) =>
    s.activeDeviceId ? s.devices.find((d) => d.id === s.activeDeviceId) : undefined,
  );
  const hasAnyDevice = useWorkbenchStore((s) => s.devices.length > 0);
  const runningJob = useWorkbenchStore((s) =>
    s.transfers.find((j) => j.state === "running" || j.state === "queued"),
  );
  const activeJobs = useWorkbenchStore(
    (s) => s.transfers.filter((j) => j.state === "running" || j.state === "queued").length,
  );
  const termOpen = useWorkbenchStore((s) =>
    Boolean(s.activeDeviceId && s.termWorkspaces[s.activeDeviceId]?.open),
  );
  const termPaneCount = useWorkbenchStore((s) => {
    const tw = s.activeDeviceId ? s.termWorkspaces[s.activeDeviceId] : undefined;
    if (!tw) return 0;
    return tw.tabs.reduce((acc, tab) => acc + collectLeaves(tab.root).length, 0);
  });
  const explorerOpen = useWorkbenchStore((s) => s.explorerOpen);
  const fleetHubOpen = useWorkbenchStore((s) => s.fleetHubOpen);
  const fileStudioOpen = useWorkbenchStore((s) => s.fileStudioOpen);
  const browserPopoverOpen = useWorkbenchStore((s) => s.browserPopoverOpen);
  const browserTunnelCount = useWorkbenchStore((s) => s.browserTunnelCount);
  const mqttActiveDeviceIds = useWorkbenchStore((s) => s.mqttActiveDeviceIds);

  const toggleExplorer = useWorkbenchStore((s) => s.toggleExplorer);
  const setFleetHubOpen = useWorkbenchStore((s) => s.setFleetHubOpen);
  const toggleTerminal = useWorkbenchStore((s) => s.toggleTerminal);
  const setFileStudioOpen = useWorkbenchStore((s) => s.setFileStudioOpen);
  const setSettingsOpen = useWorkbenchStore((s) => s.setSettingsOpen);
  const updateHasNew = useWorkbenchStore((s) => Boolean(s.updateState.result?.hasUpdate));
  const updateLatestVer = useWorkbenchStore((s) => s.updateState.result?.latestVersion ?? "");
  const updateDownloading = useWorkbenchStore((s) => s.updateState.downloading);
  const updatePercent = useWorkbenchStore((s) => s.updateState.progress?.percent ?? null);
  const updatePhase = useWorkbenchStore((s) => s.updateState.progress?.phase ?? "");
  const updateReadyToRestart = useWorkbenchStore((s) => s.updateState.readyToRestart);
  const updateDownloaded = useWorkbenchStore((s) => Boolean(s.updateState.downloadedPath));
  const updatePromptOpen = useWorkbenchStore((s) => s.updateState.promptOpen);
  const openUpdatePrompt = useWorkbenchStore((s) => s.openUpdatePrompt);
  const closeUpdatePrompt = useWorkbenchStore((s) => s.closeUpdatePrompt);
  const setBrowserPopoverOpen = useWorkbenchStore((s) => s.setBrowserPopoverOpen);
  const setDeviceModal = useWorkbenchStore((s) => s.setDeviceModal);
  const toast = useWorkbenchStore((s) => s.toast);

  const showUpdatePill =
    updateHasNew || updateDownloading || updateReadyToRestart || updateDownloaded;

  const activeHue = getDeviceHue(activeDeviceId);

  const runningPct =
    runningJob && runningJob.bytesTotal > 0
      ? Math.max(
          8,
          Math.min(100, Math.round((runningJob.bytesDone / runningJob.bytesTotal) * 100)),
        )
      : activeJobs > 0
        ? 45
        : null;

  return (
    <header
      className="titlebar"
      style={{ ["--dev-h" as string]: activeHue }}
    >
      <div className="tb-left">
        <button
          type="button"
          className={`tb-sb-btn ${explorerOpen && !fleetHubOpen ? "is-on" : ""}`}
          onClick={() => {
            if (fleetHubOpen) {
              setFleetHubOpen(false);
              if (!explorerOpen) toggleExplorer();
            } else {
              toggleExplorer();
            }
          }}
          title={explorerOpen && !fleetHubOpen ? "收起侧栏 (⌘\\)" : "展开侧栏 (⌘\\)"}
          aria-pressed={explorerOpen && !fleetHubOpen}
        >
          <PanelLeft className="ic sm" />
        </button>

        <span className="tb-sep-soft" aria-hidden="true" />

        <DeviceDock />
      </div>

      <div className="tb-right">
        <button
          type="button"
          className={`tb-tool ${termOpen ? "is-run" : termPaneCount > 0 ? "is-bg-live" : ""}`}
          onClick={() => {
            if (!device) {
              toast("请先选择或添加设备", "选择一台设备后即可打开终端", "info");
              if (!hasAnyDevice) setDeviceModal({ open: true });
              return;
            }
            if (fleetHubOpen) setFleetHubOpen(false);
            toggleTerminal();
          }}
          title={
            device
              ? termOpen
                ? `收起终端 (⌘\`，已开 ${termPaneCount} 个窗格)`
                : termPaneCount > 0
                  ? `唤出终端 (⌘\`，后台运行 ${termPaneCount} 个会话)`
                  : "打开终端 (⌘`)"
              : "请先选择一台设备"
          }
        >
          <Terminal className="ic sm" />
          {termPaneCount > 1 && <span className="tb-badge">{termPaneCount}</span>}
        </button>

        <button
          type="button"
          className={`tb-tool ${fileStudioOpen ? "is-run" : ""} ${
            runningPct !== null ? "is-xfer" : ""
          }`}
          onClick={() => setFileStudioOpen(!fileStudioOpen)}
          title={
            runningJob
              ? `${runningJob.jobKind === "extract" ? "解压 " : ""}${runningJob.label}${
                  runningJob.jobKind === "extract" ? "" : ` → ${runningJob.dstLabel}`
                }${
                  formatTransferPair(runningJob.bytesDone, runningJob.bytesTotal)
                    ? ` (${formatTransferPair(runningJob.bytesDone, runningJob.bytesTotal)})`
                    : ""
                }${
                  formatTransferSpeed(runningJob.speedBps)
                    ? ` · ${formatTransferSpeed(runningJob.speedBps)}`
                    : ""
                }${activeJobs > 1 ? ` · 共 ${activeJobs} 项进行中` : ""}`
              : "文件与传输工作台 (⌘T)"
          }
        >
          {runningPct !== null && (
            <span
              className="tb-xfill"
              style={{ height: `${runningPct}%` }}
              aria-hidden="true"
            />
          )}
          <Folder className="ic sm" />
        </button>

        <button
          type="button"
          className={`tb-tool ${
            browserPopoverOpen ? "is-run" : browserTunnelCount > 0 ? "is-bg-live" : ""
          }`}
          onClick={() => {
            if (!device) {
              toast("请先选择或添加设备", "选择一台设备后即可打开设备网页", "info");
              if (!hasAnyDevice) setDeviceModal({ open: true });
              return;
            }
            setBrowserPopoverOpen(!browserPopoverOpen);
          }}
          title={
            device
              ? browserTunnelCount > 0
                ? `设备网页与端口隧道（${browserTunnelCount} 个活跃窗口/隧道）`
                : "打开设备 Web 页面"
              : "请先选择一台设备"
          }
        >
          <Globe className="ic sm" />
          {browserTunnelCount > 0 && <span className="tb-badge">{browserTunnelCount}</span>}
        </button>

        <button
          type="button"
          className={`tb-tool ${
            device && mqttActiveDeviceIds.includes(device.id)
              ? "is-bg-live"
              : mqttActiveDeviceIds.length > 0
                ? "is-bg-live"
                : ""
          }`}
          onClick={() => {
            if (!device) {
              toast("请先选择或添加设备", "选择一台设备后即可打开 MQTT 调试台", "info");
              if (!hasAnyDevice) setDeviceModal({ open: true });
              return;
            }
            if (!isTauriRuntime()) {
              toast("桌面端功能", "请在 Tauri 桌面应用中使用内置 MQTT 独立窗口", "info");
              return;
            }
            void api.openMqttWindow(device.id).catch((err) => {
              toast("打开 MQTT 窗口失败", extractErrorMessage(err), "warn");
            });
          }}
          onContextMenu={(e) => {
            if (mqttActiveDeviceIds.length === 0 || !isTauriRuntime()) return;
            e.preventDefault();
            void api
              .mqttDisconnectAll()
              .then(() => {
                toast("已断开全部后台 MQTT 连接", undefined, "info");
              })
              .catch((err) => {
                toast("断开全部 MQTT 失败", extractErrorMessage(err), "warn");
              });
          }}
          title={
            device
              ? mqttActiveDeviceIds.length > 0
                ? `MQTT 后台接收中（${mqttActiveDeviceIds.length} 台设备在线）· 左键打开 · 右键断开全部`
                : "打开独立 MQTT 调试窗口"
              : "请先选择一台设备"
          }
        >
          <Radio className="ic sm" />
          {mqttActiveDeviceIds.length > 0 && (
            <span className="tb-badge">{mqttActiveDeviceIds.length}</span>
          )}
        </button>

        <span className="tb-sep" />

        {showUpdatePill && (
          <button
            type="button"
            className={`tb-upd-pill ${
              updateReadyToRestart || updateDownloaded
                ? "is-ready"
                : updateDownloading
                  ? "is-busy"
                  : ""
            } ${updatePromptOpen ? "is-open" : ""}`}
            onClick={() => (updatePromptOpen ? closeUpdatePrompt() : openUpdatePrompt())}
            title={
              updateReadyToRestart
                ? `新版本 v${updateLatestVer} 已就绪 · 点击查看并重启生效`
                : updateDownloading
                  ? `正在更新至 v${updateLatestVer} · 点击查看进度`
                  : updateDownloaded
                    ? `新版本 v${updateLatestVer} 安装包已下载 · 点击打开安装`
                    : `发现新版本 v${updateLatestVer} · 点击查看更新内容`
            }
            aria-pressed={updatePromptOpen}
          >
            {updateDownloading && (
              <span
                className="tb-upd-bar"
                style={{
                  width: `${Math.max(10, Math.min(100, updatePercent ?? 18))}%`,
                }}
                aria-hidden="true"
              />
            )}
            {updateReadyToRestart ? (
              <RotateCw className="ic xs" />
            ) : updateDownloading ? (
              <Download className="ic xs" />
            ) : (
              <ArrowUpCircle className="ic xs" />
            )}
            <span>
              {updateReadyToRestart
                ? "重启更新"
                : updateDownloading
                  ? updatePhase === "installing"
                    ? "安装中…"
                    : updatePercent !== null
                      ? `更新 ${Math.round(updatePercent)}%`
                      : "下载中…"
                  : updateDownloaded
                    ? `安装 v${updateLatestVer}`
                    : `更新 v${updateLatestVer}`}
            </span>
          </button>
        )}

        <button
          type="button"
          className="tb-tool"
          onClick={() => setSettingsOpen(true)}
          title="设置 (⌘,)"
        >
          <Settings className="ic sm" />
        </button>
      </div>
    </header>
  );
});
