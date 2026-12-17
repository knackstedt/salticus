// ============================================================================
// wb/geometry.ts — pure geometry for the whiteboard: local frames, rotation,
// hit tests, arrow-binding resolution, outline intersection, and alignment
// snapping. Items store an unrotated local frame (x,y,w,h) + `angle` about
// the frame center; everything here bridges local ↔ world space.
// ============================================================================

import type { MeasureFn, WbItem } from "./model";
import { richLayout } from "./richtext";

export { LINE_H, faceFor } from "./model";
export type { MeasureFn } from "./model";

export interface Frame { x: number; y: number; w: number; h: number }
export interface Pt { x: number; y: number }

// ── basics ──────────────────────────────────────────────────────────────────

export function rot(x: number, y: number, cx: number, cy: number, a: number): Pt {
  const s = Math.sin(a), c = Math.cos(a);
  const dx = x - cx, dy = y - cy;
  return { x: cx + dx * c - dy * s, y: cy + dx * s + dy * c };
}

export function unrot(x: number, y: number, cx: number, cy: number, a: number): Pt {
  return rot(x, y, cx, cy, -a);
}

export function frameCenter(f: Frame): Pt {
  return { x: f.x + f.w / 2, y: f.y + f.h / 2 };
}

export function distToSeg(px: number, py: number, x0: number, y0: number, x1: number, y1: number): number {
  const dx = x1 - x0, dy = y1 - y0;
  const len2 = dx * dx + dy * dy;
  const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, ((px - x0) * dx + (py - y0) * dy) / len2));
  return Math.hypot(px - (x0 + dx * t), py - (y0 + dy * t));
}

// ── frames ──────────────────────────────────────────────────────────────────

/** Word-wrap `text` to `maxW` px; returns the wrapped lines. */
export function wrapText(text: string, font: string | undefined, size: number, maxW: number, measure: MeasureFn): string[] {
  const out: string[] = [];
  text.split("\n").forEach(raw => {
    if (!raw) { out.push(""); return; }
    let line = "";
    raw.split(" ").forEach(word => {
      const cand = line ? line + " " + word : word;
      if (line && measure(font, size, cand) > maxW) {
        out.push(line);
        line = word;
      } else {
        line = cand;
      }
    });
    out.push(line);
  });
  return out;
}

/** Measured frame of a text item (unwrapped multi-line). */
export function textFrame(it: WbItem, measure: MeasureFn): Frame {
  const lay = richLayout(it, "text", measure);
  return { x: it.x, y: it.y, w: lay.boxW, h: Math.max(1, lay.textH) };
}

/** Local (unrotated) frame of any item, world coords. */
export function frameOf(it: WbItem, measure: MeasureFn): Frame {
  if (it.kind === "text") {
    // Text frames always track the measured glyph box — Excalidraw text has
    // no explicit resize, so stored dims are just a cache of the last measure.
    const f = textFrame(it, measure);
    it.w = f.w; it.h = f.h;
    return f;
  }
  return { x: it.x, y: it.y, w: it.w, h: it.h };
}

/** Axis-aligned world bounds of a rotated item. */
export function worldAABB(it: WbItem, measure: MeasureFn): Frame {
  const f = frameOf(it, measure);
  if (!it.angle) return f;
  const c = frameCenter(f);
  const cs = [
    rot(f.x, f.y, c.x, c.y, it.angle),
    rot(f.x + f.w, f.y, c.x, c.y, it.angle),
    rot(f.x + f.w, f.y + f.h, c.x, c.y, it.angle),
    rot(f.x, f.y + f.h, c.x, c.y, it.angle),
  ];
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  cs.forEach(p => {
    minX = Math.min(minX, p.x); maxX = Math.max(maxX, p.x);
    minY = Math.min(minY, p.y); maxY = Math.max(maxY, p.y);
  });
  return { x: minX, y: minY, w: maxX - minX, h: maxY - minY };
}

/** Rounded-corner radius (world px) for a rect item; 0 when sharp or n/a. */
export function rectRadius(it: WbItem, f: Frame): number {
  return it.kind === "rect" && it.round ? Math.min(f.w, f.h) * 0.16 : 0;
}

/** Signed distance to a rounded rect's edge (≤0 inside) — the same SDF the
 *  GPU shader uses, so hit tests and hatch clipping agree with the pixels. */
export function roundRectSdf(x: number, y: number, f: Frame, rad: number): number {
  const cx = f.x + f.w / 2, cy = f.y + f.h / 2;
  const qx = Math.abs(x - cx) - (f.w / 2 - rad);
  const qy = Math.abs(y - cy) - (f.h / 2 - rad);
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - rad;
}

/** Normalized inside-test per convex shape kind: >0 outside, ≤0 inside. */
function convexShapeSdf(kind: WbItem["kind"], f: Frame, rad: number, x: number, y: number): number {
  const cx = f.x + f.w / 2, cy = f.y + f.h / 2;
  const rx = Math.max(f.w / 2, 1e-3), ry = Math.max(f.h / 2, 1e-3);
  if (kind === "ellipse") {
    const u = (x - cx) / rx, v = (y - cy) / ry;
    return u * u + v * v - 1;
  }
  if (kind === "diamond") {
    return Math.abs((x - cx) / rx) + Math.abs((y - cy) / ry) - 1;
  }
  // rect + fallbacks: box test (rounded-rect SDF when corners are cut, so
  // outline intersections stop on the curved edge instead of past it).
  if (rad > 0) return roundRectSdf(x, y, f, rad);
  const u = Math.abs((x - cx) / rx) - 1, v = Math.abs((y - cy) / ry) - 1;
  return Math.max(u, v);
}

