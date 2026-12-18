import { lazy, Suspense, useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  ChevronLeft,
  ChevronRight,
  Copy,
  Download,
  ExternalLink,
  MoreHorizontal,
  Pencil,
  X,
} from "lucide-react";
import { writeClipboardText } from "../../core/clipboard";
import { api, extractErrorMessage } from "../../core/ipc";
import { formatBytes } from "../../core/runtimeHelpers";
import { usePresence } from "../../core/usePresence";
import type {
  ArchiveEntryItem,
  ArchiveListResult,
  FileEndpoint,
  PreviewInspectResult,
} from "../../core/types";
import { useWorkbenchStore } from "../../store/useWorkbenchStore";
import { isArchiveName } from "../transfer/fileStudioHelpers";
import { formatLinkBadge } from "./previewHelpers";
import { usePreviewStore } from "./usePreviewStore";
import { ArchiveViewer } from "./viewers/ArchiveViewer";
import { AudioViewer } from "./viewers/AudioViewer";
import { DocumentViewer } from "./viewers/DocumentViewer";
import { ImageViewer } from "./viewers/ImageViewer";
import { UnsupportedCard } from "./viewers/UnsupportedCard";
import { VideoViewer } from "./viewers/VideoViewer";

const PointCloudViewer = lazy(() =>
  import("./viewers/PointCloudViewer").then((m) => ({ default: m.PointCloudViewer })),
);

const LOCAL_ENDPOINT: FileEndpoint = { kind: "local" };

interface ArchiveDrillState {
  member: ArchiveEntryItem;
  siblings: ArchiveEntryItem[];
}

