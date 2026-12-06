import { api, isTauriRuntime } from "./ipc";

function execCommandCopyFallback(text: string): boolean {
  if (typeof document === "undefined" || !document.body) return false;
  const prevActive = document.activeElement as HTMLElement | null;
  const ta = document.createElement("textarea");
  ta.value = text;
  ta.setAttribute("readonly", "");
  ta.style.position = "fixed";
  ta.style.left = "-9999px";
  ta.style.top = "0";
  ta.style.opacity = "0";
  document.body.appendChild(ta);
  try {
    ta.select();
    ta.setSelectionRange(0, text.length);
    return document.execCommand("copy");
  } catch {
    return false;
  } finally {
    document.body.removeChild(ta);
    if (prevActive && typeof prevActive.focus === "function" && prevActive.isConnected) {
      prevActive.focus({ preventScroll: true });
    }
  }
}

/**
 * Reads plain UTF-8 text from the OS clipboard.
 *
 * Inside the Tauri desktop runtime, routes through native OS clipboard commands
 * (GTK3 on Linux X11/Wayland, NSPasteboard on macOS, Win32 on Windows) so
 * WebKitGTK / WKWebView `navigator.clipboard.readText()` permission blocks
 * never break terminal or editor paste.
 */
export async function readClipboardText(): Promise<string> {
  let nativeErr: unknown = null;
  if (isTauriRuntime()) {
    try {
      return await api.readClipboardText();
    } catch (err) {
      nativeErr = err;
    }
  }

  if (typeof navigator !== "undefined" && navigator.clipboard?.readText) {
    return await navigator.clipboard.readText();
  }

  if (nativeErr) {
    throw nativeErr;
  }
  return "";
}

/**
 * Writes plain UTF-8 text to the OS clipboard with native Tauri IPC first,
 * falling back to Web Async Clipboard API and a focus-preserving execCommand copy.
 */
export async function writeClipboardText(text: string): Promise<void> {
  let lastErr: unknown = null;
  if (isTauriRuntime()) {
    try {
      await api.writeClipboardText(text);
      return;
    } catch (err) {
      lastErr = err;
    }
  }

  if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return;
    } catch (err) {
      lastErr = err;
    }
  }

  if (execCommandCopyFallback(text)) {
    return;
  }

  throw lastErr ?? new Error("无法写入系统剪贴板");
}
