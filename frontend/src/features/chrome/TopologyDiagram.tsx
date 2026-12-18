import { useEffect, useMemo, useRef, useState } from "react";
import {
  Check,
  ChevronDown,
  Columns2,
  Info,
  Laptop,
  Pencil,
  Plus,
  Share2,
  X,
} from "lucide-react";
import {
  parseQuickHostInput,
  resolveJumpChain,
} from "../../core/deviceAccent";
import { describeRuntime } from "../../core/runtimeHelpers";
import type {
  BoardPresetRecord,
  DeviceRecord,
  DeviceRuntimeSnapshot,
} from "../../core/types";
import { JumpHostPicker } from "../devices/JumpHostPicker";
import { BoardQuickAddForm, type FullBoardModalDraft } from "./BoardQuickAddForm";
import {
  getBoardShortLabel,
  rankBoardPresetsForHost,
  type RobotBoardGroup,
} from "./boardTopology";

interface TopologyDiagramProps {
  activeDevice: DeviceRecord;
  boardGroup: RobotBoardGroup;
  allDevices: readonly DeviceRecord[];
  boardPresets: readonly BoardPresetRecord[];
  runtimes: Record<string, DeviceRuntimeSnapshot>;
  isFlowing: boolean;
  isConnecting: boolean;
  onChangeHostJump: (nextJumpId: string | null) => Promise<void>;
  onSaveBoardIp: (board: DeviceRecord, rawInput: string) => Promise<void>;
  onSelectDevice: (deviceId: string, closeAfter: boolean) => void;
  onEditDevice: (deviceId: string, opts?: { openAdvanced?: boolean }) => void;
  onOpenSideBySideTerminal: (targetBoard: DeviceRecord) => void;
  onBoardCreated: () => void;
  onOpenFullAddBoard: (draft: FullBoardModalDraft) => void;
  onManageBoardPresets: () => void;
}

function statusDotClass(dotClass: string): string {
  if (dotClass === "ok") return "live";
  if (dotClass === "idle") return "cool";
  return dotClass;
}

function formatHostText(device: DeviceRecord): {
  host: string;
  port: number;
  user: string;
  display: string;
} {
  const activeRoute = device.routes.find((r) => r.isActive);
  const host = (activeRoute?.host || device.host || "").trim();
  const port = activeRoute?.port ?? device.port ?? 22;
  const user = (activeRoute?.username || device.username || "root").trim();
  const display = port && port !== 22 ? `${host}:${port}` : host;
  return { host, port, user, display };
}

/**
 * Unified single-diagram physical topology view:
 *   [Local] ── unbroken wire / [ext hop ▾] ── [ Robot Physical Enclosure: Host + Internal Bus + Companion Boards ]
 *
 * Delegates external jump selection to the single shared <JumpHostPicker /> component.
 */
