import { resolveWeight } from "../text/fonts";
import type { RunCache } from "../text/run-cache";

export interface ChartImage {
  width: number;
  height: number;
  data: Uint8Array;
}

type Matrix = [number, number, number, number, number, number];

type StyleColor = [number, number, number, number];

interface GradientStop {
  offset: number;
  color: StyleColor;
}

class NativeGradient {
  stops: GradientStop[] = [];
  constructor(readonly kind: "linear" | "radial", readonly x0: number, readonly y0: number,
    readonly r0: number, readonly x1: number, readonly y1: number, readonly r1: number) {}
  addColorStop(offset: number, color: string): void {
    this.stops.push({ offset: Math.max(0, Math.min(1, offset)), color: parseColor(color) });
    this.stops.sort((a, b) => a.offset - b.offset);
  }
}

class NativePattern {
  constructor(readonly image: unknown, readonly repetition: string) {}
}

type FillStyle = string | NativeGradient | NativePattern;

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

interface PathCmd {
  op: "M" | "L" | "C" | "Q" | "A" | "E" | "R" | "Z";
  v: number[];
}

interface Subpath {
  pts: number[];
  closed: boolean;
}

interface State {
  m: Matrix;
  clip: Uint8Array | null;
  fillStyle: FillStyle;
  strokeStyle: FillStyle;
  lineWidth: number;
  lineCap: CanvasLineCap;
  lineJoin: CanvasLineJoin;
  miterLimit: number;
  globalAlpha: number;
  globalCompositeOperation: string;
  font: string;
  textAlign: CanvasTextAlign;
  textBaseline: CanvasTextBaseline;
  lineDash: number[];
  lineDashOffset: number;
  shadowBlur: number;
  shadowOffsetX: number;
  shadowOffsetY: number;
  shadowColor: string;
}

let chartRunCache: RunCache | null = null;

export function setChartRunCache(cache: RunCache | null): void {
  chartRunCache = cache;
}

function ident(): Matrix {
  return [1, 0, 0, 1, 0, 0];
}

function multiply(a: Matrix, b: Matrix): Matrix {
  return [
    a[0] * b[0] + a[2] * b[1],
    a[1] * b[0] + a[3] * b[1],
    a[0] * b[2] + a[2] * b[3],
    a[1] * b[2] + a[3] * b[3],
    a[0] * b[4] + a[2] * b[5] + a[4],
    a[1] * b[4] + a[3] * b[5] + a[5],
  ];
}

function invert(m: Matrix): Matrix {
  const det = m[0] * m[3] - m[1] * m[2] || 1;
  return [
    m[3] / det,
    -m[1] / det,
    -m[2] / det,
    m[0] / det,
    (m[2] * m[5] - m[3] * m[4]) / det,
    (m[1] * m[4] - m[0] * m[5]) / det,
  ];
}

function tx(m: Matrix, x: number, y: number): [number, number] {
  return [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
}

function scaleOf(m: Matrix): number {
  const a = Math.hypot(m[0], m[1]);
  const b = Math.hypot(m[2], m[3]);
  return Math.max(0.01, (a + b) / 2);
}

export function parseColor(input: string | undefined | null): StyleColor {
  if (!input) return [0, 0, 0, 0];
  const s = input.trim().toLowerCase();
  const named: Record<string, string> = {
    transparent: "#00000000", white: "#ffffff", black: "#000000", red: "#ff0000",
    green: "#008000", blue: "#0000ff", gray: "#808080", grey: "#808080",
    orange: "#ffa500", yellow: "#ffff00", purple: "#800080", pink: "#ffc0cb",
  };
  const hex = named[s] ?? s;
  if (hex[0] === "#") {
    const h = hex.slice(1);
    if (h.length === 3 || h.length === 4) {
      const r = parseInt(h[0]! + h[0]!, 16) / 255;
      const g = parseInt(h[1]! + h[1]!, 16) / 255;
      const b = parseInt(h[2]! + h[2]!, 16) / 255;
      const a = h.length === 4 ? parseInt(h[3]! + h[3]!, 16) / 255 : 1;
      return [r, g, b, a];
    }
    if (h.length >= 6) {
      return [
        parseInt(h.slice(0, 2), 16) / 255,
        parseInt(h.slice(2, 4), 16) / 255,
        parseInt(h.slice(4, 6), 16) / 255,
        h.length >= 8 ? parseInt(h.slice(6, 8), 16) / 255 : 1,
      ];
    }
  }
  const m = /^rgba?\(([^)]+)\)$/.exec(s);
  if (m) {
    const parts = m[1]!.split(",").map(p => p.trim());
    const chan = (v: string) => v.endsWith("%") ? Number(v.slice(0, -1)) / 100 : Number(v) / 255;
    return [
      chan(parts[0] ?? "0"),
      chan(parts[1] ?? "0"),
      chan(parts[2] ?? "0"),
      parts[3] === undefined ? 1 : Number(parts[3]),
    ];
  }
  return [0, 0, 0, 1];
}