/** Clip the infinite line `(px,py) + t·(ux,uy)` to a convex whiteboard
 *  shape; returns the world-space segment inside it, or null. `(ux,uy)`
 *  must be a unit direction. `rad` is the rounded-corner radius for rects.
 *
 *  The shape tests are convex along the line, so their inside interval is
 *  contiguous. A golden-section search locates an inside point without a
 *  fixed-resolution scan (scans miss short chords on elongated shapes), then
 *  bisection walks outward to the two boundaries. */
export function clipHatchLine(kind: WbItem["kind"], f: Frame, rad: number,
  px: number, py: number, ux: number, uy: number): [number, number, number, number] | null {
  const cx = f.x + f.w / 2, cy = f.y + f.h / 2;
  const sdfAtPoint = (x: number, y: number): number => convexShapeSdf(kind, f, rad, x, y);
  const sdfAt = (t: number): number => sdfAtPoint(px + ux * t, py + uy * t);
  const insideAt = (t: number): boolean => sdfAt(t) <= 0;

  // Any shape point lies within half the bbox diagonal of the center, so
  // center-radius + line-origin-distance bounds every possible intersection
  // parameter regardless of where the caller placed the line origin.
  const reach = Math.hypot(f.w, f.h) / 2 + Math.hypot(px - cx, py - cy) + 8;
  const t0 = -reach, t1 = reach;
  const phi = (Math.sqrt(5) - 1) / 2;
  let lo = t0, hi = t1;
  let x1 = hi - phi * (hi - lo), x2 = lo + phi * (hi - lo);
  let v1 = sdfAt(x1), v2 = sdfAt(x2);
  let tm = NaN;
  for (let i = 0; i < 64; i++) {
    if (v1 <= 0) { tm = x1; break; }
    if (v2 <= 0) { tm = x2; break; }
    if (v1 > v2) {
      lo = x1;
      x1 = x2; v1 = v2;
      x2 = lo + phi * (hi - lo); v2 = sdfAt(x2);
    } else {
      hi = x2;
      x2 = x1; v2 = v1;
      x1 = hi - phi * (hi - lo); v1 = sdfAt(x1);
    }
  }
  if (isNaN(tm)) {
    tm = (lo + hi) / 2;
    if (sdfAt(tm) > 0) return null;
  }

  const boundary = (end: number): number => {
    let inT = tm, outT = end;
    if (insideAt(outT)) return outT;
    for (let i = 0; i < 42; i++) {
      const m = (inT + outT) / 2;
      if (insideAt(m)) inT = m; else outT = m;
    }
    return (inT + outT) / 2;
  };
  const a = boundary(t0), b = boundary(t1);
  if (!(b > a) || b - a < 1e-4) return null;
  return [px + ux * a, py + uy * a, px + ux * b, py + uy * b];
}

export function combineAABBs(frames: Frame[]): Frame {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  frames.forEach(f => {
    minX = Math.min(minX, f.x); maxX = Math.max(maxX, f.x + f.w);
    minY = Math.min(minY, f.y); maxY = Math.max(maxY, f.y + f.h);
  });
  if (!isFinite(minX)) return { x: 0, y: 0, w: 0, h: 0 };
  return { x: minX, y: minY, w: maxX - minX, h: maxY - minY };
}

// ── arrow binding ───────────────────────────────────────────────────────────

/** World position a binding anchors to on its host shape. */
export function bindingAnchorWorld(bind: { id: string; fx: number; fy: number },
  items: WbItem[], measure: MeasureFn): Pt | null {
  const host = items.find((i) => i.id === bind.id);
  if (!host) return null;
  const f = frameOf(host, measure);
  const c = frameCenter(f);
  const lx = f.x + bind.fx * f.w, ly = f.y + bind.fy * f.h;
  return host.angle ? rot(lx, ly, c.x, c.y, host.angle) : { x: lx, y: ly };
}

/** Intersect segment a→b with a shape outline (bound-item local coords; b is
 *  typically inside). Returns the crossing point nearest a. */
function outlineHit(it: WbItem, f: Frame, a: Pt, b: Pt): Pt | null {
  const rad = rectRadius(it, f);
  const inside = (p: Pt): number => convexShapeSdf(it.kind, f, rad, p.x, p.y);
  if (inside(a) <= 0) return a; // already inside — nothing to clip to
  // Bisection on t ∈ [0,1]: f(a)>0 (outside), f(b)≤0 (inside).
  let lo = 0, hi = 1;
  for (let i = 0; i < 28; i++) {
    const t = (lo + hi) / 2;
    const p = { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t };
    if (inside(p) > 0) lo = t; else hi = t;
  }
  const t = hi;
  return { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t };
}

/** Resolve one bound endpoint to a world-space point on the host outline,
 *  approached along the segment from `from` (world, unrotated local space). */
