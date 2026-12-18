import { describe, expect, it } from "vitest";
import { classifyFileVisualKind, shouldDoubleClickQuickLook } from "../fileKind";
import {
  buildArchiveFolderView,
  buildWavBytes,
  decodePnmImage,
  formatDuration,
  formatLinkBadge,
  mapTransformedScreenToPixel,
  parseSlamMapYaml,
  pixelToSlamWorld,
  renderDepth16Turbo,
  wrapPcmAsWav,
} from "../../features/preview/previewHelpers";
import {
  buildViewProjectionMatrix,
  createInitialCamera,
  EPC1_HEADER_BYTES,
  EPC1_POINT_STRIDE,
  orbitCameraRotate,
  parseEpc1Buffer,
  pickNearestPoint,
} from "../../features/preview/pointCloudMath";

describe("File Visual Classification & Quick Look Routing", () => {
  it("classifies robotics, media, archives, and code into distinct visual kinds", () => {
    expect(classifyFileVisualKind("logs", true)).toBe("folder");
    expect(classifyFileVisualKind("depth_0042.png")).toBe("image");
    expect(classifyFileVisualKind("office_map.pgm")).toBe("image");
    expect(classifyFileVisualKind("wake_mic.wav")).toBe("audio");
    expect(classifyFileVisualKind("raw_16k.pcm")).toBe("audio");
    expect(classifyFileVisualKind("run_01.mp4")).toBe("video");
    expect(classifyFileVisualKind("corridor.pcd")).toBe("pointcloud");
    expect(classifyFileVisualKind("backup.tar.gz")).toBe("archive");
    expect(classifyFileVisualKind("release.zip")).toBe("archive");
    expect(classifyFileVisualKind("rosbag_01.mcap")).toBe("bag");
    expect(classifyFileVisualKind("detector.onnx")).toBe("model");
    expect(classifyFileVisualKind("nav2.yaml")).toBe("config");
    expect(classifyFileVisualKind("launch.sh")).toBe("script");
    expect(classifyFileVisualKind("app.log")).toBe("log");
  });

  it("routes archives, media, PDFs, point clouds, and binaries to Quick Look on double-click", () => {
    // Archives must open Quick Look preview (never auto-extract!)
    expect(shouldDoubleClickQuickLook("logs.tar.gz", false)).toBe(true);
    expect(shouldDoubleClickQuickLook("bundle.zip", false)).toBe(true);
    // Media & SVG & PGM open Quick Look
    expect(shouldDoubleClickQuickLook("diagram.svg", true)).toBe(true);
    expect(shouldDoubleClickQuickLook("map.pgm", false)).toBe(true);
    expect(shouldDoubleClickQuickLook("demo.mp4", false)).toBe(true);
    expect(shouldDoubleClickQuickLook("scan.pcd", false)).toBe(true);
    // Editable source/config keeps opening code editor on double-click
    expect(shouldDoubleClickQuickLook("nav2.yaml", true)).toBe(false);
    expect(shouldDoubleClickQuickLook("main.rs", true)).toBe(false);
    // Non-editable large or unknown files fall back to Quick Look info/preview
    expect(shouldDoubleClickQuickLook("huge.bin", false)).toBe(true);
  });
});

