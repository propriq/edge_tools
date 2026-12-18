import {
  buildViewProjectionMatrix,
  computeBoundsRadius,
  EPC1_POINT_STRIDE,
  type OrbitCameraState,
  type ParsedEpc1,
  type Vec3,
} from "./pointCloudMath";

export type PointColorMode = "elevation" | "intensity" | "rgb" | "range";

export interface PointCloudRenderParams {
  camera: OrbitCameraState;
  colorMode: PointColorMode;
  pointSize: number;
  zMinClip: number;
  zMaxClip: number;
  showGrid: boolean;
  isLightTheme: boolean;
  measurePoints: Vec3[];
}

const POINT_VS = `#version 300 es
precision highp float;

layout(location = 0) in vec3 aPos;
layout(location = 1) in float aIntensity;
layout(location = 2) in uint aRgb;

uniform mat4 uMvp;
uniform float uPointSize;
uniform int uColorMode;
uniform float uZMin;
uniform float uZMax;
uniform float uZClipMin;
uniform float uZClipMax;
uniform float uIntenMin;
uniform float uIntenMax;
uniform float uMaxRange;

out vec3 vColor;

vec3 turboColormap(float t) {
  float x = clamp(t, 0.0, 1.0);
  vec3 c0 = vec3(0.188, 0.071, 0.231);
  vec3 c1 = vec3(0.255, 0.271, 0.671);
  vec3 c2 = vec3(0.157, 0.580, 0.878);
  vec3 c3 = vec3(0.184, 0.827, 0.525);
  vec3 c4 = vec3(0.722, 0.894, 0.227);
  vec3 c5 = vec3(0.984, 0.604, 0.165);
  vec3 c6 = vec3(0.851, 0.220, 0.141);
  float s = x * 6.0;
  if (s < 1.0) return mix(c0, c1, s);
  if (s < 2.0) return mix(c1, c2, s - 1.0);
  if (s < 3.0) return mix(c2, c3, s - 2.0);
  if (s < 4.0) return mix(c3, c4, s - 3.0);
  if (s < 5.0) return mix(c4, c5, s - 4.0);
  return mix(c5, c6, s - 5.0);
}

void main() {
  if (aPos.z < uZClipMin || aPos.z > uZClipMax) {
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    gl_PointSize = 0.0;
    vColor = vec3(0.0);
    return;
  }

  gl_Position = uMvp * vec4(aPos, 1.0);
  gl_PointSize = uPointSize;

  if (uColorMode == 1) {
    float span = max(0.0001, uIntenMax - uIntenMin);
    float t = clamp((aIntensity - uIntenMin) / span, 0.0, 1.0);
    vec3 base = mix(vec3(0.24, 0.29, 0.38), vec3(0.84, 0.90, 0.98), t);
    vec3 highlight = vec3(1.0, 0.78, 0.24);
    vColor = mix(base, highlight, smoothstep(0.76, 1.0, t));
  } else if (uColorMode == 2) {
    float r = float((aRgb >> 16u) & 255u) / 255.0;
    float g = float((aRgb >> 8u) & 255u) / 255.0;
    float b = float(aRgb & 255u) / 255.0;
    vColor = vec3(r, g, b);
  } else if (uColorMode == 3) {
    float dist = length(aPos);
    float t = 1.0 - clamp(dist / max(1.0, uMaxRange), 0.0, 1.0);
    vColor = turboColormap(0.08 + t * 0.86);
  } else {
    float span = max(0.05, uZMax - uZMin);
    float t = clamp((aPos.z - uZMin) / span, 0.0, 1.0);
    vColor = turboColormap(0.06 + t * 0.88);
  }
}
`;

const POINT_FS = `#version 300 es
precision mediump float;
in vec3 vColor;
out vec4 fragColor;

void main() {
  vec2 d = gl_PointCoord - vec2(0.5);
  if (dot(d, d) > 0.25) discard;
  fragColor = vec4(vColor, 1.0);
}
`;

const LINE_VS = `#version 300 es
precision highp float;
layout(location = 0) in vec3 aPos;
layout(location = 1) in vec4 aCol;
uniform mat4 uMvp;
uniform float uPointSize;
out vec4 vCol;
void main() {
  gl_Position = uMvp * vec4(aPos, 1.0);
  gl_PointSize = uPointSize;
  vCol = aCol;
}
`;

