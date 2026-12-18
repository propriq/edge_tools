import { useCallback, useEffect, useRef, useState } from "react";
import { Compass, Ruler, SlidersHorizontal } from "lucide-react";
import { api, extractErrorMessage } from "../../../core/ipc";
import type {
  FileEndpoint,
  PointCloudPrepareResult,
  PreviewInspectResult,
} from "../../../core/types";
import { PointCloudGlRenderer, type PointColorMode } from "../pointCloudGl";
import {
  createInitialCamera,
  orbitCameraPan,
  orbitCameraRotate,
  orbitCameraZoom,
  parseEpc1Buffer,
  pickNearestPoint,
  type OrbitCameraState,
  type ParsedEpc1,
  type Vec3,
} from "../pointCloudMath";

export interface PointCloudViewerProps {
  endpoint: FileEndpoint;
  inspect: PreviewInspectResult;
  onRegisterCopy: (fn: (() => Promise<boolean>) | null) => void;
  onLoaded?: (info: { bytesDownloaded: number; fromCache: boolean }) => void;
}

function detectIsLightTheme(): boolean {
  if (typeof document === "undefined") return false;
  const mode = document.documentElement.dataset.themeMode;
  if (mode === "light") return true;
  if (mode === "dark") return false;
  const scheme = getComputedStyle(document.documentElement).colorScheme;
  return scheme.includes("light") && !scheme.includes("dark");
}

