import type { RefObject } from "react";
import { Popover } from "../../core/Popover";
import type { DeviceRecord } from "../../core/types";
import { ConnectionControlCard } from "./ConnectionControlCard";

interface RouteTopologyPopoverProps {
  open: boolean;
  anchorRef: RefObject<HTMLElement>;
  onClose: () => void;
  device: DeviceRecord;
}

export function RouteTopologyPopover({
  open,
  anchorRef,
  onClose,
  device,
}: RouteTopologyPopoverProps) {
  return (
    <Popover
      open={open}
      anchorRef={anchorRef}
      onClose={onClose}
      width={516}
      align="left"
    >
      <ConnectionControlCard device={device} onClose={onClose} />
    </Popover>
  );
}