const LINE_FS = `#version 300 es
precision mediump float;
in vec4 vCol;
out vec4 fragColor;
void main() {
  fragColor = vCol;
}
`;

function compileShader(gl: WebGL2RenderingContext, type: number, src: string): WebGLShader {
  const shader = gl.createShader(type);
  if (!shader) throw new Error("创建 WebGL 着色器失败");
  gl.shaderSource(shader, src);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(shader) ?? "unknown error";
    gl.deleteShader(shader);
    throw new Error(`着色器编译失败: ${log}`);
  }
  return shader;
}

function linkProgram(gl: WebGL2RenderingContext, vsSrc: string, fsSrc: string): WebGLProgram {
  const vs = compileShader(gl, gl.VERTEX_SHADER, vsSrc);
  const fs = compileShader(gl, gl.FRAGMENT_SHADER, fsSrc);
  const prog = gl.createProgram();
  if (!prog) throw new Error("创建 WebGL 着色程序失败");
  gl.attachShader(prog, vs);
  gl.attachShader(prog, fs);
  gl.linkProgram(prog);
  gl.deleteShader(vs);
  gl.deleteShader(fs);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
    const log = gl.getProgramInfoLog(prog) ?? "unknown error";
    gl.deleteProgram(prog);
    throw new Error(`着色程序链接失败: ${log}`);
  }
  return prog;
}

export class PointCloudGlRenderer {
  private gl: WebGL2RenderingContext;
  private pointProg: WebGLProgram;
  private lineProg: WebGLProgram;
  private pointVao: WebGLVertexArrayObject;
  private pointVbo: WebGLBuffer;
  private gridVao: WebGLVertexArrayObject;
  private gridVbo: WebGLBuffer;
  private gridVertexCount = 0;
  private axisVao: WebGLVertexArrayObject;
  private axisVbo: WebGLBuffer;
  private measureVao: WebGLVertexArrayObject;
  private measureVbo: WebGLBuffer;

  private epc: ParsedEpc1;
  private maxRange: number;
  private sceneRadius: number;
  private origin: Vec3;
  private cssWidth = 0;
  private cssHeight = 0;
  private disposed = false;

  // Cached uniform locations
  private uMvp: WebGLUniformLocation | null;
  private uPointSize: WebGLUniformLocation | null;
  private uColorMode: WebGLUniformLocation | null;
  private uZMin: WebGLUniformLocation | null;
  private uZMax: WebGLUniformLocation | null;
  private uZClipMin: WebGLUniformLocation | null;
  private uZClipMax: WebGLUniformLocation | null;
  private uIntenMin: WebGLUniformLocation | null;
  private uIntenMax: WebGLUniformLocation | null;
  private uMaxRange: WebGLUniformLocation | null;
  private uLineMvp: WebGLUniformLocation | null;
  private uLinePointSize: WebGLUniformLocation | null;

