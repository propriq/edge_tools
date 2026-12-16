import { useCallback, type Dispatch, type MutableRefObject, type SetStateAction } from "react";
import { save } from "@tauri-apps/plugin-dialog";
import { writeClipboardText } from "../../core/clipboard";
import { api, extractErrorMessage, isTauriRuntime } from "../../core/ipc";
import { formatBytes } from "../../core/runtimeHelpers";
import type {
  DeviceMqttProfile,
  DeviceRecord,
  MqttBrokerRecord,
  MqttDeviceSummary,
  MqttDirection,
  MqttMessageRecord,
  MqttPeriodicDeviceState,
  MqttPeriodicStartInput,
  MqttSubtopicTarget,
  MqttSubscriptionRecord,
  MqttSubUpsertResult,
} from "../../core/types";
import type { MqttPublishTab } from "./MqttPeekPublish";
import {
  exportMessagesToText,
  makeSubtopicKey,
  mergeSavedBroker,
  pushPublishHistory,
  removeBrokerFromList,
  resolveEffectiveBrokerId,
  tryPrettyJson,
  validateMqttTopicFilter,
  type MqttDeviceUiState,
  type MqttDirectionSelection,
  type MqttGlobalUiState,
} from "./mqttHelpers";
import type { MqttStreamState } from "./useMqttStream";

interface UseMqttActionsParams {
  activeDeviceId: string;
  activeDevice: DeviceRecord | null;
  activeProfile?: DeviceMqttProfile;
  activeSubs: MqttSubscriptionRecord[];
  activeSummary?: MqttDeviceSummary;
  brokers: MqttBrokerRecord[];
  effectiveBrokerId: string;
  isConnActive: boolean;
  mainDeviceId: string | null;
  ui: MqttDeviceUiState;
  globalUi: MqttGlobalUiState;
  manuallyDisconnectedRef: MutableRefObject<Set<string>>;
  downStream: MqttStreamState;
  upStream: MqttStreamState;
  mergedStream: MqttStreamState;
  setDownFollow: (follow: boolean) => void;
  setUpFollow: (follow: boolean) => void;
  setMergedFollow: (follow: boolean) => void;
  setActiveDeviceId: Dispatch<SetStateAction<string>>;
  setConnectedDeviceIds: Dispatch<SetStateAction<Set<string>>>;
  setBrokers: Dispatch<SetStateAction<MqttBrokerRecord[]>>;
  setProfilesByDev: Dispatch<SetStateAction<Record<string, DeviceMqttProfile>>>;
  setSubsByDev: Dispatch<SetStateAction<Record<string, MqttSubscriptionRecord[]>>>;
  setSummaryByDev: Dispatch<SetStateAction<Record<string, MqttDeviceSummary>>>;
  applyPeriodicState: (state: MqttPeriodicDeviceState) => void;
  setBusyPeriodicIds: Dispatch<SetStateAction<Set<string>>>;
  setPublishTab: Dispatch<SetStateAction<MqttPublishTab>>;
  setBrokerModalOpen: Dispatch<SetStateAction<boolean>>;
  setConnecting: Dispatch<SetStateAction<boolean>>;
  setPublishing: Dispatch<SetStateAction<boolean>>;
  patchDeviceUi: (devId: string, patch: Partial<MqttDeviceUiState>) => void;
  patchGlobalUi: (patch: Partial<MqttGlobalUiState>) => void;
  loadDeviceState: (devId: string, options?: { autoConnect?: boolean }) => Promise<void>;
  toast: (title: string, desc?: string, tone?: "info" | "ok" | "warn") => void;
}

