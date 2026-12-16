import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useLocalToasts } from "../../core/ToastList";
import { CLIENT_STORAGE_KEYS, clientStorage } from "../../core/clientStorage";
import { api, extractErrorMessage, subscribeMqttEvents } from "../../core/ipc";
import { applyRenderMode } from "../../core/renderMode";
import {
  applyMonoFont,
  applyWindowAppearance,
  subscribeMonoFontStorageSync,
} from "../../core/themes";
import type {
  DeviceGroup,
  DeviceMqttProfile,
  DeviceRecord,
  MqttBrokerRecord,
  MqttDeviceSummary,
  MqttDirection,
  MqttMessageRecord,
  MqttPeriodicDeviceEvent,
  MqttPeriodicDeviceState,
  MqttPeriodicTaskSnapshot,
  MqttSubscriptionRecord,
} from "../../core/types";
import type { PinnedSubtopicItem } from "./MqttLogPane";
import type { MqttPublishTab } from "./MqttPeekPublish";
import {
  DEFAULT_DEVICE_UI,
  buildCompositeMutedKeys,
  computeMqttTypographyMetrics,
  findCorrelatedMessageSeqs,
  getLaneLabel,
  loadAllDeviceUiState,
  loadGlobalUiState,
  parseSubtopicKey,
  prefixFromSubscriptionFilter,
  resolveEffectiveBrokerId,
  saveAllDeviceUiState,
  saveGlobalUiState,
  type MqttDeviceUiState,
  type MqttDirectionSelection,
  type MqttGlobalUiState,
} from "./mqttHelpers";
import { useMqttActions } from "./useMqttActions";
import { useMqttStream } from "./useMqttStream";

export interface SubModalState {
  open: boolean;
  editing: MqttSubscriptionRecord | null;
  defaultDirection: MqttDirection;
  prefillTopic: string | null;
}

export interface AnchorState {
  pane: "down" | "up";
  msg: MqttMessageRecord;
}

