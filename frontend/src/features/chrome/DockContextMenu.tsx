import { createPortal } from "react-dom";
import { X } from "lucide-react";
import type { DeviceRecord } from "../../core/types";
import type { RuntimeDisplay } from "../../core/runtimeHelpers";

export interface DockContextMenuState {
  deviceId: string;
  x: number;
  y: number;
}

interface DockContextMenuProps {
  menu: DockContextMenuState;
  device: DeviceRecord;
  display: RuntimeDisplay;
  totalVisibleCount: number;
  otherClosableCount: number;
  onClose: () => void;
  onDismissTab: () => void;
  onDismissOthers: () => void;
}

/**
 * Strictly pruned tab-only right-click menu for the unified top-bar device dock
 * (connection & board controls live exclusively in RouteTopologyPopover).
 */
export function DockContextMenu({
  menu,
  device,
  display,
  totalVisibleCount,
  otherClosableCount,
  onClose,
  onDismissTab,
  onDismissOthers,
}: DockContextMenuProps) {
  return createPortal(
    <div
      data-dock-ctx="true"
      className="ctx dock-ctx"
      style={{ left: menu.x, top: menu.y }}
      role="menu"
    >
      <div className="ctx-head">
        {device.name} · {display.shortText}
      </div>
      {totalVisibleCount > 1 ? (
        <>
          <button
            type="button"
            className="ctx-item"
            onClick={() => {
              onClose();
              onDismissTab();
            }}
          >
            <X className="ic xs" />
            <span>关闭此标签</span>
          </button>
          {otherClosableCount > 0 && (
            <button
              type="button"
              className="ctx-item"
              onClick={() => {
                onClose();
                onDismissOthers();
              }}
            >
              <X className="ic xs" />
              <span>关闭其他标签</span>
            </button>
          )}
        </>
      ) : (
        <div className="ctx-item is-disabled" style={{ opacity: 0.55, cursor: "default" }}>
          <span>至少保留 1 个打开的设备标签</span>
        </div>
      )}
    </div>,
    document.body,
  );
}