function colorBytes(c: StyleColor): [number, number, number, number] {
  return [
    Math.max(0, Math.min(255, Math.round(c[0] * 255))),
    Math.max(0, Math.min(255, Math.round(c[1] * 255))),
    Math.max(0, Math.min(255, Math.round(c[2] * 255))),
    Math.max(0, Math.min(1, c[3])),
  ] as unknown as [number, number, number, number];
}

function cloneStyle(style: FillStyle): FillStyle {
  if (typeof style === "string") return style;
  return style;
}

function cloneState(s: State): State {
  return {
    ...s,
    m: [...s.m] as Matrix,
    fillStyle: cloneStyle(s.fillStyle),
    strokeStyle: cloneStyle(s.strokeStyle),
    lineDash: [...s.lineDash],
  };
}

function parseFont(font: string): { face: string; size: number } {
  const sizeM = /(?:^|\s)([0-9]+(?:\.[0-9]+)?)px(?:\s|$)/.exec(font);
  const size = sizeM ? Number(sizeM[1]) : 12;
  let weight = 400;
  if (/\b(bold|700|800|900)\b/i.test(font)) weight = 700;
  else if (/\b(600|semibold|semi-bold)\b/i.test(font)) weight = 600;
  else if (/\b(500|medium)\b/i.test(font)) weight = 500;
  const italic = /\bitalic\b|\boblique\b/i.test(font);
  const family = /mono|jetbrains/i.test(font) ? "jetbrains" : "inter";
  return { face: `${family}:${resolveWeight(family, weight)}:${italic ? "italic" : "normal"}`, size };
}

function distToSegment(px: number, py: number, x1: number, y1: number, x2: number, y2: number): number {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const len2 = dx * dx + dy * dy;
  const t = len2 <= 1e-9 ? 0 : Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / len2));
  const x = x1 + dx * t;
  const y = y1 + dy * t;
  return Math.hypot(px - x, py - y);
}

export class NativeCanvas {
  readonly nodeName = "CANVAS";
  readonly style: Record<string, string> = {};
  private backingWidth = 1;
  private backingHeight = 1;
  private ctx: NativeCanvasContext | null = null;

  constructor(width = 1, height = 1, private textScaleDpr = 1) {
    this.width = width;
    this.height = height;
  }

  get width(): number {
    return this.backingWidth;
  }

  set width(w: number) {
    this.backingWidth = Math.max(1, Math.ceil(Number(w) || 1));
    this.ctx?.resize(this.backingWidth, this.backingHeight);
  }

  get height(): number {
    return this.backingHeight;
  }

  set height(h: number) {
    this.backingHeight = Math.max(1, Math.ceil(Number(h) || 1));
    this.ctx?.resize(this.backingWidth, this.backingHeight);
  }

  getContext(kind: string): NativeCanvasContext | null {
    if (kind !== "2d") return null;
    if (!this.ctx) this.ctx = new NativeCanvasContext(this.backingWidth, this.backingHeight, this.textScaleDpr);
    return this.ctx;
  }

  setAttribute(): void {}
  addEventListener(): void {}
  removeEventListener(): void {}
}

export class NativeCanvasContext {
  data: Uint8Array;
  dpr = 1;
  private path: PathCmd[] = [];
  private stack: State[] = [];
  private state: State;

  constructor(public width: number, public height: number, textDpr = 1) {
    this.data = new Uint8Array(width * height * 4);
    this.state = this.initialState();
    this.dpr = textDpr;
  }

  private initialState(): State {
    return {
      m: ident(), clip: null, fillStyle: "#000", strokeStyle: "#000",
      lineWidth: 1, lineCap: "butt", lineJoin: "miter", miterLimit: 10,
      globalAlpha: 1, globalCompositeOperation: "source-over",
      font: "12px sans-serif", textAlign: "left", textBaseline: "alphabetic",
      lineDash: [], lineDashOffset: 0,
      shadowBlur: 0, shadowOffsetX: 0, shadowOffsetY: 0, shadowColor: "transparent",
    };
  }

  resize(width: number, height: number): void {
    if (width === this.width && height === this.height) {
      this.data.fill(0);
      return;
    }
    const next = new NativeCanvasContext(width, height, this.dpr);
    this.width = width;
    this.height = height;
    this.data = next.data;
    this.path = [];
    this.stack = [];
    this.state = this.initialState();
  }

