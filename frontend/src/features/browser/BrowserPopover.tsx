import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowUpRight,
  Clock,
  Copy,
  Cpu,
  ExternalLink,
  Globe,
  Lock,
  Star,
  Unplug,
  WifiOff,
  X,
} from "lucide-react";
import {
  getWebLastTarget,
  getWebRecents,
  recordWebRecent,
  removeWebRecent,
  setWebLastTarget,
  type WebTargetDraft,
} from "../../core/clientStorage";
import { writeClipboardText } from "../../core/clipboard";
import { api, extractErrorMessage, isTauriRuntime } from "../../core/ipc";
import { describeRuntime } from "../../core/runtimeHelpers";
import type { BrowserTunnelInfo, WebShortcutRecord } from "../../core/types";
import { ModalDialog } from "../../core/ModalDialog";
import { useWorkbenchStore } from "../../store/useWorkbenchStore";
import { getBoardShortLabel, resolveRobotBoardGroup } from "../chrome/boardTopology";
import {
  defaultPortForScheme,
  extractExplicitScheme,
  formatCompactAddress,
  isLoopbackWebHost,
  parseBrowserAddress,
  targetsMatch,
  type ParsedBrowserTarget,
} from "./browserUrl";

const QUICK_FALLBACK_SUGGESTIONS: Array<{ label: string; target: ParsedBrowserTarget }> = [
  {
    label: "设备本机",
    target: { scheme: "http", host: "127.0.0.1", port: 80, path: "/" },
  },
  {
    label: "本机控制台",
    target: { scheme: "http", host: "127.0.0.1", port: 8080, path: "/" },
  },
];

