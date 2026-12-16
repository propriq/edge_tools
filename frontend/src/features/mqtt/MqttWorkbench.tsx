import { useCallback, useEffect, useRef, useState, type CSSProperties } from "react";
import { RefreshCw, X } from "lucide-react";
import { ToastList } from "../../core/ToastList";
import type { MqttMessageRecord } from "../../core/types";
import { BrokerModal } from "./BrokerModal";
import { CloneSubsModal } from "./CloneSubsModal";
import { MqttDirectionRail } from "./MqttDirectionRail";
import { MqttHeader } from "./MqttHeader";
import { MqttHistoryModal } from "./MqttHistoryModal";
import { MqttLogPane } from "./MqttLogPane";
import { MqttPayloadModal } from "./MqttPayloadModal";
import { MqttPeekPublish } from "./MqttPeekPublish";
import { SubscriptionModal } from "./SubscriptionModal";
import {
  prefixFromSubscriptionFilter,
  type MqttDeviceUiState,
  type MqttLayoutMode,
} from "./mqttHelpers";
import { useMqttWorkbenchController } from "./useMqttWorkbenchController";

const EMPTY_SEQ_SET = new Set<number>();

export function MqttWorkbench() {
  const stageRef = useRef<HTMLDivElement>(null);
  const c = useMqttWorkbenchController();
  const [dismissedErrKey, setDismissedErrKey] = useState<string | null>(null);

  const terminalErrKey =
    c.activeSummary?.state === "error" && c.activeSummary.error
      ? `${c.activeDeviceId}::${c.activeSummary.error}`
      : null;

  useEffect(() => {
    if (!terminalErrKey) setDismissedErrKey(null);
  }, [terminalErrKey]);

  const handleToggleAnchor = useCallback(
    (pane: "down" | "up", msg: MqttMessageRecord) => {
      c.setAnchor((prev) =>
        prev && prev.pane === pane && prev.msg.seq === msg.seq ? null : { pane, msg },
      );
    },
    [c.setAnchor],
  );

  const handleSelectDownAnchor = useCallback(
    (msg: MqttMessageRecord) => handleToggleAnchor("down", msg),
    [handleToggleAnchor],
  );

  const handleSelectUpAnchor = useCallback(
    (msg: MqttMessageRecord) => handleToggleAnchor("up", msg),
    [handleToggleAnchor],
  );

  const startRailResize = (e: React.MouseEvent) => {
    e.preventDefault();
    document.body.classList.add("resizing", "col");
    const onMove = (ev: MouseEvent) => {
      c.patchGlobalUi({ sidebarWidth: Math.max(176, Math.min(360, ev.clientX)) });
    };
    const onUp = () => {
      document.body.classList.remove("resizing", "col");
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  };

  const startSplitResize = (e: React.MouseEvent) => {
    e.preventDefault();
    const box = stageRef.current?.getBoundingClientRect();
    if (!box || box.width <= 0) return;
    document.body.classList.add("resizing", "col");
    const onMove = (ev: MouseEvent) => {
      const ratio = Math.max(0.26, Math.min(0.74, (ev.clientX - box.left) / box.width));
      c.patchGlobalUi({ splitRatio: ratio });
    };
    const onUp = () => {
      document.body.classList.remove("resizing", "col");
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  };

  const downHeader = c.resolvePaneTitle("down", c.downSubs, c.ui.downSelection);
  const upHeader = c.resolvePaneTitle("up", c.upSubs, c.ui.upSelection);
  const hasBroker = c.brokers.length > 0;
  const canCloneFromOtherDevice = c.devices.length > 1;

  const downFocusSearchToken =
    c.ui.layoutMode === "down" || (c.ui.layoutMode === "split" && c.focusedPane === "down")
      ? c.focusSearchToken
      : 0;
  const upFocusSearchToken =
    c.ui.layoutMode === "up" || (c.ui.layoutMode === "split" && c.focusedPane !== "down")
      ? c.focusSearchToken
      : 0;

  return (
    <div
      className="mq-app"
      style={
        {
          "--mq-fs": `${c.typography.msgFontSize}px`,
          "--mq-line-h": `${c.typography.lineHeight}px`,
          "--mq-meta-fs": `${c.typography.metaFontSize}px`,
          "--mq-meta-h": `${c.typography.metaHeight}px`,
          "--mq-foot-fs": `${c.typography.footFontSize}px`,
          "--mq-foot-h": `${c.typography.footHeight}px`,
          "--mq-fw": String(c.globalUi.fontWeight || 400),
          "--mq-rail-fs": `${c.typography.railFontSize}px`,
          "--mq-rail-sub-fs": `${c.typography.railSubFontSize}px`,
          "--mq-rail-cnt-fs": `${c.typography.railCountFontSize}px`,
          "--mq-rail-row-h": `${c.typography.railRowHeight}px`,
          "--mq-rail-sub-h": `${c.typography.railSubRowHeight}px`,
        } as CSSProperties
      }
    >
      <MqttHeader
        devices={c.devices}
        deviceGroups={c.deviceGroups}
        activeDevice={c.activeDevice}
        connectedDeviceIds={c.connectedDeviceIds}
        summaryByDev={c.summaryByDev}
        brokers={c.brokers}
        activeProfile={c.activeProfile}
        effectiveBrokerId={c.effectiveBrokerId}
        activeSummary={c.activeSummary}
        followMainDevice={c.globalUi.followMainDevice}
        autoConnectOnSwitch={c.globalUi.autoConnectOnSwitch}
        railOpen={c.globalUi.railOpen}
        layoutMode={c.ui.layoutMode}
        paused={c.ui.paused}
        pausedPendingCount={c.pausedPendingCount}
        prettyJson={c.globalUi.prettyJson}
        jsonFoldMode={c.globalUi.jsonFoldMode}
        diffEnabled={c.globalUi.diffEnabled}
        publishOpen={c.ui.publishOpen}
        runningPeriodicCount={c.runningPeriodicCount}
        connecting={c.connecting}
        msgFontSize={c.typography.msgFontSize}
        railFontSize={c.typography.railFontSize}
        fontWeight={c.globalUi.fontWeight}
        monoFont={c.monoFont}
        onChangeMsgFontSize={(size) => c.patchGlobalUi({ msgFontSize: size })}
        onChangeRailFontSize={(size) => c.patchGlobalUi({ railFontSize: size })}
        onChangeFontWeight={(weight) => c.patchGlobalUi({ fontWeight: weight })}
        onChangeMonoFont={c.handleChangeMonoFont}
        onChangeJsonFoldMode={(mode) => c.patchGlobalUi({ jsonFoldMode: mode })}
        onResetTypography={() => {
          c.patchGlobalUi({
            msgFontSize: 12,
            railFontSize: 12,
            fontWeight: 400,
            jsonFoldMode: "smart",
          });
          c.handleChangeMonoFont("default");
        }}
        onOpenHistoryModal={() => c.setHistoryModalOpen(true)}
        onToggleRail={() => c.patchGlobalUi({ railOpen: !c.globalUi.railOpen })}
        onSelectDevice={(id) => void c.handleSelectDevice(id)}
        onToggleFollowMain={c.handleToggleFollowMain}
        onToggleAutoConnect={() =>
          c.patchGlobalUi({ autoConnectOnSwitch: !c.globalUi.autoConnectOnSwitch })
        }
        onSelectBrokerAndApply={(id) => void c.handleSelectBrokerAndApply(id)}
        onSetDefaultBroker={(id) => void c.handleSetDefaultBroker(id)}
        onSaveClientId={(cid, reconnect) => void c.handleSaveClientId(cid, reconnect)}
        onToggleConnect={() => void c.handleToggleConnect()}
        onToggleDeviceConnection={(id, live) => void c.handleToggleDeviceConnection(id, live)}
        onDisconnectAll={() => void c.handleDisconnectAll()}
        onOpenBrokerModal={() => c.setBrokerModalOpen(true)}
        onChangeLayoutMode={(mode: MqttLayoutMode) =>
          c.activeDeviceId && c.patchDeviceUi(c.activeDeviceId, { layoutMode: mode })
        }
        onTogglePrettyJson={() => c.patchGlobalUi({ prettyJson: !c.globalUi.prettyJson })}
        onTogglePaused={() =>
          c.activeDeviceId && c.patchDeviceUi(c.activeDeviceId, { paused: !c.ui.paused })
        }
        onToggleDiff={() => c.patchGlobalUi({ diffEnabled: !c.globalUi.diffEnabled })}
        onTogglePublish={() => {
          if (!c.activeDeviceId) return;
          const nextOpen = !c.ui.publishOpen;
          const patch: Partial<MqttDeviceUiState> = { publishOpen: nextOpen };
          if (nextOpen && !c.ui.publishTopic.trim()) {
            const firstSub = c.downSubs[0] || c.activeSubs[0];
            if (firstSub) patch.publishTopic = prefixFromSubscriptionFilter(firstSub.topicFilter);
          }
          c.patchDeviceUi(c.activeDeviceId, patch);
        }}
        onOpenPeriodicTasks={() => {
          if (!c.activeDeviceId) return;
          if (c.ui.publishOpen && c.publishTab === "loops") {
            c.patchDeviceUi(c.activeDeviceId, { publishOpen: false });
          } else {
            c.setPublishTab("loops");
            c.patchDeviceUi(c.activeDeviceId, { publishOpen: true });
          }
        }}
        onStopAllPeriodic={() => void c.handleStopAllPeriodic()}
        onCopy={c.handleCopy}
      />

      {terminalErrKey && dismissedErrKey !== terminalErrKey && (
        <div className="mq-err-bar">
          <span className="mq-err-text">{c.activeSummary?.error}</span>
          <div className="mq-err-ops">
            <button
              type="button"
              className="btn xs soft"
              disabled={c.connecting}
              onClick={() => void c.handleToggleConnect()}
            >
              <RefreshCw className="ic xs" /> 重试
            </button>
            <button
              type="button"
              className="btn xs ghost"
              onClick={() => c.setBrokerModalOpen(true)}
            >
              检查配置
            </button>
            <button
              type="button"
              className="mini"
              title="关闭提示"
              onClick={() => setDismissedErrKey(terminalErrKey)}
            >
              <X className="ic xs" />
            </button>
          </div>
        </div>
      )}

      <div className="mq-body">
        {c.globalUi.railOpen && (
          <>
            <MqttDirectionRail
              width={c.globalUi.sidebarWidth}
              deviceId={c.activeDeviceId}
              canCloneFromOtherDevice={canCloneFromOtherDevice}
              subscriptions={c.activeSubs}
              summary={c.activeSummary}
              downSelection={c.ui.downSelection}
              upSelection={c.ui.upSelection}
              collapsedGroupIds={c.ui.collapsedGroupIds}
              mutedByGroup={c.ui.mutedByGroup}
              pinnedKeys={c.ui.pinnedKeys}
              sortByActivity={c.globalUi.sortByActivity}
              onToggleSort={() => c.patchGlobalUi({ sortByActivity: !c.globalUi.sortByActivity })}
              onOpenCloneModal={() => c.setCloneModalOpen(true)}
              onAddSubscription={(dir) =>
                c.setSubModal({ open: true, editing: null, defaultDirection: dir, prefillTopic: null })
              }
              onEditSubscription={(sub) =>
                c.setSubModal({
                  open: true,
                  editing: sub,
                  defaultDirection: sub.direction,
                  prefillTopic: null,
                })
              }
              onToggleSubEnabled={(sub) => void c.handleToggleSubEnabled(sub)}
              onFlipDirection={(sub) => void c.handleFlipDirection(sub)}
              onDeleteSub={(sub) => void c.handleDeleteSub(sub)}
              onToggleCollapseGroup={c.handleToggleCollapseGroup}
              onSelectDirectionTarget={c.handleSelectDirectionTarget}
              onToggleMuteSubtopic={c.handleToggleMuteSubtopic}
              onTogglePinSubtopic={c.handleTogglePinSubtopic}
              onClearSubtopic={(gid, st) => void c.handleClearSubtopic(gid, st)}
            />
            <div
              className="v-resize"
              title="拖动调节左侧宽度，双击重置"
              onMouseDown={startRailResize}
              onDoubleClick={() => c.patchGlobalUi({ sidebarWidth: 218 })}
            />
          </>
        )}

        <main
          ref={stageRef}
          className="mq-stage"
          onClick={() => {
            if (window.getSelection()?.toString()) return;
            if (c.ui.publishOpen && c.activeDeviceId) {
              c.patchDeviceUi(c.activeDeviceId, { publishOpen: false });
            }
          }}
        >
          {c.showMerged ? (
            <MqttLogPane
              paneKind="merged"
              viewKey={c.mergedViewKey}
              title="合流视图"
              topicHint={c.activeSubs.length > 0 ? `共 ${c.activeSubs.length} 个订阅` : ""}
              messages={c.mergedStream.messages}
              totalCount={c.mergedStream.totalCount}
              bufferedCount={c.mergedStream.bufferedCount}
              mutedCount={c.countMuted(c.allGroupIds)}
              pinnedItems={c.buildPinnedItems(c.allGroupIds)}
              lineHeight={c.typography.lineHeight}
              entryChromeHeight={c.typography.entryChromeHeight}
              prettyJson={c.globalUi.prettyJson}
              jsonFoldMode={c.globalUi.jsonFoldMode}
              onChangeJsonFoldMode={(mode) => c.patchGlobalUi({ jsonFoldMode: mode })}
              diffEnabled={c.globalUi.diffEnabled}
              paused={c.ui.paused}
              autoFollow={c.paneFollow.merged}
              unseenCount={c.mergedStream.pausedPendingCount}
              connected={c.activeSummary?.state === "connected"}
              hasBroker={hasBroker}
              hasSubscriptions={c.activeSubs.length > 0}
              canCloneFromOtherDevice={canCloneFromOtherDevice}
              searchQuery={c.ui.searchQuery}
              canSolo={false}
              isSolo={false}
              anchorSeq={null}
              correlatedSeqs={EMPTY_SEQ_SET}
              focusSearchToken={c.focusSearchToken}
              onPaneInteract={() => c.setFocusedPane("merged")}
              onAutoFollowChange={c.setMergedFollow}
              onSearchChange={(q) => c.patchDeviceUi(c.activeDeviceId, { searchQuery: q })}
              onClearMuted={() => c.handleClearMutedForGroups(c.allGroupIds)}
              onUnpinItem={c.handleTogglePinSubtopic}
              onSelectPinnedItem={(gid, st) => {
                const sub = c.activeSubs.find((s) => s.id === gid);
                if (sub) c.handleSelectDirectionTarget(sub.direction, { groupId: gid, subtopic: st });
              }}
              onClearMessages={() => void c.handleClearPane(c.allGroupIds, null, "merged")}
              onExportFile={(fmt, list) =>
                void c.handleExportToFile({
                  format: fmt,
                  groupIds: c.allGroupIds,
                  fallbackMessages: list,
                })
              }
              onOpenBrokerModal={() => c.setBrokerModalOpen(true)}
              onOpenCloneModal={() => c.setCloneModalOpen(true)}
              onCopy={c.handleCopy}
              onCopyMessage={c.handleCopyMessage}
              onInspectFull={c.setInspectingMsg}
              onResend={c.handleResendFromMsg}
            />
          ) : (
            <div className={`mq-split ${c.ui.layoutMode === "split" ? "is-dual" : "is-solo"}`}>
              {c.showDown && (
                <div
                  className="mq-split-slot"
                  style={
                    c.ui.layoutMode === "split"
                      ? { flex: `0 0 ${(c.globalUi.splitRatio * 100).toFixed(2)}%` }
                      : { flex: "1 1 auto" }
                  }
                >
                  <MqttLogPane
                    paneKind="down"
                    viewKey={c.downViewKey}
                    title={downHeader.title}
                    topicHint={downHeader.hint}
                    messages={c.downStream.messages}
                    totalCount={c.downStream.totalCount}
                    bufferedCount={c.downStream.bufferedCount}
                    mutedCount={c.downSubtopic ? 0 : c.countMuted(c.downGroupIds)}
                    pinnedItems={c.downSubtopic ? [] : c.buildPinnedItems(c.downGroupIds)}
                    lineHeight={c.typography.lineHeight}
                    entryChromeHeight={c.typography.entryChromeHeight}
                    prettyJson={c.globalUi.prettyJson}
                    jsonFoldMode={c.globalUi.jsonFoldMode}
                    onChangeJsonFoldMode={(mode) => c.patchGlobalUi({ jsonFoldMode: mode })}
                    diffEnabled={c.globalUi.diffEnabled}
                    paused={c.ui.paused}
                    autoFollow={c.paneFollow.down}
                    unseenCount={c.downStream.pausedPendingCount}
                    connected={c.activeSummary?.state === "connected"}
                    hasBroker={hasBroker}
                    hasSubscriptions={c.downSubs.length > 0}
                    canCloneFromOtherDevice={canCloneFromOtherDevice}
                    searchQuery={c.ui.downSearchQuery}
                    canSolo={true}
                    isSolo={c.ui.layoutMode === "down"}
                    anchorSeq={c.anchor?.pane === "down" ? c.anchor.msg.seq : null}
                    correlatedSeqs={c.correlatedDownSeqs}
                    focusSearchToken={downFocusSearchToken}
                    onPaneInteract={() => c.setFocusedPane("down")}
                    onAutoFollowChange={c.setDownFollow}
                    onSearchChange={(q) => c.patchDeviceUi(c.activeDeviceId, { downSearchQuery: q })}
                    onClearMuted={() => c.handleClearMutedForGroups(c.downGroupIds)}
                    onUnpinItem={c.handleTogglePinSubtopic}
                    onSelectPinnedItem={(gid, st) =>
                      c.handleSelectDirectionTarget("down", { groupId: gid, subtopic: st })
                    }
                    onToggleSolo={() =>
                      c.patchDeviceUi(c.activeDeviceId, {
                        layoutMode: c.ui.layoutMode === "down" ? "split" : "down",
                      })
                    }
                    onClearMessages={() =>
                      void c.handleClearPane(c.downGroupIds, c.downSubtopic, "down")
                    }
                    onExportFile={(fmt, list) =>
                      void c.handleExportToFile({
                        format: fmt,
                        groupIds: c.downGroupIds,
                        subtopic: c.downSubtopic,
                        fallbackMessages: list,
                      })
                    }
                    onOpenBrokerModal={() => c.setBrokerModalOpen(true)}
                    onOpenCloneModal={() => c.setCloneModalOpen(true)}
                    onQuickAddTopic={(dir, filter) => void c.handleQuickAddTopic(dir, filter)}
                    onSelectAnchor={handleSelectDownAnchor}
                    onCopy={c.handleCopy}
                    onCopyMessage={c.handleCopyMessage}
                    onInspectFull={c.setInspectingMsg}
                    onResend={c.handleResendFromMsg}
                  />
                </div>
              )}

              {c.ui.layoutMode === "split" && (
                <div
                  className="mq-split-div"
                  title="拖动调整左右宽度，双击均分"
                  onMouseDown={startSplitResize}
                  onDoubleClick={() => c.patchGlobalUi({ splitRatio: 0.48 })}
                />
              )}

              {c.showUp && (
                <div className="mq-split-slot" style={{ flex: "1 1 0" }}>
                  <MqttLogPane
                    paneKind="up"
                    viewKey={c.upViewKey}
                    title={upHeader.title}
                    topicHint={upHeader.hint}
                    messages={c.upStream.messages}
                    totalCount={c.upStream.totalCount}
                    bufferedCount={c.upStream.bufferedCount}
                    mutedCount={c.upSubtopic ? 0 : c.countMuted(c.upGroupIds)}
                    pinnedItems={c.upSubtopic ? [] : c.buildPinnedItems(c.upGroupIds)}
                    lineHeight={c.typography.lineHeight}
                    entryChromeHeight={c.typography.entryChromeHeight}
                    prettyJson={c.globalUi.prettyJson}
                    jsonFoldMode={c.globalUi.jsonFoldMode}
                    onChangeJsonFoldMode={(mode) => c.patchGlobalUi({ jsonFoldMode: mode })}
                    diffEnabled={c.globalUi.diffEnabled}
                    paused={c.ui.paused}
                    autoFollow={c.paneFollow.up}
                    unseenCount={c.upStream.pausedPendingCount}
                    connected={c.activeSummary?.state === "connected"}
                    hasBroker={hasBroker}
                    hasSubscriptions={c.upSubs.length > 0}
                    canCloneFromOtherDevice={canCloneFromOtherDevice}
                    searchQuery={c.ui.upSearchQuery}
                    canSolo={true}
                    isSolo={c.ui.layoutMode === "up"}
                    anchorSeq={c.anchor?.pane === "up" ? c.anchor.msg.seq : null}
                    correlatedSeqs={c.correlatedUpSeqs}
                    focusSearchToken={upFocusSearchToken}
                    onPaneInteract={() => c.setFocusedPane("up")}
                    onAutoFollowChange={c.setUpFollow}
                    onSearchChange={(q) => c.patchDeviceUi(c.activeDeviceId, { upSearchQuery: q })}
                    onClearMuted={() => c.handleClearMutedForGroups(c.upGroupIds)}
                    onUnpinItem={c.handleTogglePinSubtopic}
                    onSelectPinnedItem={(gid, st) =>
                      c.handleSelectDirectionTarget("up", { groupId: gid, subtopic: st })
                    }
                    onToggleSolo={() =>
                      c.patchDeviceUi(c.activeDeviceId, {
                        layoutMode: c.ui.layoutMode === "up" ? "split" : "up",
                      })
                    }
                    onClearMessages={() =>
                      void c.handleClearPane(c.upGroupIds, c.upSubtopic, "up")
                    }
                    onExportFile={(fmt, list) =>
                      void c.handleExportToFile({
                        format: fmt,
                        groupIds: c.upGroupIds,
                        subtopic: c.upSubtopic,
                        fallbackMessages: list,
                      })
                    }
                    onOpenBrokerModal={() => c.setBrokerModalOpen(true)}
                    onOpenCloneModal={() => c.setCloneModalOpen(true)}
                    onQuickAddTopic={(dir, filter) => void c.handleQuickAddTopic(dir, filter)}
                    onSelectAnchor={handleSelectUpAnchor}
                    onCopy={c.handleCopy}
                    onCopyMessage={c.handleCopyMessage}
                    onInspectFull={c.setInspectingMsg}
                    onResend={c.handleResendFromMsg}
                  />
                </div>
              )}
            </div>
          )}

          <MqttPeekPublish
            open={c.ui.publishOpen}
            modalOpen={
              c.brokerModalOpen ||
              c.cloneModalOpen ||
              c.historyModalOpen ||
              c.subModal.open ||
              Boolean(c.inspectingMsg)
            }
            activeTab={c.publishTab}
            connected={c.activeSummary?.state === "connected"}
            publishing={c.publishing}
            deviceId={c.activeDeviceId}
            topic={c.ui.publishTopic}
            payload={c.ui.publishPayload}
            qos={c.ui.publishQos}
            retain={c.ui.publishRetain}
            editorHeight={c.globalUi.publishHeight}
            subscriptions={c.activeSubs}
            history={c.ui.publishHistory}
            periodicTasks={c.activePeriodicTasks}
            busyPeriodicIds={c.busyPeriodicIds}
            onChangeTab={c.setPublishTab}
            onChangeTopic={(v) => c.patchDeviceUi(c.activeDeviceId, { publishTopic: v })}
            onChangePayload={(v) => c.patchDeviceUi(c.activeDeviceId, { publishPayload: v })}
            onChangeQos={(v) => c.patchDeviceUi(c.activeDeviceId, { publishQos: v })}
            onChangeRetain={(v) => c.patchDeviceUi(c.activeDeviceId, { publishRetain: v })}
            onChangeEditorHeight={(h) => c.patchGlobalUi({ publishHeight: h })}
            onPublish={() => void c.handlePublish()}
            onStartPeriodic={c.handleStartPeriodic}
            onTogglePeriodic={(id, running) => void c.handleTogglePeriodic(id, running)}
            onDeletePeriodic={(id) => void c.handleDeletePeriodic(id)}
            onStopAllPeriodic={() => void c.handleStopAllPeriodic()}
            onClose={() => c.patchDeviceUi(c.activeDeviceId, { publishOpen: false })}
            onToast={c.toast}
          />
        </main>
      </div>

      <BrokerModal
        open={c.brokerModalOpen}
        brokers={c.brokers}
        initialBrokerId={c.effectiveBrokerId}
        activeDeviceId={c.activeDeviceId}
        activeDeviceName={c.activeDevice?.name}
        onClose={() => c.setBrokerModalOpen(false)}
        onSaved={c.handleBrokerSaved}
        onSetDefault={(id) => void c.handleSetDefaultBroker(id)}
        onDeleted={c.handleBrokerDeleted}
        onToast={c.toast}
      />

      {c.activeDevice && (
        <SubscriptionModal
          open={c.subModal.open}
          deviceId={c.activeDevice.id}
          deviceName={c.activeDevice.name}
          editing={c.subModal.editing}
          defaultDirection={c.subModal.defaultDirection}
          prefillTopic={c.subModal.prefillTopic}
          existingCount={c.activeSubs.length}
          onClose={() =>
            c.setSubModal({ open: false, editing: null, defaultDirection: "up", prefillTopic: null })
          }
          onSaved={(res) => c.upsertSubInState(c.activeDevice!.id, res)}
          onToast={c.toast}
        />
      )}

      <CloneSubsModal
        open={c.cloneModalOpen}
        targetDevice={c.activeDevice}
        devices={c.devices}
        onClose={() => c.setCloneModalOpen(false)}
        onImported={(results) => {
          if (c.activeDeviceId) c.handleImportedSubs(c.activeDeviceId, results);
        }}
        onToast={c.toast}
      />

      <MqttHistoryModal
        open={c.historyModalOpen}
        device={c.activeDevice}
        subscriptions={c.activeSubs}
        summary={c.activeSummary}
        perSubtopicCap={c.globalUi.perSubtopicCap}
        maxBufferMb={c.globalUi.maxBufferMb}
        clearOnReconnect={c.globalUi.clearOnReconnect}
        onClose={() => c.setHistoryModalOpen(false)}
        onUpdatePolicy={(patch) => void c.handleUpdateBufferPolicy(patch)}
        onClearSelected={(targets) => void c.handleClearSelectedSubtopics(targets)}
        onClearAll={() => void c.handleClearAllDeviceMessages()}
        onExport={(opts) =>
          void c.handleExportToFile({
            format: opts.format,
            targets: opts.targets,
          })
        }
      />

      <MqttPayloadModal
        deviceId={c.activeDeviceId}
        msg={c.inspectingMsg}
        onClose={() => c.setInspectingMsg(null)}
        onCopy={c.handleCopy}
      />

      <ToastList items={c.toasts} onDismiss={c.dismissToast} />
    </div>
  );
}