  get fillStyle(): FillStyle { return this.state.fillStyle; }
  set fillStyle(v: FillStyle) { this.state.fillStyle = v; }
  get strokeStyle(): FillStyle { return this.state.strokeStyle; }
  set strokeStyle(v: FillStyle) { this.state.strokeStyle = v; }
  get lineWidth(): number { return this.state.lineWidth; }
  set lineWidth(v: number) { this.state.lineWidth = v; }
  get lineCap(): CanvasLineCap { return this.state.lineCap; }
  set lineCap(v: CanvasLineCap) { this.state.lineCap = v; }
  get lineJoin(): CanvasLineJoin { return this.state.lineJoin; }
  set lineJoin(v: CanvasLineJoin) { this.state.lineJoin = v; }
  get miterLimit(): number { return this.state.miterLimit; }
  set miterLimit(v: number) { this.state.miterLimit = v; }
  get globalAlpha(): number { return this.state.globalAlpha; }
  set globalAlpha(v: number) { this.state.globalAlpha = v; }
  get globalCompositeOperation(): string { return this.state.globalCompositeOperation; }
  set globalCompositeOperation(v: string) { this.state.globalCompositeOperation = v; }
  get font(): string { return this.state.font; }
  set font(v: string) { this.state.font = v || "12px sans-serif"; }
  get textAlign(): CanvasTextAlign { return this.state.textAlign; }
  set textAlign(v: CanvasTextAlign) { this.state.textAlign = v; }
  get textBaseline(): CanvasTextBaseline { return this.state.textBaseline; }
  set textBaseline(v: CanvasTextBaseline) { this.state.textBaseline = v; }
  get lineDashOffset(): number { return this.state.lineDashOffset; }
  set lineDashOffset(v: number) { this.state.lineDashOffset = v; }
  get shadowBlur(): number { return this.state.shadowBlur; }
  set shadowBlur(v: number) { this.state.shadowBlur = v; }
  get shadowOffsetX(): number { return this.state.shadowOffsetX; }
  set shadowOffsetX(v: number) { this.state.shadowOffsetX = v; }
  get shadowOffsetY(): number { return this.state.shadowOffsetY; }
  set shadowOffsetY(v: number) { this.state.shadowOffsetY = v; }
  get shadowColor(): string { return this.state.shadowColor; }
  set shadowColor(v: string) { this.state.shadowColor = v; }

  save(): void {
    this.stack.push(cloneState(this.state));
  }

  restore(): void {
    const s = this.stack.pop();
    if (s) this.state = s;
  }

  setTransform(a = 1, b = 0, c = 0, d = 1, e = 0, f = 0): void {
    this.state.m = [a, b, c, d, e, f];
  }

  transform(a: number, b: number, c: number, d: number, e: number, f: number): void {
    this.state.m = multiply(this.state.m, [a, b, c, d, e, f]);
  }

  translate(x: number, y: number): void {
    this.transform(1, 0, 0, 1, x, y);
  }

  scale(x: number, y: number): void {
    this.transform(x, 0, 0, y, 0, 0);
  }

  rotate(angle: number): void {
    const c = Math.cos(angle);
    const s = Math.sin(angle);
    this.transform(c, s, -s, c, 0, 0);
  }

  createLinearGradient(x0: number, y0: number, x1: number, y1: number): NativeGradient {
    return new NativeGradient("linear", x0, y0, 0, x1, y1, 0);
  }

  createRadialGradient(x0: number, y0: number, r0: number, x1: number, y1: number, r1: number): NativeGradient {
    return new NativeGradient("radial", x0, y0, r0, x1, y1, r1);
  }

  createPattern(image: unknown, repetition: string): NativePattern {
    return new NativePattern(image, repetition);
  }

  setLineDash(dash: number[]): void {
    this.state.lineDash = Array.isArray(dash) ? [...dash] : [];
  }

  getLineDash(): number[] {
    return [...this.state.lineDash];
  }

  beginPath(): void {
    this.path = [];
  }

  closePath(): void {
    this.path.push({ op: "Z", v: [] });
  }

  moveTo(x: number, y: number): void {
    this.path.push({ op: "M", v: [x, y] });
  }

  lineTo(x: number, y: number): void {
    this.path.push({ op: "L", v: [x, y] });
  }

  bezierCurveTo(x1: number, y1: number, x2: number, y2: number, x3: number, y3: number): void {
    this.path.push({ op: "C", v: [x1, y1, x2, y2, x3, y3] });
  }

  quadraticCurveTo(x1: number, y1: number, x2: number, y2: number): void {
    this.path.push({ op: "Q", v: [x1, y1, x2, y2] });
  }

  arc(cx: number, cy: number, r: number, startAngle: number, endAngle: number, anticlockwise = false): void {
    this.path.push({ op: "A", v: [cx, cy, r, startAngle, endAngle, anticlockwise ? 1 : 0] });
  }

  ellipse(cx: number, cy: number, radiusX: number, radiusY: number, rotation: number,
    startAngle: number, endAngle: number, anticlockwise = false): void {
    this.path.push({ op: "E", v: [cx, cy, radiusX, radiusY, rotation, startAngle, endAngle, anticlockwise ? 1 : 0] });
  }

  arcTo(x1: number, y1: number, x2: number, y2: number, radius: number): void {
    this.lineTo(x1, y1);
    this.lineTo(x2, y2);
    void radius;
  }

  rect(x: number, y: number, w: number, h: number): void {
    this.path.push({ op: "R", v: [x, y, w, h] });
  }

