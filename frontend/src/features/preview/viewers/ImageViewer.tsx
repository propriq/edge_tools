import { useCallback, useEffect, useRef, useState } from "react";
import { FlipHorizontal2, Grid, RotateCw } from "lucide-react";
import { api } from "../../../core/ipc";
import type { FileEndpoint, PreviewInspectResult } from "../../../core/types";
import {
  decodePng16Gray,
  decodePnmImage,
  mapTransformedScreenToPixel,
  parseSlamMapYaml,
  pixelToSlamWorld,
  renderDepth16Turbo,
  type DecodedRasterImage,
  type ImageRotation,
  type SlamMapYaml,
} from "../previewHelpers";

export interface ImageViewerProps {
  endpoint: FileEndpoint;
  inspect: PreviewInspectResult;
  streamUrl: string;
  onRegisterCopy: (fn: (() => Promise<boolean>) | null) => void;
  onLoaded?: () => void;
}

interface HoverReadout {
  px: number;
  py: number;
  label: string;
}

export function ImageViewer({
  endpoint,
  inspect,
  streamUrl,
  onRegisterCopy,
  onLoaded,
}: ImageViewerProps) {
  const stageRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const imgRef = useRef<HTMLImageElement | null>(null);
  const sampleCanvasRef = useRef<HTMLCanvasElement | null>(null);

  const is16BitPng =
    inspect.imageBitDepth === 16 &&
    inspect.mime === "image/png" &&
    !inspect.isPnmImage;
  const needsCanvasDecode = inspect.isPnmImage || is16BitPng;

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [decoded, setDecoded] = useState<DecodedRasterImage | null>(null);
  /** Blob URL created from already-fetched bytes when 16-bit PNG falls back to `<img>` (prevents 2nd network fetch). */
  const [fallbackImgUrl, setFallbackImgUrl] = useState<string | null>(null);
  const [naturalSize, setNaturalSize] = useState<{ w: number; h: number } | null>(
    inspect.imageWidth && inspect.imageHeight
      ? { w: inspect.imageWidth, h: inspect.imageHeight }
      : null,
  );
  const [depthMode, setDepthMode] = useState<"turbo" | "raw">("turbo");
  const [depthRange, setDepthRange] = useState<{ minVal: number; maxVal: number } | null>(null);
  const [slamYaml, setSlamYaml] = useState<SlamMapYaml | null>(null);
  const [checker, setChecker] = useState(false);

  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [rotation, setRotation] = useState<ImageRotation>(0);
  const [flipH, setFlipH] = useState(false);
  const dragRef = useRef<{ active: boolean; sx: number; sy: number; px: number; py: number }>({
    active: false,
    sx: 0,
    sy: 0,
    px: 0,
    py: 0,
  });
  const [hover, setHover] = useState<HoverReadout | null>(null);

  const resetView = useCallback(() => {
    setZoom(1);
    setPan({ x: 0, y: 0 });
    setRotation(0);
    setFlipH(false);
  }, []);

  const rotateCw = useCallback(() => {
    setRotation((r) => (((r + 90) % 360) as ImageRotation));
  }, []);

  const rotateCcw = useCallback(() => {
    setRotation((r) => (((r + 270) % 360) as ImageRotation));
  }, []);

  const toggleFlipH = useCallback(() => {
    setFlipH((f) => !f);
  }, []);

  // Keyboard shortcuts: R (rotate 90° CW), Shift+R (CCW), H (horizontal mirror)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey || e.repeat) return;
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable)) return;
      const lower = e.key.toLowerCase();
      if (lower === "r") {
        e.preventDefault();
        if (e.shiftKey) rotateCcw();
        else rotateCw();
      } else if (lower === "h" && !e.shiftKey) {
        e.preventDefault();
        toggleFlipH();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [rotateCw, rotateCcw, toggleFlipH]);

  // Native non-passive wheel listener so preventDefault reliably blocks scroll chaining
  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const factor = e.deltaY < 0 ? 1.15 : 1 / 1.15;
      setZoom((prev) => Math.max(0.15, Math.min(16, Number((prev * factor).toFixed(3)))));
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, []);

  // Load companion ROS map.yaml for SLAM `.pgm` files (tiny text read)
  useEffect(() => {
    if (!inspect.companionYamlPath) return;
    let cancelled = false;
    void api
      .readText(endpoint, inspect.companionYamlPath)
      .then((res) => {
        if (cancelled) return;
        const parsed = parseSlamMapYaml(res.content);
        if (parsed) setSlamYaml(parsed);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [endpoint, inspect.companionYamlPath]);

  // Single-fetch decode for PNM or 16-bit PNG; never renders `<img src={streamUrl}>` concurrently!
  useEffect(() => {
    if (!needsCanvasDecode) return;
    const ctrl = new AbortController();
    let createdFallbackUrl: string | null = null;
    setLoading(true);
    setError(null);
    setDecoded(null);
    setFallbackImgUrl(null);

    void fetch(streamUrl, { signal: ctrl.signal })
      .then((resp) => {
        if (!resp.ok) throw new Error(`预览流返回 ${resp.status}`);
        return resp.arrayBuffer();
      })
      .then(async (buf) => {
        if (ctrl.signal.aborted) return;
        let raster: DecodedRasterImage | null = null;
        if (inspect.isPnmImage) {
          raster = decodePnmImage(buf);
        } else if (is16BitPng) {
          raster = await decodePng16Gray(buf);
        }
        if (ctrl.signal.aborted) return;
        if (!raster) {
          // Graceful single-fetch fallback: wrap the already-downloaded bytes in a Blob URL
          createdFallbackUrl = URL.createObjectURL(new Blob([buf], { type: inspect.mime }));
          setFallbackImgUrl(createdFallbackUrl);
          return;
        }
        setDecoded(raster);
        setNaturalSize({ w: raster.width, h: raster.height });
        setLoading(false);
        onLoaded?.();
      })
      .catch((err) => {
        if (ctrl.signal.aborted) return;
        setError(err instanceof Error ? err.message : String(err));
        setLoading(false);
      });

    return () => {
      ctrl.abort();
      if (createdFallbackUrl) URL.revokeObjectURL(createdFallbackUrl);
    };
  }, [needsCanvasDecode, streamUrl, inspect.isPnmImage, inspect.mime, is16BitPng, onLoaded]);

  // Paint decoded raster (PGM/PPM or 16-bit depth PNG) onto canvas
  useEffect(() => {
    if (!decoded || !canvasRef.current) return;
    const canvas = canvasRef.current;
    canvas.width = decoded.width;
    canvas.height = decoded.height;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    if (decoded.raw16 && depthMode === "turbo") {
      const { rgba, minVal, maxVal } = renderDepth16Turbo(decoded.raw16);
      setDepthRange({ minVal, maxVal });
      const data = new ImageData(new Uint8ClampedArray(rgba), decoded.width, decoded.height);
      ctx.putImageData(data, 0, 0);
    } else {
      setDepthRange(null);
      const data = new ImageData(new Uint8ClampedArray(decoded.rgba), decoded.width, decoded.height);
      ctx.putImageData(data, 0, 0);
    }
  }, [decoded, depthMode]);

  // Register clipboard copy handler (copies current rendered & rotated/flipped PNG frame)
  useEffect(() => {
    onRegisterCopy(async () => {
      if (typeof ClipboardItem === "undefined" || !navigator.clipboard?.write) {
        return false;
      }
      let src: CanvasImageSource | null = null;
      let sw = 0;
      let sh = 0;
      if (decoded && canvasRef.current) {
        src = canvasRef.current;
        sw = decoded.width;
        sh = decoded.height;
      } else if (imgRef.current && imgRef.current.naturalWidth > 0) {
        src = imgRef.current;
        sw = imgRef.current.naturalWidth;
        sh = imgRef.current.naturalHeight;
      }
      if (!src || sw <= 0 || sh <= 0) return false;

      const swapDims = rotation === 90 || rotation === 270;
      const out = document.createElement("canvas");
      out.width = swapDims ? sh : sw;
      out.height = swapDims ? sw : sh;
      const c = out.getContext("2d");
      if (!c) return false;
      c.translate(out.width / 2, out.height / 2);
      if (rotation !== 0) c.rotate((rotation * Math.PI) / 180);
      if (flipH) c.scale(-1, 1);
      c.drawImage(src, -sw / 2, -sh / 2, sw, sh);

      const blob = await new Promise<Blob | null>((resolve) =>
        out.toBlob((b) => resolve(b), "image/png"),
      );
      if (!blob) return false;
      await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
      return true;
    });
    return () => onRegisterCopy(null);
  }, [decoded, rotation, flipH, onRegisterCopy]);

  const handlePointerDown = (e: React.PointerEvent) => {
    if (e.button !== 0) return;
    dragRef.current = { active: true, sx: e.clientX, sy: e.clientY, px: pan.x, py: pan.y };
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
  };

  const handlePointerMove = (e: React.PointerEvent) => {
    if (dragRef.current.active) {
      setPan({
        x: dragRef.current.px + (e.clientX - dragRef.current.sx),
        y: dragRef.current.py + (e.clientY - dragRef.current.sy),
      });
      return;
    }

    const targetEl = decoded ? canvasRef.current : imgRef.current;
    if (!targetEl || !naturalSize) return;
    const rect = targetEl.getBoundingClientRect();
    if (
      e.clientX < rect.left ||
      e.clientX > rect.right ||
      e.clientY < rect.top ||
      e.clientY > rect.bottom ||
      rect.width <= 0 ||
      rect.height <= 0
    ) {
      setHover(null);
      return;
    }
    const { px, py } = mapTransformedScreenToPixel(
      (e.clientX - rect.left) / rect.width,
      (e.clientY - rect.top) / rect.height,
      naturalSize.w,
      naturalSize.h,
      rotation,
      flipH,
    );

    if (decoded?.raw16) {
      const val = decoded.raw16[py * decoded.width + px] ?? 0;
      const label = val === 0 ? "原始值 0 (无效/无回波)" : `16-bit 深度 ${val}`;
      setHover({ px, py, label });
      return;
    }

    if (slamYaml && naturalSize) {
      const world = pixelToSlamWorld(px, py, naturalSize.h, slamYaml);
      const gray = decoded ? decoded.rgba[(py * decoded.width + px) * 4] : null;
      const cell =
        gray === null ? "" : gray > 220 ? " · 自由区" : gray < 50 ? " · 障碍物" : " · 未知";
      setHover({
        px,
        py,
        label: `X ${world.x.toFixed(2)}m, Y ${world.y.toFixed(2)}m${cell}`,
      });
      return;
    }

    if (decoded) {
      const o = (py * decoded.width + px) * 4;
      const r = decoded.rgba[o];
      const g = decoded.rgba[o + 1];
      const b = decoded.rgba[o + 2];
      setHover({
        px,
        py,
        label: decoded.channels === 1 ? `灰度 ${r}` : `RGB(${r}, ${g}, ${b})`,
      });
      return;
    }

    const sc = sampleCanvasRef.current;
    if (sc && sc.width === naturalSize.w && sc.height === naturalSize.h) {
      const c = sc.getContext("2d", { willReadFrequently: true });
      if (c) {
        try {
          const p = c.getImageData(px, py, 1, 1).data;
          setHover({ px, py, label: `RGB(${p[0]}, ${p[1]}, ${p[2]})` });
          return;
        } catch {
          // Ignore tainted canvas if SVG
        }
      }
    }
    setHover({ px, py, label: "" });
  };

  const handlePointerUp = () => {
    dragRef.current.active = false;
  };

  const handleStdImgLoad = (e: React.SyntheticEvent<HTMLImageElement>) => {
    const img = e.currentTarget;
    imgRef.current = img;
    if (img.naturalWidth > 0 && img.naturalHeight > 0) {
      setNaturalSize({ w: img.naturalWidth, h: img.naturalHeight });
      if (img.naturalWidth * img.naturalHeight <= 16_000_000 && inspect.mime !== "image/svg+xml") {
        const sc = document.createElement("canvas");
        sc.width = img.naturalWidth;
        sc.height = img.naturalHeight;
        const c = sc.getContext("2d", { willReadFrequently: true });
        if (c) {
          try {
            c.drawImage(img, 0, 0);
            sampleCanvasRef.current = sc;
          } catch {
            sampleCanvasRef.current = null;
          }
        }
      }
    }
    setLoading(false);
    onLoaded?.();
  };

  // Strict single-fetch gate: never render `<img>` while canvas decode is fetching `streamUrl`!
  const imgSrc = !needsCanvasDecode ? streamUrl : fallbackImgUrl;

  return (
    <div
      ref={stageRef}
      className={`ql-img-stage ${checker ? "is-checker" : ""}`}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      onPointerLeave={() => {
        dragRef.current.active = false;
        setHover(null);
      }}
      onDoubleClick={resetView}
    >
      {loading && <div className="ql-center-state muted">正在加载图像…</div>}
      {error && <div className="ql-center-state ql-err">图像解码失败：{error}</div>}

      <div
        className="ql-img-transform"
        style={{
          transform: `translate3d(${pan.x}px, ${pan.y}px, 0) scale(${zoom}) rotate(${rotation}deg) scaleX(${flipH ? -1 : 1})`,
          imageRendering: zoom >= 2.5 ? "pixelated" : "auto",
        }}
      >
        {decoded ? (
          <canvas
            ref={canvasRef}
            className="ql-img-el"
            style={{ aspectRatio: `${decoded.width} / ${decoded.height}` }}
          />
        ) : !error && imgSrc ? (
          <img
            ref={imgRef}
            src={imgSrc}
            alt={inspect.name}
            crossOrigin={imgSrc === streamUrl ? "anonymous" : undefined}
            draggable={false}
            className="ql-img-el"
            style={{ opacity: loading ? 0 : 1 }}
            onLoad={handleStdImgLoad}
            onError={() => {
              setError("无法加载或解码该图像文件");
              setLoading(false);
            }}
          />
        ) : null}
      </div>

      {(hover || (slamYaml && !loading) || (depthRange && depthMode === "turbo")) && (
        <div className="ql-hud">
          {hover ? (
            <>
              <span>
                ({hover.px}, {hover.py})
              </span>
              {hover.label && <b>{hover.label}</b>}
            </>
          ) : slamYaml ? (
            <>
              <b>已联读 map.yaml</b>
              <span>{slamYaml.resolution} m/px · 悬停读取世界坐标</span>
            </>
          ) : depthRange ? (
            <>
              <b>16-bit 深度伪彩</b>
              <span>
                范围 {depthRange.minVal} – {depthRange.maxVal}
              </span>
            </>
          ) : null}
        </div>
      )}

      {!error && (
      <div className="ql-dock" onPointerDown={(e) => e.stopPropagation()}>
        {decoded?.raw16 && (
          <>
            <div className="ql-dock-seg">
              <button
                type="button"
                className={`ql-dock-btn ${depthMode === "raw" ? "is-on" : ""}`}
                onClick={(e) => {
                  e.currentTarget.blur();
                  setDepthMode("raw");
                }}
              >
                原图
              </button>
              <button
                type="button"
                className={`ql-dock-btn ${depthMode === "turbo" ? "is-on" : ""}`}
                onClick={(e) => {
                  e.currentTarget.blur();
                  setDepthMode("turbo");
                }}
              >
                深度伪彩
              </button>
            </div>
            <div className="ql-dock-sep" />
          </>
        )}
        <button
          type="button"
          className={`ql-dock-btn ql-dock-reset ${
            zoom !== 1 || pan.x !== 0 || pan.y !== 0 || rotation !== 0 || flipH ? "is-dirty" : ""
          }`}
          title={
            zoom !== 1 || pan.x !== 0 || pan.y !== 0 || rotation !== 0 || flipH
              ? "点击复位缩放与方向（也可双击画面）"
              : "当前 100% 原始视图（滚轮缩放 / 双击复位）"
          }
          onClick={(e) => {
            e.currentTarget.blur();
            resetView();
          }}
        >
          <span className="ql-dock-mono">
            {Math.round(zoom * 100)}%
            {rotation !== 0 ? ` · ${rotation}°` : ""}
          </span>
        </button>
        <div className="ql-dock-sep" />
        <button
          type="button"
          className={`ql-dock-btn ${rotation !== 0 ? "is-primary" : ""}`}
          title="顺时针旋转 90° (R / Shift+R 逆时针)"
          onClick={(e) => {
            e.currentTarget.blur();
            rotateCw();
          }}
        >
          <RotateCw className="ic xs" />
        </button>
        <button
          type="button"
          className={`ql-dock-btn ${flipH ? "is-primary" : ""}`}
          title="水平镜像翻转 (H)"
          onClick={(e) => {
            e.currentTarget.blur();
            toggleFlipH();
          }}
        >
          <FlipHorizontal2 className="ic xs" />
        </button>
        <button
          type="button"
          className={`ql-dock-btn ${checker ? "is-primary" : ""}`}
          title="切换透明棋盘格背景"
          onClick={(e) => {
            e.currentTarget.blur();
            setChecker((v) => !v);
          }}
        >
          <Grid className="ic xs" />
        </button>
      </div>
      )}
    </div>
  );
}
