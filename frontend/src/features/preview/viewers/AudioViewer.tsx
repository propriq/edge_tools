import { useCallback, useEffect, useRef, useState } from "react";
import { Activity, Pause, Play } from "lucide-react";
import type { PreviewInspectResult } from "../../../core/types";
import { formatDuration, turboColor, wrapPcmAsWav } from "../previewHelpers";

export interface AudioViewerProps {
  inspect: PreviewInspectResult;
  streamUrl: string;
  onLoaded?: () => void;
}

const RATES = [0.5, 1.0, 1.5, 2.0];
const PCM_RATES = [16000, 44100, 48000];
/** Hard memory ceiling for full-file Web Audio waveform decode (prevents WebView OOM even on local files). */
const MAX_STATIC_WAVE_BYTES = 16 * 1024 * 1024;

export function AudioViewer({ inspect, streamUrl, onLoaded }: AudioViewerProps) {
  const audioRef = useRef<HTMLAudioElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const rafRef = useRef<number>(0);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const analyserRef = useRef<AnalyserNode | null>(null);
  const sourceLinkedRef = useRef<boolean>(false);
  const themeCacheRef = useRef({
    accent: "#3b6ff0",
    fg3: "#8e94a2",
    line: "rgba(127,127,127,0.22)",
    monoFont: "11px ui-monospace, Menlo, monospace",
  });

  const [effectiveUrl, setEffectiveUrl] = useState<string>(
    inspect.isRawPcm ? "" : streamUrl,
  );
  const [pcmBytes, setPcmBytes] = useState<Uint8Array | null>(null);
  const [pcmRate, setPcmRate] = useState(16000);
  const [pcmChannels, setPcmChannels] = useState(1);

  const [playing, setPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [rateIdx, setRateIdx] = useState(1);
  const [vizMode, setVizMode] = useState<"wave" | "spec">("wave");
  const [peaks, setPeaks] = useState<Float32Array | null>(null);
  const [analyzingWave, setAnalyzingWave] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const manualWaveCtrlRef = useRef<AbortController | null>(null);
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

  const canAnalyzeStaticWave =
    !inspect.isRawPcm && inspect.size > 0 && inspect.size <= MAX_STATIC_WAVE_BYTES;

  // Read CSS theme palette once on mount (never call getComputedStyle inside 60fps rAF loop)
  useEffect(() => {
    const el = canvasRef.current;
    if (!el) return;
    const cs = getComputedStyle(el);
    const mono = cs.getPropertyValue("--font-mono").trim();
    themeCacheRef.current = {
      accent: cs.getPropertyValue("--accent").trim() || "#3b6ff0",
      fg3: cs.getPropertyValue("--fg-3").trim() || "#8e94a2",
      line: cs.getPropertyValue("--line-strong").trim() || "rgba(127,127,127,0.22)",
      monoFont: mono ? `11px ${mono}` : "11px ui-monospace, Menlo, monospace",
    };
  }, []);

  // Raw `.pcm` loading & WAV header wrapping
  useEffect(() => {
    if (!inspect.isRawPcm) {
      setEffectiveUrl(streamUrl);
      setPcmBytes(null);
      return;
    }
    const ctrl = new AbortController();
    setError(null);
    void fetch(streamUrl, { signal: ctrl.signal })
      .then((r) => {
        if (!r.ok) throw new Error(`拉取 PCM 失败 (${r.status})`);
        return r.arrayBuffer();
      })
      .then((buf) => {
        if (ctrl.signal.aborted) return;
        setPcmBytes(new Uint8Array(buf));
        onLoaded?.();
      })
      .catch((err) => {
        if (ctrl.signal.aborted) return;
        setError(err instanceof Error ? err.message : String(err));
      });
    return () => ctrl.abort();
  }, [inspect.isRawPcm, streamUrl, onLoaded]);

  useEffect(() => {
    if (!inspect.isRawPcm || !pcmBytes) return;
    const blob = wrapPcmAsWav(pcmBytes, pcmRate, pcmChannels, 16);
    const url = URL.createObjectURL(blob);
    setPlaying(false);
    setCurrentTime(0);
    setEffectiveUrl(url);

    const samples = new Int16Array(
      pcmBytes.buffer,
      pcmBytes.byteOffset,
      Math.floor(pcmBytes.byteLength / 2),
    );
    const bins = 128;
    const out = new Float32Array(bins);
    const step = Math.max(1, Math.floor(samples.length / bins));
    for (let i = 0; i < bins; i++) {
      let max = 0;
      const start = i * step;
      const end = Math.min(samples.length, start + step);
      for (let j = start; j < end; j += Math.max(1, Math.floor(step / 64))) {
        const v = Math.abs(samples[j]) / 32768;
        if (v > max) max = v;
      }
      out[i] = max;
    }
    setPeaks(out);
    return () => URL.revokeObjectURL(url);
  }, [inspect.isRawPcm, pcmBytes, pcmRate, pcmChannels]);

  // Keep selected playbackRate synchronized across source reloads (e.g. PCM param changes)
  useEffect(() => {
    if (audioRef.current) {
      audioRef.current.playbackRate = RATES[rateIdx];
    }
  }, [rateIdx, effectiveUrl]);

  const decodeStaticWaveform = useCallback(
    async (signal?: AbortSignal) => {
      if (!canAnalyzeStaticWave || analyzingWave) return;
      setAnalyzingWave(true);
      try {
        const resp = await fetch(streamUrl, { signal });
        if (!resp.ok) return;
        const buf = await resp.arrayBuffer();
        if (signal?.aborted) return;
        const OfflineCtor =
          window.OfflineAudioContext ??
          (window as unknown as { webkitOfflineAudioContext?: typeof OfflineAudioContext })
            .webkitOfflineAudioContext;
        const decoded = OfflineCtor
          ? await new OfflineCtor(1, 1, 44100).decodeAudioData(buf)
          : await (async () => {
              const ctx = new AudioContext();
              try {
                return await ctx.decodeAudioData(buf);
              } finally {
                void ctx.close();
              }
            })();
        if (signal?.aborted) return;
        const ch = decoded.getChannelData(0);
        const bins = 128;
        const out = new Float32Array(bins);
        const step = Math.max(1, Math.floor(ch.length / bins));
        for (let i = 0; i < bins; i++) {
          let max = 0;
          const start = i * step;
          const end = Math.min(ch.length, start + step);
          const stride = Math.max(1, Math.floor((end - start) / 128));
          for (let j = start; j < end; j += stride) {
            const v = Math.abs(ch[j]);
            if (v > max) max = v;
          }
          out[i] = max;
        }
        setPeaks(out);
        onLoaded?.();
      } catch {
        // Silently keep streaming progress bar if decode fails
      } finally {
        if (!signal?.aborted) setAnalyzingWave(false);
      }
    },
    [canAnalyzeStaticWave, analyzingWave, streamUrl, onLoaded],
  );

  // Zero-WAN-waste policy: ONLY auto-decode static waveform when ALREADY local or cached AND <= 16 MiB.
  // Uncached remote audio stays 100% Range-streamed until user explicitly clicks "分析波形".
  useEffect(() => {
    if (!canAnalyzeStaticWave) return;
    if (!inspect.linkInfo.isLocal && !inspect.cached) return;
    const ctrl = new AbortController();
    void decodeStaticWaveform(ctrl.signal);
    return () => ctrl.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [inspect.sessionId]);

  // StrictMode-safe audio lifecycle: ensure `src` is synced on mount/re-mount and
  // cleanly abort any in-flight Range fetches on unmount.
  useEffect(() => {
    const el = audioRef.current;
    if (!el) return;
    if (effectiveUrl) {
      if (el.getAttribute("src") !== effectiveUrl) {
        el.src = effectiveUrl;
        el.load();
      }
    } else {
      el.removeAttribute("src");
    }
    return () => {
      el.pause();
      el.removeAttribute("src");
      el.load();
    };
  }, [effectiveUrl]);

  useEffect(() => {
    return () => {
      manualWaveCtrlRef.current?.abort();
      manualWaveCtrlRef.current = null;
      cancelAnimationFrame(rafRef.current);
      if (audioCtxRef.current) {
        void audioCtxRef.current.close();
        audioCtxRef.current = null;
        analyserRef.current = null;
        sourceLinkedRef.current = false;
      }
    };
  }, []);

  const ensureAnalyser = () => {
    const el = audioRef.current;
    if (!el || sourceLinkedRef.current) return;
    try {
      const ctx = new AudioContext();
      const src = ctx.createMediaElementSource(el);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 256;
      src.connect(analyser);
      analyser.connect(ctx.destination);
      audioCtxRef.current = ctx;
      analyserRef.current = analyser;
      sourceLinkedRef.current = true;
    } catch {
      // Fallback gracefully if Web Audio is unavailable
    }
  };

  const togglePlay = useCallback(() => {
    const el = audioRef.current;
    if (!el || !effectiveUrl) return;
    ensureAnalyser();
    if (audioCtxRef.current?.state === "suspended") {
      void audioCtxRef.current.resume();
    }
    if (el.paused) {
      void el.play().catch(() => {});
    } else {
      el.pause();
    }
  }, [effectiveUrl]);

  // Allow `k` hotkey for play/pause without conflicting with Quick Look Space close
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey || e.repeat) return;
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable)) return;
      if (e.key.toLowerCase() === "k") {
        e.preventDefault();
        togglePlay();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [togglePlay]);

  // Draw waveform or live spectrum on canvas (zero getComputedStyle calls per frame)
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    const freqData = new Uint8Array(128);
    const timeData = new Uint8Array(128);

    const draw = () => {
      const rect = canvas.getBoundingClientRect();
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const w = Math.max(1, Math.floor(rect.width));
      const h = Math.max(1, Math.floor(rect.height));
      if (canvas.width !== w * dpr || canvas.height !== h * dpr) {
        canvas.width = w * dpr;
        canvas.height = h * dpr;
      }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, w, h);

      const { accent, fg3, line, monoFont } = themeCacheRef.current;
      const padX = 44;
      const topY = 48;
      const botY = h - 78;
      const areaW = Math.max(40, w - padX * 2);
      const areaH = Math.max(60, botY - topY);
      const midY = topY + areaH / 2;
      const progress = duration > 0 && Number.isFinite(duration) ? Math.min(1, currentTime / duration) : 0;

      if (vizMode === "spec" && analyserRef.current) {
        analyserRef.current.getByteFrequencyData(freqData);
        const bars = 64;
        const bw = areaW / bars;
        for (let i = 0; i < bars; i++) {
          const val = freqData[i] / 255;
          const bh = Math.max(3, val * areaH * 0.9);
          const [r, g, b] = turboColor(0.15 + val * 0.8);
          ctx.fillStyle = `rgb(${r},${g},${b})`;
          ctx.beginPath();
          ctx.roundRect(padX + i * bw, botY - bh, Math.max(2, bw - 2), bh, 2);
          ctx.fill();
        }
      } else if (peaks) {
        ctx.strokeStyle = line;
        ctx.beginPath();
        ctx.moveTo(padX, midY);
        ctx.lineTo(padX + areaW, midY);
        ctx.stroke();

        const bars = peaks.length;
        const step = areaW / bars;
        for (let i = 0; i < bars; i++) {
          const t = i / bars;
          const amp = Math.max(3, peaks[i] * areaH * 0.46);
          ctx.fillStyle = t <= progress ? accent : line;
          ctx.beginPath();
          ctx.roundRect(padX + i * step, midY - amp, Math.max(2, step - 1.8), amp * 2, 2);
          ctx.fill();
        }
      } else {
        ctx.strokeStyle = line;
        ctx.beginPath();
        ctx.moveTo(padX, midY);
        ctx.lineTo(padX + areaW, midY);
        ctx.stroke();

        if (analyserRef.current && playing) {
          analyserRef.current.getByteTimeDomainData(timeData);
          ctx.strokeStyle = accent;
          ctx.lineWidth = 2;
          ctx.beginPath();
          for (let i = 0; i < timeData.length; i++) {
            const x = padX + (i / (timeData.length - 1)) * areaW;
            const y = midY + ((timeData[i] - 128) / 128) * (areaH * 0.42);
            if (i === 0) ctx.moveTo(x, y);
            else ctx.lineTo(x, y);
          }
          ctx.stroke();
          ctx.lineWidth = 1;
        } else {
          ctx.fillStyle = line;
          ctx.beginPath();
          ctx.roundRect(padX, midY - 3, areaW, 6, 3);
          ctx.fill();
          ctx.fillStyle = accent;
          ctx.beginPath();
          ctx.roundRect(padX, midY - 3, areaW * progress, 6, 3);
          ctx.fill();
        }
      }

      if (duration > 0 && Number.isFinite(duration)) {
        const px = padX + areaW * progress;
        ctx.strokeStyle = accent;
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.moveTo(px, topY - 4);
        ctx.lineTo(px, botY + 4);
        ctx.stroke();
        ctx.lineWidth = 1;
      }

      ctx.font = monoFont;
      ctx.fillStyle = fg3;
      ctx.textAlign = "left";
      ctx.fillText(formatDuration(currentTime), padX, botY + 22);
      ctx.textAlign = "right";
      ctx.fillText(formatDuration(duration), padX + areaW, botY + 22);
      ctx.textAlign = "left";

      if (playing) {
        rafRef.current = requestAnimationFrame(draw);
      }
    };

    draw();
    return () => cancelAnimationFrame(rafRef.current);
  }, [peaks, currentTime, duration, playing, vizMode]);

  const handleScrub = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const el = audioRef.current;
    if (!el || !Number.isFinite(duration) || duration <= 0) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const padX = 44;
    const span = Math.max(1, rect.width - padX * 2);
    const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left - padX) / span));
    el.currentTime = ratio * duration;
    setCurrentTime(el.currentTime);
  };

  return (
    <div className="ql-audio-stage">
      {error && <div className="ql-center-state ql-err">音频加载失败：{error}</div>}
      {/* Keep `<audio>` permanently mounted so Web Audio MediaElementSource stays bound */}
      <audio
        ref={audioRef}
        src={effectiveUrl || undefined}
        preload="metadata"
        crossOrigin="anonymous"
        onLoadedMetadata={(e) => {
          const d = e.currentTarget.duration;
          setDuration(Number.isFinite(d) ? d : 0);
          e.currentTarget.playbackRate = RATES[rateIdx];
          notifyStatsThrottled(true);
        }}
        onProgress={() => notifyStatsThrottled(false)}
        onTimeUpdate={(e) => {
          setCurrentTime(e.currentTarget.currentTime);
          notifyStatsThrottled(false);
        }}
        onPlay={() => setPlaying(true)}
        onPause={() => setPlaying(false)}
        onEnded={() => setPlaying(false)}
        onError={() => {
          if (effectiveUrl) {
            setError("浏览器暂不支持此音频编码，可点右上角「⋯ → 用本机应用打开」");
          }
        }}
      />

      <canvas
        ref={canvasRef}
        className="ql-audio-canvas"
        onPointerDown={handleScrub}
        title="点击进度条跳转播放位置 · 键 K 播放/暂停"
      />

      {!peaks && !inspect.isRawPcm && (
        <div className="ql-hud">
          <b>Range 省流播放</b>
          <span>未整包下载 · 点播放或按 K 实时听取</span>
        </div>
      )}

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
          <span>{playing ? "暂停" : "播放"}</span>
        </button>
        <span className="ql-dock-mono">
          {formatDuration(currentTime)} / {formatDuration(duration)}
        </span>
        <div className="ql-dock-sep" />
        <div className="ql-dock-seg">
          <button
            type="button"
            className={`ql-dock-btn ${vizMode === "wave" ? "is-on" : ""}`}
            onClick={(e) => {
              e.currentTarget.blur();
              setVizMode("wave");
            }}
          >
            波形
          </button>
          <button
            type="button"
            className={`ql-dock-btn ${vizMode === "spec" ? "is-on" : ""}`}
            onClick={(e) => {
              e.currentTarget.blur();
              setVizMode("spec");
            }}
          >
            频谱
          </button>
        </div>
        {!peaks && canAnalyzeStaticWave && !inspect.linkInfo.isLocal && !inspect.cached && (
          <>
            <div className="ql-dock-sep" />
            <button
              type="button"
              className="ql-dock-btn"
              disabled={analyzingWave}
              title="主动拉取音频并绘制完整静态波形"
              onClick={(e) => {
                e.currentTarget.blur();
                manualWaveCtrlRef.current?.abort();
                const ctrl = new AbortController();
                manualWaveCtrlRef.current = ctrl;
                void decodeStaticWaveform(ctrl.signal);
              }}
            >
              <Activity className="ic xs" />
              <span>{analyzingWave ? "分析中…" : "生成波形"}</span>
            </button>
          </>
        )}
        <div className="ql-dock-sep" />
        <button
          type="button"
          className="ql-dock-btn"
          onClick={(e) => {
            e.currentTarget.blur();
            setRateIdx((prev) => (prev + 1) % RATES.length);
          }}
          title="切换播放倍速"
        >
          {RATES[rateIdx].toFixed(1)}×
        </button>
        {inspect.isRawPcm && (
          <>
            <div className="ql-dock-sep" />
            <button
              type="button"
              className="ql-dock-btn"
              title="切换原始 PCM 采样率"
              onClick={(e) => {
                e.currentTarget.blur();
                const idx = PCM_RATES.indexOf(pcmRate);
                setPcmRate(PCM_RATES[(idx + 1) % PCM_RATES.length]);
              }}
            >
              {pcmRate / 1000}kHz
            </button>
            <button
              type="button"
              className="ql-dock-btn"
              title="切换声道数"
              onClick={(e) => {
                e.currentTarget.blur();
                setPcmChannels((c) => (c === 1 ? 2 : 1));
              }}
            >
              {pcmChannels}ch
            </button>
          </>
        )}
      </div>
    </div>
  );
}
