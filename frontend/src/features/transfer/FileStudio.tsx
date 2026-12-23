import { useCallback, useEffect, useRef, useState } from "react";
import { Eye, EyeOff, X } from "lucide-react";
import {
  getFsLastEndpoints,
  getFsLastPaths,
  getFsShowHidden,
  getFsSort,
  setFsLastEndpoint,
  setFsLastPath,
  setFsShowHidden,
  setFsSort,
} from "../../core/clientStorage";
import { shouldDoubleClickQuickLook } from "../../core/fileKind";
import { api, extractErrorMessage, isTauriRuntime } from "../../core/ipc";
import { usePresence } from "../../core/usePresence";
import type { FileEndpoint, FileEntry } from "../../core/types";
import type { FileStudioTarget } from "../../store/types";
import { useWorkbenchStore } from "../../store/useWorkbenchStore";
import { usePreviewStore } from "../preview/usePreviewStore";
import { BroadcastModal } from "./BroadcastModal";
import { CompressModal } from "./CompressModal";
import { FilePropertiesModal } from "./FilePropertiesModal";
import {
  canGoParentDir,
  clampContextMenuPosition,
  createInitialPaneState,
  defaultRemoteDir,
  detectOverwriteAncestorIssue,
  detectSelfTransferIssue,
  extractPathBasename,
  filterPaneEntries,
  formatShortDirPath,
  makeEndpoint,
  normalizeDirPath,
  parentDirPath,
  partitionExistingConflicts,
  partitionInFlightConflicts,
  pushPaneHistory,
  resolveEndpointLabel,
  resolveFileStudioTargetSide,
  sortPaneEntries,
  suggestArchiveName,
  toggleSortField,
  type BroadcastModalState,
  type CompressModalState,
  type ConflictModalState,
  type DeleteModalState,
  type FileClipboardState,
  type FileContextMenuState,
  type FileDragState,
  type FileSortField,
  type FileSortPref,
  type PaneSide,
  type PaneState,
  type PropertiesModalState,
  type RenameModalState,
} from "./fileStudioHelpers";
import { FileStudioOverlays } from "./FileStudioOverlays";
import { FileStudioPane } from "./FileStudioPane";
import { TransferDock } from "./TransferDock";
import { useFileStudioShortcuts } from "./useFileStudioShortcuts";
import { useOsFileDrop } from "./useOsFileDrop";