  constructor(private canvas: HTMLCanvasElement, epc: ParsedEpc1) {
    const gl = canvas.getContext("webgl2", {
      antialias: true,
      alpha: false,
      powerPreference: "high-performance",
      preserveDrawingBuffer: false,
    });
    if (!gl) {
      throw new Error("当前环境不支持 WebGL2 硬件加速，无法渲染 3D 点云");
    }
    this.gl = gl;
    this.epc = epc;

    const b = epc.bounds;
    this.sceneRadius = computeBoundsRadius(b);
    const cx = (b.minX + b.maxX) * 0.5;
    const cy = (b.minY + b.maxY) * 0.5;
    const cz = (b.minZ + b.maxZ) * 0.5;
    // Recenter GPU coordinates around centroid for large-offset UTM / GPS maps (> 500m from origin)
    // to eliminate f32 vertex jitter while keeping local-frame LiDAR scans anchored at (0, 0, 0).
    const farFromOrigin = Math.hypot(cx, cy, cz) > 500;
    this.origin = farFromOrigin ? { x: cx, y: cy, z: cz } : { x: 0, y: 0, z: 0 };

    const relMinX = b.minX - this.origin.x;
    const relMaxX = b.maxX - this.origin.x;
    const relMinY = b.minY - this.origin.y;
    const relMaxY = b.maxY - this.origin.y;
    const relMinZ = b.minZ - this.origin.z;
    const relMaxZ = b.maxZ - this.origin.z;
    this.maxRange = Math.max(
      1.0,
      Math.hypot(
        Math.max(Math.abs(relMinX), Math.abs(relMaxX)),
        Math.max(Math.abs(relMinY), Math.abs(relMaxY)),
        Math.max(Math.abs(relMinZ), Math.abs(relMaxZ)),
      ),
    );

    this.pointProg = linkProgram(gl, POINT_VS, POINT_FS);
    this.lineProg = linkProgram(gl, LINE_VS, LINE_FS);

    this.uMvp = gl.getUniformLocation(this.pointProg, "uMvp");
    this.uPointSize = gl.getUniformLocation(this.pointProg, "uPointSize");
    this.uColorMode = gl.getUniformLocation(this.pointProg, "uColorMode");
    this.uZMin = gl.getUniformLocation(this.pointProg, "uZMin");
    this.uZMax = gl.getUniformLocation(this.pointProg, "uZMax");
    this.uZClipMin = gl.getUniformLocation(this.pointProg, "uZClipMin");
    this.uZClipMax = gl.getUniformLocation(this.pointProg, "uZClipMax");
    this.uIntenMin = gl.getUniformLocation(this.pointProg, "uIntenMin");
    this.uIntenMax = gl.getUniformLocation(this.pointProg, "uIntenMax");
    this.uMaxRange = gl.getUniformLocation(this.pointProg, "uMaxRange");
    this.uLineMvp = gl.getUniformLocation(this.lineProg, "uMvp");
    this.uLinePointSize = gl.getUniformLocation(this.lineProg, "uPointSize");

    // Upload interleaved EPC1 point cloud buffer (zero-copy for local frames, centroid-shifted for UTM)
    this.pointVao = gl.createVertexArray()!;
    this.pointVbo = gl.createBuffer()!;
    gl.bindVertexArray(this.pointVao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.pointVbo);
    if (farFromOrigin) {
      const shiftedBytes = new Uint8Array(epc.pointBytes);
      const shiftedFloats = new Float32Array(
        shiftedBytes.buffer,
        shiftedBytes.byteOffset,
        epc.pointCount * 5,
      );
      const { x: ox, y: oy, z: oz } = this.origin;
      for (let i = 0; i < epc.pointCount; i++) {
        const base = i * 5;
        shiftedFloats[base] -= ox;
        shiftedFloats[base + 1] -= oy;
        shiftedFloats[base + 2] -= oz;
      }
      gl.bufferData(gl.ARRAY_BUFFER, shiftedBytes, gl.STATIC_DRAW);
    } else {
      gl.bufferData(gl.ARRAY_BUFFER, epc.pointBytes, gl.STATIC_DRAW);
    }
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 3, gl.FLOAT, false, EPC1_POINT_STRIDE, 0);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 1, gl.FLOAT, false, EPC1_POINT_STRIDE, 12);
    gl.enableVertexAttribArray(2);
    gl.vertexAttribIPointer(2, 1, gl.UNSIGNED_INT, EPC1_POINT_STRIDE, 16);

    // Build ground reference grid & XYZ axes
    this.gridVao = gl.createVertexArray()!;
    this.gridVbo = gl.createBuffer()!;
    this.buildGridBuffer(false);

    this.axisVao = gl.createVertexArray()!;
    this.axisVbo = gl.createBuffer()!;
    this.buildAxisBuffer();

    this.measureVao = gl.createVertexArray()!;
    this.measureVbo = gl.createBuffer()!;
    gl.bindVertexArray(this.measureVao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.measureVbo);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 28, 0);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 4, gl.FLOAT, false, 28, 12);

    gl.bindVertexArray(null);
    gl.enable(gl.DEPTH_TEST);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
  }

  getOriginOffset(): Vec3 {
    return this.origin;
  }

  getSceneRadius(): number {
    return this.sceneRadius;
  }

  setViewportSize(cssW: number, cssH: number) {
    this.cssWidth = cssW;
    this.cssHeight = cssH;
  }

  private lastGridLight: boolean | null = null;

  private buildGridBuffer(isLight: boolean) {
    if (this.lastGridLight === isLight) return;
    this.lastGridLight = isLight;
    const gl = this.gl;
    const b = this.epc.bounds;
    const minX = b.minX - this.origin.x;
    const maxX = b.maxX - this.origin.x;
    const minY = b.minY - this.origin.y;
    const maxY = b.maxY - this.origin.y;
    const minZ = b.minZ - this.origin.z;
    const maxZ = b.maxZ - this.origin.z;
    const span = Math.max(4, Math.max(maxX - minX, maxY - minY));
    const step = span > 80 ? 10 : span > 30 ? 5 : span > 12 ? 2 : 1;
    const half = Math.ceil((span * 0.75) / step) * step;
    const cx = Math.round(((minX + maxX) * 0.5) / step) * step;
    const cy = Math.round(((minY + maxY) * 0.5) / step) * step;
    const gridZ = minZ <= 0.1 && maxZ >= -0.1 ? 0 : minZ;

    const verts: number[] = [];
    const col: [number, number, number, number] = isLight
      ? [0.15, 0.18, 0.24, 0.14]
      : [1.0, 1.0, 1.0, 0.085];
    const majorCol: [number, number, number, number] = isLight
      ? [0.15, 0.18, 0.24, 0.24]
      : [1.0, 1.0, 1.0, 0.16];

    const pushLine = (x1: number, y1: number, x2: number, y2: number, major: boolean) => {
      const c = major ? majorCol : col;
      verts.push(x1, y1, gridZ, c[0], c[1], c[2], c[3]);
      verts.push(x2, y2, gridZ, c[0], c[1], c[2], c[3]);
    };

    const count = Math.min(40, Math.round(half / step));
    for (let i = -count; i <= count; i++) {
      const off = i * step;
      const major = i % 5 === 0;
      pushLine(cx - count * step, cy + off, cx + count * step, cy + off, major);
      pushLine(cx + off, cy - count * step, cx + off, cy + count * step, major);
    }

    this.gridVertexCount = verts.length / 7;
    gl.bindVertexArray(this.gridVao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.gridVbo);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(verts), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 28, 0);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 4, gl.FLOAT, false, 28, 12);
    gl.bindVertexArray(null);
  }

  private buildAxisBuffer() {
    const gl = this.gl;
    const b = this.epc.bounds;
    const len = Math.max(0.6, Math.min(4.0, Math.hypot(b.maxX - b.minX, b.maxY - b.minY) * 0.12));
    const ax = 0;
    const ay = 0;
    const az =
      this.origin.x !== 0 || this.origin.y !== 0 || this.origin.z !== 0
        ? b.minZ - this.origin.z
        : 0;
    const verts = new Float32Array([
      // X axis (red)
      ax, ay, az, 0.92, 0.30, 0.32, 0.95,
      ax + len, ay, az, 0.92, 0.30, 0.32, 0.95,
      // Y axis (green)
      ax, ay, az, 0.18, 0.78, 0.49, 0.95,
      ax, ay + len, az, 0.18, 0.78, 0.49, 0.95,
      // Z axis (blue)
      ax, ay, az, 0.30, 0.52, 1.0, 0.95,
      ax, ay, az + len, 0.30, 0.52, 1.0, 0.95,
    ]);
    gl.bindVertexArray(this.axisVao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.axisVbo);
    gl.bufferData(gl.ARRAY_BUFFER, verts, gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 28, 0);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 4, gl.FLOAT, false, 28, 12);
    gl.bindVertexArray(null);
  }

  resize(): { width: number; height: number } {
    let rw = this.cssWidth;
    let rh = this.cssHeight;
    if (rw <= 0 || rh <= 0) {
      const rect = this.canvas.getBoundingClientRect();
      rw = rect.width;
      rh = rect.height;
      this.cssWidth = rw;
      this.cssHeight = rh;
    }
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = Math.max(1, Math.floor(rw * dpr));
    const h = Math.max(1, Math.floor(rh * dpr));
    if (this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas.width = w;
      this.canvas.height = h;
    }
    return { width: rw, height: rh };
  }

  render(params: PointCloudRenderParams): Float32Array {
    const gl = this.gl;
    if (this.disposed) return new Float32Array(16);

    this.resize();
    this.buildGridBuffer(params.isLightTheme);

    const w = this.canvas.width;
    const h = this.canvas.height;
    gl.viewport(0, 0, w, h);

    if (params.isLightTheme) {
      gl.clearColor(0.925, 0.932, 0.948, 1.0);
    } else {
      gl.clearColor(0.055, 0.064, 0.086, 1.0);
    }
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);

    const relCam: OrbitCameraState = {
      ...params.camera,
      target: {
        x: params.camera.target.x - this.origin.x,
        y: params.camera.target.y - this.origin.y,
        z: params.camera.target.z - this.origin.z,
      },
    };
    const mvp = buildViewProjectionMatrix(relCam, w / Math.max(1, h), this.sceneRadius);
    const dpr = Math.min(window.devicePixelRatio || 1, 2);

    // 1. Reference ground grid & XYZ axes (translucent lines -> BLEND enabled)
    if (params.showGrid) {
      gl.enable(gl.BLEND);
      gl.useProgram(this.lineProg);
      gl.uniformMatrix4fv(this.uLineMvp, false, mvp);
      gl.uniform1f(this.uLinePointSize, 1.0);
      gl.bindVertexArray(this.gridVao);
      gl.drawArrays(gl.LINES, 0, this.gridVertexCount);

      gl.bindVertexArray(this.axisVao);
      gl.drawArrays(gl.LINES, 0, 6);
    }

    // 2. Point cloud (opaque circular discs -> BLEND disabled to avoid depth-buffer halo rings!)
    gl.disable(gl.BLEND);
    gl.useProgram(this.pointProg);
    gl.uniformMatrix4fv(this.uMvp, false, mvp);
    gl.uniform1f(this.uPointSize, params.pointSize * dpr);
    const modeInt =
      params.colorMode === "intensity"
        ? 1
        : params.colorMode === "rgb"
          ? 2
          : params.colorMode === "range"
            ? 3
            : 0;
    gl.uniform1i(this.uColorMode, modeInt);
    gl.uniform1f(this.uZMin, this.epc.bounds.minZ - this.origin.z);
    gl.uniform1f(this.uZMax, this.epc.bounds.maxZ - this.origin.z);
    gl.uniform1f(this.uZClipMin, params.zMinClip - this.origin.z);
    gl.uniform1f(this.uZClipMax, params.zMaxClip - this.origin.z);
    gl.uniform1f(this.uIntenMin, this.epc.intensityMin);
    gl.uniform1f(this.uIntenMax, this.epc.intensityMax);
    gl.uniform1f(this.uMaxRange, this.maxRange);

    gl.bindVertexArray(this.pointVao);
    gl.drawArrays(gl.POINTS, 0, this.epc.pointCount);

    // 3. Measurement markers & connecting segment (drawn on top of depth buffer)
    if (params.measurePoints.length > 0) {
      gl.disable(gl.DEPTH_TEST);
      gl.enable(gl.BLEND);
      gl.useProgram(this.lineProg);
      gl.uniformMatrix4fv(this.uLineMvp, false, mvp);
      gl.uniform1f(this.uLinePointSize, 10.0 * dpr);
      const pts = params.measurePoints;
      const verts: number[] = [];
      for (const p of pts) {
        verts.push(
          p.x - this.origin.x,
          p.y - this.origin.y,
          p.z - this.origin.z,
          1.0,
          0.80,
          0.20,
          1.0,
        );
      }
      gl.bindVertexArray(this.measureVao);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.measureVbo);
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(verts), gl.DYNAMIC_DRAW);
      if (pts.length >= 2) {
        gl.drawArrays(gl.LINES, 0, 2);
      }
      gl.drawArrays(gl.POINTS, 0, pts.length);
      gl.enable(gl.DEPTH_TEST);
    }

    gl.bindVertexArray(null);
    return mvp;
  }

  capturePngBlob(params: PointCloudRenderParams): Promise<Blob | null> {
    if (this.disposed) return Promise.resolve(null);
    this.render(params);
    this.gl.finish();
    return new Promise((resolve) => this.canvas.toBlob((b) => resolve(b), "image/png"));
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    const gl = this.gl;
    gl.deleteBuffer(this.pointVbo);
    gl.deleteVertexArray(this.pointVao);
    gl.deleteBuffer(this.gridVbo);
    gl.deleteVertexArray(this.gridVao);
    gl.deleteBuffer(this.axisVbo);
    gl.deleteVertexArray(this.axisVao);
    gl.deleteBuffer(this.measureVbo);
    gl.deleteVertexArray(this.measureVao);
    gl.deleteProgram(this.pointProg);
    gl.deleteProgram(this.lineProg);
  }
}