function boundEdgeWorld(bind: { id: string; fx: number; fy: number }, from: Pt,
  items: WbItem[], measure: MeasureFn): Pt | null {
  const host = items.find((i) => i.id === bind.id);
  if (!host) return null;
  const anchor = bindingAnchorWorld(bind, items, measure);
  if (!anchor) return null;
  const f = frameOf(host, measure);
  const c = frameCenter(f);
  // Segment in host-local space.
  const aL = host.angle ? unrot(from.x, from.y, c.x, c.y, host.angle) : from;
  const bL = host.angle ? unrot(anchor.x, anchor.y, c.x, c.y, host.angle) : anchor;
  const hit = outlineHit(host, f, aL, bL);
  if (!hit) return anchor;
  const w = host.angle ? rot(hit.x, hit.y, c.x, c.y, host.angle) : hit;
  // Small gap so the line stops just short of the edge. Anchor may already sit
  // on the outline (edge-fraction ports) — skip the gap when it does.
  const dx = anchor.x - w.x, dy = anchor.y - w.y;
  const len = Math.hypot(dx, dy);
  if (len < 1e-6) return w;
  const gap = Math.min(6, len);
  return { x: w.x + (dx / len) * gap, y: w.y + (dy / len) * gap };
}

/** Absolute (unrotated) world-space polyline for point-based items, with
 *  bound endpoints resolved against their hosts. */
export function resolvedPoints(it: WbItem, items: WbItem[], measure: MeasureFn): number[] {
  const p = it.points ?? [];
  const out: number[] = [];
  for (let i = 0; i + 1 < p.length; i += 2) out.push(it.x + p[i]!, it.y + p[i + 1]!);
  if ((it.kind === "line" || it.kind === "arrow") && out.length >= 4) {
    const f = frameOf(it, measure);
    const c = frameCenter(f);
    const toWorld = (lx: number, ly: number): Pt =>
      it.angle ? rot(lx, ly, c.x, c.y, it.angle) : { x: lx, y: ly };
    const toLocal = (w: Pt): Pt =>
      it.angle ? unrot(w.x, w.y, c.x, c.y, it.angle) : w;
    if (it.bindEnd) {
      const prev = toWorld(it.x + p[p.length - 4]!, it.y + p[p.length - 3]!);
      const edge = boundEdgeWorld(it.bindEnd, prev, items, measure);
      if (edge) {
        const l = toLocal(edge);
        out[out.length - 2] = l.x; out[out.length - 1] = l.y;
      }
    }
    if (it.bindStart) {
      const next = toWorld(it.x + p[2]!, it.y + p[3]!);
      const edge = boundEdgeWorld(it.bindStart, next, items, measure);
      if (edge) {
        const l = toLocal(edge);
        out[0] = l.x; out[1] = l.y;
      }
    }
  }
  return out;
}

// ── connector routing ───────────────────────────────────────────────────────

function dedupePts(pts: number[], eps = 1e-5): number[] {
  const out: number[] = [];
  for (let i = 0; i + 1 < pts.length; i += 2) {
    const x = pts[i]!, y = pts[i + 1]!;
    const n = out.length;
    if (!n || Math.hypot(x - out[n - 2]!, y - out[n - 1]!) > eps) out.push(x, y);
  }
  return out;
}

/** Outward axis direction of the shape edge nearest a fractional binding. */
function bindingOutward(bind: { fx: number; fy: number }): Pt {
  const fx = Math.max(0, Math.min(1, bind.fx)), fy = Math.max(0, Math.min(1, bind.fy));
  const dl = fx, dr = 1 - fx, dt = fy, db = 1 - fy;
  const m = Math.min(dl, dr, dt, db);
  if (m === dl) return { x: -1, y: 0 };
  if (m === dr) return { x: 1, y: 0 };
  if (m === dt) return { x: 0, y: -1 };
  return { x: 0, y: 1 };
}

/** Axis directions in which a connector leaves its start/end points. The end
 *  direction points OUTWARD from the endpoint (opposite the arrow's travel). */
function connectorEndpointDirs(pts: number[], it: WbItem): { s: Pt; e: Pt } {
  const sx = pts[0]!, sy = pts[1]!;
  const ex = pts[pts.length - 2]!, ey = pts[pts.length - 1]!;
  const dx = ex - sx, dy = ey - sy;
  const horizontal = Math.abs(dx) >= Math.abs(dy);
  const toward: Pt = horizontal
    ? { x: Math.sign(dx || 1), y: 0 }
    : { x: 0, y: Math.sign(dy || 1) };
  const back: Pt = { x: -toward.x, y: -toward.y };
  return {
    s: it.bindStart ? bindingOutward(it.bindStart) : toward,
    e: it.bindEnd ? bindingOutward(it.bindEnd) : back,
  };
}

