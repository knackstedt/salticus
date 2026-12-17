// ============================================================================
// wb/rough-geometry.ts — deterministic sketch geometry shared by vector
// exporters. Canonical export space is world px at zoom 1; the interactive
// renderer applies the same jitter in screen px, so the styles match there.
// ============================================================================

import type { WbItem } from "./model";
import {
  clipHatchLine, curveThrough, offsetPolyline, rectRadius, wavyPolyline,
  type Frame,
} from "./geometry";

export function hash32(s: string): number {
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = (h * 33 ^ s.charCodeAt(i)) >>> 0;
  return h;
}

export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Rounded-rectangle outline as a dense polyline in world units. */
export function roundedRectCorners(f: Frame, radius: number): number[] {
  const x0 = f.x, y0 = f.y, x1 = f.x + f.w, y1 = f.y + f.h;
  const r = Math.min(Math.max(0, radius), f.w / 2, f.h / 2);
  if (r < 1.5) return [x0, y0, x1, y0, x1, y1, x0, y1];
  const n = Math.max(4, Math.min(20, Math.ceil(r / 9)));
  const out: number[] = [];
  const arc = (cx: number, cy: number, a0: number, a1: number) => {
    for (let i = 0; i <= n; i++) {
      const a = a0 + (a1 - a0) * (i / n);
      out.push(cx + Math.cos(a) * r, cy + Math.sin(a) * r);
    }
  };
  arc(x1 - r, y0 + r, -Math.PI / 2, 0);
  arc(x1 - r, y1 - r, 0, Math.PI / 2);
  arc(x0 + r, y1 - r, Math.PI / 2, Math.PI);
  arc(x0 + r, y0 + r, Math.PI, Math.PI * 1.5);
  return out;
}

/** Subdivide and jitter a polyline using the same deterministic seed scheme
 *  as the interactive renderer. */
export function jitterPolyline(pts: number[], seed: string, passIdx: number,
  jitter: number, closed: boolean): number[] {
  const rnd = mulberry32(hash32(seed) + passIdx * 7919);
  const out: number[] = [];
  const n = pts.length / 2;
  const edges = closed ? n : n - 1;
  for (let i = 0; i < edges; i++) {
    const x0 = pts[i * 2]!, y0 = pts[i * 2 + 1]!;
    const x1 = pts[((i + 1) % n) * 2]!, y1 = pts[((i + 1) % n) * 2 + 1]!;
    const len = Math.hypot(x1 - x0, y1 - y0);
    const segs = Math.max(1, Math.min(12, Math.round(len / 42)));
    for (let j = i === 0 ? 0 : 1; j <= segs; j++) {
      const t = j / segs;
      const isEnd = j === 0 || j === segs;
      const jj = isEnd ? jitter * 0.35 : jitter;
      out.push(
        x0 + (x1 - x0) * t + (rnd() - 0.5) * 2 * jj,
        y0 + (y1 - y0) * t + (rnd() - 0.5) * 2 * jj,
      );
    }
  }
  if (closed && out.length >= 2) out.push(out[0]!, out[1]!);
  return out;
}

export interface RoughPath {
  pts: number[];
  width: number;
  alpha: number;
  dash?: number[] | "dot";
}

function roughWidth(width: number): number {
  return Math.max(0.1, width);
}

/** Deterministic jittered stroke passes. Widths are interpreted in the same
 *  units as the input points (world px at export zoom 1). */
export function roughStrokePaths(corners: number[], seed: string, closed: boolean,
  width: number, roughness: number, dash?: number[] | "dot"): RoughPath[] {
  const passes = roughness <= 0 ? 1 : 2;
  const jitter = roughness <= 0 ? 0.25 : roughness === 1 ? 1.15 : 2.3;
  const out: RoughPath[] = [];
  for (let i = 0; i < passes; i++) {
    out.push({
      pts: jitterPolyline(corners, seed, i, jitter, closed),
      width: roughWidth(width),
      alpha: i === 1 ? 0.85 : 1,
      dash,
    });
  }
  return out;
}

/** Smooth freehand/control-point jitter, used for curved strokes. */
export function roughCurvePaths(points: number[], seed: string, width: number,
  roughness: number, dash?: number[] | "dot"): RoughPath[] {
  const passes = roughness <= 0 ? 1 : 2;
  const jitter = roughness <= 0 ? 0.25 : roughness === 1 ? 1.15 : 2.3;
  const out: RoughPath[] = [];
  for (let i = 0; i < passes; i++) {
    const rnd = mulberry32(hash32(seed) + i * 7919);
    const n = points.length / 2;
    const cp: number[] = [];
    for (let j = 0; j < n; j++) {
      const end = j === 0 || j === n - 1;
      const jj = end ? jitter * 0.35 : jitter;
      cp.push(points[j * 2]! + (rnd() - 0.5) * 2 * jj,
        points[j * 2 + 1]! + (rnd() - 0.5) * 2 * jj);
    }
    out.push({ pts: curveThrough(cp), width: roughWidth(width), alpha: i === 1 ? 0.85 : 1, dash });
  }
  return out;
}

/** Sampled rough ellipse rings. The displacement harmonics mirror the GPU
 *  shader: two low-frequency sine terms in radial distance. */
