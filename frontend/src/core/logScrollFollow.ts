/**
 * Pure scroll/wheel state machine for natural, silky live log viewing.
 *
 * Because new live lines smoothly append at the bottom of `buffer.lines` (with generous
 * paused headroom so old lines above never shift), `distFromBottom` always reflects the
 * REAL distance to the newest line:
 * - Scrolling up immediately unlocks `follow` (filtering 1px/horizontal trackpad jitter).
 * - Scrolling partway down stays EXACTLY where the user scrolled — zero forced jump!
 * - Reaching the real bottom (`<= 2px`, including 0.5px Retina deceleration steps) or
 *   pushing down while already at the real bottom seamlessly resumes live following.
 */

export const AT_BOTTOM_PX = 2;
export const UP_WHEEL_PAUSE_PX = 4;
export const UP_WHEEL_WINDOW_MS = 220;

export interface ScrollFollowTracker {
  upWheelAccum: number;
  upWheelAt: number;
}

export function createScrollFollowTracker(): ScrollFollowTracker {
  return {
    upWheelAccum: 0,
    upWheelAt: 0,
  };
}

export function resetScrollFollowTracker(tracker: ScrollFollowTracker): void {
  tracker.upWheelAccum = 0;
  tracker.upWheelAt = 0;
}

export type ScrollFollowAction = "none" | "pause" | "resume";

export function decideWheelFollowAction(
  tracker: ScrollFollowTracker,
  input: {
    following: boolean;
    deltaX: number;
    deltaY: number;
    distFromBottom: number;
    canScroll: boolean;
    now: number;
  },
): ScrollFollowAction {
  const { following, deltaX, deltaY, distFromBottom, canScroll, now } = input;
  if (!canScroll || deltaY === 0) return "none";
  // Ignore horizontal-dominant swipes (panning long unwrapped lines)
  if (Math.abs(deltaX) > Math.abs(deltaY)) return "none";

  if (following) {
    if (deltaY < 0) {
      if (now - tracker.upWheelAt > UP_WHEEL_WINDOW_MS) {
        tracker.upWheelAccum = 0;
      }
      tracker.upWheelAccum += -deltaY;
      tracker.upWheelAt = now;
      if (tracker.upWheelAccum >= UP_WHEEL_PAUSE_PX) {
        resetScrollFollowTracker(tracker);
        return "pause";
      }
    } else {
      tracker.upWheelAccum = 0;
    }
    return "none";
  }

  // Currently paused (follow === false): if user is ALREADY at the real bottom wall and
  // nudges downward (where native `scroll` won't fire because scrollTop is at max), resume!
  if (deltaY > 0 && distFromBottom <= AT_BOTTOM_PX) {
    resetScrollFollowTracker(tracker);
    return "resume";
  }

  return "none";
}

export function decideScrollEventAction(
  tracker: ScrollFollowTracker,
  input: {
    following: boolean;
    autoScrolling: boolean;
    curTop: number;
    prevTop: number;
    expectedScrollTop: number;
    distFromBottom: number;
    canScroll: boolean;
  },
): ScrollFollowAction {
  const {
    following,
    autoScrolling,
    curTop,
    prevTop,
    expectedScrollTop,
    distFromBottom,
    canScroll,
  } = input;

  if (!canScroll) return "none";

  if (autoScrolling) {
    // User dragged scrollbar thumb upward or hit PageUp during programmatic settle
    if (following && curTop < expectedScrollTop - 6) {
      resetScrollFollowTracker(tracker);
      return "pause";
    }
    return "none";
  }

  if (following) {
    if (curTop < prevTop - 0.5 && distFromBottom > 8) {
      resetScrollFollowTracker(tracker);
      return "pause";
    }
    return "none";
  }

  // Currently paused: resume ONLY when the user genuinely scrolled down all the way to the
  // real bottom (accepting sub-pixel 0.5px Retina deceleration steps, never jumping early).
  if (curTop > prevTop && distFromBottom <= AT_BOTTOM_PX) {
    resetScrollFollowTracker(tracker);
    return "resume";
  }

  return "none";
}