export function QuickLookModal() {
  const open = usePreviewStore((s) => s.open);
  const endpoint = usePreviewStore((s) => s.endpoint);
  const endpointLabel = usePreviewStore((s) => s.endpointLabel);
  const entry = usePreviewStore((s) => s.entry);
  const siblings = usePreviewStore((s) => s.siblings);
  const callbacks = usePreviewStore((s) => s.callbacks);
  const stepPreview = usePreviewStore((s) => s.stepPreview);
  const closePreview = usePreviewStore((s) => s.closePreview);
  const toast = useWorkbenchStore((s) => s.toast);

  const presence = usePresence(open, 170);

  const [inspect, setInspect] = useState<PreviewInspectResult | null>(null);
  const [inspectLoading, setInspectLoading] = useState(false);
  const [showLoadingHint, setShowLoadingHint] = useState(false);
  const [inspectError, setInspectError] = useState<string | null>(null);
  const [confirmedGuard, setConfirmedGuard] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const [openingExternalPath, setOpeningExternalPath] = useState<string | null>(null);
  const [transferredBytes, setTransferredBytes] = useState<number | null>(null);
  const [textSnippet, setTextSnippet] = useState<string | null>(null);
  const [textError, setTextError] = useState<string | null>(null);

  // In-modal archive navigation & zero-nested-popup drill-down state
  const [archiveListCache, setArchiveListCache] = useState<ArchiveListResult | null>(null);
  const [archiveCwd, setArchiveCwd] = useState("");
  const [archiveDrill, setArchiveDrill] = useState<ArchiveDrillState | null>(null);
  const [memberInspect, setMemberInspect] = useState<PreviewInspectResult | null>(null);
  const [memberLoading, setMemberLoading] = useState(false);
  const [memberError, setMemberError] = useState<string | null>(null);

  const copyHandlerRef = useRef<(() => Promise<boolean>) | null>(null);
  const activeSessionIdRef = useRef<string | null>(null);
  const memberSessionIdRef = useRef<string | null>(null);
  const [canCopyFrame, setCanCopyFrame] = useState(false);

  const registerCopy = useCallback((fn: (() => Promise<boolean>) | null) => {
    copyHandlerRef.current = fn;
    setCanCopyFrame(Boolean(fn));
  }, []);

  const cancelSessionRef = useCallback((ref: React.MutableRefObject<string | null>) => {
    const sid = ref.current;
    if (sid) {
      ref.current = null;
      void api.previewCancel(sid).catch(() => {});
    }
  }, []);

  const exitArchiveDrill = useCallback(() => {
    cancelSessionRef(memberSessionIdRef);
    setArchiveDrill(null);
    setMemberInspect(null);
    setMemberError(null);
    setMemberLoading(false);
    setTextSnippet(null);
    setTextError(null);
    registerCopy(null);
  }, [cancelSessionRef, registerCopy]);

  // Step through sibling files INSIDE the current archive directory when drilled down
  const stepArchiveDrill = useCallback((delta: -1 | 1) => {
    setArchiveDrill((cur) => {
      if (!cur || cur.siblings.length <= 1) return cur;
      const idx = cur.siblings.findIndex((s) => s.path === cur.member.path);
      if (idx < 0) return cur;
      const nextIdx = (idx + delta + cur.siblings.length) % cur.siblings.length;
      const nextMember = cur.siblings[nextIdx];
      return nextMember ? { ...cur, member: nextMember } : cur;
    });
  }, []);

  // Inspect top-level entry whenever target file changes
  useEffect(() => {
    if (!open || !endpoint || !entry) {
      cancelSessionRef(activeSessionIdRef);
      cancelSessionRef(memberSessionIdRef);
      setInspect(null);
      setInspectError(null);
      setArchiveListCache(null);
      setArchiveCwd("");
      setArchiveDrill(null);
      setMemberInspect(null);
      setMoreOpen(false);
      return;
    }

    let cancelled = false;
    cancelSessionRef(activeSessionIdRef);
    cancelSessionRef(memberSessionIdRef);
    setInspect(null);
    setInspectError(null);
    setInspectLoading(true);
    setShowLoadingHint(false);
    setConfirmedGuard(false);
    setMoreOpen(false);
    setTransferredBytes(null);
    setTextSnippet(null);
    setTextError(null);
    setArchiveListCache(null);
    setArchiveCwd("");
    setArchiveDrill(null);
    setMemberInspect(null);
    setMemberError(null);
    registerCopy(null);

    // Delay loading indicator 140ms so fast local/LAN opens appear instantly without a flash of text
    const hintTimer = window.setTimeout(() => {
      if (!cancelled) setShowLoadingHint(true);
    }, 140);

    void api
      .previewInspect(endpoint, entry.path)
      .then((res) => {
        if (cancelled) {
          void api.previewCancel(res.sessionId).catch(() => {});
          return;
        }
        activeSessionIdRef.current = res.sessionId;
        setInspect(res);
        setInspectLoading(false);
      })
      .catch((err) => {
        if (cancelled) return;
        setInspectError(extractErrorMessage(err));
        setInspectLoading(false);
      });

    return () => {
      cancelled = true;
      window.clearTimeout(hintTimer);
      cancelSessionRef(activeSessionIdRef);
    };
  }, [open, endpoint, entry, cancelSessionRef, registerCopy]);

  // Extract & inspect single archive member on in-modal drill-down (zero nested modal!)
  useEffect(() => {
    if (!open || !endpoint || !entry || !archiveDrill) {
      cancelSessionRef(memberSessionIdRef);
      return;
    }
    let cancelled = false;
    cancelSessionRef(memberSessionIdRef);
    setMemberInspect(null);
    setMemberError(null);
    setMemberLoading(true);
    setMoreOpen(false);
    setTextSnippet(null);
    setTextError(null);
    registerCopy(null);

    void api
      .previewInspectArchiveMember(endpoint, entry.path, archiveDrill.member.path)
      .then((res) => {
        if (cancelled) {
          void api.previewCancel(res.sessionId).catch(() => {});
          return;
        }
        memberSessionIdRef.current = res.sessionId;
        setMemberInspect(res);
        setMemberLoading(false);
      })
      .catch((err) => {
        if (cancelled) return;
        setMemberError(extractErrorMessage(err));
        setMemberLoading(false);
      });

    return () => {
      cancelled = true;
      cancelSessionRef(memberSessionIdRef);
    };
  }, [open, endpoint, entry, archiveDrill, cancelSessionRef, registerCopy]);

  const activeInspect = archiveDrill ? memberInspect : inspect;
  const activeEndpoint = archiveDrill ? LOCAL_ENDPOINT : endpoint;

  // Lightweight text preview (works uniformly for both external text files and drilled archive members)
  useEffect(() => {
    if (!open || !endpoint || !activeInspect || activeInspect.category !== "text") return;
    if (activeInspect.size > 2 * 1024 * 1024) return;
    let cancelled = false;
    const ctrl = new AbortController();
    setTextSnippet(null);
    setTextError(null);

    const load = activeInspect.streamUrl
      ? fetch(activeInspect.streamUrl, { signal: ctrl.signal }).then((r) => {
          if (!r.ok) throw new Error(`读取文本失败 (${r.status})`);
          return r.text();
        })
      : api.readText(endpoint, activeInspect.path).then((r) => r.content);

    void load
      .then((content) => {
        if (!cancelled) setTextSnippet(content);
      })
      .catch((err) => {
        if (!cancelled && !ctrl.signal.aborted) setTextError(extractErrorMessage(err));
      });
    return () => {
      cancelled = true;
      ctrl.abort();
    };
  }, [open, endpoint, activeInspect]);

  const refreshTransferStats = useCallback(() => {
    const sid = archiveDrill ? memberSessionIdRef.current : activeSessionIdRef.current;
    if (!sid) return;
    void api
      .previewStats(sid)
      .then((st) => {
        if (st.fromCache) setTransferredBytes(0);
        else if (st.bytesTransferred > 0) setTransferredBytes(st.bytesTransferred);
      })
      .catch(() => {});
  }, [archiveDrill]);

  const handleCopy = useCallback(async () => {
    if (copyHandlerRef.current) {
      try {
        const ok = await copyHandlerRef.current();
        if (ok) {
          toast("已复制当前画面到剪贴板", activeInspect?.name ?? entry?.name, "ok");
          return;
        }
      } catch {
        // Fallback to path copy
      }
    }
    const copyPath = archiveDrill ? `${entry?.path ?? ""}::${archiveDrill.member.path}` : entry?.path;
    if (copyPath) {
      try {
        await writeClipboardText(copyPath);
        toast("已复制文件路径", copyPath, "ok");
      } catch {
        toast("复制失败", "剪贴板权限受限", "warn");
      }
    }
  }, [activeInspect?.name, archiveDrill, entry, toast]);

  const handleOpenExternal = useCallback(async () => {
    if (!endpoint || !entry) return;
    const targetEp = archiveDrill && memberInspect ? ({ kind: "local" } as const) : endpoint;
    const targetPath = archiveDrill && memberInspect ? memberInspect.path : entry.path;
    if (openingExternalPath === targetPath) return;
    setOpeningExternalPath(targetPath);
    try {
      const res = await api.previewOpenExternal(targetEp, targetPath);
      toast(
        "已调用本机应用打开",
        res.fromCache ? "命中本地缓存（0 流量）" : `临时缓存 ${formatBytes(res.bytesDownloaded)}`,
        "ok",
      );
    } catch (err) {
      toast("本机应用打开失败", extractErrorMessage(err), "warn");
    } finally {
      setOpeningExternalPath((cur) => (cur === targetPath ? null : cur));
    }
  }, [archiveDrill, endpoint, entry, memberInspect, openingExternalPath, toast]);

  const handleOpenEditor = useCallback(() => {
    if (!endpoint || !entry || !callbacks.onOpenEditor || archiveDrill) return;
    const ep = endpoint;
    const label = endpointLabel;
    const path = entry.path;
    closePreview();
    callbacks.onOpenEditor(ep, label, path);
  }, [archiveDrill, callbacks, closePreview, endpoint, endpointLabel, entry]);

  // Global Quick Look keyboard navigation
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (document.querySelector(".layer")) return;

      const target = e.target as HTMLElement | null;
      const isTextInput = Boolean(
        target &&
          ((target.tagName === "INPUT" && (target as HTMLInputElement).type !== "range") ||
            target.tagName === "TEXTAREA" ||
            target.isContentEditable),
      );
      if (e.key === "Escape") {
        if (isTextInput) return;
        e.preventDefault();
        e.stopPropagation();
        if (moreOpen) setMoreOpen(false);
        else if (archiveDrill) exitArchiveDrill();
        else closePreview();
        return;
      }
      if (isTextInput) return;

      const noMods = !e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey;
      if (noMods && e.key === "Backspace" && archiveDrill) {
        e.preventDefault();
        e.stopPropagation();
        exitArchiveDrill();
        return;
      }
      if (noMods && !e.repeat && e.key === " ") {
        e.preventDefault();
        e.stopPropagation();
        closePreview();
        return;
      }
      if (noMods && (e.key === "ArrowUp" || e.key === "ArrowLeft")) {
        if (archiveDrill) {
          if (archiveDrill.siblings.length > 1) {
            e.preventDefault();
            e.stopPropagation();
            stepArchiveDrill(-1);
          }
        } else if (siblings.length > 1) {
          e.preventDefault();
          e.stopPropagation();
          stepPreview(-1);
        }
        return;
      }
      if (noMods && (e.key === "ArrowDown" || e.key === "ArrowRight")) {
        if (archiveDrill) {
          if (archiveDrill.siblings.length > 1) {
            e.preventDefault();
            e.stopPropagation();
            stepArchiveDrill(1);
          }
        } else if (siblings.length > 1) {
          e.preventDefault();
          e.stopPropagation();
          stepPreview(1);
        }
        return;
      }
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "c") {
        if (copyHandlerRef.current) {
          e.preventDefault();
          e.stopPropagation();
          void handleCopy();
        }
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [
    open,
    moreOpen,
    archiveDrill,
    siblings.length,
    exitArchiveDrill,
    stepArchiveDrill,
    stepPreview,
    closePreview,
    handleCopy,
  ]);

  if (!presence.mounted || !endpoint || !entry) return null;

  const isDrilled = Boolean(archiveDrill);
  const currentTitle = isDrilled
    ? memberInspect?.name ?? archiveDrill!.member.path.split("/").pop() ?? archiveDrill!.member.path
    : entry.name;
  const currentTitlePath = isDrilled ? `${entry.name} / ${archiveDrill!.member.path}` : entry.path;

  const canCycle = isDrilled ? archiveDrill!.siblings.length > 1 : siblings.length > 1;
  const cycleIdx = isDrilled
    ? archiveDrill!.siblings.findIndex((s) => s.path === archiveDrill!.member.path)
    : siblings.findIndex((s) => s.path === entry.path);
  const cycleTotal = isDrilled ? archiveDrill!.siblings.length : siblings.length;

  const externalTargetPath = isDrilled && memberInspect ? memberInspect.path : entry.path;
  const openingExternal = openingExternalPath === externalTargetPath;

  const dimsText =
    activeInspect?.imageWidth && activeInspect?.imageHeight
      ? `${activeInspect.imageWidth} × ${activeInspect.imageHeight}`
      : null;
  const linkText = activeInspect ? formatLinkBadge(activeInspect.linkInfo, activeInspect.cached) : "";
  const trafficText =
    !isDrilled && transferredBytes !== null && activeInspect && !activeInspect.linkInfo.isLocal
      ? transferredBytes === 0
        ? "缓存 0 B"
        : `已读 ${formatBytes(transferredBytes)}`
      : null;

  const metaParts = [
    dimsText,
    formatBytes(activeInspect?.size ?? (isDrilled ? archiveDrill!.member.size : entry.size)),
    isDrilled ? entry.name : endpointLabel,
    trafficText ?? linkText,
  ].filter(Boolean);

  const showGuard = Boolean(!isDrilled && inspect?.requiresConfirm && !confirmedGuard);
  const canEditThis = Boolean(!isDrilled && callbacks.onOpenEditor && inspect?.canOpenAsText);
  const canExtractThis = Boolean(
    !isDrilled && callbacks.onExtractArchive && inspect && isArchiveName(inspect.name),
  );

  const stageLoading = isDrilled ? memberLoading : inspectLoading;
  const stageError = isDrilled ? memberError : inspectError;

  return createPortal(
    <div
      className={`ql-backdrop ${presence.className}`}
      onPointerDown={(e) => {
        if (e.target === e.currentTarget) closePreview();
      }}
      onClick={() => setMoreOpen(false)}
    >
      <div className="ql-sheet" role="dialog" aria-modal="true" aria-label={currentTitle}>
        <header className="ql-head">
          <div className="ql-title-wrap">
            {isDrilled && (
              <button
                type="button"
                className="ql-back-btn"
                title="返回压缩包目录 (Esc / Backspace)"
                onClick={exitArchiveDrill}
              >
                <ChevronLeft className="ic xs" />
                <span>返回</span>
              </button>
            )}
            <span className="ql-kind">{activeInspect?.formatBadge ?? "PREVIEW"}</span>
            <span className="ql-name" title={currentTitlePath}>
              {currentTitle}
            </span>
            <span className="ql-meta">{metaParts.join(" · ")}</span>
          </div>

          <div className="ql-actions">
            <button
              type="button"
              className="ql-ico-btn"
              title={canCopyFrame ? "复制画面到剪贴板 (⌘/Ctrl+C)" : "复制文件路径"}
              onClick={() => void handleCopy()}
            >
              <Copy className="ic xs" />
            </button>

            {!isDrilled && callbacks.onTransferToOther && (
              <button
                type="button"
                className="ql-ico-btn"
                title={callbacks.transferLabel || "转存到另一侧"}
                onClick={() => callbacks.onTransferToOther?.(entry.path)}
              >
                <Download className="ic xs" />
              </button>
            )}

            <button
              type="button"
              className={`ql-ico-btn ${moreOpen ? "is-on" : ""}`}
              title="更多操作"
              onClick={(e) => {
                e.stopPropagation();
                setMoreOpen((v) => !v);
              }}
            >
              <MoreHorizontal className="ic xs" />
            </button>

            <div className="ql-head-sep" />

            <button
              type="button"
              className="ql-ico-btn"
              title="关闭预览 (Space / Esc)"
              onClick={closePreview}
            >
              <X className="ic xs" />
            </button>
          </div>
        </header>

        {moreOpen && (
          <div className="ql-more-pop" role="menu" onClick={(e) => e.stopPropagation()}>
            <button
              type="button"
              role="menuitem"
              className="ql-more-item"
              disabled={openingExternal || (isDrilled && !memberInspect)}
              onClick={() => {
                setMoreOpen(false);
                void handleOpenExternal();
              }}
            >
              <ExternalLink className="ic xs" />
              <span>用本机应用打开</span>
            </button>
            {canEditThis && (
              <button
                type="button"
                role="menuitem"
                className="ql-more-item"
                onClick={() => {
                  setMoreOpen(false);
                  handleOpenEditor();
                }}
              >
                <Pencil className="ic xs" />
                <span>在编辑器中修改</span>
              </button>
            )}
            <button
              type="button"
              role="menuitem"
              className="ql-more-item"
              onClick={() => {
                setMoreOpen(false);
                void writeClipboardText(currentTitlePath)
                  .then(() => toast("已复制路径", currentTitlePath, "ok"))
                  .catch(() => toast("复制失败", "剪贴板权限受限", "warn"));
              }}
            >
              <Copy className="ic xs" />
              <span>复制完整路径</span>
            </button>
          </div>
        )}

        <div className="ql-body">
          {stageLoading && (isDrilled || showLoadingHint) && (
            <div className="ql-center-state muted">
              {isDrilled ? "正在免解压抽取包内单文件…" : "正在探测文件信息…"}
            </div>
          )}
          {stageError && (
            <div className="ql-center-state ql-err">无法读取文件预览：{stageError}</div>
          )}

          {!stageLoading && !stageError && activeInspect && activeEndpoint && (
            <>
              {showGuard ? (
                <UnsupportedCard
                  key={activeInspect.sessionId}
                  inspect={activeInspect}
                  mode="bandwidth-guard"
                  openingExternal={openingExternal}
                  onConfirmLoad={() => setConfirmedGuard(true)}
                  onOpenExternal={() => void handleOpenExternal()}
                  onTransferToOther={
                    callbacks.onTransferToOther
                      ? () => callbacks.onTransferToOther?.(entry.path)
                      : undefined
                  }
                  transferLabel={callbacks.transferLabel}
                />
              ) : activeInspect.category === "image" && activeInspect.streamUrl ? (
                <ImageViewer
                  key={activeInspect.sessionId}
                  endpoint={activeEndpoint}
                  inspect={activeInspect}
                  streamUrl={activeInspect.streamUrl}
                  onRegisterCopy={registerCopy}
                  onLoaded={refreshTransferStats}
                />
              ) : activeInspect.category === "audio" && activeInspect.streamUrl ? (
                <AudioViewer
                  key={activeInspect.sessionId}
                  inspect={activeInspect}
                  streamUrl={activeInspect.streamUrl}
                  onLoaded={refreshTransferStats}
                />
              ) : activeInspect.category === "video" && activeInspect.streamUrl ? (
                <VideoViewer
                  key={activeInspect.sessionId}
                  inspect={activeInspect}
                  streamUrl={activeInspect.streamUrl}
                  onRegisterCopy={registerCopy}
                  onLoaded={refreshTransferStats}
                />
              ) : activeInspect.category === "pointCloud" ? (
                <Suspense fallback={<div className="ql-center-state muted">正在初始化 3D 视图…</div>}>
                  <PointCloudViewer
                    key={activeInspect.sessionId}
                    endpoint={activeEndpoint}
                    inspect={activeInspect}
                    onRegisterCopy={registerCopy}
                    onLoaded={({ bytesDownloaded, fromCache }) => {
                      if (!isDrilled) {
                        setTransferredBytes(fromCache ? 0 : bytesDownloaded);
                      }
                    }}
                  />
                </Suspense>
              ) : (activeInspect.category === "pdf" || activeInspect.category === "markdown") &&
                activeInspect.streamUrl ? (
                <DocumentViewer
                  key={activeInspect.sessionId}
                  inspect={activeInspect}
                  streamUrl={activeInspect.streamUrl}
                  onOpenEditor={canEditThis ? handleOpenEditor : undefined}
                  onLoaded={refreshTransferStats}
                />
              ) : !isDrilled && activeInspect.category === "archive" ? (
                <ArchiveViewer
                  key={activeInspect.sessionId}
                  endpoint={endpoint}
                  inspect={activeInspect}
                  cachedList={archiveListCache}
                  onListLoaded={setArchiveListCache}
                  cwd={archiveCwd}
                  onCwdChange={setArchiveCwd}
                  onOpenMember={(member, memSiblings) =>
                    setArchiveDrill({ member, siblings: memSiblings })
                  }
                  onExtractArchive={
                    canExtractThis
                      ? () => {
                          const p = entry.path;
                          closePreview();
                          callbacks.onExtractArchive?.(p);
                        }
                      : undefined
                  }
                />
              ) : activeInspect.category === "text" ? (
                <div className="ql-doc-shell">
                  <div className="ql-text-scroll">
                    {textError ? (
                      <div className="ql-center-state ql-err">无法读取文本内容：{textError}</div>
                    ) : textSnippet !== null ? (
                      <pre className="ql-text-pre">{textSnippet}</pre>
                    ) : activeInspect.size > 2 * 1024 * 1024 ? (
                      <div className="ql-center-state muted">
                        文本文件较大（{formatBytes(activeInspect.size)}），请在编辑器或日志视图中打开
                      </div>
                    ) : (
                      <div className="ql-center-state muted">正在读取文本…</div>
                    )}
                  </div>
                  {canEditThis && (
                    <div className="ql-dock">
                      <button
                        type="button"
                        className="ql-dock-btn is-primary"
                        onClick={handleOpenEditor}
                      >
                        <Pencil className="ic xs" />
                        <span>在编辑器中修改</span>
                      </button>
                    </div>
                  )}
                </div>
              ) : (
                <UnsupportedCard
                  key={activeInspect.sessionId}
                  inspect={activeInspect}
                  mode="unsupported"
                  openingExternal={openingExternal}
                  onOpenExternal={() => void handleOpenExternal()}
                  onTransferToOther={
                    !isDrilled && callbacks.onTransferToOther
                      ? () => callbacks.onTransferToOther?.(entry.path)
                      : undefined
                  }
                  transferLabel={callbacks.transferLabel}
                  onOpenEditor={canEditThis ? handleOpenEditor : undefined}
                />
              )}
            </>
          )}

          {canCycle && (
            <>
              <button
                type="button"
                className="ql-nav prev"
                title={`上一个文件 (${cycleIdx + 1}/${cycleTotal}) · ↑ / ←`}
                onClick={() => (isDrilled ? stepArchiveDrill(-1) : stepPreview(-1))}
              >
                <ChevronLeft className="ic sm" />
              </button>
              <button
                type="button"
                className="ql-nav next"
                title={`下一个文件 (${cycleIdx + 1}/${cycleTotal}) · ↓ / →`}
                onClick={() => (isDrilled ? stepArchiveDrill(1) : stepPreview(1))}
              >
                <ChevronRight className="ic sm" />
              </button>
            </>
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
}