  private flatten(): Subpath[] {
    const out: Subpath[] = [];
    let pts: number[] = [];
    let x = 0;
    let y = 0;
    let sx = 0;
    let sy = 0;
    let closed = false;
    const m = this.state.m;
    const pushPoint = (px: number, py: number) => {
      const t = tx(m, px, py);
      pts.push(t[0], t[1]);
      x = px; y = py;
    };
    const flush = () => {
      if (pts.length >= 2) out.push({ pts, closed });
      pts = [];
      closed = false;
    };
    this.path.forEach((cmd) => {
      if (cmd.op === "M") {
        flush();
        sx = cmd.v[0]!; sy = cmd.v[1]!;
        pushPoint(sx, sy);
      } else if (cmd.op === "L") {
        if (!pts.length) pushPoint(x, y);
        pushPoint(cmd.v[0]!, cmd.v[1]!);
      } else if (cmd.op === "C") {
        if (!pts.length) pushPoint(x, y);
        const x0 = x, y0 = y;
        const steps = 18;
        for (let i = 1; i <= steps; i++) {
          const t = i / steps;
          const mt = 1 - t;
          const px = mt * mt * mt * x0 + 3 * mt * mt * t * cmd.v[0]! + 3 * mt * t * t * cmd.v[2]! + t * t * t * cmd.v[4]!;
          const py = mt * mt * mt * y0 + 3 * mt * mt * t * cmd.v[1]! + 3 * mt * t * t * cmd.v[3]! + t * t * t * cmd.v[5]!;
          pushPoint(px, py);
        }
      } else if (cmd.op === "Q") {
        if (!pts.length) pushPoint(x, y);
        const x0 = x, y0 = y;
        const steps = 14;
        for (let i = 1; i <= steps; i++) {
          const t = i / steps;
          const mt = 1 - t;
          const px = mt * mt * x0 + 2 * mt * t * cmd.v[0]! + t * t * cmd.v[2]!;
          const py = mt * mt * y0 + 2 * mt * t * cmd.v[1]! + t * t * cmd.v[3]!;
          pushPoint(px, py);
        }
      } else if (cmd.op === "A" || cmd.op === "E") {
        const ell = cmd.op === "E";
        const cx = cmd.v[0]!;
        const cy = cmd.v[1]!;
        const rx = ell ? cmd.v[2]! : cmd.v[2]!;
        const ry = ell ? cmd.v[3]! : cmd.v[2]!;
        const rot = ell ? cmd.v[4]! : 0;
        const a0 = ell ? cmd.v[5]! : cmd.v[3]!;
        let a1 = ell ? cmd.v[6]! : cmd.v[4]!;
        const ccw = !!(ell ? cmd.v[7] : cmd.v[5]);
        if (ccw && a1 > a0) a1 -= Math.PI * 2;
        if (!ccw && a1 < a0) a1 += Math.PI * 2;
        const span = a1 - a0;
        const steps = Math.max(5, Math.ceil(Math.abs(span) * Math.max(rx, ry) / 7));
        for (let i = 0; i <= steps; i++) {
          if (i === 0 && pts.length) continue;
          const a = a0 + span * (i / steps);
          const ca = Math.cos(a), sa = Math.sin(a);
          const px = cx + rx * ca * Math.cos(rot) - ry * sa * Math.sin(rot);
          const py = cy + rx * ca * Math.sin(rot) + ry * sa * Math.cos(rot);
          if (!pts.length && i === 0) {
            sx = px; sy = py;
            pushPoint(px, py);
          } else pushPoint(px, py);
        }
      } else if (cmd.op === "R") {
        flush();
        const [rx, ry, rw, rh] = cmd.v as [number, number, number, number];
        sx = rx; sy = ry;
        pushPoint(rx, ry);
        pushPoint(rx + rw, ry);
        pushPoint(rx + rw, ry + rh);
        pushPoint(rx, ry + rh);
        closed = true;
        flush();
      } else if (cmd.op === "Z") {
        if (pts.length) {
          if (x !== sx || y !== sy) pushPoint(sx, sy);
          closed = true;
          flush();
        }
      }
    });
    flush();
    return out.filter(sp => sp.pts.length >= 4);
  }

  private colorAt(style: FillStyle, x: number, y: number): StyleColor {
    if (typeof style === "string") return parseColor(style);
    if (style instanceof NativePattern) return [0, 0, 0, 0.25];
    if (!style.stops.length) return [0, 0, 0, 0];
    const inv = invert(this.state.m);
    const u = tx(inv, x, y);
    let t = 0;
    if (style.kind === "linear") {
      const dx = style.x1 - style.x0;
      const dy = style.y1 - style.y0;
      const len2 = dx * dx + dy * dy || 1;
      t = ((u[0] - style.x0) * dx + (u[1] - style.y0) * dy) / len2;
    } else {
      const d = Math.hypot(u[0] - style.x1, u[1] - style.y1);
      const span = Math.max(0.001, style.r1 - style.r0);
      t = (d - style.r0) / span;
    }
    t = Math.max(0, Math.min(1, t));
    if (t <= style.stops[0]!.offset) return style.stops[0]!.color;
    const last = style.stops[style.stops.length - 1]!;
    if (t >= last.offset) return last.color;
    for (let i = 1; i < style.stops.length; i++) {
      const a = style.stops[i - 1]!;
      const b = style.stops[i]!;
      if (t <= b.offset) {
        const q = (t - a.offset) / Math.max(0.0001, b.offset - a.offset);
        return [
          a.color[0] + (b.color[0] - a.color[0]) * q,
          a.color[1] + (b.color[1] - a.color[1]) * q,
          a.color[2] + (b.color[2] - a.color[2]) * q,
          a.color[3] + (b.color[3] - a.color[3]) * q,
        ];
      }
    }
    return last.color;
  }