export function useMqttActions({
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
}: UseMqttActionsParams) {
  const upsertSubInState = useCallback(
    (devId: string, res: MqttSubUpsertResult) => {
      setSubsByDev((prev) => {
        const list = prev[devId] ?? [];
        const exists = list.some((s) => s.id === res.subscription.id);
        return {
          ...prev,
          [devId]: exists
            ? list.map((s) => (s.id === res.subscription.id ? res.subscription : s))
            : [...list, res.subscription],
        };
      });
      setSummaryByDev((prev) => ({ ...prev, [devId]: res.summary }));
    },
    [setSubsByDev, setSummaryByDev],
  );

  const handleImportedSubs = useCallback(
    (devId: string, results: MqttSubUpsertResult[]) => {
      for (const res of results) {
        upsertSubInState(devId, res);
      }
    },
    [upsertSubInState],
  );

  const connectDeviceToBroker = useCallback(
    async (devId: string, brokerId: string, clientIdOverride?: string) => {
      manuallyDisconnectedRef.current.delete(devId);
      setConnecting(true);
      try {
        if (clientIdOverride !== undefined) {
          const prof = await api.mqttSaveProfile(devId, brokerId, clientIdOverride);
          setProfilesByDev((prev) => ({ ...prev, [devId]: prof }));
        }
        const summary = await api.mqttConnect(devId, brokerId);
        setSummaryByDev((prev) => ({ ...prev, [devId]: summary }));
        if (clientIdOverride === undefined) {
          const prof = await api.mqttSaveProfile(devId, brokerId, activeProfile?.clientId || "");
          setProfilesByDev((prev) => ({ ...prev, [devId]: prof }));
        }
      } finally {
        setConnecting(false);
      }
    },
    [activeProfile?.clientId, manuallyDisconnectedRef, setConnecting, setProfilesByDev, setSummaryByDev],
  );

  const handleSelectDevice = async (devId: string) => {
    if (devId === activeDeviceId) return;
    setActiveDeviceId(devId);
    if (mainDeviceId && devId !== mainDeviceId && globalUi.followMainDevice) {
      patchGlobalUi({ lastDeviceId: devId, followMainDevice: false });
      toast("已切换并锁定当前设备", "点击顶栏锁图标可恢复跟随主窗口", "info");
    } else {
      patchGlobalUi({ lastDeviceId: devId });
    }
    await loadDeviceState(devId, { autoConnect: true });
  };

  const handleToggleFollowMain = () => {
    const nextFollow = !globalUi.followMainDevice;
    patchGlobalUi({ followMainDevice: nextFollow });
    if (nextFollow && mainDeviceId && mainDeviceId !== activeDeviceId) {
      setActiveDeviceId(mainDeviceId);
      patchGlobalUi({ lastDeviceId: mainDeviceId, followMainDevice: true });
      void loadDeviceState(mainDeviceId, { autoConnect: true });
    }
  };

  const handleSelectBrokerAndApply = async (brokerId: string) => {
    if (!activeDeviceId) return;
    try {
      const saved = await api.mqttSaveProfile(
        activeDeviceId,
        brokerId || null,
        activeProfile?.clientId || "",
      );
      setProfilesByDev((prev) => ({ ...prev, [activeDeviceId]: saved }));
      if (brokerId && (isConnActive || globalUi.autoConnectOnSwitch)) {
        await connectDeviceToBroker(activeDeviceId, brokerId);
        toast("已切换并连接 Broker", brokers.find((x) => x.id === brokerId)?.name, "ok");
      }
    } catch (err) {
      toast("切换 Broker 失败", extractErrorMessage(err), "warn");
    }
  };

  const handleSaveClientId = async (clientId: string, reconnectNow = false) => {
    if (!activeDeviceId) return;
    try {
      const saved = await api.mqttSaveProfile(activeDeviceId, effectiveBrokerId || null, clientId);
      setProfilesByDev((prev) => ({ ...prev, [activeDeviceId]: saved }));
      if (reconnectNow && effectiveBrokerId) {
        await connectDeviceToBroker(activeDeviceId, effectiveBrokerId, clientId);
        toast("Client ID 已生效并重连", clientId || "自动生成", "ok");
      } else {
        toast("Client ID 已保存", isConnActive ? "重连后生效" : undefined, "ok");
      }
    } catch (err) {
      toast("保存 Client ID 失败", extractErrorMessage(err), "warn");
    }
  };

  const handleToggleConnect = async () => {
    if (!activeDeviceId) return;
    if (isConnActive) {
      try {
        manuallyDisconnectedRef.current.add(activeDeviceId);
        const summary = await api.mqttDisconnect(activeDeviceId);
        setSummaryByDev((prev) => ({ ...prev, [activeDeviceId]: summary }));
        toast("已断开连接", activeDevice?.name, "info");
      } catch (err) {
        toast("断开失败", extractErrorMessage(err), "warn");
      }
      return;
    }
    if (!effectiveBrokerId) {
      setBrokerModalOpen(true);
      toast("请先创建一个 MQTT Broker", undefined, "info");
      return;
    }
    try {
      await connectDeviceToBroker(activeDeviceId, effectiveBrokerId);
    } catch (err) {
      toast("连接 MQTT 失败", extractErrorMessage(err), "warn");
    }
  };

  /** MQTTX-style per-device background connect/disconnect without switching the foreground view */
  const handleToggleDeviceConnection = async (targetDevId: string, currentlyConnected: boolean) => {
    if (!targetDevId) return;
    if (currentlyConnected) {
      try {
        manuallyDisconnectedRef.current.add(targetDevId);
        const summary = await api.mqttDisconnect(targetDevId);
        setSummaryByDev((prev) => ({ ...prev, [targetDevId]: summary }));
        setConnectedDeviceIds((prev) => {
          const next = new Set(prev);
          next.delete(targetDevId);
          return next;
        });
      } catch (err) {
        toast("断开设备连接失败", extractErrorMessage(err), "warn");
      }
      return;
    }

    try {
      const st = await api.mqttDeviceState(targetDevId);
      const targetBrokerId = resolveEffectiveBrokerId(st.profile.brokerId, brokers);
      if (!targetBrokerId) {
        setBrokerModalOpen(true);
        toast("请先创建一个 MQTT Broker", undefined, "info");
        return;
      }
      manuallyDisconnectedRef.current.delete(targetDevId);
      const summary = await api.mqttConnect(targetDevId, targetBrokerId);
      setSummaryByDev((prev) => ({ ...prev, [targetDevId]: summary }));
      setConnectedDeviceIds((prev) => {
        const next = new Set(prev);
        if (
          summary.state === "connected" ||
          summary.state === "connecting" ||
          summary.state === "reconnecting"
        ) {
          next.add(targetDevId);
        }
        return next;
      });
      // Restore focus tracking to the currently viewed device
      if (activeDeviceId && activeDeviceId !== targetDevId) {
        void api.mqttDeviceState(activeDeviceId).catch(() => {});
      }
    } catch (err) {
      toast("后台连接失败", extractErrorMessage(err), "warn");
    }
  };

  const handleDisconnectAll = async () => {
    try {
      await api.mqttDisconnectAll();
      setConnectedDeviceIds(new Set());
      setSummaryByDev((prev) => {
        const next: Record<string, MqttDeviceSummary> = {};
        for (const [id, s] of Object.entries(prev)) {
          manuallyDisconnectedRef.current.add(id);
          next[id] = { ...s, state: "disconnected", connectedSinceMs: null };
        }
        return next;
      });
      toast("已断开全部 MQTT 连接", undefined, "info");
    } catch (err) {
      toast("全部断开失败", extractErrorMessage(err), "warn");
    }
  };

  const handleQuickAddTopic = async (direction: MqttDirection, topicFilter: string) => {
    if (!activeDeviceId) return;
    const validationErr = validateMqttTopicFilter(topicFilter);
    if (validationErr) {
      toast("Topic 格式无效", validationErr, "warn");
      return;
    }
    try {
      const res = await api.mqttUpsertSubscription({
        deviceId: activeDeviceId,
        topicFilter,
        direction,
        qos: 0,
        enabled: true,
      });
      upsertSubInState(activeDeviceId, res);
      toast(direction === "down" ? "已添加到通道 A" : "已添加到通道 B", res.subscription.topicFilter, "ok");
    } catch (err) {
      toast("添加订阅失败", extractErrorMessage(err), "warn");
    }
  };

  const handleToggleSubEnabled = async (sub: MqttSubscriptionRecord) => {
    try {
      const res = await api.mqttUpsertSubscription({ ...sub, enabled: !sub.enabled });
      upsertSubInState(sub.deviceId, res);
    } catch (err) {
      toast("切换订阅状态失败", extractErrorMessage(err), "warn");
    }
  };

  const handleFlipDirection = async (sub: MqttSubscriptionRecord) => {
    const nextDir: MqttDirection = sub.direction === "down" ? "up" : "down";
    try {
      const res = await api.mqttUpsertSubscription({ ...sub, direction: nextDir });
      upsertSubInState(sub.deviceId, res);
      toast(nextDir === "down" ? "已移至通道 A" : "已移至通道 B", sub.alias || sub.topicFilter, "info");
    } catch (err) {
      toast("移动通道失败", extractErrorMessage(err), "warn");
    }
  };

  const handleDeleteSub = async (sub: MqttSubscriptionRecord) => {
    try {
      const summary = await api.mqttDeleteSubscription(sub.deviceId, sub.id);
      setSubsByDev((prev) => ({
        ...prev,
        [sub.deviceId]: (prev[sub.deviceId] ?? []).filter((s) => s.id !== sub.id),
      }));
      setSummaryByDev((prev) => ({ ...prev, [sub.deviceId]: summary }));
      if (ui.downSelection.groupId === sub.id) {
        patchDeviceUi(sub.deviceId, { downSelection: { groupId: null, subtopic: null } });
      }
      if (ui.upSelection.groupId === sub.id) {
        patchDeviceUi(sub.deviceId, { upSelection: { groupId: null, subtopic: null } });
      }
      toast("已删除订阅", sub.alias || sub.topicFilter, "info");
    } catch (err) {
      toast("删除订阅失败", extractErrorMessage(err), "warn");
    }
  };

  const handleSelectDirectionTarget = (direction: MqttDirection, sel: MqttDirectionSelection) => {
    if (!activeDeviceId) return;
    const patch: Partial<MqttDeviceUiState> =
      direction === "down" ? { downSelection: sel } : { upSelection: sel };
    if (direction === "down" && ui.layoutMode === "up") patch.layoutMode = "down";
    else if (direction === "up" && ui.layoutMode === "down") patch.layoutMode = "up";
    else if (ui.layoutMode === "merged" && (sel.groupId || sel.subtopic)) patch.layoutMode = direction;
    patchDeviceUi(activeDeviceId, patch);
  };

  const handleToggleCollapseGroup = (groupId: string) => {
    if (!activeDeviceId) return;
    const set = new Set(ui.collapsedGroupIds);
    if (set.has(groupId)) set.delete(groupId);
    else set.add(groupId);
    patchDeviceUi(activeDeviceId, { collapsedGroupIds: Array.from(set) });
  };

  const handleToggleMuteSubtopic = (groupId: string, subtopic: string) => {
    if (!activeDeviceId) return;
    const cur = new Set(ui.mutedByGroup[groupId] ?? []);
    if (cur.has(subtopic)) cur.delete(subtopic);
    else cur.add(subtopic);
    patchDeviceUi(activeDeviceId, { mutedByGroup: { ...ui.mutedByGroup, [groupId]: Array.from(cur) } });
  };

  const handleClearMutedForGroups = (targetIds: string[]) => {
    if (!activeDeviceId) return;
    const nextMuted = { ...ui.mutedByGroup };
    for (const gid of targetIds) delete nextMuted[gid];
    patchDeviceUi(activeDeviceId, { mutedByGroup: nextMuted });
  };

  const handleTogglePinSubtopic = (groupId: string, subtopic: string) => {
    if (!activeDeviceId) return;
    const key = makeSubtopicKey(groupId, subtopic);
    const set = new Set(ui.pinnedKeys);
    if (set.has(key)) set.delete(key);
    else set.add(key);
    patchDeviceUi(activeDeviceId, { pinnedKeys: Array.from(set) });
  };

  const handleClearPane = async (
    targetGroupIds: string[],
    targetSubtopic: string | null,
    pane?: "down" | "up" | "merged",
  ) => {
    if (!activeDeviceId) return;
    try {
      let latestSummary: MqttDeviceSummary | null = null;
      if (targetGroupIds.length === activeSubs.length && !targetSubtopic) {
        latestSummary = await api.mqttClearMessages(activeDeviceId, null, null);
      } else {
        for (const gid of targetGroupIds) {
          latestSummary = await api.mqttClearMessages(activeDeviceId, gid, targetSubtopic);
        }
      }
      if (latestSummary) setSummaryByDev((prev) => ({ ...prev, [activeDeviceId]: latestSummary! }));
      if (!pane || pane === "merged") {
        setDownFollow(true);
        setUpFollow(true);
        setMergedFollow(true);
        downStream.resetLocal();
        upStream.resetLocal();
        mergedStream.resetLocal();
      } else if (pane === "down") {
        setDownFollow(true);
        setMergedFollow(true);
        downStream.resetLocal();
        mergedStream.resetLocal();
      } else {
        setUpFollow(true);
        setMergedFollow(true);
        upStream.resetLocal();
        mergedStream.resetLocal();
      }
      toast("已清空缓冲消息", undefined, "info");
    } catch (err) {
      toast("清空失败", extractErrorMessage(err), "warn");
    }
  };

  const handleClearSubtopic = async (groupId: string, subtopic: string) => {
    if (!activeDeviceId) return;
    try {
      const summary = await api.mqttClearMessages(activeDeviceId, groupId, subtopic);
      setSummaryByDev((prev) => ({ ...prev, [activeDeviceId]: summary }));
      const sub = activeSubs.find((s) => s.id === groupId);
      if (sub?.direction === "down") {
        setDownFollow(true);
        downStream.resetLocal();
      } else if (sub) {
        setUpFollow(true);
        upStream.resetLocal();
      } else {
        setDownFollow(true);
        setUpFollow(true);
        downStream.resetLocal();
        upStream.resetLocal();
      }
      setMergedFollow(true);
      mergedStream.resetLocal();
      toast("已清空子话题历史", subtopic, "info");
    } catch (err) {
      toast("清空失败", extractErrorMessage(err), "warn");
    }
  };

  const handleClearSelectedSubtopics = async (targets: MqttSubtopicTarget[]) => {
    if (!activeDeviceId || targets.length === 0) return;
    try {
      const summary = await api.mqttClearSubtopics(activeDeviceId, targets);
      setSummaryByDev((prev) => ({ ...prev, [activeDeviceId]: summary }));
      setDownFollow(true);
      setUpFollow(true);
      setMergedFollow(true);
      downStream.resetLocal();
      upStream.resetLocal();
      mergedStream.resetLocal();
      toast("已清理选中的历史消息", `共 ${targets.length} 个子话题`, "ok");
    } catch (err) {
      toast("清理失败", extractErrorMessage(err), "warn");
    }
  };

  const handleClearAllDeviceMessages = async () => {
    if (!activeDeviceId) return;
    try {
      const summary = await api.mqttClearMessages(activeDeviceId, null, null);
      setSummaryByDev((prev) => ({ ...prev, [activeDeviceId]: summary }));
      setDownFollow(true);
      setUpFollow(true);
      setMergedFollow(true);
      downStream.resetLocal();
      upStream.resetLocal();
      mergedStream.resetLocal();
      toast("已清空当前设备全部历史", activeDevice?.name, "info");
    } catch (err) {
      toast("清空失败", extractErrorMessage(err), "warn");
    }
  };

  const handleUpdateBufferPolicy = async (patch: {
    perSubtopicCap?: number;
    maxBufferMb?: number;
    clearOnReconnect?: boolean;
  }) => {
    const nextCap = patch.perSubtopicCap ?? globalUi.perSubtopicCap;
    const nextMb = patch.maxBufferMb ?? globalUi.maxBufferMb;
    const nextClear = patch.clearOnReconnect ?? globalUi.clearOnReconnect;
    patchGlobalUi({
      perSubtopicCap: nextCap,
      maxBufferMb: nextMb,
      clearOnReconnect: nextClear,
    });
    try {
      await api.mqttUpdateBufferPolicy({
        perSubtopicCap: nextCap,
        maxBufferBytes: nextMb * 1024 * 1024,
        clearOnReconnect: nextClear,
      });
    } catch (err) {
      toast("更新缓冲策略失败", extractErrorMessage(err), "warn");
    }
  };

  const handleExportToFile = async (options: {
    format: "jsonl" | "log";
    groupIds?: string[];
    subtopic?: string | null;
    targets?: MqttSubtopicTarget[];
    fallbackMessages?: MqttMessageRecord[];
    label?: string;
  }) => {
    if (!activeDeviceId) return;
    const ext = options.format === "log" ? "log" : "jsonl";
    const devSlug = (activeDevice?.name || "mqtt")
      .replace(/[^\w\u4e00-\u9fa5.-]+/g, "_")
      .slice(0, 32);
    const stamp = new Date()
      .toISOString()
      .replace(/[:.]/g, "-")
      .slice(0, 19);
    const subSlug = options.subtopic
      ? `_${options.subtopic.replace(/[^\w\u4e00-\u9fa5.-]+/g, "_").slice(0, 28)}`
      : "";
    const suggestedName = `mqtt_${devSlug}${subSlug}_${stamp}.${ext}`;

    if (isTauriRuntime()) {
      try {
        const dest = await save({
          defaultPath: suggestedName,
          title: `导出 MQTT 历史消息 (.${ext})`,
          filters:
            ext === "jsonl"
              ? [{ name: "JSON Lines", extensions: ["jsonl", "json"] }]
              : [{ name: "Log File", extensions: ["log", "txt"] }],
        });
        if (!dest) return;
        const res = await api.mqttExportMessages({
          deviceId: activeDeviceId,
          deviceName: activeDevice?.name || activeDeviceId,
          groupIds: options.groupIds ?? [],
          subtopic: options.subtopic ?? null,
          targets: options.targets ?? [],
          format: options.format,
          destPath: dest,
        });
        toast(
          "已导出历史消息",
          `${res.count} 条 · ${formatBytes(res.bytes)}`,
          "ok",
        );
      } catch (err) {
        toast("导出失败", extractErrorMessage(err), "warn");
      }
      return;
    }

    const fallback = options.fallbackMessages ?? [];
    if (fallback.length === 0) {
      toast("暂无可导出消息", undefined, "info");
      return;
    }
    const text = exportMessagesToText(fallback, options.format);
    const blob = new Blob([text], { type: "text/plain;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = suggestedName;
    a.click();
    URL.revokeObjectURL(url);
    toast("已导出历史消息", `${fallback.length} 条`, "ok");
  };

  const handleCopy = useCallback(
    async (text: string, label: string) => {
      try {
        await writeClipboardText(text);
        toast("已复制", label, "ok");
      } catch {
        toast("复制失败", "剪贴板权限受限", "warn");
      }
    },
    [toast],
  );

  const handleCopyMessage = useCallback(
    async (msg: MqttMessageRecord, formattedFallback: string) => {
      if (msg.payloadTruncated && activeDeviceId && isTauriRuntime()) {
        try {
          const full = await api.mqttGetMessagePayload(activeDeviceId, msg.seq);
          if (full !== null && full !== undefined) {
            await writeClipboardText(full);
            toast("已复制完整原始 Payload", formatBytes(msg.sizeBytes), "ok");
            return;
          }
        } catch {
          // fallback to visible preview below
        }
      }
      await handleCopy(formattedFallback, "Payload");
    },
    [activeDeviceId, handleCopy, toast],
  );

  const handleResendFromMsg = useCallback(
    (msg: MqttMessageRecord) => {
      if (!activeDeviceId) return;
      const applyPayload = (raw: string) => {
        const pretty =
          !msg.isBinary && raw.length <= 128 * 1024 ? tryPrettyJson(raw).formatted : raw;
        setPublishTab("compose");
        patchDeviceUi(activeDeviceId, {
          publishOpen: true,
          publishTopic: msg.topic,
          publishPayload: pretty,
          publishQos: msg.qos,
          publishRetain: msg.retain,
        });
      };
      if (msg.payloadTruncated && isTauriRuntime()) {
        void api
          .mqttGetMessagePayload(activeDeviceId, msg.seq)
          .then((full) => applyPayload(full ?? msg.payload))
          .catch(() => applyPayload(msg.payload));
        return;
      }
      applyPayload(msg.payload);
    },
    [activeDeviceId, patchDeviceUi, setPublishTab],
  );

  const handlePublish = async () => {
    if (!activeDeviceId) return;
    const topic = ui.publishTopic.trim();
    if (!topic) {
      toast("请填写发布 Topic", undefined, "warn");
      return;
    }
    setPublishing(true);
    try {
      await api.mqttPublish(activeDeviceId, topic, ui.publishPayload, ui.publishQos, ui.publishRetain);
      const nextHist = pushPublishHistory(ui.publishHistory, {
        topic,
        payload: ui.publishPayload,
        qos: ui.publishQos,
        retain: ui.publishRetain,
        sentAtMs: Date.now(),
      });
      patchDeviceUi(activeDeviceId, { publishHistory: nextHist });
      toast("消息已发布", topic, "ok");
    } catch (err) {
      toast("发布失败", extractErrorMessage(err), "warn");
    } finally {
      setPublishing(false);
    }
  };

  const handleStartPeriodic = async (
    input: Omit<MqttPeriodicStartInput, "deviceId">,
  ): Promise<boolean> => {
    const devId = activeDeviceId;
    if (!devId) return false;
    try {
      const state = await api.mqttPeriodicStart({
        ...input,
        deviceId: devId,
      });
      applyPeriodicState(state);
      toast("已启动循环发送", input.topic, "ok");
      return true;
    } catch (err) {
      toast("启动循环发送失败", extractErrorMessage(err), "warn");
      return false;
    }
  };

  const handleTogglePeriodic = async (taskId: string, running: boolean) => {
    const devId = activeDeviceId;
    if (!devId) return;
    setBusyPeriodicIds((prev) => new Set(prev).add(taskId));
    try {
      const state = await api.mqttPeriodicToggle(devId, taskId, running);
      applyPeriodicState(state);
    } catch (err) {
      toast(running ? "继续循环任务失败" : "暂停循环任务失败", extractErrorMessage(err), "warn");
    } finally {
      setBusyPeriodicIds((prev) => {
        const next = new Set(prev);
        next.delete(taskId);
        return next;
      });
    }
  };

  const handleDeletePeriodic = async (taskId: string) => {
    const devId = activeDeviceId;
    if (!devId) return;
    setBusyPeriodicIds((prev) => new Set(prev).add(taskId));
    try {
      const state = await api.mqttPeriodicDelete(devId, taskId);
      applyPeriodicState(state);
    } catch (err) {
      toast("删除循环任务失败", extractErrorMessage(err), "warn");
    } finally {
      setBusyPeriodicIds((prev) => {
        const next = new Set(prev);
        next.delete(taskId);
        return next;
      });
    }
  };

  const handleStopAllPeriodic = async () => {
    const devId = activeDeviceId;
    if (!devId) return;
    const devName = activeDevice?.name;
    try {
      const state = await api.mqttPeriodicStopAll(devId);
      applyPeriodicState(state);
      toast("已停止当前设备全部循环任务", devName, "info");
    } catch (err) {
      toast("停止循环任务失败", extractErrorMessage(err), "warn");
    }
  };

  const handleBrokerSaved = (saved: MqttBrokerRecord, options?: { connectNow?: boolean }) => {
    setBrokers((prev) => mergeSavedBroker(prev, saved));
    if (!activeDeviceId) return;
    if (options?.connectNow) {
      void connectDeviceToBroker(activeDeviceId, saved.id)
        .then(() => toast("Broker 已保存并连接", saved.name, "ok"))
        .catch((err) => toast("连接失败", extractErrorMessage(err), "warn"));
    } else if (isConnActive && activeSummary?.brokerId === saved.id) {
      void connectDeviceToBroker(activeDeviceId, saved.id)
        .then(() => toast("已应用新配置并重连", saved.name, "ok"))
        .catch((err) => toast("重连失败", extractErrorMessage(err), "warn"));
    }
  };

  const handleSetDefaultBroker = async (brokerId: string) => {
    if (!brokerId) return;
    const target = brokers.find((b) => b.id === brokerId);
    if (target?.isDefault) return;
    try {
      const updated = await api.mqttSetDefaultBroker(brokerId);
      setBrokers(updated);
      const picked = updated.find((b) => b.id === brokerId) || target;
      toast("已设为默认 Broker", picked ? `${picked.name}（新设备默认使用）` : undefined, "ok");
    } catch (err) {
      toast("设置默认 Broker 失败", extractErrorMessage(err), "warn");
    }
  };

  const handleBrokerDeleted = (id: string) => {
    setBrokers((prev) => removeBrokerFromList(prev, id));
  };

  return {
    upsertSubInState,
    handleImportedSubs,
    handleSelectDevice,
    handleToggleFollowMain,
    handleSelectBrokerAndApply,
    handleSaveClientId,
    handleToggleConnect,
    handleToggleDeviceConnection,
    handleDisconnectAll,
    handleQuickAddTopic,
    handleToggleSubEnabled,
    handleFlipDirection,
    handleDeleteSub,
    handleSelectDirectionTarget,
    handleToggleCollapseGroup,
    handleToggleMuteSubtopic,
    handleClearMutedForGroups,
    handleTogglePinSubtopic,
    handleClearPane,
    handleClearSubtopic,
    handleClearSelectedSubtopics,
    handleClearAllDeviceMessages,
    handleUpdateBufferPolicy,
    handleExportToFile,
    handleCopy,
    handleCopyMessage,
    handleResendFromMsg,
    handlePublish,
    handleStartPeriodic,
    handleTogglePeriodic,
    handleDeletePeriodic,
    handleStopAllPeriodic,
    handleBrokerSaved,
    handleSetDefaultBroker,
    handleBrokerDeleted,
  };
}
