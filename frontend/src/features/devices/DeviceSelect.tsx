import { useMemo, useRef, useState } from "react";
import { Check, ChevronDown, Laptop, Search, Server, X } from "lucide-react";
import { Popover } from "../../core/Popover";
import type { DeviceRecord } from "../../core/types";

interface DeviceSelectProps {
  value: string;
  onChange: (nextValue: string) => void;
  devices: readonly DeviceRecord[];
  /** When true, prepends a `"local"` (`本机文件系统`) option at the top of the menu. */
  includeLocal?: boolean;
  localLabel?: string;
  placeholder?: string;
  compact?: boolean;
  disabled?: boolean;
  zIndex?: number;
  width?: number;
  align?: "left" | "right";
}

/**
 * Searchable, portaled device selector used wherever the user picks from a full
 * device inventory (e.g. FileStudio endpoints, RemoteEditor diff peers), replacing
 * unwieldy screen-tall native <select> menus.
 */
export function DeviceSelect({
  value,
  onChange,
  devices,
  includeLocal = false,
  localLabel = "本机文件系统",
  placeholder = "选择设备…",
  compact = false,
  disabled = false,
  zIndex = 95,
  width = 276,
  align = "left",
}: DeviceSelectProps) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const triggerRef = useRef<HTMLButtonElement>(null);

  const selected = useMemo(
    () => (value && value !== "local" ? devices.find((d) => d.id === value) ?? null : null),
    [devices, value],
  );

  const q = query.trim().toLowerCase();
  const filtered = useMemo(() => {
    if (!q) return devices;
    return devices.filter((d) =>
      `${d.name} ${d.host} ${d.notes}`.toLowerCase().includes(q),
    );
  }, [devices, q]);

  const showLocal =
    includeLocal && (!q || localLabel.toLowerCase().includes(q) || "local".includes(q));

  const close = () => {
    setOpen(false);
    setQuery("");
  };

  const pick = (next: string) => {
    onChange(next);
    close();
  };

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        disabled={disabled}
        className={`jump-trigger dev-sel-trigger ${compact ? "is-compact" : ""} ${open ? "is-open" : ""}`}
        title={
          value === "local"
            ? localLabel
            : selected
              ? `${selected.name} (${selected.host || "本机"})`
              : placeholder
        }
        onClick={() => {
          if (disabled) return;
          if (open) close();
          else setOpen(true);
        }}
      >
        <span className="jump-trigger-text">
          {value === "local" && includeLocal ? (
            <>
              <Laptop className="ic xs muted" />
              <span>{localLabel}</span>
            </>
          ) : selected ? (
            <>
              <Server className="ic xs muted" />
              <span>{selected.name}</span>
              {!compact && selected.host && (
                <code className="jump-trigger-ip">{selected.host}</code>
              )}
            </>
          ) : (
            <span className="muted">{placeholder}</span>
          )}
        </span>
        <ChevronDown className="ic xs muted" />
      </button>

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
            placeholder="搜索设备名或 IP…"
          />
          {query && (
            <button type="button" className="mini" onClick={() => setQuery("")}>
              <X className="ic xs" />
            </button>
          )}
        </div>

        <div className="jump-list">
          {showLocal && (
            <button
              type="button"
              className={`pop-item ${value === "local" ? "is-on" : ""}`}
              onClick={() => pick("local")}
            >
              <Laptop className="ic xs muted" />
              <span className="jump-item-name">{localLabel}</span>
              {value === "local" && <Check className="ic xs" />}
            </button>
          )}

          {filtered.map((d) => (
            <button
              type="button"
              key={d.id}
              className={`pop-item ${value === d.id ? "is-on" : ""}`}
              onClick={() => pick(d.id)}
            >
              <Server className="ic xs muted" />
              <span className="jump-item-name">{d.name}</span>
              <code>{d.host || "本机"}</code>
              {value === d.id && <Check className="ic xs" />}
            </button>
          ))}

          {!showLocal && filtered.length === 0 && (
            <div className="pop-empty">未找到匹配「{query}」的设备</div>
          )}
        </div>
      </Popover>
    </>
  );
}
