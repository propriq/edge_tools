import { useCallback, useEffect, useRef, useState } from "react";
import { Eye, EyeOff, X } from "lucide-react";
import {
  getFsLastEndpoints,
  getFsLastPaths,
  getFsShowHidden,
  setFsLastEndpoint,
  setFsLastPath,
  setFsShowHidden,
} from "../../core/clientStorage";
import { api, extractErrorMessage, isTauriRuntime } from "../../core/ipc";
import { usePresence } from "../../core/usePresence";
import type { FileEndpoint, FileEntry } from "../../core/types";
import { useWorkbenchStore } from "../../store/useWorkbenchStore";
import { BroadcastModal } from "./BroadcastModal";
import {
  clampContextMenuPosition,
  createInitialPaneState,
  defaultRemoteDir,
  detectSelfTransferIssue,
  formatShortDirPath,
  makeEndpoint,
  normalizeDirPath,
  partitionExistingConflicts,
  partitionInFlightConflicts,
  resolveEndpointLabel,
  type BroadcastModalState,
  type ConflictModalState,
  type DeleteModalState,
  type FileContextMenuState,
  type FileDragState,
  type PaneSide,
  type PaneState,
  type RenameModalState,
} from "./fileStudioHelpers";
import { FileStudioOverlays } from "./FileStudioOverlays";
import { FileStudioPane } from "./FileStudioPane";
import { TransferDock } from "./TransferDock";