describe("Preview Decoders & Robotics Helpers", () => {
  it("decodes binary P5 PGM with comments", () => {
    const header = new TextEncoder().encode("P5\n# ROS SLAM map\n2 2\n255\n");
    const pixels = new Uint8Array([0, 128, 255, 64]);
    const buf = new Uint8Array(header.length + pixels.length);
    buf.set(header, 0);
    buf.set(pixels, header.length);

    const img = decodePnmImage(buf.buffer);
    expect(img.width).toBe(2);
    expect(img.height).toBe(2);
    expect(img.bitDepth).toBe(8);
    expect(img.rgba[0]).toBe(0);
    expect(img.rgba[4]).toBe(128);
    expect(img.rgba[8]).toBe(255);
    expect(img.rgba[15]).toBe(255);
  });

  it("maps 16-bit depth samples to Turbo pseudo-color while keeping 0 as dark invalid", () => {
    const raw16 = new Uint16Array([0, 1000, 3000, 5000]);
    const res = renderDepth16Turbo(raw16);
    expect(res.minVal).toBe(1000);
    expect(res.maxVal).toBe(5000);
    // Pixel 0 (depth=0) -> dark neutral
    expect(res.rgba[0]).toBe(18);
    expect(res.rgba[1]).toBe(21);
    expect(res.rgba[2]).toBe(28);
    // Pixel 1 (closest valid) should be warm (high red, low blue)
    expect(res.rgba[4]).toBeGreaterThan(180);
    expect(res.rgba[4]).toBeGreaterThan(res.rgba[6]);
    // Pixel 3 (farthest valid) should be cool (higher blue than red)
    expect(res.rgba[14]).toBeGreaterThan(res.rgba[12]);
  });

  it("parses ROS map.yaml and converts pixel coords into meters", () => {
    const yaml = parseSlamMapYaml(`
image: office_map.pgm
resolution: 0.05
origin: [-10.0, -5.0, 0.0]
negate: 0
`);
    expect(yaml).toEqual({ resolution: 0.05, originX: -10, originY: -5, originYaw: 0 });
    const pt = pixelToSlamWorld(200, 99, 100, yaml!);
    expect(pt.x).toBeCloseTo(0.0, 5);
    expect(pt.y).toBeCloseTo(-5.0, 5);
  });

  it("wraps raw PCM bytes with a valid 44-byte RIFF WAVE header", () => {
    const pcm = new Uint8Array(100);
    const bytes = buildWavBytes(pcm, 16000, 1, 16);
    expect(bytes.byteLength).toBe(144);
    expect(new TextDecoder().decode(bytes.slice(0, 4))).toBe("RIFF");
    expect(new TextDecoder().decode(bytes.slice(8, 12))).toBe("WAVE");
    const wav = wrapPcmAsWav(pcm, 16000, 1, 16);
    expect(wav.size).toBe(144);
  });

  it("formats link badges and audio durations clearly for WAN / cached sessions", () => {
    expect(
      formatLinkBadge(
        { isLocal: false, hopCount: 3, isMultihop: true, latencyMs: 85, meteredHint: true },
        false,
      ),
    ).toBe("3 跳链路 85ms · 省流模式");

    expect(
      formatLinkBadge(
        { isLocal: false, hopCount: 2, isMultihop: true, latencyMs: 42, meteredHint: true },
        true,
      ),
    ).toBe("2 跳链路 42ms · 缓存 0 流量");

    expect(formatDuration(125)).toBe("02:05");
    expect(formatDuration(3661)).toBe("1:01:01");
  });

  it("builds hierarchical archive folders with implicit parents, counts, and breadcrumbs", () => {
    const entries = [
      { path: "./images/frame_10.png", isDir: false, size: 2000, compressedSize: 1500, mtime: "2026-12-18 10:00" },
      { path: "./images/frame_2.png", isDir: false, size: 1000, compressedSize: 800, mtime: "2026-12-18 10:01" },
      { path: "./images/depth/d0.png", isDir: false, size: 500, compressedSize: 400, mtime: null },
      { path: "README.md", isDir: false, size: 256, compressedSize: 180, mtime: null },
    ];

    const root = buildArchiveFolderView(entries, "");
    expect(root.dirs.map((d) => d.name)).toEqual(["images"]);
    expect(root.dirs[0].itemCount).toBe(3);
    expect(root.dirs[0].size).toBe(3500);
    expect(root.files.map((f) => f.name)).toEqual(["README.md"]);
    expect(root.crumbs).toEqual([{ label: "根目录", path: "" }]);

    const sub = buildArchiveFolderView(entries, "images");
    expect(sub.dirs.map((d) => d.name)).toEqual(["depth"]);
    expect(sub.files.map((f) => f.name)).toEqual(["frame_2.png", "frame_10.png"]);
    expect(sub.crumbs).toEqual([
      { label: "根目录", path: "" },
      { label: "images", path: "images" },
    ]);
  });

  it("inverse-maps rotated and horizontally flipped screen coordinates to exact source pixels", () => {
    // 100x50 image: top-left (0,0) moves to top-right (nx=1, ny=0) after 90deg CW
    expect(mapTransformedScreenToPixel(0.999, 0.001, 100, 50, 90, false)).toEqual({ px: 0, py: 0 });
    // After flipH then 90deg CW, original top-left (0,0) moves to bottom-right (nx=1, ny=1)
    expect(mapTransformedScreenToPixel(0.999, 0.999, 100, 50, 90, true)).toEqual({ px: 0, py: 0 });
    // After 180deg, original top-left moves to bottom-right
    expect(mapTransformedScreenToPixel(0.999, 0.999, 100, 50, 180, false)).toEqual({ px: 0, py: 0 });
    // After 270deg CW (90deg CCW), original top-left moves to bottom-left (nx=0, ny=1)
    expect(mapTransformedScreenToPixel(0.001, 0.999, 100, 50, 270, false)).toEqual({ px: 0, py: 0 });
  });
});

