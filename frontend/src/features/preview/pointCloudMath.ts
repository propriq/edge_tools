import type { PointCloudBounds } from "../../core/types";

export const EPC1_HEADER_BYTES = 64;
export const EPC1_POINT_STRIDE = 20; // x:f32, y:f32, z:f32, intensity:f32, rgb:u32

export interface ParsedEpc1 {
  totalPoints: number;
  pointCount: number;
  hasIntensity: boolean;
  hasRgb: boolean;
  bounds: PointCloudBounds;
  intensityMin: number;
  intensityMax: number;
  /** Raw interleaved point buffer ready for zero-copy `gl.bufferData` */
  pointBytes: Uint8Array;
  /** Float32 view (5 floats per point; index 0=x, 1=y, 2=z, 3=intensity) */
  pointFloats: Float32Array;
}

export function parseEpc1Buffer(buffer: ArrayBuffer): ParsedEpc1 {
  if (buffer.byteLength < EPC1_HEADER_BYTES) {
    throw new Error("无效的 EPC1 点云数据流（头长度不足）");
  }
  const magic = new TextDecoder().decode(new Uint8Array(buffer, 0, 4));
  if (magic !== "EPC1") {
    throw new Error(`无效的 EPC1 魔数: ${magic}`);
  }
  const view = new DataView(buffer);
  const totalPoints = view.getUint32(4, true);
  const pointCount = view.getUint32(8, true);
  const flags = view.getUint32(12, true);
  const bounds: PointCloudBounds = {
    minX: view.getFloat32(16, true),
    maxX: view.getFloat32(20, true),
    minY: view.getFloat32(24, true),
    maxY: view.getFloat32(28, true),
    minZ: view.getFloat32(32, true),
    maxZ: view.getFloat32(36, true),
  };
  const intensityMin = view.getFloat32(40, true);
  const intensityMax = view.getFloat32(44, true);

  const expectedBody = pointCount * EPC1_POINT_STRIDE;
  if (buffer.byteLength < EPC1_HEADER_BYTES + expectedBody) {
    throw new Error("点云数据流不完整");
  }
  const pointBytes = new Uint8Array(buffer, EPC1_HEADER_BYTES, expectedBody);
  const pointFloats = new Float32Array(buffer, EPC1_HEADER_BYTES, pointCount * 5);

  return {
    totalPoints,
    pointCount,
    hasIntensity: (flags & 1) !== 0,
    hasRgb: (flags & 2) !== 0,
    bounds,
    intensityMin,
    intensityMax,
    pointBytes,
    pointFloats,
  };
}

export interface Vec3 {
  x: number;
  y: number;
  z: number;
}

export interface OrbitCameraState {
  target: Vec3;
  /** Azimuth angle around Z-up axis in radians */
  yaw: number;
  /** Elevation angle above XY plane in radians (-1.54..1.54) */
  pitch: number;
  /** Distance from target */
  distance: number;
  /** True for top-down orthographic inspection */
  ortho: boolean;
}

export function computeBoundsRadius(bounds: PointCloudBounds): number {
  const dx = bounds.maxX - bounds.minX;
  const dy = bounds.maxY - bounds.minY;
  const dz = bounds.maxZ - bounds.minZ;
  return Math.max(0.5, Math.hypot(dx, dy, dz) * 0.5);
}

export function createInitialCamera(bounds: PointCloudBounds): OrbitCameraState {
  const cx = (bounds.minX + bounds.maxX) * 0.5;
  const cy = (bounds.minY + bounds.maxY) * 0.5;
  const cz = (bounds.minZ + bounds.maxZ) * 0.5;
  const radius = computeBoundsRadius(bounds);
  return {
    target: { x: cx, y: cy, z: cz },
    yaw: -Math.PI * 0.25,
    pitch: 0.46,
    distance: radius * 2.35,
    ortho: false,
  };
}

/**
 * Applies natural inverted-orbit drag rotation (CloudCompare / Blender / RViz feel):
 * dragging right rotates the scene face clockwise to the right (`yaw -= dx`),
 * dragging down tilts the camera up to look down from above (`pitch += dy`).
 */
export function orbitCameraRotate(
  cam: OrbitCameraState,
  dxPx: number,
  dyPx: number,
  sensitivity = 0.0068,
): OrbitCameraState {
  const nextYaw = cam.yaw - dxPx * sensitivity;
  const nextPitch = Math.max(-1.54, Math.min(1.54, cam.pitch + dyPx * sensitivity));
  return {
    ...cam,
    yaw: nextYaw,
    pitch: nextPitch,
    ortho: false,
  };
}

/**
 * Pans camera target smoothly in the current screen plane.
 */