export function BrowserPopover() {
  const open = useWorkbenchStore((s) => s.browserPopoverOpen);
  const setOpen = useWorkbenchStore((s) => s.setBrowserPopoverOpen);
  const setBrowserTunnelCount = useWorkbenchStore((s) => s.setBrowserTunnelCount);
  const activeDeviceId = useWorkbenchStore((s) => s.activeDeviceId);
  const devices = useWorkbenchStore((s) => s.devices);
  const runtimes = useWorkbenchStore((s) => s.runtimes);
  const platform = useWorkbenchStore((s) => s.platform);
  const webShortcuts = useWorkbenchStore((s) => s.webShortcuts);
  const upsertWebShortcut = useWorkbenchStore((s) => s.upsertWebShortcut);
  const deleteWebShortcut = useWorkbenchStore((s) => s.deleteWebShortcut);
  const retryDevice = useWorkbenchStore((s) => s.retryDevice);
  const toast = useWorkbenchStore((s) => s.toast);

  const device = devices.find((d) => d.id === activeDeviceId);
  const rt = device ? runtimes[device.id] : undefined;
  const rtDisplay = describeRuntime(device, rt);

  const [scheme, setScheme] = useState<"http" | "https">("http");
  const [addressInput, setAddressInput] = useState("127.0.0.1");
  const [proxyMode, setProxyMode] = useState(true);
  const [launchingDeviceId, setLaunchingDeviceId] = useState<string | null>(null);
  const launchSeqRef = useRef(0);
  const activeDeviceIdRef = useRef<string | null>(activeDeviceId);
  activeDeviceIdRef.current = activeDeviceId;

  const [tunnels, setTunnels] = useState<BrowserTunnelInfo[]>([]);
  const [recents, setRecents] = useState<WebTargetDraft[]>([]);

  const [addingBookmark, setAddingBookmark] = useState(false);
  const [bookmarkName, setBookmarkName] = useState("");
  const [bookmarkScope, setBookmarkScope] = useState<"device" | "global">("global");

  const inputRef = useRef<HTMLInputElement | null>(null);

  const refreshTunnels = useCallback(async () => {
    if (!isTauriRuntime()) return;
    try {
      const list = await api.listBrowserTunnels();
      setTunnels(list);
      setBrowserTunnelCount(list.length);
    } catch {
      // ignore
    }
  }, [setBrowserTunnelCount]);

  // Hydrate last used target, recents & active tunnels on open
  useEffect(() => {
    if (!open || !device) return;
    setAddingBookmark(false);
    setBookmarkName("");

    const last = getWebLastTarget(device.id);
    if (last?.port) {
      const s: "http" | "https" = last.scheme === "https" ? "https" : "http";
      setScheme(s);
      setAddressInput(
        formatCompactAddress({
          scheme: s,
          host: last.host || "127.0.0.1",
          port: last.port,
          path: last.path || "/",
        }),
      );
    } else {
      const initialPort = device.webPort || 80;
      setScheme("http");
      setAddressInput(
        formatCompactAddress({
          scheme: "http",
          host: "127.0.0.1",
          port: initialPort,
          path: "/",
        }),
      );
    }

    setRecents(getWebRecents(device.id));
    void refreshTunnels();

    // Auto-focus & select the omni-bar so user can paste/type immediately
    const timer = window.setTimeout(() => {
      inputRef.current?.focus();
      inputRef.current?.select();
    }, 30);
    return () => window.clearTimeout(timer);
  }, [open, device?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  // Peer companion boards inside the same physical robot (host + companion boards)
  const boardGroup = useMemo(() => {
    if (!device || device.kind === "local") return null;
    return resolveRobotBoardGroup(device, devices);
  }, [device, devices]);

  const peerBoards = useMemo(() => {
    if (!device || !boardGroup || boardGroup.boards.length <= 1) return [];
    return boardGroup.boards.filter((b) => b.id !== device.id && b.host.trim().length > 0);
  }, [device, boardGroup]);

  // Bookmarks relevant to this device: device-scoped first, then global
  const visibleShortcuts = useMemo(() => {
    if (!device) return [];
    const deviceScoped = webShortcuts.filter((w) => w.deviceId === device.id);
    const globalScoped = webShortcuts.filter((w) => !w.deviceId);
    return [...deviceScoped, ...globalScoped];
  }, [webShortcuts, device]);

  const parsedResult = useMemo(
    () => parseBrowserAddress(addressInput, scheme),
    [addressInput, scheme],
  );
  const parsedTarget = parsedResult.ok ? parsedResult.value : null;

  const matchedBookmark = useMemo(() => {
    if (!parsedTarget) return null;
    return visibleShortcuts.find((sc) =>
      targetsMatch(
        {
          scheme: sc.scheme === "https" ? "https" : "http",
          host: sc.host,
          port: sc.port,
          path: sc.path,
        },
        parsedTarget,
      ),
    );
  }, [visibleShortcuts, parsedTarget]);

  if (!device) return null;

  const isLaunching = launchingDeviceId === device.id;
  const isRemoteDisconnected = rtDisplay.isDisconnected && device.kind !== "local";

  const handleAddressChange = (raw: string) => {
    const { scheme: explicitScheme, rest } = extractExplicitScheme(raw);
    if (explicitScheme) {
      setScheme(explicitScheme);
      setAddressInput(rest);
    } else {
      setAddressInput(raw);
    }
  };

  const fillTarget = (target: Partial<ParsedBrowserTarget>) => {
    const s: "http" | "https" = target.scheme === "https" ? "https" : "http";
    setScheme(s);
    setAddressInput(formatCompactAddress({ ...target, scheme: s }));
    inputRef.current?.focus();
  };

  const launch = async (
    openExternal: boolean,
    override?: Partial<ParsedBrowserTarget>,
  ) => {
    if (isRemoteDisconnected) {
      toast("当前设备未连接", `请先恢复 ${device.name} 的 SSH 连接后再打开网页`, "warn");
      return;
    }

    let target: ParsedBrowserTarget;
    if (override) {
      const s: "http" | "https" = override.scheme === "https" ? "https" : "http";
      target = {
        scheme: s,
        host: override.host || "127.0.0.1",
        port: override.port ?? defaultPortForScheme(s),
        path: override.path || "/",
      };
    } else {
      if (!parsedResult.ok) {
        toast("地址格式有误", parsedResult.error, "warn");
        return;
      }
      target = parsedResult.value;
    }

    if (!isTauriRuntime()) {
      toast("桌面端功能", "请在 Tauri 桌面应用中通过 SSH 隧道打开设备网页", "info");
      return;
    }

    const reqDeviceId = device.id;
    const reqDeviceName = device.name;
    const seq = ++launchSeqRef.current;
    setLaunchingDeviceId(reqDeviceId);
    try {
      const info = await api.openDeviceWeb(reqDeviceId, target.port, {
        remoteHost: target.host,
        path: target.path,
        scheme: target.scheme,
        openExternal,
        proxyMode,
      });
      setWebLastTarget(reqDeviceId, target);
      const nextRecents = recordWebRecent(reqDeviceId, target);
      if (activeDeviceIdRef.current === reqDeviceId) {
        setRecents(nextRecents);
      }
      await refreshTunnels();
      // Only auto-close the modal if user hasn't switched to another device / started a newer request
      if (!openExternal && launchSeqRef.current === seq && activeDeviceIdRef.current === reqDeviceId) {
        setOpen(false);
      }
      const compact = formatCompactAddress(target);
      const modeDesc =
        !openExternal && info.mode === "proxy" ? "全代理 · 独立窗口" : info.localUrl;
      toast(
        openExternal ? "已在系统浏览器打开" : "已打开独立设备网页窗口",
        `${reqDeviceName} · ${compact} (${modeDesc})`,
        "ok",
      );
    } catch (err) {
      toast(`打开 ${reqDeviceName} 网页失败`, extractErrorMessage(err), "warn");
    } finally {
      if (launchSeqRef.current === seq) {
        setLaunchingDeviceId((cur) => (cur === reqDeviceId ? null : cur));
      }
    }
  };

  const openBookmarkForm = () => {
    if (!parsedTarget) {
      toast("请先输入有效地址", parsedResult.ok ? undefined : parsedResult.error, "warn");
      return;
    }
    if (addingBookmark) {
      setAddingBookmark(false);
      return;
    }
    const isLocalHost = isLoopbackWebHost(parsedTarget.host);
    setBookmarkScope(isLocalHost ? "global" : "device");
    setBookmarkName(
      isLocalHost
        ? parsedTarget.port === 80
          ? "设备本机"
          : `本机 :${parsedTarget.port}`
        : parsedTarget.host,
    );
    setAddingBookmark(true);
  };

  const handleSaveShortcut = async () => {
    if (!parsedTarget) {
      toast("地址格式有误", parsedResult.ok ? undefined : parsedResult.error, "warn");
      return;
    }
    const label = bookmarkName.trim() || formatCompactAddress(parsedTarget);
    const saved = await upsertWebShortcut({
      deviceId: bookmarkScope === "device" ? device.id : null,
      label,
      scheme: parsedTarget.scheme,
      host: parsedTarget.host,
      port: parsedTarget.port,
      path: parsedTarget.path,
    });
    if (saved) {
      setAddingBookmark(false);
      setBookmarkName("");
      toast(
        "已保存到网页收藏",
        `${label} (${formatCompactAddress(parsedTarget, { includeScheme: true })})`,
        "ok",
      );
    }
  };

  const handleFocusTunnel = async (tunnel: BrowserTunnelInfo) => {
    if (!tunnel.hasWindow) return;
    try {
      const ok = await api.focusBrowserTunnel(tunnel.tunnelId);
      if (ok) {
        setOpen(false);
      }
    } catch {
      // ignore
    }
  };

  const handleCloseTunnel = async (tid: string) => {
    try {
      await api.closeBrowserTunnel(tid);
      await refreshTunnels();
      toast("已释放转发隧道", undefined, "info");
    } catch (err) {
      toast("关闭隧道失败", extractErrorMessage(err), "warn");
    }
  };

  const deviceNameById = new Map(devices.map((d) => [d.id, d.name]));
  const modKey = platform === "macos" ? "⌘" : "Ctrl+";

  // Deduplicate recents that are already shown in bookmarks so the list stays super crisp
  const uniqueRecents = recents.filter(
    (r) =>
      !visibleShortcuts.some((sc) =>
        targetsMatch(
          {
            scheme: sc.scheme === "https" ? "https" : "http",
            host: sc.host,
            port: sc.port,
            path: sc.path,
          },
          r,
        ),
      ),
  );

  const routePreviewText = (() => {
    if (!parsedResult.ok) return parsedResult.error;
    const t = parsedResult.value;
    const targetAddr = formatCompactAddress(t);
    if (device.kind === "local") {
      return `本机直达 · ${t.scheme}://${targetAddr}`;
    }
    if (isLoopbackWebHost(t.host)) {
      return `设备本机 · 端口 ${t.port}${parsedResult.defaultPortApplied ? "（默认）" : ""}`;
    }
    return `经 ${device.name} 穿透内网 → ${targetAddr}${parsedResult.defaultPortApplied ? ` (:${t.port})` : ""}`;
  })();

  const renderShortcutCard = (sc: WebShortcutRecord) => {
    const target: ParsedBrowserTarget = {
      scheme: sc.scheme === "https" ? "https" : "http",
      host: sc.host,
      port: sc.port,
      path: sc.path,
    };
    const isActive = targetsMatch(parsedTarget, target);
    const addrText = formatCompactAddress(target, {
      includeScheme: target.scheme === "https",
      compactLoopback: true,
    });
    return (
      <div
        key={sc.id}
        className={`web-card ${isActive ? "is-on" : ""}`}
        onClick={() => fillTarget(target)}
        title={`${formatCompactAddress(target, { includeScheme: true })}\n单击填入 · 点击右侧 ↗ 直接打开`}
      >
        <div className="web-card-main">
          <div className="web-card-top">
            <span className="web-card-name">{sc.label}</span>
            {sc.deviceId && <span className="web-scope-dot">此设备</span>}
          </div>
          <code className="web-card-addr">{addrText}</code>
        </div>
        <div className="web-card-acts">
          <button
            type="button"
            className="web-card-btn open"
            title="直接独立窗口打开"
            onClick={(e) => {
              e.stopPropagation();
              void launch(false, target);
            }}
          >
            <ArrowUpRight className="ic xs" />
          </button>
          <button
            type="button"
            className="web-card-btn del"
            title="删除收藏"
            onClick={(e) => {
              e.stopPropagation();
              void deleteWebShortcut(sc.id);
            }}
          >
            <X className="ic xs" />
          </button>
        </div>
      </div>
    );
  };

  return (
    <ModalDialog
      open={open && Boolean(device)}
      onClose={() => setOpen(false)}
      className="web-modal"
      style={{ width: 548, maxWidth: "94vw" }}
      ariaLabel="设备网页与端口隧道"
    >
      <div className="modal-h">
        <h3 style={{ gap: 8 }}>
          <Globe className="ic sm" />
          <span>设备网页</span>
          <span className="web-dev-pill">
            <span className={`dot ${rtDisplay.dotClass}`} />
            <span>{device.name}</span>
            {device.kind !== "local" && <code>{device.host}</code>}
          </span>
        </h3>
        <button className="icon-btn sm" onClick={() => setOpen(false)} title="关闭 (Esc)">
          <X className="ic sm" />
        </button>
      </div>

      <div className="modal-b web-modal-b">
        {rtDisplay.isDisconnected && device.kind !== "local" && (
          <div className="web-offline-bar">
            <WifiOff className="ic xs" />
            <span>当前设备未连接，建立隧道前请先恢复 SSH 连接。</span>
            <button
              className="btn xs soft"
              onClick={() => {
                void retryDevice(device.id);
              }}
            >
              立即重连
            </button>
          </div>
        )}

        {/* Unified Safari/Chrome-style Omni Address Bar */}
        <div className="web-omni-wrap">
          <div
            className={`web-omni ${!parsedResult.ok ? "is-invalid" : ""}`}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !addingBookmark && parsedResult.ok && !isLaunching && !isRemoteDisconnected) {
                e.preventDefault();
                const external = platform === "macos" ? e.metaKey : e.ctrlKey;
                void launch(external);
              }
            }}
          >
            <button
              type="button"
              className={`web-scheme ${scheme === "https" ? "is-https" : ""}`}
              title="点击切换 HTTP / HTTPS（粘贴完整 URL 时自动识别）"
              onClick={() => setScheme((s) => (s === "http" ? "https" : "http"))}
            >
              {scheme === "https" && <Lock className="ic xs" />}
              <span>{scheme}://</span>
            </button>

            <input
              ref={inputRef}
              className="web-omni-in"
              value={addressInput}
              spellCheck={false}
              autoComplete="off"
              onChange={(e) => handleAddressChange(e.target.value)}
              placeholder="127.0.0.1、内网 IP 或 :8080/live（不填端口默认 80）"
            />

            {addressInput.length > 0 && (
              <button
                type="button"
                className="web-omni-icon"
                title="清空输入"
                onClick={() => {
                  setAddressInput("");
                  inputRef.current?.focus();
                }}
              >
                <X className="ic xs" />
              </button>
            )}

            <button
              type="button"
              className={`web-omni-icon star ${addingBookmark || matchedBookmark ? "is-on" : ""}`}
              title={matchedBookmark ? "已收藏此地址（点击可另存）" : "收藏到常用网页（支持团队导出）"}
              onClick={openBookmarkForm}
            >
              <Star className={`ic xs ${addingBookmark || matchedBookmark ? "fill warn-c" : ""}`} />
            </button>
          </div>

          {addingBookmark && (
            <div className="web-bm-add">
              <input
                autoFocus
                placeholder="收藏名称（如 前视相机 / 调试后台）…"
                value={bookmarkName}
                onChange={(e) => setBookmarkName(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Escape") {
                    e.stopPropagation();
                    setAddingBookmark(false);
                  }
                  if (e.key === "Enter") {
                    e.preventDefault();
                    void handleSaveShortcut();
                  }
                }}
              />
              <div className="web-scope-seg" role="radiogroup" aria-label="收藏归属范围">
                <button
                  type="button"
                  className={bookmarkScope === "device" ? "is-on" : ""}
                  title="仅在当前设备打开面板时显示"
                  onClick={() => setBookmarkScope("device")}
                >
                  仅此设备
                </button>
                <button
                  type="button"
                  className={bookmarkScope === "global" ? "is-on" : ""}
                  title="所有设备通用（适合本机固定端口）"
                  onClick={() => setBookmarkScope("global")}
                >
                  通用
                </button>
              </div>
              <button
                type="button"
                className="btn xs primary"
                onClick={() => void handleSaveShortcut()}
              >
                保存
              </button>
            </div>
          )}

          {/* Single crisp route preview + compact mode switch */}
          <div className="web-omni-meta">
            <span className={`web-route-hint ${!parsedResult.ok ? "is-err" : ""}`}>
              {routePreviewText}
            </span>

            {device.kind !== "local" && (
              <div
                className="web-mode-seg"
                title="全代理模式通过窗口级 SOCKS5 + WebRTC 中继自动穿透多端口与视频流；如遇少数兼容问题可切换单端口转发"
              >
                <button
                  type="button"
                  className={proxyMode ? "is-on" : ""}
                  onClick={() => setProxyMode(true)}
                >
                  全代理
                </button>
                <button
                  type="button"
                  className={!proxyMode ? "is-on" : ""}
                  onClick={() => setProxyMode(false)}
                >
                  单端口
                </button>
              </div>
            )}
          </div>
        </div>

        {/* Companion Boards Quick Picks (only shown when this robot has peer boards) */}
        {peerBoards.length > 0 && (
          <div className="web-sec">
            <div className="web-sec-h">
              <span className="web-sec-title">
                <Cpu className="ic xs" /> 同机板卡快选
              </span>
              <span className="muted small">借当前隧道直达机内子板</span>
            </div>
            <div className="web-board-row">
              {peerBoards.map((board) => {
                const roleLabel = getBoardShortLabel(board, boardGroup?.host ?? device);
                const target: ParsedBrowserTarget = {
                  scheme: "http",
                  host: board.host,
                  port: board.webPort || 80,
                  path: "/",
                };
                const isActive = targetsMatch(parsedTarget, target);
                return (
                  <div
                    key={board.id}
                    className={`web-board-pill ${isActive ? "is-on" : ""}`}
                    onClick={() => fillTarget(target)}
                    title={`点击填入 ${formatCompactAddress(target)} · 右侧 ↗ 直接打开`}
                  >
                    <span className="web-board-name">{roleLabel}</span>
                    <code>{formatCompactAddress(target)}</code>
                    <button
                      type="button"
                      className="web-board-go"
                      title={`直接打开 ${roleLabel}`}
                      onClick={(e) => {
                        e.stopPropagation();
                        void launch(false, target);
                      }}
                    >
                      <ArrowUpRight className="ic xs" />
                    </button>
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {/* Saved Bookmarks (SQLite-backed, exportable with Team Bundle) */}
        {visibleShortcuts.length > 0 && (
          <div className="web-sec">
            <div className="web-sec-h">
              <span className="web-sec-title">
                <Star className="ic xs" /> 我的收藏 <em>{visibleShortcuts.length}</em>
              </span>
              <span className="muted small">单击填入 · 点 ↗ 直达</span>
            </div>
            <div className="web-grid">{visibleShortcuts.map(renderShortcutCard)}</div>
          </div>
        )}

        {/* Recent Visited on this Device */}
        {uniqueRecents.length > 0 && (
          <div className="web-sec">
            <div className="web-sec-h">
              <span className="web-sec-title">
                <Clock className="ic xs" /> 最近访问
              </span>
            </div>
            <div className="web-recents">
              {uniqueRecents.map((item) => {
                const origIdx = recents.indexOf(item);
                const target: ParsedBrowserTarget = {
                  scheme: item.scheme === "https" ? "https" : "http",
                  host: item.host,
                  port: item.port,
                  path: item.path,
                };
                const label = formatCompactAddress(target, {
                  includeScheme: target.scheme === "https",
                });
                return (
                  <div
                    key={`${item.scheme}-${item.host}-${item.port}-${item.path}`}
                    className={`web-recent-pill ${targetsMatch(parsedTarget, target) ? "is-on" : ""}`}
                    onClick={() => fillTarget(target)}
                    title={`${formatCompactAddress(target, { includeScheme: true })}\n单击填入 · 点 ↗ 打开`}
                  >
                    <code>{label}</code>
                    <button
                      type="button"
                      className="web-recent-act"
                      title="直接打开"
                      onClick={(e) => {
                        e.stopPropagation();
                        void launch(false, target);
                      }}
                    >
                      <ArrowUpRight className="ic xs" />
                    </button>
                    <button
                      type="button"
                      className="web-recent-act del"
                      title="移除此记录"
                      onClick={(e) => {
                        e.stopPropagation();
                        if (origIdx >= 0) {
                          setRecents(removeWebRecent(device.id, origIdx));
                        }
                      }}
                    >
                      <X className="ic xs" />
                    </button>
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {/* Clean minimal starter hints only when both bookmarks & recents are empty */}
        {visibleShortcuts.length === 0 && uniqueRecents.length === 0 && (
          <div className="web-empty-hints">
            <span className="muted small">快捷起点：</span>
            {QUICK_FALLBACK_SUGGESTIONS.map((item) => (
              <button
                key={item.label}
                type="button"
                className="web-hint-chip"
                onClick={() => fillTarget(item.target)}
              >
                <span>{item.label}</span>
                <code>:{item.target.port}</code>
              </button>
            ))}
            <span className="muted small web-empty-tip">点地址栏星标可收藏常用入口</span>
          </div>
        )}

        {/* Active Windows & Tunnels Manager */}
        {tunnels.length > 0 && (
          <div className="web-sec">
            <div className="web-sec-h">
              <span className="web-sec-title">
                活跃窗口与隧道 <em>{tunnels.length}</em>
              </span>
              <span className="muted small">点击独立窗口可直接唤起</span>
            </div>
            <div className="web-tunnels">
              {tunnels.map((t) => {
                const devName = deviceNameById.get(t.deviceId) || t.deviceId;
                const displayTarget = formatCompactAddress({
                  scheme: t.scheme === "https" ? "https" : "http",
                  host: t.remoteHost,
                  port: t.remotePort,
                  path: "/",
                });
                return (
                  <div
                    key={t.tunnelId}
                    className={`web-tunnel-row ${t.hasWindow ? "is-clickable" : ""}`}
                    onClick={() => {
                      if (t.hasWindow) void handleFocusTunnel(t);
                    }}
                    title={t.hasWindow ? "点击将此独立窗口拉到前台" : t.localUrl}
                  >
                    <span className="dot ok" />
                    <div className="web-tunnel-info">
                      <b>
                        <span>{devName}</span>
                        <span className="web-tunnel-sep">·</span>
                        <code>{displayTarget}</code>
                        <span className="web-mode-badge">
                          {t.hasWindow
                            ? t.mode === "proxy"
                              ? "独立窗口 · 全代理"
                              : "独立窗口"
                            : "系统浏览器"}
                        </span>
                      </b>
                      {!t.hasWindow && <code>{t.localUrl}</code>}
                    </div>
                    <button
                      type="button"
                      className="mini"
                      title="复制地址"
                      onClick={(e) => {
                        e.stopPropagation();
                        const copyVal = t.hasWindow
                          ? formatCompactAddress(
                              {
                                scheme: t.scheme === "https" ? "https" : "http",
                                host: t.remoteHost,
                                port: t.remotePort,
                                path: "/",
                              },
                              { includeScheme: true },
                            )
                          : t.localUrl;
                        void writeClipboardText(copyVal)
                          .then(() => toast("已复制地址", copyVal, "ok"))
                          .catch(() => toast("复制失败", "剪贴板权限受限", "warn"));
                      }}
                    >
                      <Copy className="ic xs" />
                    </button>
                    <button
                      type="button"
                      className="mini"
                      title="在系统浏览器打开"
                      onClick={(e) => {
                        e.stopPropagation();
                        void launch(true, {
                          scheme: t.scheme === "https" ? "https" : "http",
                          host: t.remoteHost,
                          port: t.remotePort,
                          path: "/",
                        });
                      }}
                    >
                      <ExternalLink className="ic xs" />
                    </button>
                    <button
                      type="button"
                      className="mini"
                      title="关闭窗口并释放隧道"
                      onClick={(e) => {
                        e.stopPropagation();
                        void handleCloseTunnel(t.tunnelId);
                      }}
                    >
                      <Unplug className="ic xs" />
                    </button>
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </div>

      <div className="modal-f">
        <button
          className="btn"
          disabled={isLaunching || !parsedResult.ok || isRemoteDisconnected}
          onClick={() => void launch(true)}
          title={
            isRemoteDisconnected
              ? "请先恢复设备 SSH 连接"
              : `建立隧道并用系统默认浏览器打开 (${modKey}↵ · 方便 F12 调试)`
          }
        >
          <ExternalLink className="ic xs" /> 系统浏览器
          <kbd className="web-kbd">{modKey}↵</kbd>
        </button>
        <span className="grow" />
        <button className="btn ghost" onClick={() => setOpen(false)}>
          取消
        </button>
        <button
          className="btn primary"
          disabled={isLaunching || !parsedResult.ok || isRemoteDisconnected}
          onClick={() => void launch(false)}
          title={isRemoteDisconnected ? "请先恢复设备 SSH 连接" : undefined}
        >
          <Globe className="ic xs" /> {isLaunching ? "建立隧道中…" : "独立窗口打开"}
        </button>
      </div>
    </ModalDialog>
  );
}