describe("3D Point Cloud EPC1 Parsing, Inverted Orbit & Picking", () => {
  it("parses EPC1 buffer, applies inverted drag direction, and picks unclipped 3D points", () => {
    const buf = new ArrayBuffer(EPC1_HEADER_BYTES + 2 * EPC1_POINT_STRIDE);
    const dv = new DataView(buf);
    new Uint8Array(buf, 0, 4).set(new TextEncoder().encode("EPC1"));
    dv.setUint32(4, 2, true); // totalPoints
    dv.setUint32(8, 2, true); // pointCount
    dv.setUint32(12, 3, true); // hasIntensity | hasRgb
    dv.setFloat32(16, 0, true); dv.setFloat32(20, 4, true); // x bounds
    dv.setFloat32(24, 0, true); dv.setFloat32(28, 2, true); // y bounds
    dv.setFloat32(32, 0, true); dv.setFloat32(36, 2, true); // z bounds
    dv.setFloat32(40, 0, true); dv.setFloat32(44, 100, true);

    // Point 0 at center (2, 1, 1)
    dv.setFloat32(64, 2, true);
    dv.setFloat32(68, 1, true);
    dv.setFloat32(72, 1, true);
    dv.setFloat32(76, 50, true);
    dv.setUint32(80, 0x00ff8800, true);

    // Point 1 at high Z (2, 1, 2)
    dv.setFloat32(84, 2, true);
    dv.setFloat32(88, 1, true);
    dv.setFloat32(92, 2, true);
    dv.setFloat32(96, 90, true);
    dv.setUint32(100, 0x00112233, true);

    const epc = parseEpc1Buffer(buf);
    expect(epc.pointCount).toBe(2);
    expect(epc.hasIntensity).toBe(true);
    expect(epc.hasRgb).toBe(true);

    // Dragging right (`dx > 0`) decreases yaw for natural inverted orbit feel
    const cam0 = createInitialCamera(epc.bounds);
    const cam1 = orbitCameraRotate(cam0, 50, 20);
    expect(cam1.yaw).toBeLessThan(cam0.yaw);
    expect(cam1.pitch).toBeGreaterThan(cam0.pitch);

    // Point 0 sits right at camera target -> projects to center of viewport (400, 300)
    const mvp = buildViewProjectionMatrix(cam0, 800 / 600);
    const picked = pickNearestPoint(epc, mvp, 400, 300, 800, 600, -1, 1.5, 20);
    expect(picked).toEqual({ x: 2, y: 1, z: 1 });
    // Clipped out by zMaxClip < 1.0 -> should not be picked
    const clipped = pickNearestPoint(epc, mvp, 400, 300, 800, 600, -1, 0.5, 20);
    expect(clipped).toBeNull();
  });

  it("keeps consistent right-vector sign at bottom-up pitch singularity, scales ortho depth by sceneRadius, and ranks perspective picks by linear depth", () => {
    // 1. Verify bottom-up pitch singularity (-1.535 rad) does NOT flip camera right vector vs -1.40 rad
    const camNearPole = { target: { x: 0, y: 0, z: 0 }, yaw: 0.4, pitch: -1.4, distance: 10, ortho: false };
    const camAtPole = { target: { x: 0, y: 0, z: 0 }, yaw: 0.4, pitch: -1.535, distance: 10, ortho: false };
    const mvpNear = buildViewProjectionMatrix(camNearPole, 1, 10);
    const mvpPole = buildViewProjectionMatrix(camAtPole, 1, 10);
    // Point offset along camera right direction (-sin(yaw), cos(yaw), 0) must project to positive X in BOTH!
    const rx = -Math.sin(0.4);
    const ry = Math.cos(0.4);
    const xNear = mvpNear[0] * rx + mvpNear[4] * ry + mvpNear[12];
    const xPole = mvpPole[0] * rx + mvpPole[4] * ry + mvpPole[12];
    expect(xNear).toBeGreaterThan(0);
    expect(xPole).toBeGreaterThan(0);

    // 2. Ortho zoom-in on a large 100m cloud must NOT clip points at z = +20m
    const camOrthoZoomed = { target: { x: 0, y: 0, z: 0 }, yaw: 0, pitch: 1.535, distance: 0.5, ortho: true };
    const mvpOrtho = buildViewProjectionMatrix(camOrthoZoomed, 1, 100);
    const ndcZ = mvpOrtho[2] * 0 + mvpOrtho[6] * 0 + mvpOrtho[10] * 20 + mvpOrtho[14];
    expect(Math.abs(ndcZ)).toBeLessThan(1);

    // 3. Perspective picking selects closer foreground point (linear `cw`) over background point along same ray
    const buf = new ArrayBuffer(EPC1_HEADER_BYTES + 2 * EPC1_POINT_STRIDE);
    const dv = new DataView(buf);
    new Uint8Array(buf, 0, 4).set(new TextEncoder().encode("EPC1"));
    dv.setUint32(4, 2, true);
    dv.setUint32(8, 2, true);
    dv.setUint32(12, 0, true);
    dv.setFloat32(16, -20, true); dv.setFloat32(20, 20, true);
    dv.setFloat32(24, -1, true); dv.setFloat32(28, 1, true);
    dv.setFloat32(32, -1, true); dv.setFloat32(36, 1, true);
    // Far point at (-15, 0, 0) (index 0) and near point at (5, 0, 0) (index 1); camera at (+15, 0, 0) looking at (0,0,0)
    dv.setFloat32(64, -15, true); dv.setFloat32(68, 0, true); dv.setFloat32(72, 0, true);
    dv.setFloat32(84, 5, true); dv.setFloat32(88, 0, true); dv.setFloat32(92, 0, true);
    const epc = parseEpc1Buffer(buf);
    const camFront = { target: { x: 0, y: 0, z: 0 }, yaw: 0, pitch: 0, distance: 15, ortho: false };
    const mvpFront = buildViewProjectionMatrix(camFront, 800 / 600, 20);
    const picked = pickNearestPoint(epc, mvpFront, 400, 300, 800, 600, -10, 10, 14);
    expect(picked).toEqual({ x: 5, y: 0, z: 0 });
  });
});