export function FileStudio() {
  const open = useWorkbenchStore((s) => s.fileStudioOpen);
  const setOpen = useWorkbenchStore((s) => s.setFileStudioOpen);
  const devices = useWorkbenchStore((s) => s.devices);
  const groups = useWorkbenchStore((s) => s.groups);
  const activeDeviceId = useWorkbenchStore((s) => s.activeDeviceId);
  const bookmarks = useWorkbenchStore((s) => s.bookmarks);
  const transfers = useWorkbenchStore((s) => s.transfers);
  const upsertTransferJob = useWorkbenchStore((s) => s.upsertTransferJob);
  const dismissTransferJob = useWorkbenchStore((s) => s.dismissTransferJob);
  const clearFinishedTransfers = useWorkbenchStore((s) => s.clearFinishedTransfers);
  const upsertBookmark = useWorkbenchStore((s) => s.upsertBookmark);
  const deleteBookmark = useWorkbenchStore((s) => s.deleteBookmark);
  const setEditorTarget = useWorkbenchStore((s) => s.setEditorTarget);
  const openTerminalAtDir = useWorkbenchStore((s) => s.openTerminalAtDir);
  const toast = useWorkbenchStore((s) => s.toast);

  const initialEndpoints = getFsLastEndpoints();
  const initialPaths = getFsLastPaths();
  const defaultRightDev = initialEndpoints.right || activeDeviceId || devices[0]?.id || "local";
  const defaultLeftEp = initialEndpoints.left || "local";

  const [left, setLeft] = useState<PaneState>(() =>
    createInitialPaneState(defaultLeftEp, initialPaths[defaultLeftEp] || "~"),
  );

  const [right, setRight] = useState<PaneState>(() =>
    createInitialPaneState(
      defaultRightDev,
      initialPaths[defaultRightDev] ||
        (defaultRightDev === "local"
          ? "~"
          : defaultRemoteDir(devices.find((d) => d.id === defaultRightDev))),
      initialPaths[defaultRightDev] || "~/workspace",
    ),
  );

  const [showHidden, setShowHidden] = useState<boolean>(getFsShowHidden);
  const [ctxMenu, setCtxMenu] = useState<FileContextMenuState | null>(null);
  const [deleteModal, setDeleteModal] = useState<DeleteModalState | null>(null);
  const [renameModal, setRenameModal] = useState<RenameModalState | null>(null);
  const [conflictModal, setConflictModal] = useState<ConflictModalState | null>(null);
  const [broadcastModal, setBroadcastModal] = useState<BroadcastModalState | null>(null);
  const presence = usePresence(open, 190);

  // Close right-click menu on outside pointerdown, Escape, or window resize.
  // Deliberately avoid global capture `scroll` dismissal: live-tailing background logs
  // / terminal output and trackpad micro-inertia emit scroll events that would dismiss the menu.
  useEffect(() => {
    if (!ctxMenu) return;
    const onDown = (e: PointerEvent) => {
      const target = e.target as HTMLElement | null;
      if (target?.closest("[data-fs-ctx]")) return;
      setCtxMenu(null);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setCtxMenu(null);
    };
    const onResize = () => setCtxMenu(null);
    window.addEventListener("pointerdown", onDown, true);
    window.addEventListener("keydown", onKey);
    window.addEventListener("resize", onResize);
    return () => {
      window.removeEventListener("pointerdown", onDown, true);
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("resize", onResize);
    };
  }, [ctxMenu]);

  // Allow Escape to cancel delete or transfer-conflict confirmation modals
  useEffect(() => {
    if (!deleteModal || deleteModal.busy) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setDeleteModal(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [deleteModal]);

  useEffect(() => {
    if (!conflictModal || conflictModal.busy) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setConflictModal(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [conflictModal]);

  // Monotonic request sequence per pane — ignores stale responses & timeouts after switching device/dir
  const reqSeqRef = useRef<{ left: number; right: number }>({ left: 0, right: 0 });
  const conflictSeqRef = useRef(0);
  const leftRef = useRef(left);
  const rightRef = useRef(right);
  leftRef.current = left;
  rightRef.current = right;
  const lastActiveDevOnOpenRef = useRef<string | null>(null);
  const hasOpenedOnceRef = useRef(false);

  // Pointer-event cross-pane drag-and-drop state (reliable across WKWebView / WebKitGTK / WebView2)
  const dragRef = useRef<FileDragState | null>(null);
  const [dragUi, setDragUi] = useState<FileDragState | null>(null);
  const suppressClickRef = useRef(false);

  const toggleShowHidden = useCallback(() => {
    setShowHidden((prev) => {
      const next = !prev;
      setFsShowHidden(next);
      return next;
    });
  }, []);

  const resolveInitialPathFor = useCallback(
    (endpointKey: string) => {
      const saved = getFsLastPaths()[endpointKey];
      if (saved) return saved;
      if (endpointKey === "local") return "~";
      const dev = devices.find((d) => d.id === endpointKey);
      return defaultRemoteDir(dev);
    },
    [devices],
  );

  const loadPane = useCallback(async (side: PaneSide, endpointKey: string, path: string) => {
    const setter = side === "left" ? setLeft : setRight;
    const seq = ++reqSeqRef.current[side];
    setFsLastEndpoint(side, endpointKey);
    if (!isTauriRuntime()) return;
    setter((p) => {
      const endpointChanged = p.endpointKey !== endpointKey;
      return {
        ...p,
        endpointKey,
        path,
        pathDraft: path,
        entries: endpointChanged ? [] : p.entries,
        filter: endpointChanged ? "" : p.filter,
        editingPath: endpointChanged ? false : p.editingPath,
        addingFolder: endpointChanged ? false : p.addingFolder,
        loading: true,
        error: null,
        selected: new Set(),
        lastClickedPath: null,
      };
    });
    try {
      const res = await api.listDir(makeEndpoint(endpointKey), path);
      if (reqSeqRef.current[side] !== seq) return;
      setFsLastPath(endpointKey, res.resolvedPath);
      setter((p) => ({
        ...p,
        path: res.resolvedPath,
        pathDraft: res.resolvedPath,
        entries: res.entries,
        loading: false,
        error: null,
      }));
    } catch (err) {
      if (reqSeqRef.current[side] !== seq) return;
      setter((p) => ({
        ...p,
        loading: false,
        error: extractErrorMessage(err),
      }));
    }
  }, []);

  // Preserve endpoints & per-device last paths across close/reopen; follow sidebar device switch cleanly
  useEffect(() => {
    if (!open) {
      reqSeqRef.current.left += 1;
      reqSeqRef.current.right += 1;
      setCtxMenu(null);
      return;
    }

    const validEndpoint = (key?: string | null) =>
      Boolean(key && (key === "local" || devices.some((d) => d.id === key)));

    const savedEps = getFsLastEndpoints();
    const leftEp = validEndpoint(leftRef.current.endpointKey)
      ? leftRef.current.endpointKey
      : validEndpoint(savedEps.left)
        ? savedEps.left!
        : "local";

    let rightEp = rightRef.current.endpointKey;
    const activeChanged =
      Boolean(activeDeviceId) && activeDeviceId !== lastActiveDevOnOpenRef.current;

    if (!hasOpenedOnceRef.current) {
      rightEp = validEndpoint(activeDeviceId)
        ? activeDeviceId!
        : validEndpoint(savedEps.right)
          ? savedEps.right!
          : devices[0]?.id || "local";
    } else if (activeChanged && validEndpoint(activeDeviceId)) {
      rightEp = activeDeviceId!;
    } else if (!validEndpoint(rightEp)) {
      rightEp = validEndpoint(activeDeviceId) ? activeDeviceId! : devices[0]?.id || "local";
    }

    hasOpenedOnceRef.current = true;
    lastActiveDevOnOpenRef.current = activeDeviceId;

    void loadPane("left", leftEp, resolveInitialPathFor(leftEp));
    void loadPane("right", rightEp, resolveInitialPathFor(rightEp));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  // While FileStudio stays open, immediately follow topbar / board / FleetHub device switches
  useEffect(() => {
    if (!open || !activeDeviceId) return;
    if (!devices.some((d) => d.id === activeDeviceId)) return;

    const prevActive = lastActiveDevOnOpenRef.current;
    if (activeDeviceId === prevActive) return;
    lastActiveDevOnOpenRef.current = activeDeviceId;

    const leftEp = leftRef.current.endpointKey;
    const rightEp = rightRef.current.endpointKey;

    // Follow on whichever side was showing the previous active device when panes were swapped
    // (e.g. left = remote, right = local); otherwise follow on the standard remote (right) pane.
    const targetSide: PaneSide =
      rightEp === "local" && leftEp === prevActive ? "left" : "right";
    const currentEp = targetSide === "left" ? leftEp : rightEp;
    if (currentEp === activeDeviceId) return;

    void loadPane(targetSide, activeDeviceId, resolveInitialPathFor(activeDeviceId));
  }, [open, activeDeviceId, devices, loadPane, resolveInitialPathFor]);

  // Auto-refresh destination pane whenever a transfer or extract job completes
  const prevJobStatesRef = useRef<Record<string, string>>({});
  useEffect(() => {
    const prev = prevJobStatesRef.current;
    const newlyDoneKeys = new Set<string>();
    const newlyDoneLabels = new Set<string>();
    const nextMap: Record<string, string> = {};
    for (const j of transfers) {
      nextMap[j.id] = j.state;
      const prevState = prev[j.id];
      const transitionedToDone = j.state === "done" && prevState && prevState !== "done";
      const transitionedToFailed = j.state === "failed" && prevState && prevState !== "failed";
      if (transitionedToDone) {
        if (j.dstEndpointKey) newlyDoneKeys.add(j.dstEndpointKey);
        newlyDoneLabels.add(j.dstLabel);
        if (j.jobKind === "extract") {
          toast("解压完成", j.dstDir ? `${j.label} → ${j.dstDir}` : j.label, "ok");
        }
      } else if (transitionedToFailed && j.jobKind === "extract") {
        toast("解压失败", j.error || j.label, "warn");
      }
    }
    prevJobStatesRef.current = nextMap;
    if (!open || (newlyDoneKeys.size === 0 && newlyDoneLabels.size === 0)) return;

    const lKey = leftRef.current.endpointKey;
    const rKey = rightRef.current.endpointKey;
    const lLabel = resolveEndpointLabel(lKey, devices);
    const rLabel = resolveEndpointLabel(rKey, devices);
    if (newlyDoneKeys.has(lKey) || newlyDoneLabels.has(lLabel)) {
      void loadPane("left", lKey, leftRef.current.path);
    }
    if (newlyDoneKeys.has(rKey) || newlyDoneLabels.has(rLabel)) {
      void loadPane("right", rKey, rightRef.current.path);
    }
  }, [transfers, open, devices, loadPane, toast]);

  const endpointLabel = useCallback(
    (key: string) => resolveEndpointLabel(key, devices),
    [devices],
  );

  const handleExtractArchive = useCallback(
    async (endpointKey: string, archivePath: string) => {
      if (!isTauriRuntime()) return;
      try {
        const job = await api.extractArchive(
          makeEndpoint(endpointKey),
          archivePath,
          undefined,
          endpointLabel(endpointKey),
        );
        upsertTransferJob(job);
      } catch (err) {
        toast("启动解压失败", extractErrorMessage(err), "warn");
      }
    },
    [endpointLabel, upsertTransferJob, toast],
  );

  const enqueueTransfer = useCallback(
    async (
      fromEndpointKey: string,
      toEndpointKey: string,
      paths: string[],
      targetDir: string,
      skippedActiveNames: string[] = [],
    ) => {
      if (!isTauriRuntime() || paths.length === 0) return;
      const srcLabel = endpointLabel(fromEndpointKey);
      const dstLabel = endpointLabel(toEndpointKey);
      try {
        const created = await api.startTransfer({
          src: makeEndpoint(fromEndpointKey),
          srcPaths: paths,
          dst: makeEndpoint(toEndpointKey),
          dstDir: targetDir,
          srcLabel,
          dstLabel,
        });
        if (created.length === 0) {
          toast("任务已在传输中", `相同目标文件正在传往 ${dstLabel}，已自动忽略重复提交`, "info");
          return;
        }
        const skipNote =
          skippedActiveNames.length > 0
            ? `（已跳过 ${skippedActiveNames.length} 个传输中的重复项）`
            : "";
        const shortDir = formatShortDirPath(targetDir);
        const dstDisplay = shortDir ? `${dstLabel}:${shortDir}` : dstLabel;
        toast(
          "已加入传输队列",
          `${paths.length} 项：${srcLabel} → ${dstDisplay}${skipNote}`,
          "ok",
        );
      } catch (err) {
        toast("启动传输失败", extractErrorMessage(err), "warn");
      }
    },
    [endpointLabel, toast],
  );

  const triggerTransfer = useCallback(
    async (from: PaneState, to: PaneState, paths: string[], dstDirOverride?: string) => {
      if (!isTauriRuntime() || paths.length === 0) return;
      const targetDir = dstDirOverride || to.path;
      const fromLabel = endpointLabel(from.endpointKey);
      const toLabel = endpointLabel(to.endpointKey);

      // 1. Block destructive self-copy (same endpoint & same dir, or copying a folder into itself)
      const selfIssue = detectSelfTransferIssue(
        from.endpointKey,
        from.path,
        to.endpointKey,
        targetDir,
        paths,
      );
      if (selfIssue) {
        toast(
          selfIssue.kind === "same-dir" ? "源目录与目标目录相同" : "无法复制到自身目录内",
          selfIssue.kind === "same-dir"
            ? `目标位置与源位置一致（${targetDir}），已取消操作`
            : `不能将「${selfIssue.names[0]}」传到它自己的子目录中`,
          "warn",
        );
        return;
      }

      // 2. Deduplicate against active (queued/running) transfers targeting the exact same destination
      const activeTransfers = useWorkbenchStore.getState().transfers;
      const { activeNames, remainingPaths } = partitionInFlightConflicts(
        activeTransfers,
        to.endpointKey,
        toLabel,
        targetDir,
        paths,
      );
      if (remainingPaths.length === 0) {
        const preview =
          activeNames.length <= 2
            ? activeNames.join("、")
            : `${activeNames.slice(0, 2).join("、")} 等 ${activeNames.length} 项`;
        toast("任务已在传输中", `${preview} 正在传往 ${toLabel}，无需重复提交`, "info");
        return;
      }

      // 3. Detect existing same-name files/folders in destination (0 RTT for current open dir!)
      let dstEntries = to.entries;
      const targetingSubfolder =
        Boolean(dstDirOverride) &&
        normalizeDirPath(dstDirOverride!) !== normalizeDirPath(to.path);
      if (targetingSubfolder) {
        try {
          const listing = await api.listDir(makeEndpoint(to.endpointKey), targetDir);
          dstEntries = listing.entries;
        } catch {
          dstEntries = [];
        }
      }

      const { conflicts, nonConflictPaths } = partitionExistingConflicts(
        from.entries,
        dstEntries,
        remainingPaths,
      );

      if (conflicts.length === 0) {
        await enqueueTransfer(
          from.endpointKey,
          to.endpointKey,
          remainingPaths,
          targetDir,
          activeNames,
        );
        return;
      }

      const seq = ++conflictSeqRef.current;
      setConflictModal({
        fromEndpointKey: from.endpointKey,
        fromLabel,
        toEndpointKey: to.endpointKey,
        toLabel,
        targetDir,
        allPaths: remainingPaths,
        nonConflictPaths,
        conflicts,
        skippedActiveNames: activeNames,
        busy: false,
      });

      // Fast <5ms head+mid+tail SHA-256 fingerprint check for same-size regular files
      // so identical files with newer destination mtime are never falsely flagged as "目标较新".
      const sameSizeFiles = conflicts.filter((c) => c.contentCheck === "pending");
      if (sameSizeFiles.length > 0) {
        const srcEp = makeEndpoint(from.endpointKey);
        const dstEp = makeEndpoint(to.endpointKey);
        const srcFpPaths = sameSizeFiles.map((c) => c.path);
        const dstFpPaths = sameSizeFiles.map((c) => c.dstPath);
        void Promise.all([
          api.fingerprintFiles(srcEp, srcFpPaths).catch(() => []),
          api.fingerprintFiles(dstEp, dstFpPaths).catch(() => []),
        ]).then(([srcFps, dstFps]) => {
          if (conflictSeqRef.current !== seq) return;
          const srcMap = new Map(srcFps.map((f) => [f.path, f]));
          const dstMap = new Map(dstFps.map((f) => [f.path, f]));
          setConflictModal((prev) => {
            if (!prev) return prev;
            return {
              ...prev,
              conflicts: prev.conflicts.map((item) => {
                if (item.contentCheck !== "pending") return item;
                const sf = srcMap.get(item.path);
                const df = dstMap.get(item.dstPath);
                if (!sf || !df) return { ...item, contentCheck: "unknown" };
                if (sf.size === df.size && sf.digest === df.digest) {
                  return {
                    ...item,
                    contentCheck: sf.full && df.full ? "same-full" : "same-sampled",
                  };
                }
                return { ...item, contentCheck: "diff" };
              }),
            };
          });
        });
      }
    },
    [endpointLabel, enqueueTransfer, toast],
  );

  // Global pointer drag-and-drop listeners between Left <-> Right panes
  useEffect(() => {
    const hitTest = (clientX: number, clientY: number) => {
      const cur = dragRef.current;
      if (!cur) return;
      const opposite: PaneSide = cur.fromSide === "left" ? "right" : "left";
      const els = document.elementsFromPoint(clientX, clientY);

      const dirEl = els.find(
        (el) =>
          el.getAttribute("data-fs-side") === opposite &&
          el.hasAttribute("data-fs-drop-dir"),
      ) as HTMLElement | undefined;

      if (dirEl) {
        cur.targetSide = opposite;
        cur.targetDir = dirEl.getAttribute("data-fs-drop-dir");
        cur.targetDirName = dirEl.getAttribute("data-fs-drop-name");
        return;
      }

      const paneEl = els.find(
        (el) => el.getAttribute("data-fs-pane") === opposite,
      ) as HTMLElement | undefined;
      if (paneEl) {
        cur.targetSide = opposite;
        cur.targetDir = null;
        cur.targetDirName = null;
      } else {
        cur.targetSide = null;
        cur.targetDir = null;
        cur.targetDirName = null;
      }
    };

    const onPointerMove = (e: PointerEvent) => {
      const cur = dragRef.current;
      if (!cur) return;
      if (!cur.active) {
        if (Math.hypot(e.clientX - cur.startX, e.clientY - cur.startY) < 6) return;
        cur.active = true;
        suppressClickRef.current = true;
        document.body.classList.add("is-dragging-dv");
        window.getSelection()?.removeAllRanges();
      }
      cur.x = e.clientX;
      cur.y = e.clientY;
      hitTest(e.clientX, e.clientY);
      setDragUi({ ...cur });
    };

    const finishDrag = (e?: PointerEvent) => {
      const cur = dragRef.current;
      if (!cur) return;
      if (cur.active && e) {
        hitTest(e.clientX, e.clientY);
      }
      dragRef.current = null;
      document.body.classList.remove("is-dragging-dv");
      setDragUi(null);

      if (cur.active && e) {
        if (cur.targetSide) {
          const fromPane = cur.fromSide === "left" ? leftRef.current : rightRef.current;
          const toPane = cur.targetSide === "left" ? leftRef.current : rightRef.current;
          void triggerTransfer(fromPane, toPane, cur.paths, cur.targetDir || undefined);
        }
        window.setTimeout(() => {
          suppressClickRef.current = false;
        }, 50);
      } else {
        suppressClickRef.current = false;
      }
    };

    const onPointerUp = (e: PointerEvent) => finishDrag(e);
    const onPointerCancel = () => finishDrag();
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && dragRef.current) finishDrag();
    };

    window.addEventListener("pointermove", onPointerMove);
    window.addEventListener("pointerup", onPointerUp);
    window.addEventListener("pointercancel", onPointerCancel);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("pointerup", onPointerUp);
      window.removeEventListener("pointercancel", onPointerCancel);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [triggerTransfer]);

  const handleStartRowDrag = useCallback(
    (side: PaneSide, entry: FileEntry, paths: string[], e: React.PointerEvent) => {
      dragRef.current = {
        fromSide: side,
        paths,
        label: paths.length > 1 ? `${entry.name} 等 ${paths.length} 项` : entry.name,
        startX: e.clientX,
        startY: e.clientY,
        x: e.clientX,
        y: e.clientY,
        active: false,
        targetSide: null,
        targetDir: null,
        targetDirName: null,
      };
    },
    [],
  );

  const handleOpenContextMenu = useCallback(
    (side: PaneSide, e: React.MouseEvent, entry: FileEntry | null) => {
      e.preventDefault();
      e.stopPropagation();
      const pane = side === "left" ? leftRef.current : rightRef.current;
      const setter = side === "left" ? setLeft : setRight;
      let targetPaths: string[] = [];
      if (entry) {
        if (pane.selected.has(entry.path) && pane.selected.size > 0) {
          targetPaths = Array.from(pane.selected);
        } else {
          targetPaths = [entry.path];
          setter((p) => ({
            ...p,
            selected: new Set([entry.path]),
            lastClickedPath: entry.path,
          }));
        }
      }
      const pos = clampContextMenuPosition(
        e.clientX,
        e.clientY,
        Boolean(entry),
        window.innerWidth,
        window.innerHeight,
      );
      setCtxMenu({ side, x: pos.x, y: pos.y, entry, paths: targetPaths });
    },
    [],
  );

  const handleOpenBroadcast = useCallback(
    (side: PaneSide, paths: string[]) => {
      const pane = side === "left" ? leftRef.current : rightRef.current;
      const other = side === "left" ? rightRef.current : leftRef.current;
      setBroadcastModal({
        side,
        paths,
        dstDir: other.endpointKey !== "local" ? other.path : "~/workspace",
        targetIds: new Set(
          devices
            .filter((d) => d.kind !== "local" && d.id !== pane.endpointKey)
            .map((d) => d.id),
        ),
      });
    },
    [devices],
  );

  const handleSubmitBroadcast = useCallback(async () => {
    if (!broadcastModal) return;
    const srcPane = broadcastModal.side === "left" ? leftRef.current : rightRef.current;
    const targets = devices
      .filter((d) => broadcastModal.targetIds.has(d.id))
      .map((d) => ({
        deviceId: d.id,
        deviceName: d.name,
        dstDir: broadcastModal.dstDir.trim() || defaultRemoteDir(d),
      }));
    const paths = broadcastModal.paths;
    setBroadcastModal(null);
    try {
      await api.broadcastFiles(
        makeEndpoint(srcPane.endpointKey),
        paths,
        targets,
        endpointLabel(srcPane.endpointKey),
      );
      toast("已启动并行分发", `${paths.length} 项 → ${targets.length} 台设备`, "ok");
    } catch (err) {
      toast("批量分发失败", extractErrorMessage(err), "warn");
    }
  }, [broadcastModal, devices, endpointLabel, toast]);

  const handleOpenEditor = useCallback(
    (endpoint: FileEndpoint, deviceName: string, path: string) => {
      setEditorTarget({ endpoint, deviceName, path });
    },
    [setEditorTarget],
  );

  if (!presence.mounted) return null;

  return (
    <div
      className={`sheet ${presence.className}`}
      style={presence.exiting ? { pointerEvents: "none" } : undefined}
    >
      <div className="sheet-head">
        <div className="sheet-title">
          <b>文件与传输工作台</b>
          <span className="muted small">
            单击选中 · 双击打开 · 支持左右拖放传文件与文件夹
          </span>
        </div>

        <div className="sheet-head-r">
          <button
            className={`btn sm ${showHidden ? "soft" : ""}`}
            onClick={toggleShowHidden}
            title={showHidden ? "点击隐藏以 . 开头的隐藏文件" : "点击显示以 . 开头的隐藏文件"}
          >
            {showHidden ? <Eye className="ic xs" /> : <EyeOff className="ic xs" />}
            <span>{showHidden ? "隐藏文件：开" : "显示隐藏文件"}</span>
          </button>
          <button className="icon-btn sm" onClick={() => setOpen(false)} title="关闭 (Esc)">
            <X className="ic sm" />
          </button>
        </div>
      </div>

      <div className="sheet-panes">
        <FileStudioPane
          side="left"
          pane={left}
          other={right}
          setPane={setLeft}
          devices={devices}
          bookmarks={bookmarks}
          showHidden={showHidden}
          dragUi={dragUi}
          suppressClickRef={suppressClickRef}
          resolveInitialPathFor={resolveInitialPathFor}
          endpointLabel={endpointLabel}
          onLoadPane={loadPane}
          onStartRowDrag={handleStartRowDrag}
          onTriggerTransfer={triggerTransfer}
          onOpenContextMenu={handleOpenContextMenu}
          onOpenBroadcast={handleOpenBroadcast}
          onUpsertBookmark={upsertBookmark}
          onDeleteBookmark={deleteBookmark}
          onOpenEditor={handleOpenEditor}
          onExtractArchive={handleExtractArchive}
          onOpenTerminalAtDir={openTerminalAtDir}
          onToast={toast}
        />
        <div className="sheet-gap" />
        <FileStudioPane
          side="right"
          pane={right}
          other={left}
          setPane={setRight}
          devices={devices}
          bookmarks={bookmarks}
          showHidden={showHidden}
          dragUi={dragUi}
          suppressClickRef={suppressClickRef}
          resolveInitialPathFor={resolveInitialPathFor}
          endpointLabel={endpointLabel}
          onLoadPane={loadPane}
          onStartRowDrag={handleStartRowDrag}
          onTriggerTransfer={triggerTransfer}
          onOpenContextMenu={handleOpenContextMenu}
          onOpenBroadcast={handleOpenBroadcast}
          onUpsertBookmark={upsertBookmark}
          onDeleteBookmark={deleteBookmark}
          onOpenEditor={handleOpenEditor}
          onExtractArchive={handleExtractArchive}
          onOpenTerminalAtDir={openTerminalAtDir}
          onToast={toast}
        />
      </div>

      <TransferDock
        transfers={transfers}
        onCancelTransfer={(jobId) => void api.cancelTransfer(jobId)}
        onDismissTransfer={dismissTransferJob}
        onClearFinished={clearFinishedTransfers}
      />

      {broadcastModal && (
        <BroadcastModal
          modal={broadcastModal}
          groups={groups}
          devices={devices}
          onChange={setBroadcastModal}
          onClose={() => setBroadcastModal(null)}
          onSubmit={handleSubmitBroadcast}
        />
      )}

      <FileStudioOverlays
        left={left}
        right={right}
        setLeft={setLeft}
        setRight={setRight}
        showHidden={showHidden}
        ctxMenu={ctxMenu}
        setCtxMenu={setCtxMenu}
        deleteModal={deleteModal}
        setDeleteModal={setDeleteModal}
        renameModal={renameModal}
        setRenameModal={setRenameModal}
        conflictModal={conflictModal}
        setConflictModal={setConflictModal}
        onConfirmConflictTransfer={enqueueTransfer}
        dragUi={dragUi}
        endpointLabel={endpointLabel}
        onLoadPane={loadPane}
        onTriggerTransfer={triggerTransfer}
        onOpenBroadcast={handleOpenBroadcast}
        onToggleShowHidden={toggleShowHidden}
        onOpenEditor={handleOpenEditor}
        onExtractArchive={handleExtractArchive}
        onOpenTerminalAtDir={openTerminalAtDir}
        onToast={toast}
      />
    </div>
  );
}
