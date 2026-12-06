import { Check, Copy, Pencil, Share2 } from "lucide-react";
import { getDeviceHue, resolveJumpChain } from "../../core/deviceAccent";
import { describeRuntime } from "../../core/runtimeHelpers";
import type { DeviceRecord, DeviceRuntimeSnapshot } from "../../core/types";
import { getBoardShortLabel } from "../chrome/boardTopology";

interface FleetRobotCardProps {
  host: DeviceRecord;
  companions: DeviceRecord[];
  allDevices: readonly DeviceRecord[];
  runtimes: Record<string, DeviceRuntimeSnapshot>;
  groupName?: string;
  isOpenInDock: boolean;
  isActiveCapsule: boolean;
  activeDeviceId: string | null;
  selected: boolean;
  isDragging: boolean;
  onCardClick: (e: React.MouseEvent, hostId: string) => void;
  onSelectBoard: (boardId: string) => void;
  onEditDevice: (deviceId: string) => void;
  onCloneDevice: (deviceId: string) => void;
  onPointerDownDrag: (host: DeviceRecord, e: React.PointerEvent) => void;
}

function statusDotClass(dotClass: string): string {
  if (dotClass === "ok") return "live";
  if (dotClass === "idle") return "cool";
  return dotClass;
}

function formatCompactStatus(
  device: DeviceRecord,
  rt: DeviceRuntimeSnapshot | undefined,
): { text: string; tone: "ok" | "connecting" | "err" | "idle" } {
  if (device.kind === "local") return { text: "本机", tone: "ok" };
  const phase = rt?.phase;
  if (!phase) return { text: "待机", tone: "idle" };
  switch (phase.phase) {
    case "active":
      return {
        text: phase.latencyMs > 0 ? `${phase.latencyMs}ms` : "在线",
        tone: "ok",
      };
    case "warmIdle":
      return { text: "保温", tone: "ok" };
    case "connecting":
      return { text: "连接中", tone: "connecting" };
    case "reconnecting":
      return { text: `重连 #${phase.attempt}`, tone: "connecting" };
    case "offline":
      return { text: "离线", tone: "err" };
    case "cool":
    default:
      return { text: "待机", tone: "idle" };
  }
}

/**
 * Uniform-height physical robot unit card rendered inside FleetHub's grid.
 * Companion boards (`Unitree` / `Orin` / `ERC`) sit inline in the bottom footer slot
 * so every row stays strictly equal-height with zero stretched whitespace.
 */