export function PointCloudViewer({
  endpoint,
  inspect,
  onRegisterCopy,
  onLoaded,
}: PointCloudViewerProps) {
  const stageRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const rendererRef = useRef<PointCloudGlRenderer | null>(null);
  const epcRef = useRef<ParsedEpc1 | null>(null);
  const mvpRef = useRef<Float32Array>(new Float32Array(16));
  const cameraRef = useRef<OrbitCameraState | null>(null);
  const rafRef = useRef<number>(0);
  const onLoadedRef = useRef(onLoaded);
  onLoadedRef.current = onLoaded;

  const [loading, setLoading] = useState(true);
  const [statusText, setStatusText] = useState("正在解析三维点云…");
  const [error, setError] = useState<string | null>(null);
  const [meta, setMeta] = useState<PointCloudPrepareResult | null>(null);

  const [colorMode, setColorMode] = useState<PointColorMode>("elevation");
  const [isTopView, setIsTopView] = useState(false);
  const [pointSize, setPointSize] = useState(2.2);
  const [zMinClip, setZMinClip] = useState(-100);
  const [zMaxClip, setZMaxClip] = useState(100);
  const [showGrid, setShowGrid] = useState(true);
  const [measureActive, setMeasureActive] = useState(false);
  const [measurePoints, setMeasurePoints] = useState<Vec3[]>([]);
  const [tuneOpen, setTuneOpen] = useState(false);
  const [isLightTheme, setIsLightTheme] = useState(detectIsLightTheme);

  const dragRef = useRef<{
    mode: "none" | "rotate" | "pan";
    sx: number;
    sy: number;
    lx: number;
    ly: number;
    moved: boolean;
  }>({ mode: "none", sx: 0, sy: 0, lx: 0, ly: 0, moved: false });

  const renderStateRef = useRef({
    colorMode,
    pointSize,
    zMinClip,
    zMaxClip,
    showGrid,
    isLightTheme,
    measurePoints,
  });
  renderStateRef.current = {
    colorMode,
    pointSize,
    zMinClip,
    zMaxClip,
    showGrid,
    isLightTheme,
    measurePoints,
  };

  const scheduleDraw = useCallback(() => {
    if (rafRef.current) return;
    rafRef.current = requestAnimationFrame(() => {
      rafRef.current = 0;
      const renderer = rendererRef.current;
      const cam = cameraRef.current;
      if (!renderer || !cam) return;
      const st = renderStateRef.current;
      mvpRef.current = renderer.render({
        camera: cam,
        colorMode: st.colorMode,
        pointSize: st.pointSize,
        zMinClip: st.zMinClip,
        zMaxClip: st.zMaxClip,
        showGrid: st.showGrid,
        isLightTheme: st.isLightTheme,
        measurePoints: st.measurePoints,
      });
    });
  }, []);

  // Re-render whenever visual controls change
  useEffect(() => {
    scheduleDraw();
  }, [colorMode, pointSize, zMinClip, zMaxClip, showGrid, isLightTheme, measurePoints, scheduleDraw]);

  // Sync with live Light/Dark theme toggles
  useEffect(() => {
    const obs = new MutationObserver(() => setIsLightTheme(detectIsLightTheme()));
    obs.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["style", "data-theme", "data-theme-mode"],
    });
    return () => obs.disconnect();
  }, []);

  // Fetch + parse EPC1 point cloud from Rust backend (cancellable on close/switch!)
  useEffect(() => {
    let cancelled = false;
    const ctrl = new AbortController();
    let preparedSessionId: string | null = null;
    const taskSessionId = inspect.sessionId;

    setLoading(true);
    setError(null);
    setMeta(null);
    setMeasurePoints([]);
    setMeasureActive(false);
    setTuneOpen(false);
    setIsTopView(false);
    setStatusText(inspect.linkInfo.isLocal || inspect.cached ? "正在解析三维点云…" : "正在流式拉取并抽稀点云…");

    void api
      .previewPreparePointCloud(endpoint, inspect.path, taskSessionId)
      .then(async (res) => {
        if (cancelled) {
          void api.previewCancel(res.sessionId).catch(() => {});
          return;
        }
        preparedSessionId = res.sessionId;
        setStatusText("正在载入 WebGL2 点云缓冲…");
        const resp = await fetch(res.streamUrl, { signal: ctrl.signal });
        if (!resp.ok) throw new Error(`点云缓冲流返回 ${resp.status}`);
        const buf = await resp.arrayBuffer();
        if (cancelled) return;

        const epc = parseEpc1Buffer(buf);
        const canvas = canvasRef.current;
        if (!canvas) throw new Error("画布未就绪");

        rendererRef.current?.dispose();
        const renderer = new PointCloudGlRenderer(canvas, epc);
        const rect = stageRef.current?.getBoundingClientRect();
        if (rect && rect.width > 0 && rect.height > 0) {
          renderer.setViewportSize(rect.width, rect.height);
        }
        rendererRef.current = renderer;
        epcRef.current = epc;

        const initialCam = createInitialCamera(epc.bounds);
        cameraRef.current = initialCam;
        const initZMin = epc.bounds.minZ - 0.01;
        const initZMax = epc.bounds.maxZ + 0.01;
        const initMode: PointColorMode = epc.hasRgb ? "rgb" : "elevation";
        // Sync ref immediately so the very first draw never flashes stale [-100, 100] Z-clip bounds
        renderStateRef.current = {
          ...renderStateRef.current,
          zMinClip: initZMin,
          zMaxClip: initZMax,
          colorMode: initMode,
          measurePoints: [],
        };
        setMeta(res);
        setZMinClip(initZMin);
        setZMaxClip(initZMax);
        setColorMode(initMode);
        setLoading(false);
        onLoadedRef.current?.({ bytesDownloaded: res.bytesDownloaded, fromCache: res.fromCache });
        scheduleDraw();
      })
      .catch((err) => {
        if (cancelled || ctrl.signal.aborted) return;
        setError(extractErrorMessage(err));
        setLoading(false);
      });

    return () => {
      cancelled = true;
      ctrl.abort();
      if (rafRef.current) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = 0;
      }
      void api.previewCancel(taskSessionId).catch(() => {});
      if (preparedSessionId) {
        void api.previewCancel(preparedSessionId).catch(() => {});
      }
      rendererRef.current?.dispose();
      rendererRef.current = null;
      epcRef.current = null;
    };
  }, [endpoint, inspect.path, inspect.sessionId, inspect.linkInfo.isLocal, inspect.cached, scheduleDraw]);

  // Observe container resizes for crisp HiDPI WebGL viewport without per-frame layout reflow
  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const ro = new ResizeObserver((entries) => {
      const cr = entries[0]?.contentRect;
      if (cr && cr.width > 0 && cr.height > 0) {
        rendererRef.current?.setViewportSize(cr.width, cr.height);
      }
      scheduleDraw();
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [scheduleDraw]);

  // Native non-passive wheel zoom
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      if (!cameraRef.current) return;
      const radius = rendererRef.current?.getSceneRadius() ?? 10;
      cameraRef.current = orbitCameraZoom(cameraRef.current, e.deltaY, radius);
      scheduleDraw();
    };
    canvas.addEventListener("wheel", onWheel, { passive: false });
    return () => canvas.removeEventListener("wheel", onWheel);
  }, [scheduleDraw]);

  const resetCamera = useCallback(() => {
    const epc = epcRef.current;
    if (!epc) return;
    cameraRef.current = createInitialCamera(epc.bounds);
    setIsTopView(false);
    setZMinClip(epc.bounds.minZ - 0.01);
    setZMaxClip(epc.bounds.maxZ + 0.01);
    scheduleDraw();
  }, [scheduleDraw]);

  const toggleTopView = useCallback(() => {
    const epc = epcRef.current;
    const cur = cameraRef.current;
    if (!epc || !cur) return;
    if (cur.ortho) {
      cameraRef.current = { ...cur, pitch: 0.46, ortho: false };
      setIsTopView(false);
    } else {
      cameraRef.current = { ...cur, pitch: 1.535, ortho: true };
      setIsTopView(true);
    }
    scheduleDraw();
  }, [scheduleDraw]);

  // Shortcuts: T (top view), M (measure), R (reset view)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey || e.repeat) return;
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable)) return;
      const k = e.key.toLowerCase();
      if (k === "t") {
        e.preventDefault();
        toggleTopView();
      } else if (k === "m") {
        e.preventDefault();
        setMeasureActive((v) => {
          if (v) setMeasurePoints([]);
          return !v;
        });
      } else if (k === "r") {
        e.preventDefault();
        resetCamera();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [toggleTopView, resetCamera]);

  // Register Cmd/Ctrl+C current 3D viewport PNG screenshot capture
  useEffect(() => {
    onRegisterCopy(async () => {
      const renderer = rendererRef.current;
      const cam = cameraRef.current;
      if (!renderer || !cam || typeof ClipboardItem === "undefined" || !navigator.clipboard?.write) {
        return false;
      }
      const st = renderStateRef.current;
      const blob = await renderer.capturePngBlob({
        camera: cam,
        colorMode: st.colorMode,
        pointSize: st.pointSize,
        zMinClip: st.zMinClip,
        zMaxClip: st.zMaxClip,
        showGrid: st.showGrid,
        isLightTheme: st.isLightTheme,
        measurePoints: st.measurePoints,
      });
      if (!blob) return false;
      await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
      return true;
    });
    return () => onRegisterCopy(null);
  }, [onRegisterCopy]);

  const handlePointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (e.button !== 0 && e.button !== 2) return;
    setTuneOpen(false);
    const isPan = e.button === 2 || e.shiftKey;
    dragRef.current = {
      mode: isPan ? "pan" : "rotate",
      sx: e.clientX,
      sy: e.clientY,
      lx: e.clientX,
      ly: e.clientY,
      moved: false,
    };
    e.currentTarget.setPointerCapture(e.pointerId);
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const d = dragRef.current;
    if (d.mode === "none" || !cameraRef.current) return;
    const dx = e.clientX - d.lx;
    const dy = e.clientY - d.ly;
    d.lx = e.clientX;
    d.ly = e.clientY;
    if (Math.hypot(e.clientX - d.sx, e.clientY - d.sy) > 3) {
      d.moved = true;
    }
    if (d.mode === "rotate") {
      cameraRef.current = orbitCameraRotate(cameraRef.current, dx, dy);
      if (isTopView) setIsTopView(false);
    } else {
      const h = e.currentTarget.getBoundingClientRect().height;
      cameraRef.current = orbitCameraPan(cameraRef.current, dx, dy, h);
    }
    scheduleDraw();
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const d = dragRef.current;
    const wasClick = d.mode === "rotate" && !d.moved;
    dragRef.current.mode = "none";

    if (wasClick && measureActive && epcRef.current && canvasRef.current) {
      const rect = canvasRef.current.getBoundingClientRect();
      const originOffset = rendererRef.current?.getOriginOffset() ?? { x: 0, y: 0, z: 0 };
      const picked = pickNearestPoint(
        epcRef.current,
        mvpRef.current,
        e.clientX - rect.left,
        e.clientY - rect.top,
        rect.width,
        rect.height,
        zMinClip,
        zMaxClip,
        14,
        originOffset,
      );
      if (picked) {
        setMeasurePoints((prev) => (prev.length >= 2 ? [picked] : [...prev, picked]));
      }
    }
  };

  const b = meta?.bounds;
  const zSpanMin = b ? Math.floor((b.minZ - 0.2) * 10) / 10 : -10;
  const zSpanMax = b ? Math.ceil((b.maxZ + 0.2) * 10) / 10 : 10;
  const zStep = Math.max(0.02, Number(((zSpanMax - zSpanMin) / 160).toFixed(3)));

  const measureInfo = (() => {
    if (measurePoints.length === 2) {
      const [p1, p2] = measurePoints;
      const dx = p2.x - p1.x;
      const dy = p2.y - p1.y;
      const dz = p2.z - p1.z;
      const dist = Math.hypot(dx, dy, dz);
      return `距离 ${dist.toFixed(3)} m · ΔX ${dx.toFixed(2)} · ΔY ${dy.toFixed(2)} · ΔZ ${dz.toFixed(2)}`;
    }
    if (measurePoints.length === 1) {
      const p1 = measurePoints[0];
      return `起点 (${p1.x.toFixed(2)}, ${p1.y.toFixed(2)}, ${p1.z.toFixed(2)}) · 请点选终点`;
    }
    if (measureActive) {
      return "测距已开启 · 左键点击点云上两点量距";
    }
    return null;
  })();

  const pointsSummary = meta
    ? meta.totalPoints > meta.renderedPoints
      ? `${meta.totalPoints.toLocaleString()} 点 → 抽稀 ${meta.renderedPoints.toLocaleString()}`
      : `${meta.renderedPoints.toLocaleString()} 点`
    : null;

  return (
    <div ref={stageRef} className="ql-pcd-stage">
      {loading && <div className="ql-center-state muted">{statusText}</div>}
      {error && <div className="ql-center-state ql-err">点云加载失败：{error}</div>}

      <canvas
        ref={canvasRef}
        className={`ql-pcd-canvas ${measureActive ? "is-measure" : ""}`}
        style={{ opacity: loading || error ? 0 : 1 }}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={() => {
          dragRef.current.mode = "none";
        }}
        onContextMenu={(e) => e.preventDefault()}
        onDoubleClick={() => {
          if (!measureActive) resetCamera();
        }}
      />

      {!loading && !error && (measureInfo || pointsSummary) && (
        <div className="ql-hud">
          {measureInfo ? (
            <b>{measureInfo}</b>
          ) : (
            <>
              <b>{pointsSummary}</b>
              {b && (
                <span>
                  Z [{b.minZ.toFixed(2)}m, {b.maxZ.toFixed(2)}m] · 左拖旋转 / 右拖平移
                </span>
              )}
            </>
          )}
        </div>
      )}

      {/* Collapsible compact tuning popover (hidden by default so canvas stays pure) */}
      {tuneOpen && !loading && !error && b && (
        <div
          className="ql-pcd-tune"
          onPointerDown={(e) => e.stopPropagation()}
        >
          <div className="ql-pcd-tune-row">
            <span>点大小</span>
            <input
              type="range"
              min={1}
              max={5}
              step={0.2}
              value={pointSize}
              onChange={(e) => setPointSize(Number(e.target.value))}
            />
            <span className="ql-pcd-tune-val">{pointSize.toFixed(1)}px</span>
          </div>
          <div className="ql-pcd-tune-row">
            <span>Z 上切</span>
            <input
              type="range"
              min={zSpanMin}
              max={zSpanMax}
              step={zStep}
              value={Math.min(zSpanMax, zMaxClip)}
              onChange={(e) => {
                const v = Number(e.target.value);
                setZMaxClip(Math.max(v, zMinClip + 0.05));
              }}
            />
            <span className="ql-pcd-tune-val">{zMaxClip.toFixed(2)}m</span>
          </div>
          <div className="ql-pcd-tune-row">
            <span>Z 下切</span>
            <input
              type="range"
              min={zSpanMin}
              max={zSpanMax}
              step={zStep}
              value={Math.max(zSpanMin, zMinClip)}
              onChange={(e) => {
                const v = Number(e.target.value);
                setZMinClip(Math.min(v, zMaxClip - 0.05));
              }}
            />
            <span className="ql-pcd-tune-val">{zMinClip.toFixed(2)}m</span>
          </div>
          <div className="ql-pcd-tune-foot">
            <label className="ql-pcd-check">
              <input
                type="checkbox"
                checked={showGrid}
                onChange={(e) => setShowGrid(e.target.checked)}
              />
              <span>地面网格与坐标轴</span>
            </label>
            <button type="button" className="ql-pcd-reset-link" onClick={resetCamera}>
              复位视角
            </button>
          </div>
        </div>
      )}

      {/* Single fixed-slot floating context pill at bottom */}
      {!loading && !error && meta && (
        <div className="ql-dock" onPointerDown={(e) => e.stopPropagation()}>
          <div className="ql-dock-seg">
            <button
              type="button"
              className={`ql-dock-btn ${colorMode === "elevation" ? "is-on" : ""}`}
              onClick={(e) => {
                e.currentTarget.blur();
                setColorMode("elevation");
              }}
            >
              高程 Z
            </button>
            {meta.hasIntensity && (
              <button
                type="button"
                className={`ql-dock-btn ${colorMode === "intensity" ? "is-on" : ""}`}
                onClick={(e) => {
                  e.currentTarget.blur();
                  setColorMode("intensity");
                }}
              >
                强度
              </button>
            )}
            {meta.hasRgb && (
              <button
                type="button"
                className={`ql-dock-btn ${colorMode === "rgb" ? "is-on" : ""}`}
                onClick={(e) => {
                  e.currentTarget.blur();
                  setColorMode("rgb");
                }}
              >
                RGB
              </button>
            )}
            <button
              type="button"
              className={`ql-dock-btn ${colorMode === "range" ? "is-on" : ""}`}
              onClick={(e) => {
                e.currentTarget.blur();
                setColorMode("range");
              }}
            >
              距离
            </button>
          </div>

          <div className="ql-dock-sep" />

          <button
            type="button"
            className={`ql-dock-btn ${isTopView ? "is-primary" : ""}`}
            title="切换正交顶视 / 3D 透视 (T)"
            onClick={(e) => {
              e.currentTarget.blur();
              toggleTopView();
            }}
          >
            <Compass className="ic xs" />
            <span>顶视</span>
          </button>

          <button
            type="button"
            className={`ql-dock-btn ${measureActive ? "is-primary" : ""}`}
            title="两点空间测距 (M)"
            onClick={(e) => {
              e.currentTarget.blur();
              setMeasureActive((v) => {
                if (v) setMeasurePoints([]);
                return !v;
              });
            }}
          >
            <Ruler className="ic xs" />
          </button>

          <button
            type="button"
            className={`ql-dock-btn ${tuneOpen ? "is-primary" : ""}`}
            title="点大小与 Z 轴切片调节"
            onClick={(e) => {
              e.currentTarget.blur();
              setTuneOpen((v) => !v);
            }}
          >
            <SlidersHorizontal className="ic xs" />
          </button>
        </div>
      )}
    </div>
  );
}
