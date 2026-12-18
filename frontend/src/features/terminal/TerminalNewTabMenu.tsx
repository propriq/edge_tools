import { useMemo, type RefObject } from "react";
import { Columns2, Laptop, Terminal, Zap } from "lucide-react";
import { Popover } from "../../core/Popover";
import { collectLeaves, findLeaf } from "../../core/splitTree";
import { formatShortcutHint } from "../../core/terminalHelpers";
import {
  extractTemplateVariables,
  formatSnippetCommandPreview,
  rankSnippetsForDevice,
  renderTerminalTemplate,
} from "../../core/terminalTemplates";
import { useWorkbenchStore } from "../../store/useWorkbenchStore";
import { getBoardShortLabel, resolveRobotBoardGroup } from "../chrome/boardTopology";

interface TerminalNewTabMenuProps {
  open: boolean;
  anchorRef: RefObject<HTMLElement>;
  placement: "top" | "bottom";
  onClose: () => void;
}

export function TerminalNewTabMenu({
  open,
  anchorRef,
  placement,
  onClose,
}: TerminalNewTabMenuProps) {
  const activeDeviceId = useWorkbenchStore((s) => s.activeDeviceId);
  const devices = useWorkbenchStore((s) => s.devices);
  const snippets = useWorkbenchStore((s) => s.snippets);
  const tw = useWorkbenchStore((s) =>
    s.activeDeviceId ? s.termWorkspaces[s.activeDeviceId] : undefined,
  );

  const createTerminalTab = useWorkbenchStore((s) => s.createTerminalTab);
  const splitTerminalPane = useWorkbenchStore((s) => s.splitTerminalPane);
  const sendSnippetToTerminal = useWorkbenchStore((s) => s.sendSnippetToTerminal);
  const openTerminalPalette = useWorkbenchStore((s) => s.openTerminalPalette);
  const setDeviceModal = useWorkbenchStore((s) => s.setDeviceModal);

  const device = useMemo(
    () => (activeDeviceId ? devices.find((d) => d.id === activeDeviceId) ?? null : null),
    [devices, activeDeviceId],
  );

  const launchPresets = useMemo(() => {
    if (!device) return [];
    return rankSnippetsForDevice(snippets, device)
      .map((r) => r.snippet)
      .filter((sn) => sn.execMode === "new_tab" || sn.execMode === "split_right")
      .slice(0, 6);
  }, [snippets, device]);

  const siblingBoards = useMemo(() => {
    if (!device) return [];
    const group = resolveRobotBoardGroup(device, devices);
    return [group.host, ...group.companions].filter((d) => d.id !== device.id);
  }, [device, devices]);

  const localDevice = useMemo(
    () => devices.find((d) => d.kind === "local" && d.id !== device?.id) ?? null,
    [devices, device?.id],
  );

  if (!activeDeviceId || !device) return null;

  const hasAutoInit = Boolean(device.termAutoCdDefault || device.termInitCmd?.trim());
  const initPreviewParts: string[] = [];
  if (device.termAutoCdDefault && device.defaultDir?.trim()) {
    initPreviewParts.push(`cd ${device.defaultDir.trim()}`);
  }
  if (device.termInitCmd?.trim()) {
    initPreviewParts.push(formatSnippetCommandPreview(device.termInitCmd));
  }

  const openSideBySide = (targetDeviceId: string, label?: string) => {
    const activeTab = tw?.tabs.find((t) => t.id === tw.activeTabId) || tw?.tabs[0];
    if (!activeTab) {
      createTerminalTab(activeDeviceId, undefined, {
        paneDeviceId: targetDeviceId,
        title: label,
      });
    } else {
      const focusLeaf =
        findLeaf(activeTab.root, activeTab.focusPaneId) || collectLeaves(activeTab.root)[0];
      if (focusLeaf) {
        splitTerminalPane(
          activeDeviceId,
          activeTab.id,
          focusLeaf.id,
          "right",
          targetDeviceId,
          undefined,
          { title: label },
        );
      }
    }
    onClose();
  };

  return (
    <Popover
      open={open}
      anchorRef={anchorRef}
      onClose={onClose}
      width={252}
      align="left"
      placement={placement}
    >
      <div className="tadd-init-box">
        <div className="tadd-init-head">
          <span>{hasAutoInit ? "启动自动注入已开启" : "未设启动自动注入"}</span>
          <button
            type="button"
            className="link-btn"
            onClick={() => {
              onClose();
              setDeviceModal({ open: true, editId: device.id, openTerminalInit: true });
            }}
          >
            {hasAutoInit ? "设置" : "去配置"}
          </button>
        </div>
        {hasAutoInit && (
          <code className="tadd-init-code">{initPreviewParts.join(" && ")}</code>
        )}
      </div>

      {launchPresets.length > 0 && (
        <>
          <div className="tadd-sec">预设注入启动</div>
          {launchPresets.map((sn) => (
            <button
              key={sn.id}
              type="button"
              className="pop-item"
              onClick={() => {
                onClose();
                const hasVars = extractTemplateVariables(sn.command).length > 0;
                if (hasVars || sn.confirmBeforeRun) {
                  openTerminalPalette({
                    draftMode: "search",
                    focusSnippetId: sn.id,
                    autoConfirm: sn.confirmBeforeRun && !hasVars,
                    targetDeviceId: device.id,
                  });
                  return;
                }
                const rendered = renderTerminalTemplate(sn.command, device);
                sendSnippetToTerminal(activeDeviceId, rendered, {
                  mode: sn.execMode === "split_right" ? "split_right" : "new_tab",
                  title: sn.label,
                  cwd: sn.cwd || undefined,
                  skipDeviceInit: sn.skipDeviceInit,
                  recordLabel: sn.label,
                  targetDeviceId: device.id,
                });
              }}
              title={sn.command}
            >
              <Zap className="ic xs" />
              <span>{sn.label}</span>
              <em className="tadd-sub">{sn.execMode === "split_right" ? "分屏" : "新标签"}</em>
            </button>
          ))}
          <div className="pop-sep" />
        </>
      )}

      {(siblingBoards.length > 0 || localDevice) && (
        <>
          {siblingBoards.map((board) => {
            const label = getBoardShortLabel(
              board,
              resolveRobotBoardGroup(device, devices).host,
            );
            return (
              <button
                key={board.id}
                type="button"
                className="pop-item"
                onClick={() => openSideBySide(board.id, label)}
              >
                <Columns2 className="ic xs" />
                <span>并排打开 {label}</span>
                <em className="tadd-sub">同机子板</em>
              </button>
            );
          })}
          {localDevice && (
            <button
              type="button"
              className="pop-item"
              onClick={() => openSideBySide(localDevice.id, localDevice.name)}
            >
              <Laptop className="ic xs" />
              <span>并排打开本机终端</span>
              <em className="tadd-sub">Local</em>
            </button>
          )}
          <div className="pop-sep" />
        </>
      )}

      <button
        type="button"
        className="pop-item"
        onClick={() => {
          onClose();
          createTerminalTab(activeDeviceId, undefined, { skipDeviceInit: true });
        }}
        title="跳过设备启动命令与自动目录跳转"
      >
        <Terminal className="ic xs" />
        <span>纯净 Shell（跳过初始化）</span>
        <em className="tadd-sub">{formatShortcutHint("⌥+点", "Alt+点")}</em>
      </button>
    </Popover>
  );
}
