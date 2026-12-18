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
