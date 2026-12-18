import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";
import { usePresence } from "./usePresence";

// Stack of currently open popover tokens so Escape only dismisses the top-most popover.
const openPopoverStack: symbol[] = [];

interface PopoverPos {
  left: number;
  top?: number;
  bottom?: number;
  dir: "top" | "bottom";
}

function computePopoverPos(
  el: HTMLElement | null,
  width: number,
  align: "left" | "right",
  placement: "bottom" | "top",
): PopoverPos | null {
  if (!el) return null;
  const rect = el.getBoundingClientRect();
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const pad = 10;
  const effWidth = Math.min(width, Math.max(200, vw - pad * 2));

  let left = align === "right" ? rect.right - effWidth : rect.left;
  left = Math.max(pad, Math.min(left, vw - effWidth - pad));

  const spaceBelow = vh - rect.bottom - pad;
  const spaceAbove = rect.top - pad;
  const preferTop =
    (placement === "top" && !(spaceAbove < 180 && spaceBelow > spaceAbove)) ||
    (placement === "bottom" && spaceBelow < 180 && spaceAbove > spaceBelow);

  if (preferTop) {
    return { left, bottom: vh - rect.top + 6, dir: "top" };
  }
  return { left, top: rect.bottom + 6, dir: "bottom" };
}

interface PopoverProps {
  open: boolean;
  anchorRef: RefObject<HTMLElement>;
  onClose: () => void;
  width?: number;
  align?: "left" | "right";
  placement?: "bottom" | "top";
  zIndex?: number;
  maxHeight?: number | string;
  children: ReactNode;
}

export function Popover({
  open,
  anchorRef,
  onClose,
  width = 240,
  align = "left",
  placement = "bottom",
  zIndex = 75,
  maxHeight,
  children,
}: PopoverProps) {
  const popRef = useRef<HTMLDivElement>(null);
  const tokenRef = useRef<symbol>(Symbol("popover"));
  const lastPosRef = useRef<PopoverPos | null>(null);
  const { mounted, exiting, className } = usePresence(open, 145);
  const [, setTick] = useState(0);

  // Compute synchronously when opening so first render already has final geometry
  // without a wasted null render + synchronous useLayoutEffect double-reflow pass.
  if (open && anchorRef.current) {
    const measured = computePopoverPos(anchorRef.current, width, align, placement);
    if (measured) {
      lastPosRef.current = measured;
    }
  }

  useLayoutEffect(() => {
    if (!open || !anchorRef.current) return;
    const onViewportChange = () => {
      const next = computePopoverPos(anchorRef.current, width, align, placement);
      const prev = lastPosRef.current;
      if (
        next &&
        (!prev ||
          prev.left !== next.left ||
          prev.top !== next.top ||
          prev.bottom !== next.bottom ||
          prev.dir !== next.dir)
      ) {
        lastPosRef.current = next;
        setTick((n) => n + 1);
      }
    };
    const onScroll = (e: Event) => {
      const target = e.target;
      const anchor = anchorRef.current;
      if (!anchor) return;
      // Only reposition when an ancestor of the anchor (or document/window) scrolls,
      // ignoring unrelated background scroll containers such as live-tailing logs.
      if (target instanceof Node && target !== document && !target.contains(anchor)) return;
      onViewportChange();
    };
    window.addEventListener("resize", onViewportChange);
    window.addEventListener("scroll", onScroll, true);
    return () => {
      window.removeEventListener("resize", onViewportChange);
      window.removeEventListener("scroll", onScroll, true);
    };
  }, [open, anchorRef, width, align, placement]);

  useEffect(() => {
    if (!open) return;
    const token = tokenRef.current;
    openPopoverStack.push(token);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && openPopoverStack[openPopoverStack.length - 1] === token) {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => {
      const idx = openPopoverStack.lastIndexOf(token);
      if (idx >= 0) openPopoverStack.splice(idx, 1);
      window.removeEventListener("keydown", onKey);
    };
  }, [open, onClose]);

  const pos = lastPosRef.current;
  if (!mounted || !pos) return null;

  return createPortal(
    <>
      {!exiting && (
        <div
          style={{ position: "fixed", inset: 0, zIndex: zIndex - 6 }}
          onMouseDown={(e) => {
            e.stopPropagation();
            onClose();
          }}
          onClick={(e) => e.stopPropagation()}
        />
      )}
      <div
        ref={popRef}
        className={`popover ${className}`}
        data-dir={pos.dir}
        style={{
          position: "fixed",
          left: pos.left,
          top: pos.top,
          bottom: pos.bottom,
          width,
          maxWidth: "calc(100vw - 20px)",
          maxHeight,
          zIndex,
          pointerEvents: exiting ? "none" : undefined,
        }}
        onMouseDown={(e) => e.stopPropagation()}
        onClick={(e) => e.stopPropagation()}
      >
        {children}
      </div>
    </>,
    document.body,
  );
}