function clampNum(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

/** Cubic-bezier connector. Two-point unbound connectors get a gentle bow;
 *  bound connectors use port normals so they leave/arrive perpendicular to
 *  shape edges. Multi-point connectors interpolate their vertices smoothly. */
function bezierConnectorPoints(pts: number[], it: WbItem): number[] {
  const n = pts.length / 2;
  if (n !== 2) return curveThrough(pts);
  const sx = pts[0]!, sy = pts[1]!, ex = pts[2]!, ey = pts[3]!;
  const dx = ex - sx, dy = ey - sy;
  const dist = Math.hypot(dx, dy);
  if (dist < 1e-3) return pts.slice();
  let c1x: number, c1y: number, c2x: number, c2y: number;
  if (!it.bindStart && !it.bindEnd) {
    // A free two-point curve is an arc rather than an S: bow to the left of
    // the drag direction (upwards for a left→right arrow on screen).
    const nx = dy / dist, ny = -dx / dist;
    const bow = clampNum(dist * 0.18, 12, 58);
    c1x = sx + dx / 3 + nx * bow; c1y = sy + dy / 3 + ny * bow;
    c2x = sx + dx * 2 / 3 + nx * bow; c2y = sy + dy * 2 / 3 + ny * bow;
  } else {
    const dirs = connectorEndpointDirs(pts, it);
    const handle = clampNum(dist * 0.42, 22, 150);
    c1x = sx + dirs.s.x * handle; c1y = sy + dirs.s.y * handle;
    c2x = ex + dirs.e.x * handle; c2y = ey + dirs.e.y * handle;
  }
  const controlLen = Math.hypot(c1x - sx, c1y - sy) + Math.hypot(c2x - c1x, c2y - c1y) +
    Math.hypot(ex - c2x, ey - c2y);
  const steps = Math.max(18, Math.min(72, Math.ceil(controlLen / 8)));
  const out: number[] = [];
  for (let i = 0; i <= steps; i++) {
    const t = i / steps, q = 1 - t;
    out.push(
      q * q * q * sx + 3 * q * q * t * c1x + 3 * q * t * t * c2x + t * t * t * ex,
      q * q * q * sy + 3 * q * q * t * c1y + 3 * q * t * t * c2y + t * t * t * ey,
    );
  }
  return out;
}

/** Obstacle-free Manhattan connection between two points, as a Z when both
 *  coordinates differ. `prefH` chooses whether the first leg is horizontal. */
function orthogonalZ(a: Pt, b: Pt, prefH: boolean): number[] {
  if (Math.abs(a.x - b.x) < 1e-5 || Math.abs(a.y - b.y) < 1e-5) return [a.x, a.y, b.x, b.y];
  if (prefH) {
    const xm = (a.x + b.x) / 2;
    return [a.x, a.y, xm, a.y, xm, b.y, b.x, b.y];
  }
  const ym = (a.y + b.y) / 2;
  return [a.x, a.y, a.x, ym, b.x, ym, b.x, b.y];
}

/** Quadratic-rounded corners over an axis-aligned open polyline. */
function roundOrthogonalPoints(pts: number[], radius: number): number[] {
  const src = dedupePts(pts, 1e-4);
  const n = src.length / 2;
  if (n < 3 || radius < 0.4) return src;
  const out: number[] = [src[0]!, src[1]!];
  for (let i = 1; i < n - 1; i++) {
    const px = src[(i - 1) * 2]!, py = src[(i - 1) * 2 + 1]!;
    const cx = src[i * 2]!, cy = src[i * 2 + 1]!;
    const nx = src[(i + 1) * 2]!, ny = src[(i + 1) * 2 + 1]!;
    const l1 = Math.hypot(cx - px, cy - py), l2 = Math.hypot(nx - cx, ny - cy);
    if (l1 < 1e-4 || l2 < 1e-4) continue;
    const u1x = (cx - px) / l1, u1y = (cy - py) / l1;
    const u2x = (nx - cx) / l2, u2y = (ny - cy) / l2;
    const cross = u1x * u2y - u1y * u2x;
    const rr = Math.min(radius, l1 * 0.48, l2 * 0.48);
    if (Math.abs(cross) < 0.01 || rr < 0.45) {
      out.push(cx, cy);
      continue;
    }
    const ax = cx - u1x * rr, ay = cy - u1y * rr;
    const bx = cx + u2x * rr, by = cy + u2y * rr;
    out.push(ax, ay);
    // Quadratic corner: tangent at both trim points, visually circular for
    // the small radii connectors use, and cheap to stroke as capsules.
    for (let s = 1; s <= 5; s++) {
      const t = s / 6, q = 1 - t;
      out.push(
        q * q * ax + 2 * q * t * cx + t * t * bx,
        q * q * ay + 2 * q * t * cy + t * t * by,
      );
    }
    out.push(bx, by);
  }
  out.push(src[src.length - 2]!, src[src.length - 1]!);
  return dedupePts(out, 1e-4);
}

/** Manhattan connector geometry before crossing jumps. Bound two-point
 *  connectors get short port-normal stubs; user-authored intermediate
 *  vertices are preserved and coerced into horizontal/vertical legs. */
function gridConnectorPoints(pts: number[], it: WbItem): number[] {
  const radius = Math.max(0, Math.min(96, it.cornerRadius ?? 12));
  let base: number[];
  if (pts.length / 2 === 2) {
    const sx = pts[0]!, sy = pts[1]!, ex = pts[2]!, ey = pts[3]!;
    const dirs = connectorEndpointDirs(pts, it);
    const stub = Math.max(20, radius + 10);
    const a = it.bindStart ? { x: sx + dirs.s.x * stub, y: sy + dirs.s.y * stub } : { x: sx, y: sy };
    const b = it.bindEnd ? { x: ex + dirs.e.x * stub, y: ey + dirs.e.y * stub } : { x: ex, y: ey };
    const prefH = it.bindStart ? dirs.s.x !== 0
      : it.bindEnd ? dirs.e.x !== 0
        : Math.abs(ex - sx) >= Math.abs(ey - sy);
    const z = orthogonalZ(a, b, prefH);
    base = [sx, sy];
    if (Math.hypot(a.x - sx, a.y - sy) > 1e-4) base.push(a.x, a.y);
    for (let i = 1; i < z.length / 2 - 1; i++) base.push(z[i * 2]!, z[i * 2 + 1]!);
    if (Math.hypot(b.x - ex, b.y - ey) > 1e-4) base.push(b.x, b.y);
    base.push(ex, ey);
  } else {
    base = [pts[0]!, pts[1]!];
    for (let i = 0; i + 3 < pts.length; i += 2) {
      const x0 = pts[i]!, y0 = pts[i + 1]!, x1 = pts[i + 2]!, y1 = pts[i + 3]!;
      const dx = x1 - x0, dy = y1 - y0;
      if (Math.abs(dx) > 1e-4 && Math.abs(dy) > 1e-4) {
        if (Math.abs(dx) >= Math.abs(dy)) base.push(x1, y0);
        else base.push(x0, y1);
      }
      base.push(x1, y1);
    }
  }
  return roundOrthogonalPoints(dedupePts(base, 1e-4), radius);
}

/** Routed connector polyline in the item's unrotated local world frame,
 *  before cross-jump decoration. This is the shared hit/render/export path. */
export function connectorBasePoints(it: WbItem, items: WbItem[], measure: MeasureFn): number[] {
  const pts = resolvedPoints(it, items, measure);
  if (pts.length < 4) return pts;
  const route = it.arrowRoute ?? "linear";
  if (route === "bezier") return bezierConnectorPoints(pts, it);
  if (route === "grid") return gridConnectorPoints(pts, it);
  return it.round ? curveThrough(pts) : pts;
}

/** Evenly resample an open polyline. Units are whatever the input uses. */
export function resamplePolyline(pts: number[], step: number): number[] {
  if (pts.length < 4) return pts.slice();
  const out: number[] = [pts[0]!, pts[1]!];
  const st = Math.max(0.5, step);
  for (let i = 0; i + 3 < pts.length; i += 2) {
    const x0 = pts[i]!, y0 = pts[i + 1]!, x1 = pts[i + 2]!, y1 = pts[i + 3]!;
    const len = Math.hypot(x1 - x0, y1 - y0);
    if (len < 1e-6) continue;
    const count = Math.floor(len / st);
    for (let j = 1; j <= count; j++) {
      const d = j * st;
      out.push(x0 + (x1 - x0) * d / len, y0 + (y1 - y0) * d / len);
    }
    out.push(x1, y1);
  }
  return dedupePts(out, 1e-4);
}

function cumulativeLengths(pts: number[]): number[] {
  const out = [0];
  let acc = 0;
  for (let i = 0; i + 3 < pts.length; i += 2) {
    acc += Math.hypot(pts[i + 2]! - pts[i]!, pts[i + 3]! - pts[i + 1]!);
    out.push(acc);
  }
  return out;
}

/** Point at a fractional arc-length position along an open polyline. */
export function pointAtPolylineFraction(pts: number[], frac: number): Pt {
  if (pts.length < 4) return { x: pts[0] ?? 0, y: pts[1] ?? 0 };
  const cum = cumulativeLengths(pts);
  const total = cum[cum.length - 1]!;
  const target = total * Math.max(0, Math.min(1, frac));
  for (let i = 0; i + 3 < pts.length; i += 2) {
    const a = cum[i / 2]!, b = cum[i / 2 + 1]!;
    if (target <= b || i + 5 >= pts.length) {
      const t = b > a ? (target - a) / (b - a) : 0;
      return {
        x: pts[i]! + (pts[i + 2]! - pts[i]!) * t,
        y: pts[i + 1]! + (pts[i + 3]! - pts[i + 1]!) * t,
      };
    }
  }
  return { x: pts[pts.length - 2]!, y: pts[pts.length - 1]! };
}

function segmentHit(ax: number, ay: number, bx: number, by: number,
  cx: number, cy: number, dx: number, dy: number): { t: number; u: number; x: number; y: number } | null {
  const rx = bx - ax, ry = by - ay, sx = dx - cx, sy = dy - cy;
  const den = rx * sy - ry * sx;
  if (Math.abs(den) < 1e-9) return null;
  const qx = cx - ax, qy = cy - ay;
  const t = (qx * sy - qy * sx) / den;
  const u = (qx * ry - qy * rx) / den;
  return { t, u, x: ax + rx * t, y: ay + ry * t };
}

interface JumpEvent { s: number; x: number; y: number; tx: number; ty: number }

/** Insert small semicircular hops at path crossings. The hop is perpendicular
 *  to the travelled segment, so it reads correctly on horizontal and vertical
 *  legs alike. */
function insertJumps(base: number[], events: JumpEvent[], radius: number): number[] {
  const step = Math.max(1.4, radius / 4);
  const rs = resamplePolyline(base, step);
  if (rs.length < 4) return base;
  const cum = cumulativeLengths(rs);
  const count = cum.length;
  const out: number[] = [];
  let idx = 0;
  const push = (x: number, y: number) => {
    const n = out.length;
    if (!n || Math.hypot(x - out[n - 2]!, y - out[n - 1]!) > 0.03) out.push(x, y);
  };
  events.forEach(ev => {
    const s0 = ev.s - radius, s1 = ev.s + radius;
    for (; idx < count && cum[idx]! < s0; idx++) push(rs[idx * 2]!, rs[idx * 2 + 1]!);
    const tl = Math.hypot(ev.tx, ev.ty) || 1;
    const tx = ev.tx / tl, ty = ev.ty / tl;
    const nx = -ty, ny = tx;
    for (let k = 0; k <= 10; k++) {
      const a = Math.PI - Math.PI * (k / 10);
      push(
        ev.x + tx * Math.cos(a) * radius + nx * Math.sin(a) * radius,
        ev.y + ty * Math.cos(a) * radius + ny * Math.sin(a) * radius,
      );
    }
    for (; idx < count && cum[idx]! <= s1; idx++) {}
  });
  for (; idx < count; idx++) push(rs[idx * 2]!, rs[idx * 2 + 1]!);
  return out.length >= 4 ? out : base;
}

/** Detect crossings with other connectors and decorate this grid connector
 *  with hop arcs. Rotated connectors are excluded: their local frames don't
 *  share a common unrotated coordinate system cheaply. */
function applyEdgeJumps(it: WbItem, base: number[], items: WbItem[], measure: MeasureFn): number[] {
  if (!it.edgeJumps || it.angle) return base;
  const radius = Math.max(5.5, it.size * 2.2);
  const cum = cumulativeLengths(base);
  const events: JumpEvent[] = [];
  const selfIdx = items.findIndex((o) => o === it || o.id === it.id);
  for (let i = 0; i + 3 < base.length; i += 2) {
    const ax = base[i]!, ay = base[i + 1]!, bx = base[i + 2]!, by = base[i + 3]!;
    const alen = Math.hypot(bx - ax, by - ay);
    if (alen < radius * 2) continue;
    const padA = Math.min(0.45, (radius + 2) / alen);
    items.forEach((other, otherIdx) => {
      if (other === it || other.id === it.id) return;
      if (other.kind !== "line" && other.kind !== "arrow") return;
      if (other.angle) return;
      // When both crossing connectors can jump, the topmost one owns the
      // hop; otherwise both paths deform at the same crossing. A disabled
      // top connector yields the hop to an enabled lower one.
      const otherCanJump = other.edgeJumps === true && other.arrowRoute === "grid";
      if (otherCanJump && selfIdx >= 0 && otherIdx > selfIdx) return;
      const op = connectorBasePoints(other, items, measure);
      for (let j = 0; j + 3 < op.length; j += 2) {
        const cx = op[j]!, cy = op[j + 1]!, dx = op[j + 2]!, dy = op[j + 3]!;
        const blen = Math.hypot(dx - cx, dy - cy);
        if (blen < 1e-5) continue;
        const hit = segmentHit(ax, ay, bx, by, cx, cy, dx, dy);
        if (!hit) continue;
        const padB = Math.min(0.45, (radius + 2) / blen);
        if (hit.t < padA || hit.t > 1 - padA || hit.u < padB || hit.u > 1 - padB) continue;
        events.push({
          s: cum[i]! + hit.t * alen,
          x: hit.x, y: hit.y,
          tx: (bx - ax) / alen, ty: (by - ay) / alen,
        });
      }
    });
  }
  if (!events.length) return base;
  events.sort((a, b) => a.s - b.s);
  const filtered: JumpEvent[] = [];
  events.forEach(ev => {
    const last = filtered[filtered.length - 1];
    if (!last || ev.s - last.s > radius * 2.4) filtered.push(ev);
  });
  return filtered.length ? insertJumps(base, filtered, radius) : base;
}

/** Fully decorated connector path used for rendering and precise hit tests. */
export function connectorRenderPoints(it: WbItem, items: WbItem[], measure: MeasureFn): number[] {
  const base = connectorBasePoints(it, items, measure);
  if ((it.kind !== "line" && it.kind !== "arrow") || it.arrowRoute !== "grid" || !it.edgeJumps) return base;
  return applyEdgeJumps(it, base, items, measure);
}

/** Offset a polyline normal to itself. Screen/world-unit agnostic; suitable
 *  for double-line strokes. */
export function offsetPolyline(pts: number[], dist: number, closed = false): number[] {
  const src = dedupePts(pts, 1e-4);
  let n = src.length / 2;
  if (n < 2) return src;
  if (closed && Math.hypot(src[0]! - src[(n - 1) * 2]!, src[1]! - src[(n - 1) * 2 + 1]!) < 1e-4) n--;
  if (n < 2) return src;
  const px = (i: number): number => src[(closed ? (i + n) % n : Math.max(0, Math.min(n - 1, i))) * 2]!;
  const py = (i: number): number => src[(closed ? (i + n) % n : Math.max(0, Math.min(n - 1, i))) * 2 + 1]!;
  const segCount = closed ? n : n - 1;
  const normals: Pt[] = [];
  for (let i = 0; i < segCount; i++) {
    const dx = px(i + 1) - px(i), dy = py(i + 1) - py(i);
    const l = Math.hypot(dx, dy) || 1;
    normals.push({ x: -dy / l, y: dx / l });
  }
  const out: number[] = [];
  for (let i = 0; i < n; i++) {
    let nx = 0, ny = 0;
    if (!closed && i === 0) {
      nx = normals[0]!.x; ny = normals[0]!.y;
    } else if (!closed && i === n - 1) {
      nx = normals[normals.length - 1]!.x; ny = normals[normals.length - 1]!.y;
    } else {
      const a = normals[(i - 1 + normals.length) % normals.length]!;
      const b = normals[i % normals.length]!;
      nx = a.x + b.x; ny = a.y + b.y;
      const l = Math.hypot(nx, ny);
      if (l < 1e-5) { nx = b.x; ny = b.y; } else { nx /= l; ny /= l; }
    }
    // Miter compensation keeps right-angle offsets from collapsing inward.
    const ref = normals[Math.min(i, normals.length - 1)]!;
    const dot = Math.max(0.58, Math.abs(nx * ref.x + ny * ref.y));
    out.push(px(i) + nx * dist / dot, py(i) + ny * dist / dot);
  }
  if (closed) out.push(out[0]!, out[1]!);
  return out;
}

/** Sinusoidal displacement along a polyline. Endpoints are tapered so arrow
 *  tips and bindings stay anchored; `phase` is in path-length units. */
export function wavyPolyline(pts: number[], amplitude: number, wavelength: number, phase = 0): number[] {
  const wave = Math.max(8, wavelength);
  const rs = resamplePolyline(pts, Math.max(1.4, wave / 12));
  const n = rs.length / 2;
  if (n < 2) return rs;
  const cum = cumulativeLengths(rs);
  const total = cum[cum.length - 1]!;
  const taperLen = Math.max(4, wave * 0.45);
  const out: number[] = [];
  for (let i = 0; i < n; i++) {
    const i0 = Math.max(0, i - 1), i1 = Math.min(n - 1, i + 1);
    const dx = rs[i1 * 2]! - rs[i0 * 2]!, dy = rs[i1 * 2 + 1]! - rs[i0 * 2 + 1]!;
    const l = Math.hypot(dx, dy) || 1;
    const nx = -dy / l, ny = dx / l;
    const s = cum[i]!;
    const taper = Math.max(0, Math.min(1, s / taperLen, (total - s) / taperLen));
    const off = Math.sin((s - phase) / wave * Math.PI * 2) * amplitude * taper;
    out.push(rs[i * 2]! + nx * off, rs[i * 2 + 1]! + ny * off);
  }
  return out;
}

// ── hit testing ─────────────────────────────────────────────────────────────

/** Point-in-item test (tolerance in world px). */
export function hitItem(it: WbItem, wx: number, wy: number, tol: number,
  measure: MeasureFn, items: WbItem[]): boolean {
  const f = frameOf(it, measure);
  const c = frameCenter(f);
  const p = it.angle ? unrot(wx, wy, c.x, c.y, it.angle) : { x: wx, y: wy };
  switch (it.kind) {
    case "stroke": {
      const pts = resolvedPoints(it, items, measure);
      for (let i = 0; i + 3 < pts.length; i += 2) {
        if (distToSeg(p.x, p.y, pts[i]!, pts[i + 1]!, pts[i + 2]!, pts[i + 3]!) < tol + it.size) return true;
      }
      return pts.length === 2 && Math.hypot(p.x - pts[0]!, p.y - pts[1]!) < tol + it.size;
    }
    case "line":
    case "arrow": {
      const sp = connectorRenderPoints(it, items, measure);
      for (let i = 0; i + 3 < sp.length; i += 2) {
        if (distToSeg(p.x, p.y, sp[i]!, sp[i + 1]!, sp[i + 2]!, sp[i + 3]!) < tol + it.size) return true;
      }
      return false;
    }
    case "ellipse": {
      const rx = Math.max(f.w / 2, 0.001), ry = Math.max(f.h / 2, 0.001);
      const u = (p.x - c.x) / rx, v = (p.y - c.y) / ry;
      const d = u * u + v * v;
      // Transparent rings hit only their stroke band; filled closed shapes
      // hit their whole interior plus an outline tolerance band outside.
      if (it.fill < 0) {
        const dx = p.x - c.x, dy = p.y - c.y;
        const k0 = Math.hypot(dx / rx, dy / ry);
        const k1 = Math.hypot(dx / (rx * rx), dy / (ry * ry));
        const sd = k1 > 0.000001 ? k0 * (k0 - 1) / k1 : -Math.min(rx, ry);
        return Math.abs(sd) <= it.size / 2 + tol;
      }
      if (d <= 1) return true;
      return Math.abs(Math.sqrt(d) - 1) * Math.min(rx, ry) <= tol + it.size;
    }
    case "diamond": {
      const rx = Math.max(f.w / 2, 0.001), ry = Math.max(f.h / 2, 0.001);
      const d = Math.abs((p.x - c.x) / rx) + Math.abs((p.y - c.y) / ry);
      if (d <= 1) return true;
      return Math.abs(d - 1) * Math.min(rx, ry) <= tol + it.size;
    }
    case "rect": {
      const rad = rectRadius(it, f);
      if (rad > 0) return roundRectSdf(p.x, p.y, f, rad) <= tol + it.size;
      return p.x >= f.x - tol && p.x <= f.x + f.w + tol && p.y >= f.y - tol && p.y <= f.y + f.h + tol;
    }
    default:
      return p.x >= f.x - tol && p.x <= f.x + f.w + tol && p.y >= f.y - tol && p.y <= f.y + f.h + tol;
  }
}

/** Segments of an item for eraser intersection — local (unrotated) world pts. */
export function itemSegments(it: WbItem, items: WbItem[], measure: MeasureFn): number[] {
  if (it.kind === "stroke") return resolvedPoints(it, items, measure);
  if (it.kind === "line" || it.kind === "arrow") return connectorRenderPoints(it, items, measure);
  const f = frameOf(it, measure);
  if (it.kind === "ellipse") {
    const out: number[] = [];
    const n = 32;
    for (let i = 0; i <= n; i++) {
      const a = (i / n) * Math.PI * 2;
      out.push(f.x + f.w / 2 + Math.cos(a) * f.w / 2, f.y + f.h / 2 + Math.sin(a) * f.h / 2);
    }
    return out;
  }
  if (it.kind === "diamond") {
    const cx = f.x + f.w / 2, cy = f.y + f.h / 2;
    return [cx, f.y, f.x + f.w, cy, cx, f.y + f.h, f.x, cy, cx, f.y];
  }
  const rad = rectRadius(it, f);
  if (rad > 0) {
    // Rounded rect outline as a world-space arc polyline — the eraser's
    // segment test then tracks the curved edge.
    const r = Math.min(rad, f.w / 2, f.h / 2);
    const n = 4, out: number[] = [];
    const arc = (cx: number, cy: number, a0: number, a1: number) => {
      for (let i = 0; i <= n; i++) {
        const a = a0 + (a1 - a0) * (i / n);
        out.push(cx + Math.cos(a) * r, cy + Math.sin(a) * r);
      }
    };
    arc(f.x + f.w - r, f.y + r, -Math.PI / 2, 0);
    arc(f.x + f.w - r, f.y + f.h - r, 0, Math.PI / 2);
    arc(f.x + r, f.y + f.h - r, Math.PI / 2, Math.PI);
    arc(f.x + r, f.y + r, Math.PI, Math.PI * 1.5);
    out.push(out[0]!, out[1]!);
    return out;
  }
  return [f.x, f.y, f.x + f.w, f.y, f.x + f.w, f.y + f.h, f.x, f.y + f.h, f.x, f.y];
}

/** Eraser touch: segment within `r` of the point, or inside a filled shape. */
export function eraserHits(it: WbItem, wx: number, wy: number, r: number,
  measure: MeasureFn, items: WbItem[]): boolean {
  const f = frameOf(it, measure);
  const c = frameCenter(f);
  const p = it.angle ? unrot(wx, wy, c.x, c.y, it.angle) : { x: wx, y: wy };
  if ((it.kind === "rect" || it.kind === "sticky" || it.kind === "text" || it.kind === "image") &&
      p.x >= f.x && p.x <= f.x + f.w && p.y >= f.y && p.y <= f.y + f.h) return true;
  if ((it.kind === "ellipse" || it.kind === "diamond") && it.fill >= 0 &&
      hitItem(it, wx, wy, 0, measure, items)) return true;
  const seg = itemSegments(it, items, measure);
  for (let i = 0; i + 3 < seg.length; i += 2) {
    if (distToSeg(p.x, p.y, seg[i]!, seg[i + 1]!, seg[i + 2]!, seg[i + 3]!) < r + it.size / 2) return true;
  }
  return false;
}

/** Densified smooth polyline through `pts` (uniform Catmull-Rom) — used for
 *  round-edged line/arrow items, both for rendering and hit-testing. */
export function curveThrough(pts: number[]): number[] {
  const n = pts.length / 2;
  if (n < 3) return pts.slice();
  const P = (i: number): Pt => {
    const j = i < 0 ? 0 : i >= n ? n - 1 : i;
    return { x: pts[j * 2]!, y: pts[j * 2 + 1]! };
  };
  const out: number[] = [];
  for (let i = 0; i < n - 1; i++) {
    const p0 = P(i - 1), p1 = P(i), p2 = P(i + 1), p3 = P(i + 2);
    const len = Math.hypot(p2.x - p1.x, p2.y - p1.y);
    const steps = Math.max(4, Math.min(32, Math.round(len / 8)));
    for (let s = i === 0 ? 0 : 1; s <= steps; s++) {
      const t = s / steps, t2 = t * t, t3 = t2 * t;
      out.push(
        0.5 * (2 * p1.x + (p2.x - p0.x) * t + (2 * p0.x - 5 * p1.x + 4 * p2.x - p3.x) * t2 + (3 * p1.x - p0.x - 3 * p2.x + p3.x) * t3),
        0.5 * (2 * p1.y + (p2.y - p0.y) * t + (2 * p0.y - 5 * p1.y + 4 * p2.y - p3.y) * t2 + (3 * p1.y - p0.y - 3 * p2.y + p3.y) * t3),
      );
    }
  }
  return out;
}

// ── snapping ────────────────────────────────────────────────────────────────

export interface Snap {
  dx: number;
  dy: number;
  /** Guide lines to draw: world x for a vertical guide, world y for horizontal. */
  gx: number | null;
  gy: number | null;
}

/** Snap a dragged AABB to edges/centers of `others` within `tol` world px. */
export function snapDelta(drag: Frame, others: Frame[], tol: number): Snap {
  const xs = (f: Frame): number[] => [f.x, f.x + f.w / 2, f.x + f.w];
  const ys = (f: Frame): number[] => [f.y, f.y + f.h / 2, f.y + f.h];
  const dragX = xs(drag), dragY = ys(drag);
  let bestX = { d: tol, v: 0, g: null as number | null };
  let bestY = { d: tol, v: 0, g: null as number | null };
  others.forEach(f => {
    xs(f).forEach(c => dragX.forEach(d => {
      const delta = c - d;
      if (Math.abs(delta) < bestX.d) bestX = { d: Math.abs(delta), v: delta, g: c };
    }));
    ys(f).forEach(c => dragY.forEach(d => {
      const delta = c - d;
      if (Math.abs(delta) < bestY.d) bestY = { d: Math.abs(delta), v: delta, g: c };
    }));
  });
  return {
    dx: bestX.g !== null ? bestX.v : 0,
    dy: bestY.g !== null ? bestY.v : 0,
    gx: bestX.g, gy: bestY.g,
  };
}