export function TopologyDiagram({
  activeDevice,
  boardGroup,
  allDevices,
  boardPresets,
  runtimes,
  isFlowing,
  isConnecting,
  onChangeHostJump,
  onSaveBoardIp,
  onSelectDevice,
  onEditDevice,
  onOpenSideBySideTerminal,
  onBoardCreated,
  onOpenFullAddBoard,
  onManageBoardPresets,
}: TopologyDiagramProps) {
  const { host, companions } = boardGroup;
  const isCompanionActive = activeDevice.id !== host.id;

  const [editingIpBoardId, setEditingIpBoardId] = useState<string | null>(null);
  const [ipDraft, setIpDraft] = useState("");
  const [addingBoard, setAddingBoard] = useState(false);

  const ipInputRef = useRef<HTMLInputElement>(null);

  const externalHops = useMemo(
    () => resolveJumpChain(host, allDevices),
    [host, allDevices],
  );
  const immediateExtHop =
    externalHops.length > 0 ? externalHops[externalHops.length - 1] : null;
  const quickPresets = useMemo(
    () => rankBoardPresetsForHost(host, companions, boardPresets),
    [host, companions, boardPresets],
  );

  useEffect(() => {
    setEditingIpBoardId(null);
    setAddingBoard(false);
  }, [host.id, host.kind]);

  useEffect(() => {
    if (!editingIpBoardId) return undefined;
    const raf = requestAnimationFrame(() => {
      ipInputRef.current?.focus();
      ipInputRef.current?.select();
    });
    return () => cancelAnimationFrame(raf);
  }, [editingIpBoardId]);

  const startInlineIpEdit = (board: DeviceRecord) => {
    const info = formatHostText(board);
    setAddingBoard(false);
    setIpDraft(info.display);
    setEditingIpBoardId(board.id);
  };

  const commitInlineIpEdit = async (board: DeviceRecord) => {
    const trimmed = ipDraft.trim();
    setEditingIpBoardId(null);
    if (!trimmed || !parseQuickHostInput(trimmed)) return;
    await onSaveBoardIp(board, trimmed);
  };

  const renderBoardCard = (board: DeviceRecord, isHostCard: boolean) => {
    const isAct = board.id === activeDevice.id;
    const isRelay = isHostCard && isCompanionActive;
    const isEditing = editingIpBoardId === board.id;
    const rt = runtimes[board.id];
    const disp = describeRuntime(board, rt);
    const info = formatHostText(board);
    const shortLabel = getBoardShortLabel(board, host);
    const title = isHostCard ? board.name : shortLabel;
    const badge = isRelay
      ? "经此转发"
      : isHostCard
        ? board.kind === "jump"
          ? "跳板机"
          : shortLabel
        : rt?.phase.phase === "active" && rt.phase.latencyMs > 0
          ? `${rt.phase.latencyMs}ms`
          : "内网子板";
    // Truthful status dot: never force a connecting/reconnecting/offline board to green!
    const dotCls = statusDotClass(disp.dotClass);
    const activeToneCls = isAct
      ? disp.dotClass === "ok"
        ? "is-live"
        : disp.dotClass === "connecting" || disp.dotClass === "warn"
          ? "is-ing"
          : disp.dotClass === "err"
            ? "is-err"
            : ""
      : "";

    return (
      <div
        key={board.id}
        className={`tp-bnode ${isAct ? `is-act ${activeToneCls}` : isRelay ? "is-relay" : ""} ${
          isEditing ? "is-editing" : ""
        }`}
        onClick={() => {
          if (isEditing) return;
          if (!isAct) onSelectDevice(board.id, false);
        }}
        title={
          isAct
            ? `${board.name} · 当前板卡`
            : `点击切换到 ${title}（${info.display}）`
        }
      >
        <span className={`st-dot ${dotCls}`} />

        <div className="tp-bnode-col">
          <div className="tp-bnode-top">
            <span className="tp-bnode-name">{title}</span>
            <span className="tp-bnode-badge">{badge}</span>
          </div>

          {isEditing ? (
            <form
              className="tp-ip-inline"
              onClick={(e) => e.stopPropagation()}
              onSubmit={(e) => {
                e.preventDefault();
                void commitInlineIpEdit(board);
              }}
            >
              <input
                ref={ipInputRef}
                className="tp-ip-in"
                value={ipDraft}
                placeholder="IP 或 host:port"
                onChange={(e) => setIpDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Escape") {
                    e.stopPropagation();
                    setEditingIpBoardId(null);
                  }
                }}
              />
              <button
                type="submit"
                className="tp-ip-act is-ok"
                title="保存并重连 (Enter)"
              >
                <Check className="ic xs" />
              </button>
              <button
                type="button"
                className="tp-ip-act"
                title="取消 (Esc)"
                onClick={() => setEditingIpBoardId(null)}
              >
                <X className="ic xs" />
              </button>
            </form>
          ) : (
            <div className="tp-bnode-sub">
              <button
                type="button"
                className="tp-ip-btn"
                title="点击原地快速修改 IP（支持 host:port）"
                onClick={(e) => {
                  e.stopPropagation();
                  startInlineIpEdit(board);
                }}
              >
                {info.display || "未配置 IP"}
              </button>
              <span className="tp-bnode-user">· {info.user}</span>
            </div>
          )}
        </div>

        {!isEditing && (
          <div className="tp-bnode-ops" onClick={(e) => e.stopPropagation()}>
            {!isAct && companions.length > 0 && (
              <button
                type="button"
                className="tp-bnode-ic"
                title={`与 ${title} 并排打开终端`}
                onClick={() => onOpenSideBySideTerminal(board)}
              >
                <Columns2 className="ic xs" />
              </button>
            )}
            <button
              type="button"
              className="tp-bnode-ic"
              title={`编辑 ${title} 完整配置（端口、凭据、日志目录等）`}
              onClick={() => onEditDevice(board.id)}
            >
              <Pencil className="ic xs" />
            </button>
          </div>
        )}
      </div>
    );
  };

  const firstUnusedPreset = quickPresets.find((p) => !p.alreadyUsed);
  const addButtonLabel =
    companions.length > 0
      ? "添加更多机内板卡"
      : firstUnusedPreset?.role
        ? `挂接内网 ${firstUnusedPreset.role}`
        : "挂接机内板卡";

  return (
    <div className="tp-diag">
      {/* Left: Localhost -> Unbroken Entry Wire or Solid External Jump Node (shared JumpHostPicker) */}
      <div className="tp-entry">
        <div className="tp-entry-row">
          <div className="tp-local-box" title="本机 (localhost)">
            <Laptop className="ic xs" />
          </div>

          <JumpHostPicker
            value={immediateExtHop?.id || ""}
            onChange={(nextId) => {
              const normalized = nextId || null;
              if ((immediateExtHop?.id ?? null) !== normalized) {
                void onChangeHostJump(normalized);
              }
            }}
            devices={allDevices}
            excludeDeviceId={host.id}
            zIndex={95}
            width={260}
            onOpenSelectedJump={(jumpId) => onSelectDevice(jumpId, true)}
            renderTrigger={({ triggerRef, open, toggle }) =>
              immediateExtHop ? (
                <>
                  <div
                    className={`tp-wseg ${isFlowing ? "is-flow" : ""} ${
                      isConnecting ? "is-ing" : ""
                    }`}
                  />
                  <button
                    ref={triggerRef}
                    type="button"
                    className={`tp-hop-pill ${externalHops.length > 1 ? "is-multi" : ""} ${
                      open ? "is-open" : ""
                    }`}
                    title={`外部多跳链路：${externalHops
                      .map((h) => `${h.name} (${h.host})`)
                      .join(" → ")}\n点击切换当前设备的上一级跳板或改为直连`}
                    onClick={toggle}
                  >
                    <span className="tp-hop-stack">
                      {externalHops.length > 1 && (
                        <span className="tp-hop-up">
                          经 {externalHops[0].name}
                          {externalHops.length > 2 ? ` 等${externalHops.length - 1}跳` : ""} ›
                        </span>
                      )}
                      <span className="tp-hop-main">
                        <Share2 className="ic xs" />
                        <span className="tp-hop-name">{immediateExtHop.name}</span>
                        <ChevronDown className="ic xs tp-hop-chev" />
                      </span>
                    </span>
                  </button>
                  <div
                    className={`tp-wseg ${isFlowing ? "is-flow" : ""} ${
                      isConnecting ? "is-ing" : ""
                    }`}
                  />
                </>
              ) : (
                <div className="tp-wdirect">
                  <div
                    className={`tp-wsolid ${isFlowing ? "is-flow" : ""} ${
                      isConnecting ? "is-ing" : ""
                    }`}
                  />
                  <button
                    ref={triggerRef}
                    type="button"
                    className={`tp-wsub ${open ? "is-open" : ""}`}
                    title="点击为整机配置外部跳板机"
                    onClick={toggle}
                  >
                    <span>直连</span>
                    <ChevronDown className="ic xs" />
                  </button>
                </div>
              )
            }
          />
        </div>
      </div>

      {/* Right: Physical Robot Enclosure (Host + Internal Bus + Companion Boards) */}
      <div className="tp-hull">
        <div className="tp-hull-tag">
          <span>
            {companions.length > 0
              ? `机器人机身 · ${companions.length + 1} 块板卡`
              : host.kind === "jump"
                ? "跳板网关"
                : "目标设备"}
          </span>
          <span className="tp-hull-hint">点 IP 改地址 · ✎ 完整编辑</span>
        </div>

        {renderBoardCard(host, true)}

        {companions.map((comp) => {
          const isCompLive = comp.id === activeDevice.id;
          return (
            <div key={comp.id} className="tp-comp-wrap">
              <div className="tp-bus-row">
                <div className={`tp-bus-line ${isCompLive ? "is-live" : ""}`} />
                <span className={`tp-bus-lbl ${isCompLive ? "is-live" : ""}`}>
                  {isCompLive ? "内网直通中" : "机内网线"}
                </span>
              </div>
              {renderBoardCard(comp, false)}
            </div>
          );
        })}

        {addingBoard ? (
          <BoardQuickAddForm
            hostDevice={host}
            companions={companions}
            onCancel={() => setAddingBoard(false)}
            onCreated={() => {
              setAddingBoard(false);
              onBoardCreated();
            }}
            onOpenFullModal={(draft) => {
              setAddingBoard(false);
              onOpenFullAddBoard(draft);
            }}
            onManagePresets={onManageBoardPresets}
          />
        ) : host.kind === "jump" ? (
          <div className="tp-jump-hint">
            <Info className="ic xs" />
            <span>
              {companions.length > 0
                ? "当前为跳板机类型，无法继续添加机内板卡"
                : "跳板机类型不支持挂接机内板卡"}
            </span>
            <button
              type="button"
              className="tp-jump-hint-act"
              onClick={() => onEditDevice(host.id, { openAdvanced: true })}
              title="打开编辑弹窗并展开高级选项，将设备类型改为「远端设备 (SSH)」后即可挂接机内板卡"
            >
              改为远端设备
            </button>
          </div>
        ) : (
          <button
            type="button"
            className="tp-bnode-add"
            onClick={() => {
              setEditingIpBoardId(null);
              setAddingBoard(true);
            }}
          >
            <Plus className="ic xs" />
            <span>{addButtonLabel}</span>
          </button>
        )}
      </div>
    </div>
  );
}