export function useMqttWorkbenchController() {
  const [devices, setDevices] = useState<DeviceRecord[]>([]);
  const [deviceGroups, setDeviceGroups] = useState<DeviceGroup[]>([]);
  const [brokers, setBrokers] = useState<MqttBrokerRecord[]>([]);
  const [activeDeviceId, setActiveDeviceId] = useState("");
  const [mainDeviceId, setMainDeviceId] = useState<string | null>(null);
  const [connectedDeviceIds, setConnectedDeviceIds] = useState<Set<string>>(new Set());
  const [monoFont, setMonoFontState] = useState<string>(() => clientStorage.getMonoFont());

  const [profilesByDev, setProfilesByDev] = useState<Record<string, DeviceMqttProfile>>({});
  const [subsByDev, setSubsByDev] = useState<Record<string, MqttSubscriptionRecord[]>>({});
  const [summaryByDev, setSummaryByDev] = useState<Record<string, MqttDeviceSummary>>({});
  const [periodicByDev, setPeriodicByDev] = useState<Record<string, MqttPeriodicTaskSnapshot[]>>(
    {},
  );
  const periodicByDevRef = useRef<Record<string, MqttPeriodicTaskSnapshot[]>>({});
  periodicByDevRef.current = periodicByDev;
  const periodicRevByDevRef = useRef<Record<string, number>>({});
  const [busyPeriodicIds, setBusyPeriodicIds] = useState<Set<string>>(new Set());
  const [publishTab, setPublishTab] = useState<MqttPublishTab>("compose");

  const [deviceUiMap, setDeviceUiMap] = useState<Record<string, MqttDeviceUiState>>(loadAllDeviceUiState);
  const [globalUi, setGlobalUi] = useState<MqttGlobalUiState>(loadGlobalUiState);

  const followMainRef = useRef(globalUi.followMainDevice);
  followMainRef.current = globalUi.followMainDevice;
  const activeDeviceIdRef = useRef(activeDeviceId);
  activeDeviceIdRef.current = activeDeviceId;
  const autoConnectRef = useRef(globalUi.autoConnectOnSwitch);
  autoConnectRef.current = globalUi.autoConnectOnSwitch;
  const brokersRef = useRef(brokers);
  brokersRef.current = brokers;
  const manuallyDisconnectedRef = useRef<Set<string>>(new Set());
  const autoConnectingRef = useRef<Set<string>>(new Set());

  const [brokerModalOpen, setBrokerModalOpen] = useState(false);
  const [cloneModalOpen, setCloneModalOpen] = useState(false);
  const [historyModalOpen, setHistoryModalOpen] = useState(false);
  const [inspectingMsg, setInspectingMsg] = useState<MqttMessageRecord | null>(null);
  const [subModal, setSubModal] = useState<SubModalState>({
    open: false,
    editing: null,
    defaultDirection: "up",
    prefillTopic: null,
  });
  const [connecting, setConnecting] = useState(false);
  const [publishing, setPublishing] = useState(false);
  const [anchor, setAnchor] = useState<AnchorState | null>(null);
  const [focusedPane, setFocusedPane] = useState<"down" | "up" | "merged">("up");
  const [focusSearchToken, setFocusSearchToken] = useState(0);
  const { toasts, toast, dismissToast } = useLocalToasts(2600);

  const isMountedRef = useRef(true);
  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    const t = window.setTimeout(() => saveAllDeviceUiState(deviceUiMap), 180);
    return () => window.clearTimeout(t);
  }, [deviceUiMap]);

  useEffect(() => {
    const t = window.setTimeout(() => saveGlobalUiState(globalUi), 180);
    return () => window.clearTimeout(t);
  }, [globalUi]);

  const patchDeviceUi = useCallback((devId: string, patch: Partial<MqttDeviceUiState>) => {
    if (!devId) return;
    setDeviceUiMap((prev) => ({
      ...prev,
      [devId]: { ...(prev[devId] || DEFAULT_DEVICE_UI), ...patch },
    }));
  }, []);

  const patchGlobalUi = useCallback((patch: Partial<MqttGlobalUiState>) => {
    setGlobalUi((prev) => ({ ...prev, ...patch }));
  }, []);

  const syncConnectedSet = useCallback((devId: string, state: MqttDeviceSummary["state"]) => {
    setConnectedDeviceIds((prev) => {
      const isConn = state === "connected" || state === "connecting" || state === "reconnecting";
      if (prev.has(devId) === isConn) return prev;
      const next = new Set(prev);
      if (isConn) next.add(devId);
      else next.delete(devId);
      return next;
    });
  }, []);

  const applyPeriodicState = useCallback((st: MqttPeriodicDeviceState) => {
    const curRev = periodicRevByDevRef.current[st.deviceId] ?? 0;
    if (st.revision < curRev) return;
    periodicRevByDevRef.current[st.deviceId] = st.revision;
    setPeriodicByDev((prev) => ({ ...prev, [st.deviceId]: st.tasks }));
  }, []);

  const applyPeriodicEvent = useCallback(
    (ev: MqttPeriodicDeviceEvent) => {
      const curRev = periodicRevByDevRef.current[ev.deviceId] ?? 0;
      if (ev.revision < curRev) return;
      periodicRevByDevRef.current[ev.deviceId] = ev.revision;

      if (ev.kind === "full") {
        setPeriodicByDev((prev) => ({ ...prev, [ev.deviceId]: ev.tasks }));
        return;
      }

      const currentList = periodicByDevRef.current[ev.deviceId];
      const byId = new Map(ev.stats.map((s) => [s.id, s]));
      const hasAllTasks =
        Boolean(currentList) &&
        currentList.length === ev.stats.length &&
        currentList.every((t) => byId.has(t.id));

      if (!hasAllTasks) {
        void api
          .mqttPeriodicList(ev.deviceId)
          .then((full) => {
            if (isMountedRef.current) applyPeriodicState(full);
          })
          .catch(() => {});
        return;
      }

      setPeriodicByDev((prev) => {
        const existing = prev[ev.deviceId];
        if (!existing) return prev;
        return {
          ...prev,
          [ev.deviceId]: existing.map((t) => {
            const st = byId.get(t.id);
            if (!st) return t;
            return {
              ...t,
              sentCount: st.sentCount,
              running: st.running,
              lastSentMs: st.lastSentMs,
              lastError: st.lastError,
            };
          }),
        };
      });
    },
    [applyPeriodicState],
  );

  const loadDeviceState = useCallback(
    async (devId: string, options?: { autoConnect?: boolean; brokersList?: MqttBrokerRecord[] }) => {
      if (!devId) return;
      try {
        const st = await api.mqttDeviceState(devId);
        if (!isMountedRef.current) return;
        setProfilesByDev((prev) => ({ ...prev, [devId]: st.profile }));
        setSubsByDev((prev) => ({ ...prev, [devId]: st.subscriptions }));
        setSummaryByDev((prev) => ({ ...prev, [devId]: st.summary }));
        if (st.periodicState) {
          applyPeriodicState(st.periodicState);
        }
        syncConnectedSet(devId, st.summary.state);

        const shouldAuto = options?.autoConnect !== false && autoConnectRef.current;
        const availBrokers = options?.brokersList ?? brokersRef.current;
        const isLive =
          st.summary.state === "connected" ||
          st.summary.state === "connecting" ||
          st.summary.state === "reconnecting";

        if (
          shouldAuto &&
          !isLive &&
          !manuallyDisconnectedRef.current.has(devId) &&
          !autoConnectingRef.current.has(devId)
        ) {
          const targetBrokerId = resolveEffectiveBrokerId(st.profile.brokerId, availBrokers);
          if (targetBrokerId) {
            autoConnectingRef.current.add(devId);
            void api
              .mqttConnect(devId, targetBrokerId)
              .then((summary) => {
                if (!isMountedRef.current) return;
                setSummaryByDev((prev) => ({ ...prev, [devId]: summary }));
                syncConnectedSet(devId, summary.state);
              })
              .catch(() => {})
              .finally(() => {
                autoConnectingRef.current.delete(devId);
              });
          }
        }
      } catch (err) {
        if (isMountedRef.current) {
          toast("加载设备 MQTT 配置失败", extractErrorMessage(err), "warn");
        }
      }
    },
    [applyPeriodicState, syncConnectedSet, toast],
  );

  // Bootstrap + Tauri events
  useEffect(() => {
    let disposed = false;
    let unsub: (() => void) | undefined;
    const unsubMonoFont = subscribeMonoFontStorageSync(
      CLIENT_STORAGE_KEYS.monoFont,
      clientStorage.getMonoFont,
    );

    const params = new URLSearchParams(window.location.search);
    const urlDeviceId = params.get("deviceId");
    const urlPrefillTopic = params.get("prefillTopic");

    void (async () => {
      try {
        const boot = await api.mqttBootstrap();
        if (disposed) return;

        applyRenderMode(boot.softwareRenderer);
        const curMono = clientStorage.getMonoFont();
        applyWindowAppearance(boot.preferences, curMono);
        setMonoFontState(curMono);
        setDevices(boot.devices);
        setDeviceGroups(boot.groups);
        setBrokers(boot.brokers);
        brokersRef.current = boot.brokers;
        setConnectedDeviceIds(new Set(boot.activeDeviceIds));
        if (boot.summaries && boot.summaries.length > 0) {
          setSummaryByDev((prev) => {
            const next = { ...prev };
            for (const s of boot.summaries!) {
              next[s.deviceId] = s;
            }
            return next;
          });
        }
        setMainDeviceId(boot.mainDeviceId);

        const savedGlobal = loadGlobalUiState();
        void api
          .mqttUpdateBufferPolicy({
            perSubtopicCap: savedGlobal.perSubtopicCap,
            maxBufferBytes: savedGlobal.maxBufferMb * 1024 * 1024,
            clearOnReconnect: savedGlobal.clearOnReconnect,
          })
          .catch(() => {});
        const pick =
          (urlDeviceId && boot.devices.some((d) => d.id === urlDeviceId) ? urlDeviceId : null) ||
          (savedGlobal.followMainDevice &&
          boot.mainDeviceId &&
          boot.devices.some((d) => d.id === boot.mainDeviceId)
            ? boot.mainDeviceId
            : null) ||
          (savedGlobal.lastDeviceId && boot.devices.some((d) => d.id === savedGlobal.lastDeviceId)
            ? savedGlobal.lastDeviceId
            : null) ||
          boot.devices[0]?.id ||
          "";

        if (pick) {
          setActiveDeviceId(pick);
          patchGlobalUi({ lastDeviceId: pick });
          await loadDeviceState(pick, { autoConnect: true, brokersList: boot.brokers });
          if (disposed) return;
          if (urlPrefillTopic) {
            setSubModal({
              open: true,
              editing: null,
              defaultDirection: "up",
              prefillTopic: urlPrefillTopic,
            });
          }
        }
      } catch (err) {
        if (!disposed) toast("初始化 MQTT 调试台失败", extractErrorMessage(err), "warn");
      }

      if (disposed) return;
      const fn = await subscribeMqttEvents({
        onSummary: (summary) => {
          if (disposed) return;
          setSummaryByDev((prev) => ({ ...prev, [summary.deviceId]: summary }));
          syncConnectedSet(summary.deviceId, summary.state);
        },
        onPeriodicTasks: (ev) => {
          if (disposed) return;
          applyPeriodicEvent(ev);
        },
        onFocusDevice: (ev) => {
          if (disposed) return;
          const shouldSwitch = Boolean(
            ev.deviceId && (ev.prefillTopic || followMainRef.current || !activeDeviceIdRef.current),
          );
          if (shouldSwitch && ev.deviceId) {
            setActiveDeviceId(ev.deviceId);
            patchGlobalUi({ lastDeviceId: ev.deviceId });
            void loadDeviceState(ev.deviceId, { autoConnect: true });
          } else if (activeDeviceIdRef.current) {
            // Re-sync summary accumulated while the window was hidden in background
            void loadDeviceState(activeDeviceIdRef.current, { autoConnect: false });
          }
          if (ev.prefillTopic) {
            setSubModal({
              open: true,
              editing: null,
              defaultDirection: "up",
              prefillTopic: ev.prefillTopic,
            });
          }
        },
        onMainDeviceChanged: (devId) => {
          if (disposed || !devId) return;
          setMainDeviceId(devId);
          if (followMainRef.current) {
            setActiveDeviceId(devId);
            patchGlobalUi({ lastDeviceId: devId });
            void loadDeviceState(devId, { autoConnect: true });
          }
        },
        onDevicesUpdated: () => {
          if (disposed) return;
          void api
            .mqttBootstrap()
            .then((boot) => {
              if (disposed) return;
              setDevices(boot.devices);
              setDeviceGroups(boot.groups);
              const validIds = new Set(boot.devices.map((d) => d.id));
              for (const devId of Object.keys(periodicRevByDevRef.current)) {
                if (!validIds.has(devId)) delete periodicRevByDevRef.current[devId];
              }
              setPeriodicByDev((prev) => {
                let pruned = false;
                const next: Record<string, MqttPeriodicTaskSnapshot[]> = {};
                for (const [k, v] of Object.entries(prev)) {
                  if (validIds.has(k)) next[k] = v;
                  else pruned = true;
                }
                return pruned ? next : prev;
              });
              setBrokers(boot.brokers);
            })
            .catch(() => {});
        },
        onPrefsUpdated: (prefs) => {
          if (disposed) return;
          const curMono = clientStorage.getMonoFont();
          applyWindowAppearance(prefs, curMono);
          setMonoFontState(curMono);
        },
      });
      if (disposed) fn();
      else unsub = fn;
    })();

    const onVisibilityOrFocus = () => {
      if (disposed || document.visibilityState === "hidden") return;
      const curId = activeDeviceIdRef.current;
      if (curId) {
        void loadDeviceState(curId, { autoConnect: false });
      }
      void api
        .mqttBootstrap()
        .then((boot) => {
          if (disposed) return;
          setConnectedDeviceIds(new Set(boot.activeDeviceIds));
          if (boot.summaries && boot.summaries.length > 0) {
            setSummaryByDev((prev) => {
              const next = { ...prev };
              for (const s of boot.summaries!) {
                next[s.deviceId] = s;
              }
              return next;
            });
          }
        })
        .catch(() => {});
    };
    document.addEventListener("visibilitychange", onVisibilityOrFocus);

    return () => {
      disposed = true;
      document.removeEventListener("visibilitychange", onVisibilityOrFocus);
      unsub?.();
      unsubMonoFont();
    };
  }, [loadDeviceState, patchGlobalUi, syncConnectedSet, toast]);

  const handleChangeMonoFont = useCallback((fontId: string) => {
    clientStorage.setMonoFont(fontId);
    const applied = applyMonoFont(fontId);
    setMonoFontState(applied);
  }, []);

  const typography = useMemo(
    () => computeMqttTypographyMetrics(globalUi.msgFontSize, globalUi.railFontSize),
    [globalUi.msgFontSize, globalUi.railFontSize],
  );

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key === "\\") {
        e.preventDefault();
        patchGlobalUi({ railOpen: !globalUi.railOpen });
      } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "f") {
        e.preventDefault();
        setFocusSearchToken((n) => n + 1);
      } else if (e.metaKey || e.ctrlKey) {
        const tag = (e.target as HTMLElement | null)?.tagName;
        if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
        if (e.key === "=" || e.key === "+") {
          e.preventDefault();
          patchGlobalUi({
            msgFontSize: Math.min(20, globalUi.msgFontSize + 1),
            railFontSize: Math.min(18, globalUi.railFontSize + 1),
          });
        } else if (e.key === "-") {
          e.preventDefault();
          patchGlobalUi({
            msgFontSize: Math.max(10, globalUi.msgFontSize - 1),
            railFontSize: Math.max(10, globalUi.railFontSize - 1),
          });
        } else if (e.key === "0") {
          e.preventDefault();
          patchGlobalUi({ msgFontSize: 12, railFontSize: 12, fontWeight: 400 });
        }
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [globalUi.railOpen, globalUi.msgFontSize, globalUi.railFontSize, patchGlobalUi]);

  const activeDevice = devices.find((d) => d.id === activeDeviceId) || null;
  const activeProfile = activeDeviceId ? profilesByDev[activeDeviceId] : undefined;
  const activeSubs = activeDeviceId ? subsByDev[activeDeviceId] ?? [] : [];
  const activeSummary = activeDeviceId ? summaryByDev[activeDeviceId] : undefined;
  const ui = (activeDeviceId ? deviceUiMap[activeDeviceId] : undefined) || DEFAULT_DEVICE_UI;

  useEffect(() => {
    setAnchor(null);
  }, [activeDeviceId]);

  const effectiveBrokerId = resolveEffectiveBrokerId(activeProfile?.brokerId, brokers);

  const isConnActive =
    activeSummary?.state === "connected" ||
    activeSummary?.state === "connecting" ||
    activeSummary?.state === "reconnecting";

  const downSubs = useMemo(() => activeSubs.filter((s) => s.direction === "down"), [activeSubs]);
  const upSubs = useMemo(() => activeSubs.filter((s) => s.direction !== "down"), [activeSubs]);

  const downGroupIds = useMemo(
    () =>
      ui.downSelection.groupId && downSubs.some((s) => s.id === ui.downSelection.groupId)
        ? [ui.downSelection.groupId]
        : downSubs.map((s) => s.id),
    [downSubs, ui.downSelection.groupId],
  );
  const downSubtopic =
    ui.downSelection.groupId && downSubs.some((s) => s.id === ui.downSelection.groupId)
      ? ui.downSelection.subtopic
      : null;

  const upGroupIds = useMemo(
    () =>
      ui.upSelection.groupId && upSubs.some((s) => s.id === ui.upSelection.groupId)
        ? [ui.upSelection.groupId]
        : upSubs.map((s) => s.id),
    [upSubs, ui.upSelection.groupId],
  );
  const upSubtopic =
    ui.upSelection.groupId && upSubs.some((s) => s.id === ui.upSelection.groupId)
      ? ui.upSelection.subtopic
      : null;

  const allGroupIds = useMemo(() => activeSubs.map((s) => s.id), [activeSubs]);

  const downMutedKeys = useMemo(
    () => buildCompositeMutedKeys(ui.mutedByGroup, ui.pinnedKeys, downGroupIds),
    [ui.mutedByGroup, ui.pinnedKeys, downGroupIds],
  );
  const upMutedKeys = useMemo(
    () => buildCompositeMutedKeys(ui.mutedByGroup, ui.pinnedKeys, upGroupIds),
    [ui.mutedByGroup, ui.pinnedKeys, upGroupIds],
  );
  const allMutedKeys = useMemo(
    () => buildCompositeMutedKeys(ui.mutedByGroup, ui.pinnedKeys, allGroupIds),
    [ui.mutedByGroup, ui.pinnedKeys, allGroupIds],
  );

  const showDown = ui.layoutMode === "split" || ui.layoutMode === "down";
  const showUp = ui.layoutMode === "split" || ui.layoutMode === "up";
  const showMerged = ui.layoutMode === "merged";

  const downViewKey = `d::${activeDeviceId}::${downGroupIds.join(",")}::${downSubtopic ?? ""}::${downMutedKeys.join("|")}`;
  const upViewKey = `u::${activeDeviceId}::${upGroupIds.join(",")}::${upSubtopic ?? ""}::${upMutedKeys.join("|")}`;
  const mergedViewKey = `m::${activeDeviceId}::${allGroupIds.join(",")}::${allMutedKeys.join("|")}`;

  const [paneFollow, setPaneFollow] = useState<{
    down: boolean;
    up: boolean;
    merged: boolean;
  }>({ down: true, up: true, merged: true });

  useEffect(() => {
    setPaneFollow((prev) => (prev.down ? prev : { ...prev, down: true }));
  }, [downViewKey]);

  useEffect(() => {
    setPaneFollow((prev) => (prev.up ? prev : { ...prev, up: true }));
  }, [upViewKey]);

  useEffect(() => {
    setPaneFollow((prev) => (prev.merged ? prev : { ...prev, merged: true }));
  }, [mergedViewKey]);

  const setDownFollow = useCallback((follow: boolean) => {
    setPaneFollow((prev) => (prev.down === follow ? prev : { ...prev, down: follow }));
  }, []);
  const setUpFollow = useCallback((follow: boolean) => {
    setPaneFollow((prev) => (prev.up === follow ? prev : { ...prev, up: follow }));
  }, []);
  const setMergedFollow = useCallback((follow: boolean) => {
    setPaneFollow((prev) => (prev.merged === follow ? prev : { ...prev, merged: follow }));
  }, []);

  const downStream = useMqttStream({
    enabled: showDown,
    deviceId: activeDeviceId,
    groupIds: downGroupIds,
    subtopic: downSubtopic,
    mutedKeys: downMutedKeys,
    summary: activeSummary,
    paused: ui.paused || !paneFollow.down,
    fetchLimit: globalUi.perSubtopicCap,
  });
  const upStream = useMqttStream({
    enabled: showUp,
    deviceId: activeDeviceId,
    groupIds: upGroupIds,
    subtopic: upSubtopic,
    mutedKeys: upMutedKeys,
    summary: activeSummary,
    paused: ui.paused || !paneFollow.up,
    fetchLimit: globalUi.perSubtopicCap,
  });
  const mergedStream = useMqttStream({
    enabled: showMerged,
    deviceId: activeDeviceId,
    groupIds: allGroupIds,
    subtopic: null,
    mutedKeys: allMutedKeys,
    summary: activeSummary,
    paused: ui.paused || !paneFollow.merged,
    fetchLimit: globalUi.perSubtopicCap,
  });

  const pausedPendingCount = ui.paused
    ? showMerged
      ? mergedStream.pausedPendingCount
      : (showDown ? downStream.pausedPendingCount : 0) + (showUp ? upStream.pausedPendingCount : 0)
    : 0;

  // Bidirectional correlation highlight between Lane A & Lane B in split mode
  const correlatedDownSeqs = useMemo(
    () =>
      ui.layoutMode === "split" && anchor?.pane === "up"
        ? findCorrelatedMessageSeqs(anchor.msg, downStream.messages)
        : new Set<number>(),
    [ui.layoutMode, anchor, downStream.messages],
  );
  const correlatedUpSeqs = useMemo(
    () =>
      ui.layoutMode === "split" && anchor?.pane === "down"
        ? findCorrelatedMessageSeqs(anchor.msg, upStream.messages)
        : new Set<number>(),
    [ui.layoutMode, anchor, upStream.messages],
  );

  const summarySubtopicIndex = useMemo(() => {
    const map = new Map<string, { lastPayloadPreview: string; lastTsMs: number; msgPerSec: number }>();
    if (!activeSummary) return map;
    for (const g of activeSummary.groups) {
      for (const st of g.subtopics) {
        map.set(`${g.groupId}::${st.subtopic}`, st);
      }
    }
    return map;
  }, [activeSummary]);

  const buildPinnedItems = useCallback(
    (targetIds: string[]): PinnedSubtopicItem[] => {
      if (!activeSummary || ui.pinnedKeys.length === 0) return [];
      const idSet = new Set(targetIds);
      const out: PinnedSubtopicItem[] = [];
      for (const key of ui.pinnedKeys) {
        const parsed = parseSubtopicKey(key);
        if (!parsed || !idSet.has(parsed.groupId)) continue;
        const st = summarySubtopicIndex.get(`${parsed.groupId}::${parsed.subtopic}`);
        out.push({
          key,
          groupId: parsed.groupId,
          subtopic: parsed.subtopic,
          preview: st?.lastPayloadPreview || "",
          lastTsMs: st?.lastTsMs || 0,
          msgPerSec: st?.msgPerSec || 0,
        });
      }
      return out;
    },
    [activeSummary, summarySubtopicIndex, ui.pinnedKeys],
  );

  const countMuted = useCallback(
    (targetIds: string[]) => targetIds.reduce((n, gid) => n + (ui.mutedByGroup[gid]?.length ?? 0), 0),
    [ui.mutedByGroup],
  );

  const resolvePaneTitle = (
    dir: MqttDirection,
    subs: MqttSubscriptionRecord[],
    sel: MqttDirectionSelection,
  ) => {
    const base = getLaneLabel(dir);
    if (!sel.groupId) {
      if (subs.length === 1) {
        return { title: subs[0].alias || base, hint: subs[0].topicFilter };
      }
      return { title: base, hint: subs.length > 1 ? `${subs.length} 个订阅` : "" };
    }
    const sub = subs.find((s) => s.id === sel.groupId);
    if (!sub) return { title: base, hint: "" };
    if (sel.subtopic) {
      return {
        title: `${sub.alias || base} · ${sel.subtopic}`,
        hint: `${prefixFromSubscriptionFilter(sub.topicFilter)}${sel.subtopic}`,
      };
    }
    return { title: sub.alias || base, hint: sub.topicFilter };
  };

  const actions = useMqttActions({
    activeDeviceId,
    activeDevice,
    activeProfile,
    activeSubs,
    activeSummary,
    brokers,
    effectiveBrokerId,
    isConnActive,
    mainDeviceId,
    ui,
    globalUi,
    manuallyDisconnectedRef,
    downStream,
    upStream,
    mergedStream,
    setDownFollow,
    setUpFollow,
    setMergedFollow,
    setActiveDeviceId,
    setConnectedDeviceIds,
    setBrokers,
    setProfilesByDev,
    setSubsByDev,
    setSummaryByDev,
    applyPeriodicState,
    setBusyPeriodicIds,
    setPublishTab,
    setBrokerModalOpen,
    setConnecting,
    setPublishing,
    patchDeviceUi,
    patchGlobalUi,
    loadDeviceState,
    toast,
  });

  const activePeriodicTasks = useMemo(
    () => (activeDeviceId ? periodicByDev[activeDeviceId] ?? [] : []),
    [activeDeviceId, periodicByDev],
  );
  const runningPeriodicCount = useMemo(
    () => activePeriodicTasks.filter((t) => t.running).length,
    [activePeriodicTasks],
  );

  // Re-sync periodic task counters whenever the standalone MQTT window returns from background hidden state
  useEffect(() => {
    const syncNow = () => {
      if (document.visibilityState !== "visible") return;
      const devId = activeDeviceIdRef.current;
      if (!devId) return;
      void api
        .mqttPeriodicList(devId)
        .then((st) => {
          if (!isMountedRef.current) return;
          applyPeriodicState(st);
        })
        .catch(() => {});
    };
    document.addEventListener("visibilitychange", syncNow);
    return () => document.removeEventListener("visibilitychange", syncNow);
  }, [applyPeriodicState]);

  return {
    devices,
    deviceGroups,
    brokers,
    activeDeviceId,
    activeDevice,
    activeProfile,
    activeSubs,
    activeSummary,
    activePeriodicTasks,
    runningPeriodicCount,
    busyPeriodicIds,
    publishTab,
    setPublishTab,
    summaryByDev,
    connectedDeviceIds,
    effectiveBrokerId,
    typography,
    monoFont,
    handleChangeMonoFont,
    ui,
    globalUi,
    downSubs,
    upSubs,
    downGroupIds,
    downSubtopic,
    upGroupIds,
    upSubtopic,
    allGroupIds,
    downMutedKeys,
    upMutedKeys,
    allMutedKeys,
    showDown,
    showUp,
    showMerged,
    downViewKey,
    upViewKey,
    mergedViewKey,
    paneFollow,
    setDownFollow,
    setUpFollow,
    setMergedFollow,
    downStream,
    upStream,
    mergedStream,
    pausedPendingCount,
    anchor,
    setAnchor,
    correlatedDownSeqs,
    correlatedUpSeqs,
    focusedPane,
    setFocusedPane,
    focusSearchToken,
    brokerModalOpen,
    setBrokerModalOpen,
    cloneModalOpen,
    setCloneModalOpen,
    historyModalOpen,
    setHistoryModalOpen,
    inspectingMsg,
    setInspectingMsg,
    subModal,
    setSubModal,
    connecting,
    publishing,
    toasts,
    toast,
    dismissToast,
    patchDeviceUi,
    patchGlobalUi,
    buildPinnedItems,
    countMuted,
    resolvePaneTitle,
    ...actions,
  };
}