export function orbitCameraPan(
  cam: OrbitCameraState,
  dxPx: number,
  dyPx: number,
  viewportHeight: number,
): OrbitCameraState {
  const h = Math.max(100, viewportHeight);
  // Match exact screen-plane world span: `2 * tan(fov/2)` for 48° perspective, `2 * 0.52` for ortho
  const worldHeight = cam.ortho ? cam.distance * 1.04 : cam.distance * 2 * Math.tan((24 * Math.PI) / 180);
  const scale = worldHeight / h;
  const cy = Math.cos(cam.yaw);
  const sy = Math.sin(cam.yaw);
  const cp = Math.cos(cam.pitch);
  const sp = Math.sin(cam.pitch);

  // Camera right vector (perpendicular to view dir on XY plane)
  const rx = -sy;
  const ry = cy;
  // Camera screen-up vector
  const ux = -sp * cy;
  const uy = -sp * sy;
  const uz = cp;

  return {
    ...cam,
    target: {
      x: cam.target.x + (-dxPx * rx + dyPx * ux) * scale,
      y: cam.target.y + (-dxPx * ry + dyPx * uy) * scale,
      z: cam.target.z + dyPx * uz * scale,
    },
  };
}

export function orbitCameraZoom(
  cam: OrbitCameraState,
  deltaY: number,
  sceneRadius = 10,
): OrbitCameraState {
  const clamped = Math.max(-240, Math.min(240, deltaY));
  const factor = Math.pow(1.0016, clamped);
  const minDist = Math.max(0.05, Math.min(0.15, sceneRadius * 0.002));
  const maxDist = Math.max(5000, sceneRadius * 16);
  return {
    ...cam,
    distance: Math.max(minDist, Math.min(maxDist, cam.distance * factor)),
  };
}

/**
 * Computes column-major 4x4 View-Projection matrix for Z-up robotics coordinates.
 */
export function buildViewProjectionMatrix(
  cam: OrbitCameraState,
  aspect: number,
  sceneRadius = 10,
): Float32Array {
  const safeAspect = Math.max(0.1, aspect);
  const cy = Math.cos(cam.yaw);
  const sy = Math.sin(cam.yaw);
  const cp = Math.cos(cam.pitch);
  const sp = Math.sin(cam.pitch);

  const eyeX = cam.target.x + cam.distance * cp * cy;
  const eyeY = cam.target.y + cam.distance * cp * sy;
  const eyeZ = cam.target.z + cam.distance * sp;

  // Forward (from eye to target)
  let fx = cam.target.x - eyeX;
  let fy = cam.target.y - eyeY;
  let fz = cam.target.z - eyeZ;
  const flen = Math.hypot(fx, fy, fz) || 1;
  fx /= flen;
  fy /= flen;
  fz /= flen;

  // Up reference (handle BOTH top-down and bottom-up singularities smoothly without flipping right vector)
  let upX = 0;
  let upY = 0;
  let upZ = 1;
  if (Math.abs(fz) > 0.995) {
    const sign = fz > 0 ? 1 : -1;
    upX = sign * cy;
    upY = sign * sy;
    upZ = 0;
  }

  // Right = normalize(cross(f, up))
  let rx = fy * upZ - fz * upY;
  let ry = fz * upX - fx * upZ;
  let rz = fx * upY - fy * upX;
  const rlen = Math.hypot(rx, ry, rz) || 1;
  rx /= rlen;
  ry /= rlen;
  rz /= rlen;

  // True Up = cross(right, f)
  const ux = ry * fz - rz * fy;
  const uy = rz * fx - rx * fz;
  const uz = rx * fy - ry * fx;

  // View matrix (column-major)
  const view = new Float32Array([
    rx, ux, -fx, 0,
    ry, uy, -fy, 0,
    rz, uz, -fz, 0,
    -(rx * eyeX + ry * eyeY + rz * eyeZ),
    -(ux * eyeX + uy * eyeY + uz * eyeZ),
    fx * eyeX + fy * eyeY + fz * eyeZ,
    1,
  ]);

  let proj: Float32Array;
  const rSafe = Math.max(1, sceneRadius);
  if (cam.ortho) {
    const halfH = Math.max(0.05, cam.distance * 0.52);
    const halfW = halfH * safeAspect;
    const zSpan = Math.max(cam.distance * 10, rSafe * 4);
    const near = -zSpan;
    const far = zSpan;
    const rl = 1 / (2 * halfW);
    const tb = 1 / (2 * halfH);
    const fn = 1 / (far - near);
    proj = new Float32Array([
      2 * rl, 0, 0, 0,
      0, 2 * tb, 0, 0,
      0, 0, -2 * fn, 0,
      0, 0, -(far + near) * fn, 1,
    ]);
  } else {
    const fovRad = (48 * Math.PI) / 180;
    const f = 1 / Math.tan(fovRad * 0.5);
    const near = Math.max(0.02, Math.min(cam.distance * 0.005, rSafe * 0.01));
    const far = Math.max(200, cam.distance * 40, rSafe * 20);
    const nf = 1 / (near - far);
    proj = new Float32Array([
      f / safeAspect, 0, 0, 0,
      0, f, 0, 0,
      0, 0, (far + near) * nf, -1,
      0, 0, 2 * far * near * nf, 0,
    ]);
  }

  return multiplyMat4(proj, view);
}