export function FleetRobotCard({
  host,
  companions,
  allDevices,
  runtimes,
  groupName,
  isOpenInDock,
  isActiveCapsule,
  activeDeviceId,
  selected,
  isDragging,
  onCardClick,
  onSelectBoard,
  onEditDevice,
  onCloneDevice,
  onPointerDownDrag,
}: FleetRobotCardProps) {
  const hostRt = runtimes[host.id];
  const hostDisp = describeRuntime(host, hostRt);
  const hue = getDeviceHue(host.id);
  const hops = resolveJumpChain(host, allDevices);
  const immediateJump = hops.length > 0 ? hops[hops.length - 1] : null;
  const activeRoute = host.routes.find((r) => r.isActive);
  const effectiveHost =
    host.kind === "local"
      ? "localhost"
      : (activeRoute?.host || host.host || "").trim();
  const effectivePort = activeRoute?.port ?? host.port ?? 22;
  const hostDisplay =
    host.kind !== "local" && effectivePort !== 22
      ? `${effectiveHost}:${effectivePort}`
      : effectiveHost;

  const dotCls = statusDotClass(hostDisp.dotClass);
  const isLive = hostDisp.isLive;
  const compactStat = formatCompactStatus(host, hostRt);

  // Compact footer description (for single-board machines)
  const metaTags: string[] = [];
  if (host.kind === "local") {
    metaTags.push("本机");
  } else if (host.kind === "jump") {
    metaTags.push("跳板机");
  } else if (immediateJump) {
    metaTags.push("跳板接入");
  } else {
    metaTags.push("直连");
  }
  if (host.routes.length >= 2) {
    metaTags.push(`${host.routes.length} 方案`);
  }
  if (groupName && groupName !== "未分组") {
    metaTags.push(groupName);
  }

  return (
    <div
      className={`fh-card ${isLive ? "is-live" : ""} ${
        isActiveCapsule ? "is-active" : ""
      } ${selected ? "is-selected" : ""} ${isDragging ? "is-dragging" : ""}`}
      style={{ ["--dh" as string]: hue }}
      onPointerDown={(e) => onPointerDownDrag(host, e)}
      onClick={(e) => onCardClick(e, host.id)}
      title={`${host.name} (${hostDisplay})\n点击打开到顶栏 · 拖到左侧分组归类 · ⌘/Shift 多选`}
    >
      {/* Top Row: status + robot name + open pill + edit button */}
      <div className="fh-card-top">
        {selected ? (
          <span className="fh-chk" aria-hidden="true">
            <Check className="ic xs" strokeWidth={2.8} />
          </span>
        ) : (
          <span className={`st-dot ${dotCls}`} style={{ marginTop: 5 }} />
        )}

        <div className="fh-card-col">
          <div className="fh-card-name-row">
            <span className="fh-card-name">{host.name}</span>
            {isActiveCapsule ? (
              <span className="fh-pill is-cur">当前</span>
            ) : isOpenInDock ? (
              <span className="fh-pill is-open">已打开</span>
            ) : null}
          </div>
          <div className="fh-card-addr">
            <code>{hostDisplay || "未设地址"}</code>
            {immediateJump && (
              <span
                className="fh-via"
                title={`经由 ${hops.map((h) => h.name).join(" → ")}`}
              >
                <Share2 className="ic xs" />
                <span>
                  {hops.length > 1
                    ? `${hops[0].name} › ${immediateJump.name}`
                    : immediateJump.name}
                </span>
              </span>
            )}
          </div>
        </div>

        <div className="fh-card-acts">
          <button
            type="button"
            className="fh-card-edit"
            title="复制为新设备"
            onPointerDown={(e) => e.stopPropagation()}
            onClick={(e) => {
              e.stopPropagation();
              onCloneDevice(host.id);
            }}
          >
            <Copy className="ic xs" />
          </button>
          <button
            type="button"
            className="fh-card-edit"
            title="编辑设备配置"
            onPointerDown={(e) => e.stopPropagation()}
            onClick={(e) => {
              e.stopPropagation();
              onEditDevice(host.id);
            }}
          >
            <Pencil className="ic xs" />
          </button>
        </div>
      </div>

      {/* Fixed-height Footer: inline companion board pills (when present) OR quiet meta + crisp status */}
      <div className="fh-card-foot">
        {companions.length > 0 ? (
          <div className="fh-comp-strip">
            {companions.map((comp) => {
              const cRt = runtimes[comp.id];
              const cDisp = describeRuntime(comp, cRt);
              const cDot = statusDotClass(cDisp.dotClass);
              const cLabel = getBoardShortLabel(comp, host);
              const cIsCur = activeDeviceId === comp.id;
              return (
                <div
                  key={comp.id}
                  className={`fh-comp-pill ${cIsCur ? "is-cur" : ""}`}
                  title={`点击直进机内子板 ${cLabel} (${comp.host})`}
                  onPointerDown={(e) => e.stopPropagation()}
                  onClick={(e) => {
                    e.stopPropagation();
                    onSelectBoard(comp.id);
                  }}
                >
                  <span className={`st-dot ${cDot}`} />
                  <span className="fh-comp-lbl">{cLabel}</span>
                  {companions.length === 1 && comp.host && (
                    <code className="fh-comp-ip">{comp.host}</code>
                  )}
                  <button
                    type="button"
                    className="fh-comp-edit"
                    title={`编辑 ${cLabel} 子板配置`}
                    onClick={(e) => {
                      e.stopPropagation();
                      onEditDevice(comp.id);
                    }}
                  >
                    <Pencil className="ic xs" />
                  </button>
                </div>
              );
            })}
          </div>
        ) : (
          <span className="fh-card-meta">{metaTags.join(" · ")}</span>
        )}
        <span className={`fh-card-stat tone-${compactStat.tone}`}>
          {compactStat.text}
        </span>
      </div>
    </div>
  );
}
