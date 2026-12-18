import { useCallback, useEffect, useRef, useState } from "react";
import { Pause, Play, SkipBack, SkipForward } from "lucide-react";
import type { PreviewInspectResult } from "../../../core/types";
import { formatDuration } from "../previewHelpers";

export interface VideoViewerProps {
  inspect: PreviewInspectResult;
  streamUrl: string;
  onRegisterCopy: (fn: (() => Promise<boolean>) | null) => void;
  onLoaded?: () => void;
}

const RATES = [0.5, 1.0, 1.5, 2.0];
const FRAME_STEP_SEC = 1 / 30;

export function VideoViewer({ inspect, streamUrl, onRegisterCopy, onLoaded }: VideoViewerProps) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const [playing, setPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [rateIdx, setRateIdx] = useState(1);
  const [dims, setDims] = useState<{ w: number; h: number } | null>(null);
  const [buffering, setBuffering] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const lastStatsRefreshRef = useRef(0);

  const notifyStatsThrottled = useCallback(
    (force = false) => {
      if (!onLoaded) return;
      const now = Date.now();
      if (force || now - lastStatsRefreshRef.current >= 1500) {
        lastStatsRefreshRef.current = now;
        onLoaded();
      }
    },
    [onLoaded],
  );

  const togglePlay = useCallback(() => {
    const v = videoRef.current;
    if (!v) return;
    if (v.paused) {
      setError(null);
      void v.play().catch((err: unknown) => {
        if (err instanceof DOMException && err.name === "AbortError") return;
        const msg = err instanceof Error ? err.message : String(err);
        setError(`无法开始播放：${msg}（可点右上角「⋯ → 用本机应用打开」）`);
      });
    } else {
      v.pause();
    }
  }, []);

  const stepFrame = useCallback((dir: -1 | 1) => {
    const v = videoRef.current;
    if (!v) return;
    v.pause();
    const maxTime = Number.isFinite(v.duration) && v.duration > 0 ? v.duration : Number.MAX_SAFE_INTEGER;
    v.currentTime = Math.max(0, Math.min(maxTime, v.currentTime + dir * FRAME_STEP_SEC));
  }, []);

  // Frame-by-frame `,` / `.` and `k` play/pause — strictly ignore modifier combos (e.g. Cmd+, Settings!)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable)) return;
      if (e.key === ",") {
        e.preventDefault();
        stepFrame(-1);
      } else if (e.key === ".") {
        e.preventDefault();
        stepFrame(1);
      } else if (!e.repeat && e.key.toLowerCase() === "k") {
        e.preventDefault();
        togglePlay();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [stepFrame, togglePlay]);

  // StrictMode-safe media lifecycle: ensure `src` is attached on mount/re-mount and
  // cleanly release WKWebView AVFoundation decoder & in-flight Range fetches on unmount.
  useEffect(() => {
    const v = videoRef.current;
    if (!v) return;
    if (v.getAttribute("src") !== streamUrl) {
      v.src = streamUrl;
      v.load();
    }
    return () => {
      v.pause();
      v.removeAttribute("src");
      v.load();
    };
  }, [streamUrl]);

  useEffect(() => {
    onRegisterCopy(async () => {
      const v = videoRef.current;
      if (!v || v.videoWidth === 0 || typeof ClipboardItem === "undefined" || !navigator.clipboard?.write) {
        return false;
      }
      try {
        const c = document.createElement("canvas");
        c.width = v.videoWidth;
        c.height = v.videoHeight;
        const ctx = c.getContext("2d");
        if (!ctx) return false;
        ctx.drawImage(v, 0, 0);
        const blob = await new Promise<Blob | null>((r) => c.toBlob((b) => r(b), "image/png"));
        if (!blob) return false;
        await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
        return true;
      } catch {
        return false;
      }
    });
    return () => onRegisterCopy(null);
  }, [onRegisterCopy]);

  return (
    <div className="ql-video-stage">
      {error && <div className="ql-center-state ql-err">{error}</div>}
      {!error && buffering && <div className="ql-center-state muted">正在缓冲视频分片…</div>}
      <video
        ref={videoRef}
        src={streamUrl}
        preload="metadata"
        playsInline
        className="ql-video-el"
        style={{ opacity: error ? 0 : 1 }}
        onClick={togglePlay}
        onLoadedMetadata={(e) => {
          const v = e.currentTarget;
          setDuration(Number.isFinite(v.duration) ? v.duration : 0);
          if (v.videoWidth > 0) setDims({ w: v.videoWidth, h: v.videoHeight });
          setBuffering(false);
          notifyStatsThrottled(true);
        }}
        onCanPlay={() => {
          setBuffering(false);
          notifyStatsThrottled(false);
        }}
        onWaiting={() => setBuffering(true)}
        onStalled={() => notifyStatsThrottled(false)}
        onProgress={() => notifyStatsThrottled(false)}
        onTimeUpdate={(e) => {
          setCurrentTime(e.currentTarget.currentTime);
          notifyStatsThrottled(false);
        }}
        onPlaying={() => {
          setPlaying(true);
          setBuffering(false);
          notifyStatsThrottled(false);
        }}
        onPlay={() => setPlaying(true)}
        onPause={() => {
          setPlaying(false);
          setBuffering(false);
        }}
        onEnded={() => {
          setPlaying(false);
          setBuffering(false);
        }}
        onError={(e) => {
          setBuffering(false);
          const code = e.currentTarget.error?.code;
          if (code === 1) return;
          if (code === 2) {
            setError("视频流传输中断（设备连接抖动或超时），可重新打开或点右上角「⋯ → 用本机应用打开」");
          } else if (code === 3) {
            setError("浏览器内核无法解码该视频编码（例如 HEVC/H.265 或 OpenCV mp4v），可点右上角「⋯ → 用本机应用打开」");
          } else {
            setError("浏览器内核不支持该视频封装或编码格式，可点右上角「⋯ → 用本机应用打开」");
          }
        }}
      />

      <div className="ql-hud">
        <b>Range 分片流播</b>
        <span>
          {dims ? `${dims.w}×${dims.h} · ` : ""}
          {inspect.linkInfo.isLocal ? "本机" : "按需缓冲不整包下载"} · 键 K 播停 / `,` `.` 逐帧
        </span>
      </div>

      <div className="ql-dock">
        <button
          type="button"
          className="ql-dock-btn is-primary"
          onClick={(e) => {
            e.currentTarget.blur();
            togglePlay();
          }}
        >
          {playing ? <Pause className="ic xs" /> : <Play className="ic xs" />}
        </button>
        <button
          type="button"
          className="ql-dock-btn"
          title="上一帧 (,)"
          onClick={(e) => {
            e.currentTarget.blur();
            stepFrame(-1);
          }}
        >
          <SkipBack className="ic xs" />
        </button>
        <button
          type="button"
          className="ql-dock-btn"
          title="下一帧 (.)"
          onClick={(e) => {
            e.currentTarget.blur();
            stepFrame(1);
          }}
        >
          <SkipForward className="ic xs" />
        </button>
        <input
          type="range"
          className="ql-video-scrub"
          min={0}
          max={duration > 0 ? duration : 1}
          step={0.05}
          value={Math.min(currentTime, duration > 0 ? duration : 1)}
          onChange={(e) => {
            const t = Number(e.target.value);
            if (videoRef.current) videoRef.current.currentTime = t;
            setCurrentTime(t);
          }}
          onPointerUp={(e) => e.currentTarget.blur()}
        />
        <span className="ql-dock-mono">
          {formatDuration(currentTime)} / {formatDuration(duration)}
        </span>
        <div className="ql-dock-sep" />
        <button
          type="button"
          className="ql-dock-btn"
          title="切换播放倍速"
          onClick={(e) => {
            e.currentTarget.blur();
            const next = (rateIdx + 1) % RATES.length;
            setRateIdx(next);
            if (videoRef.current) videoRef.current.playbackRate = RATES[next];
          }}
        >
          {RATES[rateIdx].toFixed(1)}×
        </button>
      </div>
    </div>
  );
}
