import { useCallback, useEffect, useRef, useState } from "react";
import {
  ArrowLeft,
  ArrowRight,
  Check,
  Copy,
  ExternalLink,
  Globe,
  Lock,
  Minus,
  Plus,
  RotateCw,
} from "lucide-react";
import { writeClipboardText } from "../../core/clipboard";
import { api, subscribeDevWebBarEvents } from "../../core/ipc";
import { applyWindowAppearance } from "../../core/themes";
import type { DevWebWindowState } from "../../core/types";

export function DevWebBar() {
  const [winState, setWinState] = useState<DevWebWindowState | null>(null);
  const [address, setAddress] = useState("");
  const [editing, setEditing] = useState(false);
  const [copied, setCopied] = useState(false);
  const [platform, setPlatform] = useState("macos");
  const [errorText, setErrorText] = useState<string | null>(null);

  const inputRef = useRef<HTMLInputElement | null>(null);
  const editingRef = useRef(false);
  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    editingRef.current = editing;
  }, [editing]);

  useEffect(() => {
    let active = true;
    let unlisten: (() => void) | null = null;

    void (async () => {
      try {
        const boot = await api.devwebBarBootstrap();
        if (!active) return;
        applyWindowAppearance(boot.preferences);
        setPlatform(boot.platform || "macos");
        setWinState(boot.state);
        setAddress(boot.state.displayUrl);
      } catch {
        // Window may be closing
      }

      unlisten = await subscribeDevWebBarEvents({
        onState: (next) => {
          if (!active) return;
          setWinState(next);
          if (!editingRef.current) {
            setAddress(next.displayUrl);
          }
        },
        onPrefsUpdated: (prefs) => {
          if (!active) return;
          applyWindowAppearance(prefs);
        },
      });
    })();

    return () => {
      active = false;
      if (unlisten) unlisten();
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const runAction = useCallback(
    async (
      action: "back" | "forward" | "reload" | "navigate" | "zoom" | "open_external" | "focus_page",
      options?: { url?: string; zoom?: number },
    ) => {
      setErrorText(null);
      try {
        const next = await api.devwebBarAction(action, options);
        setWinState(next);
        if (action === "navigate") {
          setAddress(next.displayUrl);
          setEditing(false);
          inputRef.current?.blur();
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        setErrorText(msg);
        window.setTimeout(() => setErrorText(null), 3200);
      }
    },
    [],
  );

  // Keyboard shortcuts when focus is inside the toolbar webview
  useEffect(() => {
    const isMac = platform === "macos";
    const onKeyDown = (e: KeyboardEvent) => {
      const mod = isMac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
      const key = e.key.toLowerCase();
      if (e.key === "F5" || (mod && !e.altKey && key === "r")) {
        e.preventDefault();
        void runAction("reload");
        return;
      }
      if (mod && !e.altKey && key === "l") {
        e.preventDefault();
        inputRef.current?.focus();
        inputRef.current?.select();
        return;
      }
      if ((isMac && mod && e.key === "[") || (!isMac && e.altKey && e.key === "ArrowLeft")) {
        e.preventDefault();
        void runAction("back");
        return;
      }
      if ((isMac && mod && e.key === "]") || (!isMac && e.altKey && e.key === "ArrowRight")) {
        e.preventDefault();
        void runAction("forward");
        return;
      }
      if (mod && (e.key === "=" || e.key === "+")) {
        e.preventDefault();
        const nextZoom = Math.min(2.0, Math.round(((winState?.zoom ?? 1) + 0.1) * 10) / 10);
        void runAction("zoom", { zoom: nextZoom });
        return;
      }
      if (mod && e.key === "-") {
        e.preventDefault();
        const nextZoom = Math.max(0.5, Math.round(((winState?.zoom ?? 1) - 0.1) * 10) / 10);
        void runAction("zoom", { zoom: nextZoom });
        return;
      }
      if (mod && e.key === "0") {
        e.preventDefault();
        void runAction("zoom", { zoom: 1.0 });
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [platform, runAction, winState?.zoom]);

  const handleCopy = () => {
    const text = winState?.displayUrl || address;
    if (!text) return;
    void writeClipboardText(text).then(() => {
      setCopied(true);
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => setCopied(false), 1200);
    });
  };

  const isHttps = (winState?.scheme || "").toLowerCase() === "https";
  const isProxy = winState?.mode === "proxy";
  const zoomPct = Math.round((winState?.zoom ?? 1) * 100);
  const modLabel = platform === "macos" ? "⌘" : "Ctrl+";

  return (
    <div className="dwb-root">
      <div className="dwb-nav">
        <button
          type="button"
          className="dwb-btn"
          title={`后退 (${platform === "macos" ? "⌘[" : "Alt+←"})`}
          onClick={() => void runAction("back")}
        >
          <ArrowLeft className="ic xs" />
        </button>
        <button
          type="button"
          className="dwb-btn"
          title={`前进 (${platform === "macos" ? "⌘]" : "Alt+→"})`}
          onClick={() => void runAction("forward")}
        >
          <ArrowRight className="ic xs" />
        </button>
        <button
          type="button"
          className={`dwb-btn ${winState?.loading ? "is-spin" : ""}`}
          title={`刷新页面 (${modLabel}R / F5)`}
          onClick={() => void runAction("reload")}
        >
          <RotateCw className="ic xs" />
        </button>
      </div>

      <form
        className={`dwb-addr ${errorText ? "is-err" : ""}`}
        onSubmit={(e) => {
          e.preventDefault();
          void runAction("navigate", { url: address });
        }}
      >
        <span
          className={`dwb-proto ${isHttps ? "is-https" : ""}`}
          title={isHttps ? "HTTPS 加密连接" : "HTTP 连接"}
        >
          {isHttps ? <Lock className="ic xs" /> : <Globe className="ic xs" />}
        </span>
        <input
          ref={inputRef}
          className="dwb-input"
          value={address}
          spellCheck={false}
          autoComplete="off"
          placeholder="输入地址、IP 或 :端口，回车跳转…"
          title={errorText || `地址栏 (${modLabel}L 聚焦 · 支持输入内网 IP、:端口 或 /路径)`}
          onFocus={(e) => {
            setEditing(true);
            e.currentTarget.select();
          }}
          onBlur={() => {
            setEditing(false);
            if (winState) setAddress(winState.displayUrl);
          }}
          onChange={(e) => setAddress(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              e.preventDefault();
              setEditing(false);
              if (winState) setAddress(winState.displayUrl);
              inputRef.current?.blur();
              void runAction("focus_page");
            }
          }}
        />
        {errorText && <span className="dwb-err-pill">{errorText}</span>}
        <button
          type="button"
          className={`dwb-inline-btn ${copied ? "is-ok" : ""}`}
          title="复制当前地址"
          onClick={handleCopy}
        >
          {copied ? <Check className="ic xs" /> : <Copy className="ic xs" />}
        </button>
      </form>

      <div className="dwb-right">
        {winState && (
          <span
            className="dwb-meta"
            title={
              isProxy
                ? `${winState.deviceName} · 全代理模式（多端口 / WS / 视频流自动穿透）`
                : `${winState.deviceName} · 单端口转发模式`
            }
          >
            <span className="dot ok" />
            <span className="dwb-dev">{winState.deviceName}</span>
            <span className="dwb-mode">{isProxy ? "全代理" : "单端口"}</span>
          </span>
        )}

        <div className="dwb-zoom" title={`页面缩放 (${modLabel}+ / ${modLabel}- / ${modLabel}0)`}>
          <button
            type="button"
            className="dwb-btn xs"
            title="缩小"
            onClick={() => {
              const next = Math.max(0.5, Math.round(((winState?.zoom ?? 1) - 0.1) * 10) / 10);
              void runAction("zoom", { zoom: next });
            }}
          >
            <Minus className="ic xs" />
          </button>
          <button
            type="button"
            className={`dwb-zoom-val ${zoomPct !== 100 ? "is-custom" : ""}`}
            title="重置为 100%"
            onClick={() => void runAction("zoom", { zoom: 1.0 })}
          >
            {zoomPct}%
          </button>
          <button
            type="button"
            className="dwb-btn xs"
            title="放大"
            onClick={() => {
              const next = Math.min(2.0, Math.round(((winState?.zoom ?? 1) + 0.1) * 10) / 10);
              void runAction("zoom", { zoom: next });
            }}
          >
            <Plus className="ic xs" />
          </button>
        </div>

        <button
          type="button"
          className="dwb-btn"
          title="在系统浏览器打开当前页面（方便使用 F12 开发者工具）"
          onClick={() => void runAction("open_external")}
        >
          <ExternalLink className="ic xs" />
        </button>
      </div>

      {winState?.loading && <span className="dwb-progress" aria-hidden="true" />}
    </div>
  );
}