  private clipCoverage(x: number, y: number): number {
    const clip = this.state.clip;
    if (!clip) return 1;
    if (x < 0 || y < 0 || x >= this.width || y >= this.height) return 0;
    return clip[y * this.width + x]! / 255;
  }

  private blend(x: number, y: number, color: StyleColor, coverage: number): void {
    if (x < 0 || y < 0 || x >= this.width || y >= this.height || coverage <= 0) return;
    const alpha = Math.max(0, Math.min(1, color[3] * coverage * this.state.globalAlpha * this.clipCoverage(x, y)));
    if (alpha <= 0) return;
    const i = (y * this.width + x) * 4;
    const [sr, sg, sb] = colorBytes(color);
    const da = this.data[i + 3]! / 255;
    const outA = alpha + da * (1 - alpha);
    if (outA <= 0) {
      this.data[i] = this.data[i + 1] = this.data[i + 2] = this.data[i + 3] = 0;
      return;
    }
    this.data[i] = Math.round((sr * alpha + this.data[i]! * da * (1 - alpha)) / outA);
    this.data[i + 1] = Math.round((sg * alpha + this.data[i + 1]! * da * (1 - alpha)) / outA);
    this.data[i + 2] = Math.round((sb * alpha + this.data[i + 2]! * da * (1 - alpha)) / outA);
    this.data[i + 3] = Math.round(outA * 255);
  }

  private fillMask(subpaths: Subpath[], ss = 2): Uint8Array {
    const sw = this.width * ss;
    const sh = this.height * ss;
    const mask = new Uint8Array(sw * sh);
    const intersections: Array<{ x: number; dir: number }> = [];
    for (let syi = 0; syi < sh; syi++) {
      const yy = (syi + 0.5) / ss;
      intersections.length = 0;
      subpaths.forEach((sp) => {
        const n = sp.pts.length / 2;
        const edgeCount = sp.closed ? n : n - 1;
        for (let i = 0; i < edgeCount; i++) {
          const j = (i + 1) % n;
          const x1 = sp.pts[i * 2]!;
          const y1 = sp.pts[i * 2 + 1]!;
          const x2 = sp.pts[j * 2]!;
          const y2 = sp.pts[j * 2 + 1]!;
          if (y1 === y2) continue;
          const downward = y1 < y2;
          const crosses = downward ? (y1 <= yy && yy < y2) : (y2 <= yy && yy < y1);
          if (!crosses) continue;
          intersections.push({
            x: x1 + (yy - y1) * (x2 - x1) / (y2 - y1),
            dir: downward ? 1 : -1,
          });
        }
      });
      if (!intersections.length) continue;
      intersections.sort((a, b) => a.x - b.x);
      let winding = 0;
      let prevX: number | null = null;
      intersections.forEach((hit) => {
        if (winding !== 0 && prevX !== null && hit.x > prevX) {
          const first = Math.max(0, Math.ceil(prevX * ss - 0.5));
          for (let xi = first; xi < sw && (xi + 0.5) / ss < hit.x; xi++) {
            mask[syi * sw + xi] = 255;
          }
        }
        winding += hit.dir;
        prevX = hit.x;
      });
    }
    return mask;
  }

  private blurCoverage(src: Uint8Array, radius: number): Uint8Array {
    const r = Math.max(0, Math.floor(radius));
    if (r <= 0) return src;
    const w = this.width;
    const h = this.height;
    let cur = src;
    for (let pass = 0; pass < 2; pass++) {
      const tmp = new Uint8Array(w * h);
      for (let y = 0; y < h; y++) {
        let sum = 0;
        for (let x = -r; x <= r; x++) sum += cur[y * w + clamp(x, 0, w - 1)]!;
        for (let x = 0; x < w; x++) {
          tmp[y * w + x] = Math.round(sum / (r * 2 + 1));
          const add = clamp(x + r + 1, 0, w - 1);
          const sub = clamp(x - r, 0, w - 1);
          sum += cur[y * w + add]! - cur[y * w + sub]!;
        }
      }
      const out = new Uint8Array(w * h);
      for (let x = 0; x < w; x++) {
        let sum = 0;
        for (let y = -r; y <= r; y++) sum += tmp[clamp(y, 0, h - 1) * w + x]!;
        for (let y = 0; y < h; y++) {
          out[y * w + x] = Math.round(sum / (r * 2 + 1));
          const add = clamp(y + r + 1, 0, h - 1);
          const sub = clamp(y - r, 0, h - 1);
          sum += tmp[add * w + x]! - tmp[sub * w + x]!;
        }
      }
      cur = out;
    }
    return cur;
  }

