/**
 * Tracks whether the host WebView is running in CPU software rendering mode
 * (e.g. Linux NVIDIA WebKitGTK with WEBKIT_DISABLE_DMABUF_RENDERER=1).
 *
 * On GPU-accelerated hosts (macOS Metal WKWebView, Windows WebView2 Direct3D,
 * Mesa DMABUF Linux), full fluid motion runs at native refresh rate.
 * On single-threaded software-composited WebKitGTK, full-viewport alpha blends
 * and scale transforms cause 30-45ms frame spikes, so surfaces switch to an
 * instant zero-lag fast-path via `<html data-render-mode="sw">`.
 */
export function applyRenderMode(softwareRenderer?: boolean): void {
  if (typeof document === "undefined") return;
  if (softwareRenderer) {
    document.documentElement.dataset.renderMode = "sw";
  } else {
    delete document.documentElement.dataset.renderMode;
  }
}

export function isSoftwareRenderMode(): boolean {
  return (
    typeof document !== "undefined" &&
    document.documentElement.dataset.renderMode === "sw"
  );
}
