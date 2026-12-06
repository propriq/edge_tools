import { afterEach, describe, expect, it, vi } from "vitest";
import { readClipboardText, writeClipboardText } from "../clipboard";
import { api } from "../ipc";

describe("Unified clipboard helper", () => {
  const originalClipboard = navigator.clipboard;

  afterEach(() => {
    vi.restoreAllMocks();
    delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
    Object.defineProperty(navigator, "clipboard", {
      value: originalClipboard,
      configurable: true,
    });
  });

  it("prefers native Tauri clipboard IPC for read and does not call browser readText when native succeeds", async () => {
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
    const nativeRead = vi.spyOn(api, "readClipboardText").mockResolvedValue("hello linux");
    const webRead = vi.fn().mockRejectedValue(new Error("NotAllowedError"));
    Object.defineProperty(navigator, "clipboard", {
      value: { readText: webRead, writeText: vi.fn() },
      configurable: true,
    });

    await expect(readClipboardText()).resolves.toBe("hello linux");
    expect(nativeRead).toHaveBeenCalledTimes(1);
    expect(webRead).not.toHaveBeenCalled();
  });

  it("falls back to navigator.clipboard.readText when native IPC fails", async () => {
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
    vi.spyOn(api, "readClipboardText").mockRejectedValue(new Error("ipc error"));
    const webRead = vi.fn().mockResolvedValue("fallback text");
    Object.defineProperty(navigator, "clipboard", {
      value: { readText: webRead, writeText: vi.fn() },
      configurable: true,
    });

    await expect(readClipboardText()).resolves.toBe("fallback text");
    expect(webRead).toHaveBeenCalledTimes(1);
  });

  it("prefers native Tauri clipboard IPC for write and falls back cleanly on error", async () => {
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
    const nativeWrite = vi.spyOn(api, "writeClipboardText").mockResolvedValue(undefined);
    const webWrite = vi.fn().mockRejectedValue(new Error("NotAllowedError"));
    Object.defineProperty(navigator, "clipboard", {
      value: { readText: vi.fn(), writeText: webWrite },
      configurable: true,
    });

    await expect(writeClipboardText("copied")).resolves.toBeUndefined();
    expect(nativeWrite).toHaveBeenCalledWith("copied");
    expect(webWrite).not.toHaveBeenCalled();

    nativeWrite.mockRejectedValueOnce(new Error("native failed"));
    webWrite.mockResolvedValueOnce(undefined);
    await expect(writeClipboardText("second")).resolves.toBeUndefined();
    expect(webWrite).toHaveBeenCalledWith("second");
  });
});
