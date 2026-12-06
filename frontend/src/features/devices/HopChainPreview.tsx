import { Cpu, Laptop, Lock, Share2, X } from "lucide-react";
import { resolveChainFromJumpId } from "../../core/deviceAccent";
import type { DeviceRecord } from "../../core/types";

interface HopChainPreviewProps {
  devices: readonly DeviceRecord[];
  jumpDeviceId: string;
  targetName: string;
  targetHost: string;
  excludeDeviceId?: string;
  /** When set, renders a locked internal-bus companion chain with no clear button. */
  companionHostName?: string;
  onClearJump?: () => void;
}

/**
 * Live multi-hop topology preview inside DeviceModal.
 * Clearly distinguishes editable external jump chains from locked internal companion-board chains.
 */
export function HopChainPreview({
  devices,
  jumpDeviceId,
  targetName,
  targetHost,
  excludeDeviceId,
  companionHostName,
  onClearJump,
}: HopChainPreviewProps) {
  const hops = resolveChainFromJumpId(jumpDeviceId || null, devices, excludeDeviceId);
  const displayName = targetName.trim() || (companionHostName ? "内网子板" : "新设备");
  const displayHost =
    targetHost.trim() && targetHost.trim() !== "192.168." ? targetHost.trim() : "待填 IP";
  const isCompanion = Boolean(companionHostName);

  return (
    <div className={`dm-chain ${isCompanion ? "is-companion" : ""}`} aria-label="连接拓扑预览">
      <div className="dm-chain-track">
        <div className="dm-chain-origin" title="本机">
          <Laptop className="ic xs" />
          <span>本机</span>
        </div>

        {hops.map((hop, idx) => {
          const isImmediate = idx === hops.length - 1;
          return (
            <div key={hop.id} className="dm-chain-seg">
              <span className="dm-chain-wire" aria-hidden="true" />
              <div
                className={`dm-chain-hop ${isImmediate ? "is-parent" : ""}`}
                title={`${hop.name} (${hop.host})`}
              >
                {isCompanion && isImmediate ? (
                  <Lock className="ic xs" />
                ) : (
                  <Share2 className="ic xs" />
                )}
                <span className="dm-chain-hop-txt">{hop.name}</span>
                {!isCompanion && isImmediate && onClearJump && (
                  <button
                    type="button"
                    className="dm-chain-clr"
                    title="移除跳板（改为直连）"
                    aria-label="移除跳板"
                    onClick={onClearJump}
                  >
                    <X className="ic xs" />
                  </button>
                )}
              </div>
            </div>
          );
        })}

        <div className="dm-chain-seg is-dst">
          <span className="dm-chain-wire" aria-hidden="true" />
          <div className="dm-chain-dst" title={`${displayName} (${displayHost})`}>
            <Cpu className="ic xs" />
            <span className="dm-chain-dst-name">{displayName}</span>
            <code className="dm-chain-dst-ip">{displayHost}</code>
          </div>
        </div>
      </div>

      <span className="dm-chain-badge">
        {isCompanion
          ? "机内直通"
          : hops.length === 0
            ? "直连"
            : `${hops.length} 级跳板`}
      </span>
    </div>
  );
}
