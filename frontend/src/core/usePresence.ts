import { useEffect, useState } from "react";
import { isSoftwareRenderMode } from "./renderMode";

export interface PresenceState {
  mounted: boolean;
  exiting: boolean;
  className: "is-mounting" | "is-enter" | "is-exit";
}

type PresencePhase = "unmounted" | "mounting" | "enter" | "exit";

/**
 * Unified floating surface presence controller.
 *
 * - On GPU-accelerated hosts (macOS / Windows / Mesa DMABUF Linux): mounts
 *   surfaces in an invisible `"is-mounting"` state first so React mounting and
 *   layout complete cleanly BEFORE starting the enter transition on the next
 *   frame, then plays a smooth `"is-exit"` transition before unmounting.
 * - On CPU software-rendered hosts (`data-render-mode="sw"`): mounts and
 *   unmounts instantaneously on Frame 0 so large surfaces (FleetHub, modals,
 *   drawers, popovers) feel crisp and zero-lag with no 2-rAF or alpha-blend cost.
 */
export function usePresence(open: boolean, exitMs = 160): PresenceState {
  const software = isSoftwareRenderMode();
  const [phase, setPhase] = useState<PresencePhase>(
    open ? (software ? "enter" : "mounting") : "unmounted",
  );

  useEffect(() => {
    if (isSoftwareRenderMode()) {
      setPhase(open ? "enter" : "unmounted");
      return;
    }

    if (open) {
      setPhase((prev) => (prev === "enter" ? "enter" : "mounting"));
      let entered = false;
      let raf2 = 0;
      const enterNow = () => {
        if (entered) return;
        entered = true;
        setPhase("enter");
      };
      const raf1 = window.requestAnimationFrame(() => {
        raf2 = window.requestAnimationFrame(enterNow);
      });
      // Safety net: if the WebView throttles or stalls rAF (e.g., transient compositor/occlusion hiccup),
      // never leave modals, popovers, or sheets stuck invisible in `.is-mounting`.
      const fallbackTimer = window.setTimeout(enterNow, 80);
      return () => {
        entered = true;
        window.cancelAnimationFrame(raf1);
        if (raf2) window.cancelAnimationFrame(raf2);
        window.clearTimeout(fallbackTimer);
      };
    }

    setPhase((prev) => (prev === "unmounted" ? "unmounted" : "exit"));
    const timer = window.setTimeout(() => {
      setPhase("unmounted");
    }, exitMs);
    return () => window.clearTimeout(timer);
  }, [open, exitMs]);

  if (software) {
    return {
      mounted: open,
      exiting: false,
      className: open ? "is-enter" : "is-exit",
    };
  }

  const effectivePhase: PresencePhase = open
    ? phase === "enter"
      ? "enter"
      : "mounting"
    : phase === "unmounted"
      ? "unmounted"
      : "exit";

  return {
    mounted: effectivePhase !== "unmounted",
    exiting: effectivePhase === "exit",
    className:
      effectivePhase === "enter"
        ? "is-enter"
        : effectivePhase === "exit"
          ? "is-exit"
          : "is-mounting",
  };
}