  private drawFillShadow(coverage: Uint8Array): void {
    const color = parseColor(this.state.shadowColor);
    if (color[3] <= 0 || (this.state.shadowBlur <= 0 && this.state.shadowOffsetX === 0 && this.state.shadowOffsetY === 0)) return;
    const scale = scaleOf(this.state.m);
    const blur = this.blurCoverage(coverage, this.state.shadowBlur * scale * 0.25);
    const dx = Math.round(this.state.shadowOffsetX * scale);
    const dy = Math.round(this.state.shadowOffsetY * scale);
    for (let y = 0; y < this.height; y++) {
      for (let x = 0; x < this.width; x++) {
        const a = blur[y * this.width + x]! / 255;
        if (a > 0) this.blend(x + dx, y + dy, color, a);
      }
    }
  }

  fill(): void {
    const subs = this.flatten();
    if (!subs.length) return;
    const ss = 2;
    const mask = this.fillMask(subs, ss);
    const invArea = 1 / (ss * ss);
    const coverage = new Uint8Array(this.width * this.height);
    for (let y = 0; y < this.height; y++) {
      for (let x = 0; x < this.width; x++) {
        let cov = 0;
        for (let yy = 0; yy < ss; yy++) {
          for (let xx = 0; xx < ss; xx++) {
            cov += mask[(y * ss + yy) * this.width * ss + x * ss + xx]!;
          }
        }
        coverage[y * this.width + x] = Math.round(cov * invArea);
      }
    }
    this.drawFillShadow(coverage);
    for (let y = 0; y < this.height; y++) {
      for (let x = 0; x < this.width; x++) {
        const cov = coverage[y * this.width + x]! / 255;
        if (cov > 0) this.blend(x, y, this.colorAt(this.state.fillStyle, x + 0.5, y + 0.5), cov);
      }
    }
  }

  private dashSegments(points: number[], scale: number): number[] {
    const dash = this.state.lineDash;
    if (!dash.length) return points;
    const pattern = dash.length % 2 ? [...dash, ...dash] : dash;
    const scaled = pattern.map(v => Math.max(0.01, v * scale));
    let offset = Math.max(0, this.state.lineDashOffset * scale);
    let pi = 0;
    for (; offset >= scaled[pi % scaled.length]!; pi++) offset -= scaled[pi % scaled.length]!;
    let draw = pi % 2 === 0;
    let remain = scaled[pi % scaled.length]! - offset;
    const out: number[] = [];
    for (let i = 0; i + 3 < points.length; i += 2) {
      let x1 = points[i]!;
      let y1 = points[i + 1]!;
      const x2 = points[i + 2]!;
      const y2 = points[i + 3]!;
      let len = Math.hypot(x2 - x1, y2 - y1);
      if (len <= 0) continue;
      for (; len > 0;) {
        const step = Math.min(len, remain);
        const t = step / len;
        const nx = x1 + (x2 - x1) * t;
        const ny = y1 + (y2 - y1) * t;
        if (draw) out.push(x1, y1, nx, ny);
        x1 = nx; y1 = ny;
        len -= step;
        remain -= step;
        if (remain <= 0.001) {
          pi++;
          remain = scaled[pi % scaled.length]!;
          draw = pi % 2 === 0;
        }
      }
    }
    return out;
  }

  stroke(): void {
    const subs = this.flatten();
    if (!subs.length) return;
    const scale = scaleOf(this.state.m);
    const width = Math.max(0.1, this.state.lineWidth * scale);
    const r = width / 2;
    subs.forEach((sp) => {
      const pts = this.dashSegments(sp.pts, scale);
      for (let i = 0; i + 3 < pts.length; i += 2) {
        this.strokeSegment(pts[i]!, pts[i + 1]!, pts[i + 2]!, pts[i + 3]!, r);
      }
      if (!this.state.lineDash.length && sp.closed && sp.pts.length >= 6) {
        this.strokeSegment(
          sp.pts[sp.pts.length - 2]!, sp.pts[sp.pts.length - 1]!,
          sp.pts[0]!, sp.pts[1]!, r,
        );
      }
      if (this.state.lineCap !== "butt" || this.state.lineJoin === "round") {
        for (let i = 0; i + 1 < sp.pts.length; i += 2) {
          this.fillCircleDevice(sp.pts[i]!, sp.pts[i + 1]!, r, this.colorAt(this.state.strokeStyle, sp.pts[i]!, sp.pts[i + 1]!));
        }
      }
    });
  }