function multiplyMat4(a: Float32Array, b: Float32Array): Float32Array {
  const out = new Float32Array(16);
  for (let col = 0; col < 4; col++) {
    const b0 = b[col * 4];
    const b1 = b[col * 4 + 1];
    const b2 = b[col * 4 + 2];
    const b3 = b[col * 4 + 3];
    out[col * 4] = a[0] * b0 + a[4] * b1 + a[8] * b2 + a[12] * b3;
    out[col * 4 + 1] = a[1] * b0 + a[5] * b1 + a[9] * b2 + a[13] * b3;
    out[col * 4 + 2] = a[2] * b0 + a[6] * b1 + a[10] * b2 + a[14] * b3;
    out[col * 4 + 3] = a[3] * b0 + a[7] * b1 + a[11] * b2 + a[15] * b3;
  }
  return out;
}

/**
 * Picks the closest visible 3D point within `maxRadiusPx` of a screen click `(clickX, clickY)`
 * respecting active Z-slice clipping bounds.
 */
export function pickNearestPoint(
  epc: ParsedEpc1,
  mvp: Float32Array,
  clickX: number,
  clickY: number,
  viewportW: number,
  viewportH: number,
  zMinClip: number,
  zMaxClip: number,
  maxRadiusPx = 14,
  originOffset: Vec3 = { x: 0, y: 0, z: 0 },
): Vec3 | null {
  const floats = epc.pointFloats;
  const count = epc.pointCount;
  const m0 = mvp[0], m1 = mvp[1], m2 = mvp[2], m3 = mvp[3];
  const m4 = mvp[4], m5 = mvp[5], m6 = mvp[6], m7 = mvp[7];
  const m8 = mvp[8], m9 = mvp[9], m10 = mvp[10], m11 = mvp[11];
  const m12 = mvp[12], m13 = mvp[13], m14 = mvp[14], m15 = mvp[15];

  const ox = originOffset.x;
  const oy = originOffset.y;
  const oz = originOffset.z;
  const r2Max = maxRadiusPx * maxRadiusPx;
  const tightR2 = Math.min(r2Max, 36); // 6px inner cone prioritizes true foreground linear depth
  let bestTightDepth = Infinity;
  let bestTightIdx = -1;
  let bestLooseD2 = Infinity;
  let bestLooseDepth = Infinity;
  let bestLooseIdx = -1;

  for (let i = 0; i < count; i++) {
    const base = i * 5;
    const wx = floats[base];
    const wy = floats[base + 1];
    const wz = floats[base + 2];
    if (wz < zMinClip || wz > zMaxClip) continue;

    const x = wx - ox;
    const y = wy - oy;
    const z = wz - oz;

    const cw = m3 * x + m7 * y + m11 * z + m15;
    if (cw <= 1e-5) continue;
    const invW = 1 / cw;
    const ndcX = (m0 * x + m4 * y + m8 * z + m12) * invW;
    const ndcY = (m1 * x + m5 * y + m9 * z + m13) * invW;
    const ndcZ = (m2 * x + m6 * y + m10 * z + m14) * invW;
    if (ndcX < -1 || ndcX > 1 || ndcY < -1 || ndcY > 1 || ndcZ < -1 || ndcZ > 1) continue;

    const sx = (ndcX * 0.5 + 0.5) * viewportW;
    const sy = (0.5 - ndcY * 0.5) * viewportH;
    const d2 = (sx - clickX) * (sx - clickX) + (sy - clickY) * (sy - clickY);
    if (d2 <= r2Max) {
      // In perspective, `cw` is exact linear eye-space depth; in ortho `cw === 1` so fall back to `ndcZ`.
      const linearDepth = Math.abs(cw - 1) > 1e-4 ? cw : ndcZ;
      if (d2 <= tightR2) {
        if (linearDepth < bestTightDepth) {
          bestTightDepth = linearDepth;
          bestTightIdx = base;
        }
      } else if (
        d2 < bestLooseD2 - 4 ||
        (Math.abs(d2 - bestLooseD2) <= 4 && linearDepth < bestLooseDepth)
      ) {
        bestLooseD2 = d2;
        bestLooseDepth = linearDepth;
        bestLooseIdx = base;
      }
    }
  }

  const chosen = bestTightIdx >= 0 ? bestTightIdx : bestLooseIdx;
  if (chosen < 0) return null;
  return {
    x: floats[chosen],
    y: floats[chosen + 1],
    z: floats[chosen + 2],
  };
}