export function FileStudio() {
  const open = useWorkbenchStore((s) => s.fileStudioOpen);
  const setOpen = useWorkbenchStore((s) => s.setFileStudioOpen);
  const fileStudioTarget = useWorkbenchStore((s) => s.fileStudioTarget);
  const clearFileStudioTarget = useWorkbenchStore((s) => s.clearFileStudioTarget);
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
  const editorTarget = useWorkbenchStore((s) => s.editorTarget);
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

  const [activeSide, setActiveSide] = useState<PaneSide>("right");
  const [showHidden, setShowHidden] = useState<boolean>(getFsShowHidden);
  const [sort, setSort] = useState<FileSortPref>(getFsSort);
  const [clipboard, setClipboard] = useState<FileClipboardState | null>(null);
  const [ctxMenu, setCtxMenu] = useState<FileContextMenuState | null>(null);
  const [deleteModal, setDeleteModal] = useState<DeleteModalState | null>(null);
  const [renameModal, setRenameModal] = useState<RenameModalState | null>(null);
  const [conflictModal, setConflictModal] = useState<ConflictModalState | null>(null);
  const [broadcastModal, setBroadcastModal] = useState<BroadcastModalState | null>(null);
  const [propertiesModal, setPropertiesModal] = useState<PropertiesModalState | null>(null);
  const [compressModal, setCompressModal] = useState<CompressModalState | null>(null);
  const presence = usePresence(open, 190);
  const leftFilterRef = useRef<HTMLInputElement>(null);
  const rightFilterRef = useRef<HTMLInputElement>(null);
  const clipboardRef = useRef(clipboard);
  clipboardRef.current = clipboard;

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
  const handledTargetIdRef = useRef(0);
  const activeOpenTargetRef = useRef<FileStudioTarget | null>(null);
  const pendingSelectRef = useRef<{
    left: { selectPath: string; revealSelected: boolean } | null;
    right: { selectPath: string; revealSelected: boolean } | null;
  }>({ left: null, right: null });
  const revealSeqRef = useRef(0);
  const [revealRequest, setRevealRequest] = useState<{
    side: PaneSide;
    path: string;
    seq: number;
  } | null>(null);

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

  const handleToggleSort = useCallback((field: FileSortField) => {
    setSort((prev) => {
      const next = toggleSortField(prev, field);
      setFsSort(next);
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

  const loadPane = useCallback(
    async (
      side: PaneSide,
      endpointKey: string,
      path: string,
      opts?: {
        historyMode?: "push" | "none";
        selectPath?: string;
        clearFilter?: boolean;
        revealSelected?: boolean;
      },
    ) => {
      const setter = side === "left" ? setLeft : setRight;
      const historyMode = opts?.historyMode ?? "push";
      const prevEndpointKey = (side === "left" ? leftRef.current : rightRef.current).endpointKey;
      const endpointChanged = prevEndpointKey !== endpointKey;
      const seq = ++reqSeqRef.current[side];
      if (opts?.selectPath) {
        pendingSelectRef.current[side] = {
          selectPath: opts.selectPath,
          revealSelected: Boolean(opts.revealSelected),
        };
      } else {
        pendingSelectRef.current[side] = null;
        setRevealRequest((prev) => (prev?.side === side ? null : prev));
      }
      setFsLastEndpoint(side, endpointKey);
      if (!isTauriRuntime()) return;
      setter((p) => {
        const epChanged = p.endpointKey !== endpointKey;
        return {
          ...p,
          endpointKey,
          path,
          pathDraft: path,
          entries: epChanged ? [] : p.entries,
          filter: epChanged || opts?.clearFilter ? "" : p.filter,
          editingPath: epChanged ? false : p.editingPath,
          inlineCreateKind: epChanged ? null : p.inlineCreateKind,
          inlineCreateName: epChanged ? "" : p.inlineCreateName,
          history: epChanged ? [] : p.history,
          historyIndex: epChanged ? -1 : p.historyIndex,
          loading: true,
          error: null,
          selected: new Set(),
          lastClickedPath: null,
        };
      });
      try {
        const res = await api.listDir(makeEndpoint(endpointKey), path);
        if (reqSeqRef.current[side] !== seq) return;
        pendingSelectRef.current[side] = null;
        setFsLastPath(endpointKey, res.resolvedPath);
        let matchedSelectPath: string | null = null;
        if (opts?.selectPath) {
          const matched =
            res.entries.find((e) => e.path === opts.selectPath) ??
            res.entries.find(
              (e) =>
                normalizeDirPath(e.path) === normalizeDirPath(opts.selectPath!) ||
                e.name === extractPathBasename(opts.selectPath!),
            );
          if (matched) {
            matchedSelectPath = matched.path;
          }
        }
        setter((p) => {
          const hist =
            endpointChanged || p.history.length === 0
              ? { history: [res.resolvedPath], historyIndex: 0 }
              : historyMode === "push"
                ? pushPaneHistory(p.history, p.historyIndex, res.resolvedPath)
                : { history: p.history, historyIndex: p.historyIndex };
          const nextSelected = matchedSelectPath
            ? new Set<string>([matchedSelectPath])
            : new Set<string>();
          return {
            ...p,
            path: res.resolvedPath,
            pathDraft: res.resolvedPath,
            entries: res.entries,
            history: hist.history,
            historyIndex: hist.historyIndex,
            selected: nextSelected,
            lastClickedPath: matchedSelectPath,
            loading: false,
            error: null,
          };
        });
        if (opts?.revealSelected && matchedSelectPath) {
          setRevealRequest({
            side,
            path: matchedSelectPath,
            seq: ++revealSeqRef.current,
          });
        }
      } catch (err) {
        if (reqSeqRef.current[side] !== seq) return;
        pendingSelectRef.current[side] = null;
        setter((p) => ({
          ...p,
          loading: false,
          error: extractErrorMessage(err),
        }));
      }
    },
    [],
  );

  const handleGoBack = useCallback(
    (side: PaneSide) => {
      const pane = side === "left" ? leftRef.current : rightRef.current;
      const setter = side === "left" ? setLeft : setRight;
      if (pane.historyIndex <= 0) return;
      const nextIdx = pane.historyIndex - 1;
      const targetPath = pane.history[nextIdx];
      if (!targetPath) return;
      setter((p) => ({ ...p, historyIndex: nextIdx }));
      void loadPane(side, pane.endpointKey, targetPath, { historyMode: "none" });
    },
    [loadPane],
  );

  const handleGoForward = useCallback(
    (side: PaneSide) => {
      const pane = side === "left" ? leftRef.current : rightRef.current;
      const setter = side === "left" ? setLeft : setRight;
      if (pane.historyIndex < 0 || pane.historyIndex >= pane.history.length - 1) return;
      const nextIdx = pane.historyIndex + 1;
      const targetPath = pane.history[nextIdx];
      if (!targetPath) return;
      setter((p) => ({ ...p, historyIndex: nextIdx }));
      void loadPane(side, pane.endpointKey, targetPath, { historyMode: "none" });
    },
    [loadPane],
  );

  const handleGoParent = useCallback(
    (side: PaneSide) => {
      const pane = side === "left" ? leftRef.current : rightRef.current;
      if (!canGoParentDir(pane.path)) return;
      void loadPane(side, pane.endpointKey, parentDirPath(pane.path));
    },
    [loadPane],
  );

  const handleSelectAll = useCallback(
    (side: PaneSide) => {
      const pane = side === "left" ? leftRef.current : rightRef.current;
      const setter = side === "left" ? setLeft : setRight;
      const visible = sortPaneEntries(
        filterPaneEntries(pane.entries, showHidden, pane.filter),
        sort,
      );
      if (visible.length === 0) return;
      setter((p) => ({
        ...p,
        selected: new Set(visible.map((e) => e.path)),
        lastClickedPath: visible[visible.length - 1]?.path ?? null,
      }));
    },
    [showHidden, sort],
  );

  const handleDuplicatePath = useCallback(
    async (side: PaneSide, endpointKey: string, dirPath: string, path: string) => {
      if (!isTauriRuntime()) return;
      try {
        const createdPath = await api.duplicatePath(makeEndpoint(endpointKey), path);
        await loadPane(side, endpointKey, dirPath, {
          historyMode: "none",
          selectPath: createdPath,
        });
        toast("已创建副本", extractPathBasename(createdPath), "ok");
      } catch (err) {
        toast("创建副本失败", extractErrorMessage(err), "warn");
      }
    },
    [loadPane, toast],
  );

  const handleRevealLocal = useCallback(
    async (path: string) => {
      if (!isTauriRuntime()) return;
      try {
        await api.revealLocal(path);
      } catch (err) {
        toast("打开系统文件管理器失败", extractErrorMessage(err), "warn");
      }
    },
    [toast],
  );

  const refreshMatchingPanes = useCallback(
    async (
      endpointKey: string,
      dirsToRefresh: string[],
      primarySide?: PaneSide,
      selectPath?: string,
    ) => {
      const targets = new Set(dirsToRefresh.map(normalizeDirPath));
      const checks: Promise<void>[] = [];
      for (const s of ["left", "right"] as const) {
        const p = s === "left" ? leftRef.current : rightRef.current;
        if (p.endpointKey !== endpointKey) continue;
        if (targets.has(normalizeDirPath(p.path)) || s === primarySide) {
          checks.push(
            loadPane(s, p.endpointKey, p.path, {
              historyMode: "none",
              selectPath: s === primarySide ? selectPath : undefined,
            }),
          );
        }
      }
      await Promise.all(checks);
    },
    [loadPane],
  );

  const startConflictFingerprintCheck = useCallback(
    (
      seq: number,
      fromEndpointKey: string,
      toEndpointKey: string,
      conflicts: ConflictModalState["conflicts"],
    ) => {
      // Fast <5ms head+mid+tail SHA-256 fingerprint check for same-size regular files
      // so identical files with newer destination mtime are never falsely flagged as "目标较新".
      const sameSizeFiles = conflicts.filter((c) => c.contentCheck === "pending");
      if (sameSizeFiles.length === 0) return;
      const srcEp = makeEndpoint(fromEndpointKey);
      const dstEp = makeEndpoint(toEndpointKey);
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
    },
    [],
  );

  const executeSameEndpointCopyOrMove = useCallback(
    async (
      targetSide: PaneSide,
      endpointKey: string,
      srcPaths: string[],
      dstDir: string,
      isMove: boolean,
      overwrite: boolean,
      clearCutClipboard = false,
    ) => {
      if (!isTauriRuntime() || srcPaths.length === 0) return;
      try {
        const created = await api.copyOrMoveSameEndpoint(
          makeEndpoint(endpointKey),
          srcPaths,
          dstDir,
          isMove,
          overwrite,
        );
        if (clearCutClipboard) {
          setClipboard((cur) => (cur?.mode === "cut" ? null : cur));
        }
        const srcParents = srcPaths.map(parentDirPath);
        await refreshMatchingPanes(
          endpointKey,
          [dstDir, ...srcParents],
          targetSide,
          created.length === 1 ? created[0] : undefined,
        );
        if (created.length === 0) {
          toast("位置未变化", "目标目录与源目录相同", "info");
        } else {
          toast(
            isMove ? "移动完成" : "复制完成",
            created.length === 1
              ? extractPathBasename(created[0])
              : `${created.length} 项 → ${formatShortDirPath(dstDir)}`,
            "ok",
          );
        }
      } catch (err) {
        toast(isMove ? "移动失败" : "复制失败", extractErrorMessage(err), "warn");
      }
    },
    [refreshMatchingPanes, toast],
  );

  const handleSameEndpointCopyOrMove = useCallback(
    async (
      targetSide: PaneSide,
      endpointKey: string,
      srcPaths: string[],
      dstDir: string,
      isMove: boolean,
      opts?: { srcEntries?: FileEntry[]; clearCutClipboard?: boolean },
    ) => {
      if (!isTauriRuntime() || srcPaths.length === 0) return;
      const normDst = normalizeDirPath(dstDir);
      const clearCutClipboard = Boolean(opts?.clearCutClipboard);

      // 1. Check same-dir shortcuts before conflict detection:
      //    - Copy into same dir auto-deduplicates like Finder (no overwrite conflict)
      //    - Move into same dir is a harmless no-op
      const allSameDir = srcPaths.every(
        (p) => normalizeDirPath(parentDirPath(p)) === normDst,
      );
      if (allSameDir) {
        if (isMove) {
          toast("位置未变化", "目标目录与源目录相同", "info");
          return;
        }
        await executeSameEndpointCopyOrMove(
          targetSide,
          endpointKey,
          srcPaths,
          dstDir,
          false,
          false,
          false,
        );
        return;
      }

      const effectivePaths = isMove
        ? srcPaths.filter((p) => normalizeDirPath(parentDirPath(p)) !== normDst)
        : srcPaths;

      // 2. Block destructive into-self / overwrite-ancestor operations upfront
      for (const p of effectivePaths) {
        const normSrc = normalizeDirPath(p);
        if (normDst === normSrc || normDst.startsWith(`${normSrc}/`)) {
          toast(
            isMove ? "无法移动到自身目录内" : "无法复制到自身目录内",
            `不能将「${extractPathBasename(p)}」放入其自身的子目录中`,
            "warn",
          );
          return;
        }
      }
      const ancestorConflict = detectOverwriteAncestorIssue(dstDir, effectivePaths);
      if (ancestorConflict) {
        toast(
          "无法覆盖上级目录",
          `不能用「${ancestorConflict}」覆盖包含其自身的上级目录`,
          "warn",
        );
        return;
      }

      // 3. Resolve destination entries (0 RTT if either pane already shows dstDir)
      const targetPane = targetSide === "left" ? leftRef.current : rightRef.current;
      const otherPane = targetSide === "left" ? rightRef.current : leftRef.current;
      let dstEntries: FileEntry[] | null = null;
      if (
        targetPane.endpointKey === endpointKey &&
        normalizeDirPath(targetPane.path) === normDst
      ) {
        dstEntries = targetPane.entries;
      } else if (
        otherPane.endpointKey === endpointKey &&
        normalizeDirPath(otherPane.path) === normDst
      ) {
        dstEntries = otherPane.entries;
      } else {
        try {
          const listing = await api.listDir(makeEndpoint(endpointKey), dstDir);
          dstEntries = listing.entries;
        } catch {
          // If listing fails (e.g. permission error), fall through to backend with overwrite=false
          await executeSameEndpointCopyOrMove(
            targetSide,
            endpointKey,
            effectivePaths,
            dstDir,
            isMove,
            false,
            clearCutClipboard,
          );
          return;
        }
      }

      // 4. Collect source entries for size/mtime/dir metadata in conflict modal
      let srcEntries = opts?.srcEntries ?? [];
      if (srcEntries.length === 0) {
        const srcDir = normalizeDirPath(parentDirPath(effectivePaths[0]));
        if (
          targetPane.endpointKey === endpointKey &&
          normalizeDirPath(targetPane.path) === srcDir
        ) {
          srcEntries = targetPane.entries;
        } else if (
          otherPane.endpointKey === endpointKey &&
          normalizeDirPath(otherPane.path) === srcDir
        ) {
          srcEntries = otherPane.entries;
        }
      }

      const { conflicts, nonConflictPaths } = partitionExistingConflicts(
        srcEntries,
        dstEntries,
        effectivePaths,
      );

      if (conflicts.length === 0) {
        await executeSameEndpointCopyOrMove(
          targetSide,
          endpointKey,
          effectivePaths,
          dstDir,
          isMove,
          false,
          clearCutClipboard,
        );
        return;
      }

      const label = resolveEndpointLabel(endpointKey, devices);
      const seq = ++conflictSeqRef.current;
      setConflictModal({
        operation: {
          kind: "same-endpoint",
          targetSide,
          isMove,
          clearCutClipboard,
        },
        fromEndpointKey: endpointKey,
        fromLabel: label,
        toEndpointKey: endpointKey,
        toLabel: label,
        targetDir: dstDir,
        allPaths: effectivePaths,
        nonConflictPaths,
        conflicts,
        skippedActiveNames: [],
        busy: false,
      });

      startConflictFingerprintCheck(seq, endpointKey, endpointKey, conflicts);
    },
    [devices, executeSameEndpointCopyOrMove, startConflictFingerprintCheck, toast],
  );

  const handleCopyPaths = useCallback(
    (side: PaneSide, paths: string[]) => {
      if (paths.length === 0) return;
      const pane = side === "left" ? leftRef.current : rightRef.current;
      const label = resolveEndpointLabel(pane.endpointKey, devices);
      const pathSet = new Set(paths);
      setClipboard({
        endpointKey: pane.endpointKey,
        endpointLabel: label,
        mode: "copy",
        paths,
        entries: pane.entries.filter((e) => pathSet.has(e.path)),
      });
      toast("已复制", `${paths.length} 项（${label}）· 按 ⌘/Ctrl+V 粘贴`, "info");
    },
    [devices, toast],
  );

  const handleCutPaths = useCallback(
    (side: PaneSide, paths: string[]) => {
      if (paths.length === 0) return;
      const pane = side === "left" ? leftRef.current : rightRef.current;
      const label = resolveEndpointLabel(pane.endpointKey, devices);
      const pathSet = new Set(paths);
      setClipboard({
        endpointKey: pane.endpointKey,
        endpointLabel: label,
        mode: "cut",
        paths,
        entries: pane.entries.filter((e) => pathSet.has(e.path)),
      });
      toast("已剪切", `${paths.length} 项（${label}）· 进入同设备目标目录按 ⌘/Ctrl+V 移动`, "info");
    },
    [devices, toast],
  );

  const handleOpenProperties = useCallback(
    (side: PaneSide, entry: FileEntry) => {
      const pane = side === "left" ? leftRef.current : rightRef.current;
      setPropertiesModal({
        side,
        endpointKey: pane.endpointKey,
        endpointLabel: resolveEndpointLabel(pane.endpointKey, devices),
        dirPath: pane.path,
        entry,
      });
    },
    [devices],
  );

  const handleOpenCompress = useCallback(
    (side: PaneSide, paths: string[]) => {
      if (paths.length === 0) return;
      const pane = side === "left" ? leftRef.current : rightRef.current;
      const byPath = new Map(pane.entries.map((e) => [e.path, e.name]));
      const names = paths.map((p) => byPath.get(p) || extractPathBasename(p));
      const format: "tar.gz" | "zip" = pane.endpointKey === "local" ? "zip" : "tar.gz";
      setCompressModal({
        side,
        endpointKey: pane.endpointKey,
        endpointLabel: resolveEndpointLabel(pane.endpointKey, devices),
        dirPath: pane.path,
        paths,
        names,
        format,
        archiveName: suggestArchiveName(names, format),
        busy: false,
      });
    },
    [devices],
  );

  const handleSubmitCompress = useCallback(async () => {
    if (!compressModal || compressModal.busy || !isTauriRuntime()) return;
    const modal = compressModal;
    setCompressModal({ ...modal, busy: true });
    try {
      const archivePath = await api.compressPaths(
        makeEndpoint(modal.endpointKey),
        modal.paths,
        modal.archiveName,
        modal.format,
      );
      setCompressModal(null);
      await loadPane(modal.side, modal.endpointKey, modal.dirPath, {
        historyMode: "none",
        selectPath: archivePath,
      });
      toast("打包完成", extractPathBasename(archivePath), "ok");
    } catch (err) {
      setCompressModal((prev) => (prev ? { ...prev, busy: false } : prev));
      toast("打包失败", extractErrorMessage(err), "warn");
    }
  }, [compressModal, loadPane, toast]);

  // Preserve endpoints & per-device last paths across close/reopen; follow sidebar device switch cleanly
  useEffect(() => {
    if (!open) {
      reqSeqRef.current.left += 1;
      reqSeqRef.current.right += 1;
      activeOpenTargetRef.current = null;
      pendingSelectRef.current = { left: null, right: null };
      setRevealRequest(null);
      setCtxMenu(null);
      return;
    }

    const validEndpoint = (key?: string | null) =>
      Boolean(key && (key === "local" || devices.some((d) => d.id === key)));

    const savedEps = getFsLastEndpoints();
    const rawLeftEp = validEndpoint(leftRef.current.endpointKey)
      ? leftRef.current.endpointKey
      : validEndpoint(savedEps.left)
        ? savedEps.left!
        : "local";
    const rawRightEp = validEndpoint(rightRef.current.endpointKey)
      ? rightRef.current.endpointKey
      : validEndpoint(savedEps.right)
        ? savedEps.right!
        : validEndpoint(activeDeviceId)
          ? activeDeviceId!
          : devices[0]?.id || "local";

    const storeTarget = useWorkbenchStore.getState().fileStudioTarget;
    const candidateTarget = storeTarget ?? activeOpenTargetRef.current;
    const targetStillValid = Boolean(
      candidateTarget &&
        validEndpoint(candidateTarget.deviceId) &&
        (!activeDeviceId ||
          candidateTarget.deviceId === "local" ||
          candidateTarget.deviceId === activeDeviceId),
    );

    if (targetStillValid && candidateTarget) {
      activeOpenTargetRef.current = candidateTarget;
      handledTargetIdRef.current = candidateTarget.requestId;
      if (storeTarget?.requestId === candidateTarget.requestId) {
        clearFileStudioTarget(candidateTarget.requestId);
      }
      hasOpenedOnceRef.current = true;
      lastActiveDevOnOpenRef.current = activeDeviceId;

      const targetSide = resolveFileStudioTargetSide(
        rawLeftEp,
        rawRightEp,
        candidateTarget.deviceId,
      );
      if (
        candidateTarget.selectPath &&
        extractPathBasename(candidateTarget.selectPath).startsWith(".")
      ) {
        setShowHidden(true);
      }
      setActiveSide(targetSide);
      const otherSide: PaneSide = targetSide === "left" ? "right" : "left";
      const otherEp = otherSide === "left" ? rawLeftEp : rawRightEp;
      void loadPane(otherSide, otherEp, resolveInitialPathFor(otherEp));
      void loadPane(targetSide, candidateTarget.deviceId, candidateTarget.dirPath, {
        clearFilter: true,
        selectPath: candidateTarget.selectPath,
        revealSelected: Boolean(candidateTarget.selectPath),
      });
      return;
    }

    activeOpenTargetRef.current = null;
    if (storeTarget) {
      clearFileStudioTarget(storeTarget.requestId);
    }

    const leftEp = rawLeftEp;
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

  // Handle explicit jump targets when FileStudio is already open (e.g. from FileExplorer right-click)
  useEffect(() => {
    if (!open || !fileStudioTarget) return;
    if (fileStudioTarget.requestId === handledTargetIdRef.current) return;
    handledTargetIdRef.current = fileStudioTarget.requestId;
    clearFileStudioTarget(fileStudioTarget.requestId);

    const valid =
      fileStudioTarget.deviceId === "local" ||
      devices.some((d) => d.id === fileStudioTarget.deviceId);
    if (!valid) return;
    if (
      activeDeviceId &&
      fileStudioTarget.deviceId !== "local" &&
      fileStudioTarget.deviceId !== activeDeviceId
    ) {
      return;
    }

    activeOpenTargetRef.current = fileStudioTarget;
    const targetSide = resolveFileStudioTargetSide(
      leftRef.current.endpointKey,
      rightRef.current.endpointKey,
      fileStudioTarget.deviceId,
    );
    if (
      fileStudioTarget.selectPath &&
      extractPathBasename(fileStudioTarget.selectPath).startsWith(".")
    ) {
      setShowHidden(true);
    }
    setActiveSide(targetSide);
    void loadPane(targetSide, fileStudioTarget.deviceId, fileStudioTarget.dirPath, {
      clearFilter: true,
      selectPath: fileStudioTarget.selectPath,
      revealSelected: Boolean(fileStudioTarget.selectPath),
    });
  }, [open, fileStudioTarget, activeDeviceId, devices, loadPane, clearFileStudioTarget]);

  // While FileStudio stays open, immediately follow topbar / board / FleetHub device switches
  useEffect(() => {
    if (!open || !activeDeviceId) return;
    if (!devices.some((d) => d.id === activeDeviceId)) return;

    const prevActive = lastActiveDevOnOpenRef.current;
    if (activeDeviceId === prevActive) return;
    lastActiveDevOnOpenRef.current = activeDeviceId;
    activeOpenTargetRef.current = null;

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
      const pending = pendingSelectRef.current.left;
      void loadPane("left", lKey, leftRef.current.path, {
        historyMode: "none",
        selectPath: pending?.selectPath,
        revealSelected: pending?.revealSelected,
      });
    }
    if (newlyDoneKeys.has(rKey) || newlyDoneLabels.has(rLabel)) {
      const pending = pendingSelectRef.current.right;
      void loadPane("right", rKey, rightRef.current.path, {
        historyMode: "none",
        selectPath: pending?.selectPath,
        revealSelected: pending?.revealSelected,
      });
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
        operation: { kind: "transfer" },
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

      startConflictFingerprintCheck(seq, from.endpointKey, to.endpointKey, conflicts);
    },
    [endpointLabel, enqueueTransfer, startConflictFingerprintCheck, toast],
  );

  const handleConfirmConflict = useCallback(
    async (modal: ConflictModalState, paths: string[], overwrite: boolean) => {
      if (modal.operation.kind === "same-endpoint") {
        await executeSameEndpointCopyOrMove(
          modal.operation.targetSide,
          modal.toEndpointKey,
          paths,
          modal.targetDir,
          modal.operation.isMove,
          overwrite,
          modal.operation.clearCutClipboard,
        );
        return;
      }
      await enqueueTransfer(
        modal.fromEndpointKey,
        modal.toEndpointKey,
        paths,
        modal.targetDir,
        modal.skippedActiveNames,
      );
    },
    [enqueueTransfer, executeSameEndpointCopyOrMove],
  );

  // Global pointer drag-and-drop listeners (cross-pane transfer OR same-pane drop into subfolder to move)
  useEffect(() => {
    const hitTest = (clientX: number, clientY: number) => {
      const cur = dragRef.current;
      if (!cur) return;
      const opposite: PaneSide = cur.fromSide === "left" ? "right" : "left";
      const els = document.elementsFromPoint(clientX, clientY);

      const dirEl = els.find((el) => el.hasAttribute("data-fs-drop-dir")) as
        | HTMLElement
        | undefined;
      if (dirEl) {
        const dirSide = dirEl.getAttribute("data-fs-side");
        const dirPath = dirEl.getAttribute("data-fs-drop-dir");
        const dirName = dirEl.getAttribute("data-fs-drop-name");
        if (dirSide === opposite && dirPath) {
          cur.targetSide = opposite;
          cur.targetDir = dirPath;
          cur.targetDirName = dirName;
          return;
        }
        if (dirSide === cur.fromSide && dirPath && !cur.paths.includes(dirPath)) {
          cur.targetSide = cur.fromSide;
          cur.targetDir = dirPath;
          cur.targetDirName = dirName;
          return;
        }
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
          if (cur.targetSide === cur.fromSide && cur.targetDir) {
            void handleSameEndpointCopyOrMove(
              cur.fromSide,
              fromPane.endpointKey,
              cur.paths,
              cur.targetDir,
              true,
              { srcEntries: fromPane.entries },
            );
          } else {
            void triggerTransfer(fromPane, toPane, cur.paths, cur.targetDir || undefined);
          }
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
  }, [handleSameEndpointCopyOrMove, triggerTransfer]);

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

  const openPreview = usePreviewStore((s) => s.openPreview);
  const previewOpen = usePreviewStore((s) => s.open);

  const handleOpenEditor = useCallback(
    (endpoint: FileEndpoint, deviceName: string, path: string) => {
      setEditorTarget({ endpoint, deviceName, path });
    },
    [setEditorTarget],
  );

  const handleOpenPreview = useCallback(
    (side: PaneSide, entry: FileEntry, visibleEntries?: FileEntry[]) => {
      if (entry.isDir) return;
      const srcPane = side === "left" ? leftRef.current : rightRef.current;
      const epKey = srcPane.endpointKey;
      const label = endpointLabel(epKey);
      const siblings =
        visibleEntries ??
        sortPaneEntries(filterPaneEntries(srcPane.entries, showHidden, srcPane.filter), sort);
      openPreview({
        endpoint: makeEndpoint(epKey),
        endpointLabel: label,
        entry,
        siblings,
        callbacks: {
          transferLabel: side === "left" ? "发送到右侧" : "发送到左侧",
          onTransferToOther: (filePath) => {
            const curFrom = side === "left" ? leftRef.current : rightRef.current;
            const curTo = side === "left" ? rightRef.current : leftRef.current;
            void triggerTransfer(curFrom, curTo, [filePath]);
          },
          onExtractArchive: (archivePath) => {
            void handleExtractArchive(epKey, archivePath);
          },
          onOpenEditor: (ep, epLabel, filePath) => {
            handleOpenEditor(ep, epLabel, filePath);
          },
        },
      });
    },
    [
      endpointLabel,
      handleExtractArchive,
      handleOpenEditor,
      openPreview,
      showHidden,
      sort,
      triggerTransfer,
    ],
  );

  const handleOsDropFiles = useCallback(
    (targetSide: PaneSide, localPaths: string[], targetDir?: string) => {
      if (localPaths.length === 0) return;
      const to = targetSide === "left" ? leftRef.current : rightRef.current;
      const inferredFromDir = parentDirPath(localPaths[0]);
      const virtualLocalFrom = createInitialPaneState("local", inferredFromDir);
      void triggerTransfer(virtualLocalFrom, to, localPaths, targetDir);
    },
    [triggerTransfer],
  );

  const handlePasteToDir = useCallback(
    (targetSide: PaneSide, dstDirOverride?: string) => {
      const cb = clipboardRef.current;
      if (!cb || cb.paths.length === 0) return;
      const to = targetSide === "left" ? leftRef.current : rightRef.current;
      const dstDir = dstDirOverride || to.path;
      if (cb.endpointKey === to.endpointKey) {
        const isMove = cb.mode === "cut";
        void handleSameEndpointCopyOrMove(targetSide, cb.endpointKey, cb.paths, dstDir, isMove, {
          srcEntries: cb.entries,
          clearCutClipboard: isMove,
        });
        return;
      }
      if (cb.mode === "cut") {
        toast(
          "跨设备暂不支持直接剪切移动",
          "请改用「复制」后粘贴传输，或拖动到目标设备",
          "warn",
        );
        return;
      }
      const virtualFrom: PaneState = {
        ...createInitialPaneState(cb.endpointKey, parentDirPath(cb.paths[0])),
        entries: cb.entries,
      };
      void triggerTransfer(virtualFrom, to, cb.paths, dstDir);
    },
    [handleSameEndpointCopyOrMove, toast, triggerTransfer],
  );

  const hasBlockingOverlay = Boolean(
    ctxMenu ||
      deleteModal ||
      renameModal ||
      conflictModal ||
      broadcastModal ||
      propertiesModal ||
      compressModal ||
      editorTarget ||
      previewOpen,
  );

  const osDropUi = useOsFileDrop({
    open,
    disabled: hasBlockingOverlay,
    onDropFiles: handleOsDropFiles,
  });

  useFileStudioShortcuts({
    open,
    blocked: hasBlockingOverlay,
    activeSide,
    getPane: (side) => (side === "left" ? leftRef.current : rightRef.current),
    getVisibleEntries: (side) => {
      const p = side === "left" ? leftRef.current : rightRef.current;
      return sortPaneEntries(filterPaneEntries(p.entries, showHidden, p.filter), sort);
    },
    onSelectAll: handleSelectAll,
    onClearSelection: (side) => {
      const setter = side === "left" ? setLeft : setRight;
      setter((p) => ({ ...p, selected: new Set(), lastClickedPath: null }));
    },
    onClearFilter: (side) => {
      const setter = side === "left" ? setLeft : setRight;
      setter((p) => ({ ...p, filter: "" }));
    },
    onCloseInlineCreate: (side) => {
      const setter = side === "left" ? setLeft : setRight;
      setter((p) => ({ ...p, inlineCreateKind: null, inlineCreateName: "" }));
    },
    onFocusFilter: (side) => {
      const input = side === "left" ? leftFilterRef.current : rightFilterRef.current;
      input?.focus();
      input?.select();
    },
    onRefresh: (side) => {
      const p = side === "left" ? leftRef.current : rightRef.current;
      void loadPane(side, p.endpointKey, p.path, { historyMode: "none" });
    },
    onGoBack: handleGoBack,
    onGoForward: handleGoForward,
    onGoParent: handleGoParent,
    onOpenEntry: (side, entry) => {
      const p = side === "left" ? leftRef.current : rightRef.current;
      if (entry.isDir) {
        void loadPane(side, p.endpointKey, entry.path);
      } else if (shouldDoubleClickQuickLook(entry.name, entry.editable)) {
        handleOpenPreview(side, entry);
      } else {
        handleOpenEditor(makeEndpoint(p.endpointKey), endpointLabel(p.endpointKey), entry.path);
      }
    },
    onQuickLookEntry: (side, entry) => {
      handleOpenPreview(side, entry);
    },
    onRenameEntry: (side, entry) => {
      const p = side === "left" ? leftRef.current : rightRef.current;
      setRenameModal({
        side,
        endpointKey: p.endpointKey,
        dirPath: p.path,
        entry,
        draft: entry.name,
        busy: false,
      });
    },
    onDeletePaths: (side, paths) => {
      const p = side === "left" ? leftRef.current : rightRef.current;
      const entriesMap = new Map(p.entries.map((it) => [it.path, it]));
      setDeleteModal({
        side,
        endpointKey: p.endpointKey,
        endpointLabel: endpointLabel(p.endpointKey),
        dirPath: p.path,
        paths,
        names: paths.map((fp) => entriesMap.get(fp)?.name || fp),
        hasDir: paths.some((fp) => entriesMap.get(fp)?.isDir),
        busy: false,
      });
    },
    onCopyPaths: handleCopyPaths,
    onCutPaths: handleCutPaths,
    onPasteToPane: (side) => handlePasteToDir(side),
    onOpenProperties: handleOpenProperties,
  });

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
            单击选中 · 双击打开 · 支持左右互传与系统拖入上传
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
          isActive={activeSide === "left"}
          setPane={setLeft}
          devices={devices}
          bookmarks={bookmarks}
          showHidden={showHidden}
          sort={sort}
          onToggleSort={handleToggleSort}
          clipboard={clipboard}
          onPasteClipboard={handlePasteToDir}
          onClearClipboard={() => setClipboard(null)}
          filterInputRef={leftFilterRef}
          dragUi={dragUi}
          osDropUi={osDropUi}
          suppressClickRef={suppressClickRef}
          resolveInitialPathFor={resolveInitialPathFor}
          endpointLabel={endpointLabel}
          onActivate={() => setActiveSide("left")}
          onLoadPane={loadPane}
          onGoBack={() => handleGoBack("left")}
          onGoForward={() => handleGoForward("left")}
          onGoParent={() => handleGoParent("left")}
          onStartRowDrag={handleStartRowDrag}
          onTriggerTransfer={triggerTransfer}
          onOpenContextMenu={handleOpenContextMenu}
          onOpenBroadcast={handleOpenBroadcast}
          onUpsertBookmark={upsertBookmark}
          onDeleteBookmark={deleteBookmark}
          onOpenEditor={handleOpenEditor}
          onOpenPreview={handleOpenPreview}
          onOpenTerminalAtDir={openTerminalAtDir}
          revealRequest={revealRequest?.side === "left" ? revealRequest : null}
          onRevealConsumed={(seq) =>
            setRevealRequest((prev) => (prev?.seq === seq ? null : prev))
          }
          onToast={toast}
        />
        <div className="sheet-gap" />
        <FileStudioPane
          side="right"
          pane={right}
          other={left}
          isActive={activeSide === "right"}
          setPane={setRight}
          devices={devices}
          bookmarks={bookmarks}
          showHidden={showHidden}
          sort={sort}
          onToggleSort={handleToggleSort}
          clipboard={clipboard}
          onPasteClipboard={handlePasteToDir}
          onClearClipboard={() => setClipboard(null)}
          filterInputRef={rightFilterRef}
          dragUi={dragUi}
          osDropUi={osDropUi}
          suppressClickRef={suppressClickRef}
          resolveInitialPathFor={resolveInitialPathFor}
          endpointLabel={endpointLabel}
          onActivate={() => setActiveSide("right")}
          onLoadPane={loadPane}
          onGoBack={() => handleGoBack("right")}
          onGoForward={() => handleGoForward("right")}
          onGoParent={() => handleGoParent("right")}
          onStartRowDrag={handleStartRowDrag}
          onTriggerTransfer={triggerTransfer}
          onOpenContextMenu={handleOpenContextMenu}
          onOpenBroadcast={handleOpenBroadcast}
          onUpsertBookmark={upsertBookmark}
          onDeleteBookmark={deleteBookmark}
          onOpenEditor={handleOpenEditor}
          onOpenPreview={handleOpenPreview}
          onOpenTerminalAtDir={openTerminalAtDir}
          revealRequest={revealRequest?.side === "right" ? revealRequest : null}
          onRevealConsumed={(seq) =>
            setRevealRequest((prev) => (prev?.seq === seq ? null : prev))
          }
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

      <FilePropertiesModal
        modal={propertiesModal}
        onClose={() => setPropertiesModal(null)}
        onPermissionsSaved={async (side, endpointKey, dirPath, entryPath) => {
          await loadPane(side, endpointKey, dirPath, {
            historyMode: "none",
            selectPath: entryPath,
          });
        }}
        onToast={toast}
      />

      <CompressModal
        modal={compressModal}
        onChange={setCompressModal}
        onSubmit={handleSubmitCompress}
      />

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
        onConfirmConflict={handleConfirmConflict}
        dragUi={dragUi}
        clipboard={clipboard}
        endpointLabel={endpointLabel}
        onLoadPane={loadPane}
        onSelectAll={handleSelectAll}
        onDuplicatePath={handleDuplicatePath}
        onRevealLocal={handleRevealLocal}
        onCopyPaths={handleCopyPaths}
        onCutPaths={handleCutPaths}
        onPasteToDir={handlePasteToDir}
        onOpenCompress={handleOpenCompress}
        onOpenProperties={handleOpenProperties}
        onTriggerTransfer={triggerTransfer}
        onOpenBroadcast={handleOpenBroadcast}
        onToggleShowHidden={toggleShowHidden}
        onOpenEditor={handleOpenEditor}
        onOpenPreview={handleOpenPreview}
        onExtractArchive={handleExtractArchive}
        onOpenTerminalAtDir={openTerminalAtDir}
        onToast={toast}
      />
    </div>
  );
}