  private strokeSegment(x1: number, y1: number, x2: number, y2: number, r: number): void {
    const minX = Math.max(0, Math.floor(Math.min(x1, x2) - r - 1));
    const maxX = Math.min(this.width - 1, Math.ceil(Math.max(x1, x2) + r + 1));
    const minY = Math.max(0, Math.floor(Math.min(y1, y2) - r - 1));
    const maxY = Math.min(this.height - 1, Math.ceil(Math.max(y1, y2) + r + 1));
    for (let y = minY; y <= maxY; y++) {
      for (let x = minX; x <= maxX; x++) {
        const d = distToSegment(x + 0.5, y + 0.5, x1, y1, x2, y2);
        const cov = Math.max(0, Math.min(1, r + 0.5 - d));
        if (cov > 0) this.blend(x, y, this.colorAt(this.state.strokeStyle, x + 0.5, y + 0.5), cov);
      }
    }
  }

  private fillCircleDevice(cx: number, cy: number, r: number, color: StyleColor): void {
    if (r <= 0) return;
    const minX = Math.max(0, Math.floor(cx - r - 1));
    const maxX = Math.min(this.width - 1, Math.ceil(cx + r + 1));
    const minY = Math.max(0, Math.floor(cy - r - 1));
    const maxY = Math.min(this.height - 1, Math.ceil(cy + r + 1));
    for (let y = minY; y <= maxY; y++) {
      for (let x = minX; x <= maxX; x++) {
        const d = Math.hypot(x + 0.5 - cx, y + 0.5 - cy);
        const cov = Math.max(0, Math.min(1, r + 0.5 - d));
        if (cov > 0) this.blend(x, y, color, cov);
      }
    }
  }

  clip(): void {
    const subs = this.flatten();
    if (!subs.length) return;
    const ss = 2;
    const fine = this.fillMask(subs, ss);
    const next = new Uint8Array(this.width * this.height);
    for (let y = 0; y < this.height; y++) {
      for (let x = 0; x < this.width; x++) {
        let cov = 0;
        for (let yy = 0; yy < ss; yy++) {
          for (let xx = 0; xx < ss; xx++) {
            cov += fine[(y * ss + yy) * this.width * ss + x * ss + xx]!;
          }
        }
        const a = Math.round(cov / (ss * ss) * 255);
        const old = this.state.clip ? this.state.clip[y * this.width + x]! : 255;
        next[y * this.width + x] = Math.min(255, Math.round(a * old / 255));
      }
    }
    this.state.clip = next;
  }

  clearRect(x: number, y: number, w: number, h: number): void {
    const p0 = tx(this.state.m, x, y);
    const p1 = tx(this.state.m, x + w, y + h);
    const x0 = Math.max(0, Math.floor(Math.min(p0[0], p1[0])));
    const x1 = Math.min(this.width, Math.ceil(Math.max(p0[0], p1[0])));
    const y0 = Math.max(0, Math.floor(Math.min(p0[1], p1[1])));
    const y1 = Math.min(this.height, Math.ceil(Math.max(p0[1], p1[1])));
    for (let yy = y0; yy < y1; yy++) {
      for (let xx = x0; xx < x1; xx++) {
        const i = (yy * this.width + xx) * 4;
        this.data[i] = this.data[i + 1] = this.data[i + 2] = this.data[i + 3] = 0;
      }
    }
  }

  fillRect(x: number, y: number, w: number, h: number): void {
    this.beginPath();
    this.rect(x, y, w, h);
    this.fill();
  }

  strokeRect(x: number, y: number, w: number, h: number): void {
    this.beginPath();
    this.rect(x, y, w, h);
    this.stroke();
  }

  measureText(text: string): { width: number } {
    const font = parseFont(this.state.font);
    const run = chartRunCache?.getRun(font.face, font.size, text);
    return { width: (run?.advance ?? text.length * font.size * 0.52) };
  }

  fillText(text: string, x: number, y: number): void {
    this.drawText(text, x, y, false);
  }

  strokeText(text: string, x: number, y: number): void {
    this.drawText(text, x, y, true);
  }

