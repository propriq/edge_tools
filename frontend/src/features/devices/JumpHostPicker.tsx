import { useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import {
  ArrowUpRight,
  Check,
  ChevronDown,
  Network,
  Search,
  Server,
  X,
} from "lucide-react";
import { Popover } from "../../core/Popover";
import type { DeviceRecord } from "../../core/types";
import { partitionExternalJumpCandidates } from "../chrome/boardTopology";

export interface JumpHostTriggerContext {
  triggerRef: RefObject<HTMLButtonElement>;
  open: boolean;
  toggle: () => void;
  selected: DeviceRecord | null;
}

interface JumpHostPickerProps {
  value: string;
  onChange: (nextJumpId: string) => void;
  devices: readonly DeviceRecord[];
  excludeDeviceId?: string;
  /** Compact 24px trigger style for inline popover bars (e.g. backup profile creator). */
  compact?: boolean;
  /** Popover z-index (use 95 when rendered inside another Popover such as RouteTopologyPopover). */
  zIndex?: number;
  align?: "left" | "right";
  width?: number;
  /** Optional footer action to jump into the currently selected bastion device. */
  onOpenSelectedJump?: (jumpId: string) => void;
  /** Optional custom trigger renderer (e.g. unbroken direct wire / solid hop pill in TopologyDiagram). */
  renderTrigger?: (ctx: JumpHostTriggerContext) => ReactNode;
}

/**
 * Single source-of-truth external jump-host selector shared across the entire workbench:
 * DeviceModal, DeviceRoutesSection, ConnectionControlCard (+ 备用方案), and TopologyDiagram (直连 ▾ / [hop ▾]).
 * Always portals to document.body via <Popover> with live search, prioritized jump hosts,
 * and collapsed ordinary devices so long inventories never overflow or shift parent layouts.
 */
export function JumpHostPicker({
  value,
  onChange,
  devices,
  excludeDeviceId,
  compact = false,
  zIndex = 75,
  align = "left",
  width = 276,
  onOpenSelectedJump,
  renderTrigger,
}: JumpHostPickerProps) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [showOthers, setShowOthers] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);

  const { jumpHosts, otherDevices, selected } = useMemo(() => {
    const { jumpHosts: jumps, otherDevices: others } =
      partitionExternalJumpCandidates(devices, excludeDeviceId);
    const sel = value ? devices.find((d) => d.id === value) ?? null : null;
    return { jumpHosts: jumps, otherDevices: others, selected: sel };
  }, [devices, excludeDeviceId, value]);

  const q = query.trim().toLowerCase();
  const match = (d: DeviceRecord) => {
    if (!q) return true;
    return `${d.name} ${d.host} ${d.notes}`.toLowerCase().includes(q);
  };

  const visibleJumps = jumpHosts.filter(match);
  const visibleOthers = otherDevices.filter(match);
  const selectedIsOther = Boolean(
    selected && otherDevices.some((d) => d.id === selected.id),
  );
  const shouldShowOthers =
    Boolean(q) || showOthers || selectedIsOther || jumpHosts.length === 0;

  const close = () => {
    setOpen(false);
    setQuery("");
    setShowOthers(false);
  };

  const pick = (id: string) => {
    onChange(id);
    close();
  };

  const toggle = () => {
    if (open) close();
    else setOpen(true);
  };

  return (
    <>
      {renderTrigger ? (
        renderTrigger({ triggerRef, open, toggle, selected })
      ) : (
        <button
          ref={triggerRef}
          type="button"
          className={`jump-trigger ${compact ? "is-compact" : ""} ${open ? "is-open" : ""}`}
          title={selected ? `经 ${selected.name} (${selected.host})` : "直连（无跳板机）"}
          onClick={toggle}
        >
          <span className="jump-trigger-text">
            {selected ? (
              <>
                <Network className="ic xs muted" />
                <span>{compact ? `经 ${selected.name}` : selected.name}</span>
                {!compact && (
                  <code className="jump-trigger-ip">{selected.host}</code>
                )}
              </>
            ) : (
              <span className="muted">{compact ? "直连" : "直连（无跳板机）"}</span>
            )}
          </span>
          <ChevronDown className="ic xs muted" />
        </button>
      )}

      <Popover
        open={open}
        anchorRef={triggerRef}
        onClose={close}
        width={width}
        align={align}
        zIndex={zIndex}
        maxHeight={320}
      >
        <div className="jump-search">
          <Search className="ic xs" />
          <input
            autoFocus
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="搜索跳板机或设备名 / IP…"
          />
          {query && (
            <button type="button" className="mini" onClick={() => setQuery("")}>
              <X className="ic xs" />
            </button>
          )}
        </div>

        <div className="jump-list">
          {!q && (
            <button
              type="button"
              className={`pop-item ${!value ? "is-on" : ""}`}
              onClick={() => pick("")}
            >
              <span>直连（无跳板机）</span>
              {!value && <Check className="ic xs" />}
            </button>
          )}

          {visibleJumps.length > 0 && (
            <>
              <div className="jump-sec-h">常用跳板机 ({visibleJumps.length})</div>
              {visibleJumps.map((d) => (
                <button
                  type="button"
                  key={d.id}
                  className={`pop-item ${value === d.id ? "is-on" : ""}`}
                  onClick={() => pick(d.id)}
                >
                  <Network className="ic xs muted" />
                  <span className="jump-item-name">{d.name}</span>
                  <code>{d.host}</code>
                  {value === d.id && <Check className="ic xs" />}
                </button>
              ))}
            </>
          )}

          {otherDevices.length > 0 && (
            <>
              {!shouldShowOthers ? (
                <button
                  type="button"
                  className="jump-more-btn"
                  onClick={() => setShowOthers(true)}
                >
                  <span>展开其他设备 ({otherDevices.length})</span>
                </button>
              ) : visibleOthers.length > 0 ? (
                <>
                  <div className="jump-sec-h">其他设备 ({visibleOthers.length})</div>
                  {visibleOthers.map((d) => (
                    <button
                      type="button"
                      key={d.id}
                      className={`pop-item ${value === d.id ? "is-on" : ""}`}
                      onClick={() => pick(d.id)}
                    >
                      <Server className="ic xs muted" />
                      <span className="jump-item-name">{d.name}</span>
                      <code>{d.host}</code>
                      {value === d.id && <Check className="ic xs" />}
                    </button>
                  ))}
                </>
              ) : null}
            </>
          )}

          {visibleJumps.length === 0 && visibleOthers.length === 0 && q && (
            <div className="pop-empty">未找到匹配「{query}」的设备</div>
          )}
        </div>

        {selected && onOpenSelectedJump && (
          <button
            type="button"
            className="jump-open-btn"
            onClick={() => {
              close();
              onOpenSelectedJump(selected.id);
            }}
          >
            <span>进入跳板机 {selected.name}</span>
            <ArrowUpRight className="ic xs" />
          </button>
        )}
      </Popover>
    </>
  );
}