export function roughEllipsePaths(f: Frame, seed: string, width: number,
  roughness: number): RoughPath[] {
  const passes = roughness <= 0 ? 1 : 2;
  const wobble = roughness <= 0 ? 0 : roughness === 1 ? 0.45 : 0.9;
  const base = hash32(seed);
  const out: RoughPath[] = [];
  const cx = f.x + f.w / 2, cy = f.y + f.h / 2;
  const rx = Math.max(0.1, f.w / 2), ry = Math.max(0.1, f.h / 2);
  const count = Math.max(48, Math.min(220, Math.ceil(Math.PI * (f.w + f.h) / 10)));
  for (let pass = 0; pass < passes; pass++) {
    const phase = ((base + pass * 7919) % 6283) / 1000;
    const amp = wobble * (pass === 1 ? 0.7 : 1);
    const pts: number[] = [];
    for (let i = 0; i <= count; i++) {
      const th = (i / count) * Math.PI * 2;
      const wob = amp * (0.62 * Math.sin(2 * th + phase) +
        0.38 * Math.sin(3 * th + phase * 1.37 + 1.1));
      pts.push(cx + Math.cos(th) * (rx + wob), cy + Math.sin(th) * (ry + wob));
    }
    out.push({ pts, width: roughWidth(width), alpha: pass === 1 ? 0.85 : 1 });
  }
  return out;
}

/** Exact clipped hatch segment lattice used by the interactive renderer,
 *  evaluated at canonical zoom 1. */
export function hachureSegments(it: WbItem, f: Frame, seed: string,
  cross: boolean, roughness: number): [number, number, number, number][] {
  const rad = rectRadius(it, f, 1);
  const spacing = 8.4;
  const cx = f.x + f.w / 2, cy = f.y + f.h / 2;
  const ext = Math.hypot(f.w, f.h) / 2 + spacing;
  const jitter = roughness > 0 ? 2.2 : 0;
  const out: [number, number, number, number][] = [];
  (cross ? [Math.PI / 4, -Math.PI / 4] : [Math.PI / 4]).forEach((ang) => {
    const ux = Math.cos(ang), uy = Math.sin(ang);
    const nx = -uy, ny = ux;
    const k0 = 0;
    const k1 = Math.min(Math.floor((ext + ext) / spacing + 1e-6), k0 + 4000);
    for (let k = k0; k <= k1; k++) {
      const d = -ext + k * spacing;
      const jr = mulberry32(hash32(seed) + 97 + k * 747796405 + (ang < 0 ? 31337 : 0));
      const px = cx + nx * d + (jr() - 0.5) * jitter;
      const py = cy + ny * d + (jr() - 0.5) * jitter;
      const seg = clipHatchLine(it.kind, f, rad, px, py, ux, uy);
      if (seg) out.push(seg);
    }
  });
  return out;
}

/** Expand a whiteboard stroke style into one or more rough vector paths. */
export function styledStrokePaths(pts: number[], seed: string, closed: boolean,
  width: number, roughness: number, style: WbItem["strokeStyle"],
  backgroundAlpha = 1): { paths: RoughPath[]; outlinedInner?: RoughPath[] } {
  if (style === "dashed") {
    return { paths: roughStrokePaths(pts, seed, closed, width, roughness,
      [Math.max(6, width * 4.5), Math.max(4, width * 3)]) };
  }
  if (style === "dotted") {
    return { paths: roughStrokePaths(pts, seed, closed, width, roughness, "dot") };
  }
  if (style === "double") {
    const thin = Math.max(0.55, width * 0.48);
    const gap = Math.max(1.6, width * 1.18);
    return {
      paths: [
        ...roughStrokePaths(offsetPolyline(pts, gap, closed), `${seed}d+`, closed, thin, roughness),
        ...roughStrokePaths(offsetPolyline(pts, -gap, closed), `${seed}d-`, closed, thin, roughness),
      ],
    };
  }
  if (style === "wavy") {
    const amp = Math.max(1.7, width * 1.12);
    const wavelength = Math.max(18, width * 9);
    return { paths: roughStrokePaths(wavyPolyline(pts, amp, wavelength, 0), seed, closed, width, 0) };
  }
  if (style === "outlined") {
    return {
      paths: roughStrokePaths(pts, seed, closed, width * 1.55, roughness),
      outlinedInner: roughStrokePaths(pts, seed, closed, Math.max(0.45, width * 0.72), roughness)
        .map(p => ({ ...p, alpha: p.alpha * backgroundAlpha })),
    };
  }
  return { paths: roughStrokePaths(pts, seed, closed, width, roughness) };
}

/** Quadratic-midpoint smoothing for freehand pen strokes. */
export function smoothPath(pts: number[]): number[] {
  const n = pts.length / 2;
  if (n < 3) return pts.slice();
  const out: number[] = [pts[0]!, pts[1]!];
  for (let i = 1; i < n - 1; i++) {
    const x0 = pts[i * 2]!, y0 = pts[i * 2 + 1]!;
    const x1 = pts[i * 2 + 2]!, y1 = pts[i * 2 + 3]!;
    const mx = (x0 + x1) / 2, my = (y0 + y1) / 2;
    const px = pts[(i - 1) * 2]!, py = pts[(i - 1) * 2 + 1]!;
    const pmx = (px + x0) / 2, pmy = (py + y0) / 2;
    [0.4, 0.8].forEach((t) => {
      out.push((1 - t) * (1 - t) * pmx + 2 * (1 - t) * t * x0 + t * t * mx,
        (1 - t) * (1 - t) * pmy + 2 * (1 - t) * t * y0 + t * t * my);
    });
  }
  out.push(pts[pts.length - 2]!, pts[pts.length - 1]!);
  return out;
}