  private drawText(text: string, x: number, y: number, stroke: boolean): void {
    if (!text || !chartRunCache) return;
    const font = parseFont(this.state.font);
    const scale = scaleOf(this.state.m);
    const renderSize = Math.max(1, font.size * scale);
    const bmp = chartRunCache.renderChunkPixels(font.face, renderSize, text);
    if (!bmp) return;
    const color = this.colorAt(stroke ? this.state.strokeStyle : this.state.fillStyle, x, y);
    let ox = x;
    const measured = this.measureText(text).width;
    if (this.state.textAlign === "center") ox -= measured / 2;
    else if (this.state.textAlign === "right" || this.state.textAlign === "end") ox -= measured;
    let oy = y;
    if (this.state.textBaseline === "middle") oy += (bmp.drawH / scale - bmp.baselineInBitmap / scale) / 2;
    else if (this.state.textBaseline === "top" || this.state.textBaseline === "hanging") oy += bmp.baselineInBitmap / scale;
    else if (this.state.textBaseline === "bottom") oy -= (bmp.drawH - bmp.baselineInBitmap) / scale;

    const m = this.state.m;
    const corners = [
      tx(m, ox, oy - bmp.baselineInBitmap / scale),
      tx(m, ox + bmp.drawW / scale, oy - bmp.baselineInBitmap / scale),
      tx(m, ox + bmp.drawW / scale, oy + (bmp.drawH - bmp.baselineInBitmap) / scale),
      tx(m, ox, oy + (bmp.drawH - bmp.baselineInBitmap) / scale),
    ];
    const minX = Math.max(0, Math.floor(Math.min(...corners.map(p => p[0])) - 1));
    const maxX = Math.min(this.width - 1, Math.ceil(Math.max(...corners.map(p => p[0])) + 1));
    const minY = Math.max(0, Math.floor(Math.min(...corners.map(p => p[1])) - 1));
    const maxY = Math.min(this.height - 1, Math.ceil(Math.max(...corners.map(p => p[1])) + 1));
    const inv = invert(m);
    for (let py = minY; py <= maxY; py++) {
      for (let px = minX; px <= maxX; px++) {
        const u = tx(inv, px + 0.5, py + 0.5);
        const sx = (u[0] - ox) * scale;
        const sy = (u[1] - oy) * scale + bmp.baselineInBitmap;
        if (sx < 0 || sy < 0 || sx >= bmp.width || sy >= bmp.height) continue;
        const si = (Math.floor(sy) * bmp.width + Math.floor(sx)) * 4;
        const cov = bmp.data[si + 3]! / 255;
        if (cov <= 0) continue;
        const src = bmp.color
          ? [bmp.data[si]! / 255, bmp.data[si + 1]! / 255, bmp.data[si + 2]! / 255, bmp.data[si + 3]! / 255] as StyleColor
          : color;
        this.blend(px, py, src, cov);
      }
    }
  }

  drawImage(image: unknown, ...args: number[]): void {
    const src = image instanceof NativeCanvas
      ? image.getContext("2d")?.image()
      : (image && typeof image === "object" && "data" in image && "width" in image && "height" in image
        ? image as ChartImage
        : null);
    if (!src || !src.width || !src.height) return;
    let sx = 0;
    let sy = 0;
    let sw = src.width;
    let sh = src.height;
    let dx = 0;
    let dy = 0;
    let dw = sw;
    let dh = sh;
    if (args.length >= 9) {
      sx = args[0]!; sy = args[1]!; sw = args[2]!; sh = args[3]!;
      dx = args[4]!; dy = args[5]!; dw = args[6]!; dh = args[7]!;
    } else if (args.length >= 5) {
      dx = args[0]!; dy = args[1]!; dw = args[2]!; dh = args[3]!;
    } else if (args.length >= 2) {
      dx = args[0]!; dy = args[1]!;
    } else {
      return;
    }
    if (!sw || !sh || !dw || !dh) return;
    const m = this.state.m;
    const corners = [tx(m, dx, dy), tx(m, dx + dw, dy), tx(m, dx + dw, dy + dh), tx(m, dx, dy + dh)];
    const minX = Math.max(0, Math.floor(Math.min(...corners.map(p => p[0])) - 1));
    const maxX = Math.min(this.width - 1, Math.ceil(Math.max(...corners.map(p => p[0])) + 1));
    const minY = Math.max(0, Math.floor(Math.min(...corners.map(p => p[1])) - 1));
    const maxY = Math.min(this.height - 1, Math.ceil(Math.max(...corners.map(p => p[1])) + 1));
    const inv = invert(m);
    for (let py = minY; py <= maxY; py++) {
      for (let px = minX; px <= maxX; px++) {
        const u = tx(inv, px + 0.5, py + 0.5);
        const rx = (u[0] - dx) / dw;
        const ry = (u[1] - dy) / dh;
        if (rx < 0 || ry < 0 || rx >= 1 || ry >= 1) continue;
        const ix = Math.max(0, Math.min(src.width - 1, Math.floor(sx + rx * sw)));
        const iy = Math.max(0, Math.min(src.height - 1, Math.floor(sy + ry * sh)));
        const si = (iy * src.width + ix) * 4;
        const sa = src.data[si + 3]! / 255;
        if (sa <= 0) continue;
        this.blend(px, py, [src.data[si]! / 255, src.data[si + 1]! / 255, src.data[si + 2]! / 255, sa], 1);
      }
    }
  }

  getImageData(x: number, y: number, w: number, h: number): { width: number; height: number; data: Uint8ClampedArray } {
    const out = new Uint8ClampedArray(w * h * 4);
    for (let yy = 0; yy < h; yy++) {
      for (let xx = 0; xx < w; xx++) {
        const sx = x + xx;
        const sy = y + yy;
        if (sx < 0 || sy < 0 || sx >= this.width || sy >= this.height) continue;
        const si = (sy * this.width + sx) * 4;
        const di = (yy * w + xx) * 4;
        out[di] = this.data[si]!;
        out[di + 1] = this.data[si + 1]!;
        out[di + 2] = this.data[si + 2]!;
        out[di + 3] = this.data[si + 3]!;
      }
    }
    return { width: w, height: h, data: out };
  }

  putImageData(): void {
  }

  image(): ChartImage {
    return { width: this.width, height: this.height, data: this.data };
  }
}
