// ============================================================================
// wb/draw.ts — whiteboard item renderer. Draws every item kind with
// Excalidraw-style hand-drawn strokes, fill styles (solid / hachure /
// cross-hatch), dash patterns, arrowheads, and container-bound text.
//
// Everything flows through WbPainter: world→screen transforms, rough-stroke
// emission, dashed polylines, clipped hatching, and convex scanline fills.
// ============================================================================

import { drawTextChunk, fragmentCorners, type GpuTextPass, type Rgba } from "../text/gpu-text";
import type { RunCache } from "../text/run-cache";
import { hex, withAlpha } from "../text/color";
import { INLINE_HIGHLIGHT_COLORS, INLINE_TEXT_COLORS } from "../text/format-toolbar";
import { FALLBACK_FACES } from "../text/fonts";
import type { TextAtlas, AtlasRegion } from "../text/atlas";
import type { ThemeTokens } from "../app/theme";
import { wbFontSize, type WbItem } from "./model";
import {
  frameOf, frameCenter, resolvedPoints, faceFor, LINE_H, curveThrough,
  rectRadius, clipHatchLine, unrot, connectorRenderPoints, offsetPolyline,
  wavyPolyline,
  type MeasureFn, type Frame,
} from "./geometry";
import {
  connectorTextLayout, richLayout, textStartY, lineBaseX, lineForOff, xInLine,
  type RichLayout, type RichLine, type RichSeg, type SpanField,
} from "./richtext";

// ── palettes ────────────────────────────────────────────────────────────────

export const STROKE_COLORS: Rgba[] = [
  // Original six — persisted files reference indices 0-5; keep them stable.
  [0.92, 0.92, 0.92, 1], // 0 ink
  [0.93, 0.42, 0.46, 1], // 1 red
  [0.95, 0.65, 0.28, 1], // 2 orange
  [0.48, 0.80, 0.48, 1], // 3 green
  [0.38, 0.68, 0.98, 1], // 4 blue
  [0.68, 0.58, 0.98, 1], // 5 violet
  // Expanded shades — PALETTE_ROWS lays them out light→deep per hue.
  [0.64, 0.66, 0.72, 1], // 6 gray mid
  [0.38, 0.40, 0.46, 1], // 7 gray deep
  [0.96, 0.62, 0.64, 1], // 8 red light
  [0.76, 0.24, 0.30, 1], // 9 red deep
  [0.98, 0.78, 0.48, 1], // 10 orange light
  [0.84, 0.48, 0.14, 1], // 11 orange deep
  [0.98, 0.88, 0.55, 1], // 12 yellow light
  [0.93, 0.77, 0.30, 1], // 13 yellow
  [0.78, 0.59, 0.15, 1], // 14 yellow deep
  [0.66, 0.90, 0.64, 1], // 15 green light
  [0.27, 0.62, 0.34, 1], // 16 green deep
  [0.55, 0.88, 0.82, 1], // 17 teal light
  [0.30, 0.74, 0.71, 1], // 18 teal
  [0.15, 0.55, 0.54, 1], // 19 teal deep
  [0.62, 0.82, 1.00, 1], // 20 blue light
  [0.21, 0.47, 0.84, 1], // 21 blue deep
  [0.80, 0.72, 1.00, 1], // 22 violet light
  [0.49, 0.37, 0.84, 1], // 23 violet deep
  [0.97, 0.68, 0.82, 1], // 24 pink light
  [0.92, 0.45, 0.66, 1], // 25 pink
  [0.76, 0.26, 0.48, 1], // 26 pink deep
];
export const STROKE_NAMES = ["Ink", "Red", "Orange", "Green", "Blue", "Violet"];

/** Compact swatch-row subset — the original six; the rest live behind the
 *  palette popover's expand button. */
export const BASE_SWATCHES = [0, 1, 2, 3, 4, 5];

/** Palette popup layout — each row is a hue family listed light→deep as
 *  indices into the color palettes (STROKE_COLORS, FILL_COLORS and
 *  STICKY_COLORS all share this hue-corresponding ordering). */
export const PALETTE_ROWS: { name: string; idx: number[] }[] = [
  { name: "Gray", idx: [0, 6, 7] },
  { name: "Red", idx: [8, 1, 9] },
  { name: "Orange", idx: [10, 2, 11] },
  { name: "Yellow", idx: [12, 13, 14] },
  { name: "Green", idx: [15, 3, 16] },
  { name: "Teal", idx: [17, 18, 19] },
  { name: "Blue", idx: [20, 4, 21] },
  { name: "Violet", idx: [22, 5, 23] },
  { name: "Pink", idx: [24, 25, 26] },
];

/** Derives a translucent fill swatch from a stroke color — pulled toward
 *  its own luma and dimmed, matching the hand-tuned original six. */
const mutedFill = (c: Rgba, a = 0.32): Rgba => {
  const l = 0.3 * c[0] + 0.59 * c[1] + 0.11 * c[2];
  const f = (v: number): number => Math.min(1, (v * 0.72 + l * 0.28) * 0.92);
  return [f(c[0]), f(c[1]), f(c[2]), a];
};

/** Derives a dark sticky-paper shade from a stroke color. */
const dimSticky = (c: Rgba): Rgba => {
  const l = 0.3 * c[0] + 0.59 * c[1] + 0.11 * c[2];
  const f = (v: number): number => Math.min(1, v * 0.36 + l * 0.12);
  return [f(c[0]), f(c[1]), f(c[2]), 1];
};

/** Fill swatches — muted, slightly translucent so shapes stay sketchy.
 *  Indices pair hue-wise with STROKE_COLORS. */
export const FILL_COLORS: Rgba[] = [
  [0.83, 0.83, 0.83, 0.28],
  [0.88, 0.36, 0.40, 0.32],
  [0.90, 0.58, 0.22, 0.34],
  [0.40, 0.72, 0.40, 0.32],
  [0.32, 0.60, 0.92, 0.34],
  [0.60, 0.50, 0.94, 0.34],
  ...STROKE_COLORS.slice(6).map((c) => mutedFill(c)),
];

/** Sticky paper colors — dark shades; indices pair with FILL_COLORS. */
export const STICKY_COLORS: Rgba[] = [
  [0.25, 0.25, 0.25, 1],
  [0.42, 0.28, 0.30, 1],
  [0.46, 0.36, 0.20, 1],
  [0.24, 0.36, 0.28, 1],
  [0.24, 0.32, 0.44, 1],
  [0.34, 0.28, 0.46, 1],
  ...STROKE_COLORS.slice(6).map(dimSticky),
];

export { hex, withAlpha };

// ── seeded rng (deterministic wobble) ───────────────────────────────────────

function hash32(s: string): number {
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = (h * 33 ^ s.charCodeAt(i)) >>> 0;
  return h;
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ── markdown-lite (sticky notes) ──────────────────────────────────────────────
//
// Supported: `#`/`##`/`###` headings, `-`/`*`/`•` bullets, `N.` lists,
// `>` quotes, `**bold**`, `*italic*`, `` `code` ``. Rendered styling only —
// while editing a sticky the raw source shows so the markers stay editable.

export interface MdSeg { str: string; face: string }
export interface MdSrcLine { segs: MdSeg[]; sizeMul: number; hang: number }
export interface MdVisLine { segs: MdSeg[]; w: number; sizeMul: number; indent: number }

function mdSegFace(font: string | undefined, bold: boolean, ital: boolean, mono: boolean): string {
  return faceFor(mono ? "mono" : font, bold ? 700 : 400, ital);
}

export function mdParseLine(raw: string, font: string | undefined): MdSrcLine {
  let sizeMul = 1, hang = 0, s = raw;
  const hm = /^(#{1,4})\s+(.*)$/.exec(s);
  if (hm) {
    sizeMul = [1.6, 1.35, 1.18, 1.05][Math.min(4, hm[1]!.length) - 1]!;
    s = hm[2]!;
  } else if (/^\s*[-*•]\s+/.test(s)) {
    s = "•  " + s.replace(/^\s*[-*•]\s+/, ""); hang = 9;
  } else if (/^\s*\d+\.\s+/.test(s)) {
    s = s.replace(/^\s*/, ""); hang = 9;
  } else if (/^>\s+/.test(s)) {
    s = s.replace(/^>\s+/, ""); hang = 10;
  }
  const segs: MdSeg[] = [];
  let bold = !!hm, ital = false, mono = false, cur = "";
  const flush = () => {
    if (cur) segs.push({ str: cur, face: mdSegFace(font, bold, ital, mono) });
    cur = "";
  };
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]!;
    if (!mono && ch === "*" && s[i + 1] === "*") { flush(); bold = !bold; i++; continue; }
    if (!mono && ch === "*") { flush(); ital = !ital; continue; }
    if (ch === "`") { flush(); mono = !mono; continue; }
    cur += ch;
  }
  flush();
  return { segs, sizeMul, hang };
}

/** Wrap one parsed line into visual lines at `maxW` world px. */
export function mdWrapLine(l: MdSrcLine, font: string | undefined, fs: number, maxW: number,
  mf: (face: string, sizeW: number, s: string) => number): MdVisLine[] {
  const px = fs * l.sizeMul;
  const toks: { str: string; face: string; sp: boolean }[] = [];
  for (let si = 0; si < l.segs.length; si++) {
    const seg = l.segs[si]!;
    const parts = seg.str.split(/(\s+)/);
    for (let pi = 0; pi < parts.length; pi++) {
      const part = parts[pi]!;
      if (part) toks.push({ str: part, face: seg.face, sp: /^\s+$/.test(part) });
    }
  }
  const out: MdVisLine[] = [];
  let segs: MdSeg[] = [], w = 0, indent = 0;
  const pushTok = (str: string, face: string) => {
    const last = segs[segs.length - 1];
    if (last && last.face === face) last.str += str; else segs.push({ str, face });
  };
  const flush = () => {
    if (segs.length) out.push({ segs, w, sizeMul: l.sizeMul, indent });
    segs = []; w = 0; indent = l.hang;
  };
  for (let ti = 0; ti < toks.length; ti++) {
    const tok = toks[ti]!;
    const tw = mf(tok.face, px, tok.str);
    if (!tok.sp && w + tw > maxW && segs.length) flush();
    if (tok.sp && !segs.length) continue;
    pushTok(tok.str, tok.face);
    w += tw;
  }
  flush();
  if (!out.length) {
    out.push({ segs: [{ str: " ", face: faceFor(font) }], w: 0, sizeMul: l.sizeMul, indent: 0 });
  }
  return out;
}

// ── painter ─────────────────────────────────────────────────────────────────

export interface PainterOpts {
  pass: GpuTextPass;
  cache: RunCache;
  atlas: TextAtlas;
  theme: ThemeTokens;
  /** Resolve an image asset id to an atlas region (image atlas). */
  images?: (asset: string) => { region: AtlasRegion; atlas: TextAtlas } | null;
  /** world→screen transforms */
  w2sX: (x: number) => number;
  w2sY: (y: number) => number;
  zoom: number;
  /** Buffer px per logical px — text rasterizes/snaps in physical pixels. */
  pixelScale?: number;
  /** Visible world rect (with margin) — hachure clips its sweep to it so
   *  huge shapes don't emit thousands of offscreen hatch lines. */
  view?: Frame;
  /** Wall-clock seconds — animated connector dash/wave phases. */
  time?: number;
}

export class WbPainter {
  readonly pass: GpuTextPass;
  readonly cache: RunCache;
  readonly atlas: TextAtlas;
  readonly t: ThemeTokens;
  readonly zoom: number;
  private pixelScale: number;
  private w2sX: (x: number) => number;
  private w2sY: (y: number) => number;
  private images?: (asset: string) => { region: AtlasRegion; atlas: TextAtlas } | null;
  private view?: Frame;
  private time: number;

  constructor(o: PainterOpts) {
    this.pass = o.pass;
    this.cache = o.cache;
    this.atlas = o.atlas;
    this.t = o.theme;
    this.zoom = o.zoom;
    this.pixelScale = Math.max(0.1, o.pixelScale ?? 1);
    this.w2sX = o.w2sX;
    this.w2sY = o.w2sY;
    this.images = o.images;
    this.view = o.view;
    this.time = o.time ?? 0;
  }

  s(wx: number, wy: number): [number, number] {
    return [this.w2sX(wx), this.w2sY(wy)];
  }

  /** Measure in WORLD units (font size = world px). Advances are shaped at
   *  the same integer physical-pixel size the rasterizer uses — getRun/
   *  getChunk/ft_shim all round(size·zoom·pixelScale) — with zoom and the
   *  pixel scale divided back out. Measuring at the raw world size returns a
   *  fractional advance the renderer never draws; the error scales with
   *  string length and lands the caret visibly off on long lines. */
  measure: MeasureFn = (font, size, text, weight, ital) => {
    if (!text) return 0;
    const face = faceFor(font, weight ?? 400, ital ?? false);
    const adv = this.logicalAdvance(face, Math.max(5, size * this.zoom), text);
    return adv === null ? text.length * size * (font === "hand" ? 0.7 : 0.52) : adv / this.zoom;
  };

  private fallbackChain(): string[] {
    return FALLBACK_FACES.map(f => f.key).filter(k => this.cache.hasFace(k));
  }

  /** Advance of a string honoring fallback run splits — missing
   *  glyphs measure in the fallback face, not the primary's .notdef.
   *  `sizePx` is physical raster px. */
  private runAdvance(face: string, sizePx: number, str: string): number | null {
    if (!this.cache.hasFace(face)) return null;
    let total = 0;
    this.cache.fallbackPieces(face, sizePx, str, this.fallbackChain()).forEach(p => {
      total += this.cache.getRun(p.face, sizePx, p.text)?.advance ?? 0;
    });
    return total;
  }

  /** Advance measured at the physical raster size, returned in logical px. */
  private logicalAdvance(face: string, sizePx: number, str: string): number | null {
    const adv = this.runAdvance(face, sizePx * this.pixelScale, str);
    return adv === null ? null : adv / this.pixelScale;
  }

  private snapPx(v: number): number {
    return Math.round(v * this.pixelScale) / this.pixelScale;
  }

  /** Draw one glyph-run piece at penX; returns its logical-px advance. */
  private drawPiece(penX: number, y: number, face: string, sizePx: number, str: string, color: Rgba): number {
    if (!str) return 0;
    const scale = this.pixelScale;
    const rasterSize = sizePx * scale;
    const chunk = this.cache.getChunk(face, rasterSize, str);
    if (chunk?.pieces.length) {
      drawTextChunk(this.pass, this.atlas, chunk, this.snapPx(penX), this.snapPx(y), color, scale);
    }
    return (this.cache.getRun(face, rasterSize, str)?.advance ?? 0) / scale;
  }

  /** Draw a text run; x,y = bitmap top-left (logical screen px). Splits
   *  emoji and other uncovered glyphs into fallback-face pieces. */
  text(x: number, y: number, face: string, sizePx: number, str: string, color: Rgba): void {
    const size = Math.max(4, sizePx);
    let penX = x;
    this.cache.fallbackPieces(face, size * this.pixelScale, str, this.fallbackChain()).forEach(p => {
      // ZWJ pieces ride the primary face — invisible, zero-advance; skip.
      if (/^\u200D+$/.test(p.text)) return;
      penX += this.drawPiece(penX, y, p.face, size, p.text, color);
    });
  }

  /** Convenience: draw `str` so its BASELINE sits at `baselineY` (screen). */
  textBaseline(x: number, y: number, face: string, sizePx: number, str: string, color: Rgba): void {
    this.text(x, y, face, sizePx, str || " ", color);
  }

  /** Draw a run with its BASELINE at baselineY (logical screen px); returns
   *  logical advance. Mixed-size/family segs line up on a shared baseline
   *  via chunk.baselineInBitmap. */
  private textAtBaseline(x: number, baselineY: number, face: string,
    sizePx: number, str: string, color: Rgba): number {
    const size = Math.max(4, sizePx);
    const scale = this.pixelScale;
    let penX = x;
    this.cache.fallbackPieces(face, size * scale, str, this.fallbackChain()).forEach(p => {
      if (/^\u200D+$/.test(p.text)) return;
      const rasterSize = size * scale;
      const chunk = this.cache.getChunk(p.face, rasterSize, p.text);
      if (chunk?.pieces.length) {
        drawTextChunk(this.pass, this.atlas, chunk, this.snapPx(penX),
          this.snapPx(baselineY - chunk.baselineInBitmap / scale), color, scale);
      }
      penX += (this.cache.getRun(p.face, rasterSize, p.text)?.advance ?? 0) / scale;
    });
    return penX - x;
  }

  /** Advance width of a run at a logical screen-px size. */
  advance(face: string, sizePx: number, str: string): number {
    return this.logicalAdvance(face, Math.max(4, sizePx), str) ?? str.length * sizePx * 0.52;
  }

  // ── stroke emission ──────────────────────────────────────────────────────

  /** Polyline in screen px. `dash` = [on, off] screen-px pattern; dotted
   *  emits round dots. `dashPhase` shifts the pattern along the path. */
  strokePath(pts: number[], r: number, color: Rgba, dash?: number[] | "dot", dashPhase = 0): void {
    const p = this.pass;
    if (pts.length < 4) {
      if (pts.length === 2) p.capsule(pts[0]!, pts[1]!, pts[0]! + 0.01, pts[1]! + 0.01, r, color);
      return;
    }
    if (!dash) {
      p.stroke(pts, r, color);
      return;
    }
    const posmod = (v: number, m: number) => ((v % m) + m) % m;
    if (dash === "dot") {
      // Round dots spaced ~2.6× the stroke radius, phase-locked across the
      // segment chain so animated dots travel continuously around corners.
      const spacing = Math.max(r * 2.6, 2.5);
      let acc = 0;
      for (let i = 0; i + 3 < pts.length; i += 2) {
        const x0 = pts[i]!, y0 = pts[i + 1]!, x1 = pts[i + 2]!, y1 = pts[i + 3]!;
        const len = Math.hypot(x1 - x0, y1 - y0);
        if (len < 0.001) continue;
        const ux = (x1 - x0) / len, uy = (y1 - y0) / len;
        const end = acc + len;
        for (let s = Math.ceil((acc + dashPhase) / spacing - 1e-6) * spacing - dashPhase;
          s <= end + 1e-6; s += spacing) {
          const d = s - acc;
          if (d >= -1e-6) {
            p.capsule(x0 + ux * d, y0 + uy * d, x0 + ux * d + 0.01, y0 + uy * d + 0.01, r, color);
          }
        }
        acc = end;
      }
      return;
    }
    const on = dash[0]!, off = dash[1]!;
    const period = Math.max(0.1, on + off);
    let acc = 0; // distance along path
    for (let i = 0; i + 3 < pts.length; i += 2) {
      const x0 = pts[i]!, y0 = pts[i + 1]!, x1 = pts[i + 2]!, y1 = pts[i + 3]!;
      const len = Math.hypot(x1 - x0, y1 - y0);
      if (len < 0.001) continue;
      const ux = (x1 - x0) / len, uy = (y1 - y0) / len;
      for (let d = 0, guard = 0; d < len - 1e-6 && guard < 10000; guard++) {
        const rem = posmod(acc + d + dashPhase, period);
        const inDash = rem < on;
        const adv = Math.max(1e-4, inDash ? on - rem : period - rem);
        const segEnd = Math.min(len, d + adv);
        if (inDash) {
          p.capsule(x0 + ux * d, y0 + uy * d, x0 + ux * segEnd, y0 + uy * segEnd, r, color);
        }
        d = segEnd;
      }
      acc += len;
    }
  }

  /** Jittered polyline for sketchy outlines. `roughness` picks pass count +
   *  jitter amplitude. */
  roughStroke(corners: number[], seed: string, closed: boolean, lw: number,
    color: Rgba, roughness: number, dash?: number[] | "dot", dashPhase = 0): void {
    const passes = roughness <= 0 ? 1 : 2;
    const jitter = roughness <= 0 ? 0.25 : roughness === 1 ? 1.15 : 2.3;
    for (let i = 0; i < passes; i++) {
      const pts = jitterPolyline(corners, seed, i, jitter, closed, roughness);
      this.strokePath(pts, lw, i === 1 ? withAlpha(color, 0.85) : color, dash, dashPhase);
    }
  }

  /** Sketchy ellipse outline — a true SDF ring (one quad), smooth at every
   *  zoom. Roughness keeps the two-pass structure of roughStroke but the
   *  jitter becomes a smooth radial wobble in the shader, so the outline
   *  stays curvy instead of collapsing into a faceted polygon. */
  private roughEllipse(sx: number, sy: number, w: number, h: number, seed: string,
    lw: number, color: Rgba, roughness: number): void {
    const passes = roughness <= 0 ? 1 : 2;
    const wobble = roughness <= 0 ? 0 : roughness === 1 ? 0.45 : 0.9;
    const base = hash32(seed);
    for (let i = 0; i < passes; i++) {
      const phase = ((base + i * 7919) % 6283) / 1000;
      this.pass.ellipseStroke(sx, sy, w, h, lw,
        i === 1 ? withAlpha(color, 0.85) : color, wobble * (i === 1 ? 0.7 : 1), phase);
    }
  }

  /** Sketchy smooth curve through linear points (screen px): jitters the
   *  control points per pass, then smooths — curves keep their bend instead
   *  of collapsing into jittered hard angles. */
  private roughCurve(pts: number[], seed: string, lw: number, color: Rgba,
    roughness: number, dash?: number[] | "dot", dashPhase = 0): void {
    const passes = roughness <= 0 ? 1 : 2;
    const jitter = roughness <= 0 ? 0.25 : roughness === 1 ? 1.15 : 2.3;
    for (let i = 0; i < passes; i++) {
      const rnd = mulberry32(hash32(seed) + i * 7919);
      const n = pts.length / 2;
      const cp: number[] = [];
      for (let j = 0; j < n; j++) {
        const end = j === 0 || j === n - 1;
        const jj = end ? jitter * 0.35 : jitter;
        cp.push(pts[j * 2]! + (rnd() - 0.5) * 2 * jj, pts[j * 2 + 1]! + (rnd() - 0.5) * 2 * jj);
      }
      this.strokePath(curveThrough(cp), lw, i === 1 ? withAlpha(color, 0.85) : color, dash, dashPhase);
    }
  }

  /** Convex-polygon scanline fill (diamond, triangle). Screen-px vertices. */
  fillPoly(pts: number[], color: Rgba): void {
    const p = this.pass;
    if (pts.length < 6) return;
    let minY = Infinity, maxY = -Infinity;
    for (let i = 1; i < pts.length; i += 2) { minY = Math.min(minY, pts[i]!); maxY = Math.max(maxY, pts[i]!); }
    const y0 = Math.floor(minY), y1 = Math.ceil(maxY);
    const n = pts.length / 2;
    for (let y = y0; y <= y1; y++) {
      const yy = y + 0.5;
      let lo = Infinity, hi = -Infinity;
      for (let i = 0; i < n; i++) {
        const ax = pts[i * 2]!, ay = pts[i * 2 + 1]!;
        const bx = pts[((i + 1) % n) * 2]!, by = pts[((i + 1) % n) * 2 + 1]!;
        if ((ay <= yy && by > yy) || (by <= yy && ay > yy)) {
          const x = ax + (yy - ay) / (by - ay) * (bx - ax);
          lo = Math.min(lo, x); hi = Math.max(hi, x);
        }
      }
      if (isFinite(lo) && hi > lo) p.rect(lo, y, hi - lo, 1, color);
    }
  }

  /** Hachure fill — clipped diagonal strokes. angle in radians. */
  hachure(it: WbItem, f: Frame, seed: string, color: Rgba,
    cross: boolean, lw: number, roughness: number): void {
    const kind = it.kind;
    const rad = rectRadius(it, f, this.zoom);
    // ~8 px on screen at every zoom. Spacing is the sweep's WORLD-unit step,
    // so it must grow as zoom shrinks — the old max(5, 7·z) step went the
    // wrong way (mud zoomed out, sparse zoomed in) and let a big box emit
    // thousands of lines.
    const spacing = Math.max(1.5, 8.4 / this.zoom);
    const cx = f.x + f.w / 2, cy = f.y + f.h / 2;
    const ext = Math.hypot(f.w, f.h) / 2 + spacing;
    const jitter = roughness > 0 ? 2.2 : 0;
    (cross ? [Math.PI / 4, -Math.PI / 4] : [Math.PI / 4]).forEach(ang => {
      const ux = Math.cos(ang), uy = Math.sin(ang);
      const nx = -uy, ny = ux;
      // Clamp the sweep to lines that can reach the visible world rect.
      // Hatch lines are emitted in the item's unrotated local frame (the
      // pass rotates quads), so view corners un-rotate about the center.
      let lo = -ext, hi = ext;
      const v = this.view;
      if (v) {
        let a = Infinity, b = -Infinity;
        for (let i = 0; i < 4; i++) {
          let vx = i & 1 ? v.x + v.w : v.x;
          let vy = i & 2 ? v.y + v.h : v.y;
          if (it.angle) {
            const p = unrot(vx, vy, cx, cy, it.angle);
            vx = p.x; vy = p.y;
          }
          const d = (vx - cx) * nx + (vy - cy) * ny;
          if (d < a) a = d;
          if (d > b) b = d;
        }
        const m = spacing + 3; // jitter + line-width slop
        lo = Math.max(lo, a - m); hi = Math.min(hi, b + m);
      }
      // Same lattice as an unclamped sweep (d = -ext + k·spacing) — skipped
      // lines keep their seeded jitter, so panning doesn't shift the fill.
      const k0 = Math.ceil((lo + ext) / spacing - 1e-6);
      const k1 = Math.min(Math.floor((hi + ext) / spacing + 1e-6), k0 + 4000);
      for (let k = k0; k <= k1; k++) {
        const d = -ext + k * spacing;
        const jr = mulberry32(hash32(seed) + 97 + k * 747796405 + (ang < 0 ? 31337 : 0));
        const px = cx + nx * d + (jr() - 0.5) * jitter;
        const py = cy + ny * d + (jr() - 0.5) * jitter;
        const seg = clipHatchLine(kind, f, rad, px, py, ux, uy);
        if (!seg) continue;
        const [x0, y0] = this.s(seg[0], seg[1]);
        const [x1, y1] = this.s(seg[2], seg[3]);
        this.strokePath([x0, y0, x1, y1], lw, color);
      }
    });
  }

  /** Stroke a path with the item's line treatment. Input/output are screen
   *  px; animation phases therefore stay visually constant across zooms. */
  styledStroke(pts: number[], seed: string, closed: boolean, lw: number,
    color: Rgba, roughness: number, style: WbItem["strokeStyle"], flow = false): void {
    const dashPhase = flow ? this.time * 44 : 0;
    if (style === "dashed") {
      this.roughStroke(pts, seed, closed, lw, color, roughness,
        [Math.max(6, lw * 4.5), Math.max(4, lw * 3)], dashPhase);
      return;
    }
    if (style === "dotted") {
      this.roughStroke(pts, seed, closed, lw, color, roughness, "dot", dashPhase);
      return;
    }
    if (style === "double") {
      const thin = Math.max(0.55, lw * 0.48);
      const gap = Math.max(1.6, lw * 1.18);
      this.roughStroke(offsetPolyline(pts, gap, closed), `${seed}d+`, closed, thin, color, roughness);
      this.roughStroke(offsetPolyline(pts, -gap, closed), `${seed}d-`, closed, thin, color, roughness);
      return;
    }
    if (style === "wavy") {
      const amp = Math.max(1.7, lw * 1.12);
      const wavelength = Math.max(18, lw * 9);
      const phase = flow ? this.time * 46 : 0;
      const wave = wavyPolyline(pts, amp, wavelength, phase);
      // The wave itself carries the shape; additional sketch jitter turns the
      // densely sampled sine into noise, so wave strokes render precise.
      this.roughStroke(wave, seed, closed, lw, color, 0);
      return;
    }
    if (style === "outlined") {
      const bg = withAlpha(hex(this.t.bg), color[3]);
      this.roughStroke(pts, seed, closed, lw * 1.55, color, roughness);
      this.roughStroke(pts, seed, closed, Math.max(0.45, lw * 0.72), bg, roughness);
      return;
    }
    this.roughStroke(pts, seed, closed, lw, color, roughness);
  }

  /** Arrowhead at a segment tip. tip/dir in local world coords. */
  arrowhead(kind: string, tipX: number, tipY: number, segAngle: number,
    lw: number, color: Rgba, roughness: number): void {
    const z = this.zoom;
    const len = Math.min(22 * z + lw * 3, 60);
    if (kind === "dot") {
      const r = Math.max(lw * 1.7, 2.5);
      const [sx, sy] = this.s(tipX, tipY);
      this.pass.ellipse(sx - r, sy - r, r * 2, r * 2, color);
      return;
    }
    const a0 = segAngle + Math.PI - 0.42;
    const a1 = segAngle + Math.PI + 0.42;
    const hx0 = tipX + Math.cos(a0) * (len / z), hy0 = tipY + Math.sin(a0) * (len / z);
    const hx1 = tipX + Math.cos(a1) * (len / z), hy1 = tipY + Math.sin(a1) * (len / z);
    if (kind === "triangle") {
      const [tX, tY] = this.s(tipX, tipY);
      const [ax, ay] = this.s(hx0, hy0);
      const [bx, by] = this.s(hx1, hy1);
      this.fillPoly([tX, tY, ax, ay, bx, by], color);
      return;
    }
    // "arrow" — two sketchy barbs.
    const corners = [this.s(hx0, hy0)[0], this.s(hx0, hy0)[1],
      this.s(tipX, tipY)[0], this.s(tipX, tipY)[1],
      this.s(hx1, hy1)[0], this.s(hx1, hy1)[1]];
    this.roughStroke(corners, `ah${tipX.toFixed(1)},${tipY.toFixed(1)}`, false, lw, color, roughness);
  }

  // ── items ────────────────────────────────────────────────────────────────

  /** Draw any item. `edit` marks the field currently being text-edited. */
  drawItem(it: WbItem, items: WbItem[], opts: {
    edit?: { field: "text" | "boundText"; caret: number; anchor: number; blinkOn: boolean };
    isDraft?: boolean;
    /** Live browser texture is composited separately — suppress the cached
     *  snapshot under it so a stale frame can't flash through transparent pages. */
    webLive?: boolean;
  } = {}): void {
    const p = this.pass;
    const z = this.zoom;
    const color = STROKE_COLORS[it.color % STROKE_COLORS.length]!;
    const fillC = it.fill >= 0 ? FILL_COLORS[it.fill % FILL_COLORS.length]! : null;
    const alpha = it.opacity ?? 1;
    const strokeC = withAlpha(color, alpha);
    const fillCA = fillC ? withAlpha(fillC, alpha) : null;
    const f = frameOf(it, this.measure);
    const c = frameCenter(f);
    const [scx, scy] = this.s(c.x, c.y);
    // Whole-item rotation — every quad pushed below rotates about the item's
    // screen-space center.
    const prevRot = p.rotation;
    p.rotation = it.angle ? { angle: it.angle, x: scx, y: scy } : null;
    const lw = Math.max(0.8, it.size * z * 0.55);
    const dashPat = it.strokeStyle === "dashed" ? [Math.max(6, lw * 4.5), Math.max(4, lw * 3)]
      : it.strokeStyle === "dotted" ? "dot" as const
      : undefined;
    const flow = (it.kind === "line" || it.kind === "arrow") && it.flow === true;

    switch (it.kind) {
      case "stroke": {
        const pts = resolvedPoints(it, items, this.measure);
        const sp: number[] = [];
        for (let i = 0; i + 1 < pts.length; i += 2) sp.push(this.w2sX(pts[i]!), this.w2sY(pts[i + 1]!));
        this.strokePath(smoothPath(sp), Math.max(0.8, it.size * z * 0.5), strokeC, dashPat);
        break;
      }
      case "rect": {
        const [sx, sy] = this.s(f.x, f.y);
        const w = f.w * z, h = f.h * z;
        // Corner radius in WORLD units — rectCorners applies zoom itself, so
        // the stroke outline and the fill round the same amount at every zoom.
        const radW = rectRadius(it, f, this.zoom);
        const radS = radW * z;
        if (fillCA) {
          if (it.fillStyle === "solid") {
            if (radS > 1) p.roundedRect(sx, sy, w, h, radS, fillCA); else p.rect(sx, sy, w, h, fillCA);
          } else {
            this.hachure(it, f, it.id, withAlpha(fillCA, 0.8), it.fillStyle === "cross", lw * 0.6, it.roughness);
          }
        }
        const corners = rectCorners(f, radW, this);
        this.styledStroke(corners, it.id, true, lw, strokeC, it.roughness, it.strokeStyle);
        this.boundText(it, items, opts, c);
        break;
      }
      case "diamond": {
        const [sx, sy] = this.s(f.x, f.y);
        const w = f.w * z, h = f.h * z;
        const corners = [sx + w / 2, sy, sx + w, sy + h / 2, sx + w / 2, sy + h, sx, sy + h / 2];
        if (fillCA) {
          if (it.fillStyle === "solid") this.fillPoly(corners, fillCA);
          else this.hachure(it, f, it.id, withAlpha(fillCA, 0.8), it.fillStyle === "cross", lw * 0.6, it.roughness);
        }
        this.styledStroke(corners, it.id, true, lw, strokeC, it.roughness, it.strokeStyle);
        this.boundText(it, items, opts, c);
        break;
      }
      case "ellipse": {
        const [sx, sy] = this.s(f.x, f.y);
        const w = f.w * z, h = f.h * z;
        if (fillCA) {
          if (it.fillStyle === "solid") p.ellipse(sx, sy, w, h, fillCA);
          else this.hachure(it, f, it.id, withAlpha(fillCA, 0.8), it.fillStyle === "cross", lw * 0.6, it.roughness);
        }
        if (it.strokeStyle !== "solid") {
          // Patterned rings ride the capsule chain — tessellation scales with
          // the on-screen circumference so treatments follow a smooth curve.
          const n = Math.max(36, Math.min(240, Math.ceil(Math.PI * (w + h) / 24)));
          const ring: number[] = [];
          for (let i = 0; i <= n; i++) {
            const a = (i / n) * Math.PI * 2;
            ring.push(sx + w / 2 + Math.cos(a) * w / 2, sy + h / 2 + Math.sin(a) * h / 2);
          }
          this.styledStroke(ring, it.id, true, lw, strokeC, it.roughness, it.strokeStyle);
        } else {
          this.roughEllipse(sx, sy, w, h, it.id, lw, strokeC, it.roughness);
        }
        this.boundText(it, items, opts, c);
        break;
      }
      case "line":
      case "arrow": {
        const cp = connectorRenderPoints(it, items, this.measure, this.zoom);
        if (cp.length < 4) break;
        const sp: number[] = [];
        for (let i = 0; i + 1 < cp.length; i += 2) sp.push(this.w2sX(cp[i]!), this.w2sY(cp[i + 1]!));
        // Routed connectors are already densely sampled smooth geometry;
        // heavy polyline jitter would turn their curves into fuzz. Legacy
        // linear edges keep the sketch treatment intact.
        const routed = it.arrowRoute === "bezier" || it.arrowRoute === "grid";
        this.styledStroke(sp, it.id, false, lw, strokeC, routed ? 0 : it.roughness,
          it.strokeStyle, flow);
        const head = it.kind === "arrow" ? (it.endArrow ?? "arrow") : it.endArrow;
        const tail = it.kind === "arrow" ? (it.startArrow ?? "none") : it.startArrow;
        const headBg = withAlpha(hex(this.t.bg), alpha);
        const drawHead = (kind: WbItem["endArrow"], tipX: number, tipY: number, a: number) => {
          if (!kind || kind === "none") return;
          if (it.strokeStyle === "outlined") {
            this.arrowhead(kind, tipX, tipY, a, lw * 1.55, strokeC, it.roughness);
            this.arrowhead(kind, tipX, tipY, a, Math.max(0.45, lw * 0.72), headBg, it.roughness);
          } else {
            this.arrowhead(kind, tipX, tipY, a, lw, strokeC, it.roughness);
          }
        };
        if (head && head !== "none") {
          const a = Math.atan2(cp[cp.length - 1]! - cp[cp.length - 3]!, cp[cp.length - 2]! - cp[cp.length - 4]!);
          drawHead(head, cp[cp.length - 2]!, cp[cp.length - 1]!, a);
        }
        if (tail && tail !== "none") {
          const a = Math.atan2(cp[1]! - cp[3]!, cp[0]! - cp[2]!);
          drawHead(tail, cp[0]!, cp[1]!, a);
        }
        this.boundText(it, items, opts, c);
        break;
      }
      case "text": {
        const str = opts.edit?.field === "text" ? (it.text ?? "") : (it.text ?? "");
        this.textItem(it, str, opts.edit?.field === "text" ? opts.edit : undefined, color, f);
        break;
      }
      case "frame": {
        const [sx, sy] = this.s(f.x, f.y);
        const w = f.w * z, h = f.h * z;
        // Frames are organizational chrome, not shapes: a whisper-fill plus a
        // precise dashed boundary, with the name riding above the top edge.
        p.roundedRect(sx, sy, w, h, Math.min(8, 4 * z), withAlpha(hex(this.t.bgElev), 0.18 * alpha));
        const bc = withAlpha(hex(this.t.textFaint), 0.72 * alpha);
        this.styledStroke(rectCorners(f, 0, this), `${it.id}:frame`, true, Math.max(1, 1.25 * z), bc, 0, "dashed");
        const label = it.text?.trim() || "Frame";
        const fs = Math.max(6, 13 * z);
        const face = faceFor("inter", 500);
        const tw = this.advance(face, fs, label) + 12 * z;
        const lx = sx, ly = sy - Math.max(15, 19 * z);
        p.roundedRect(lx, ly, tw, Math.max(14, 18 * z), Math.max(3, 5 * z), withAlpha(hex(this.t.bgElev), 0.9 * alpha));
        this.text(lx + 6 * z, ly + Math.max(3, 4 * z), face, fs, label, withAlpha(hex(this.t.textDim), alpha));
        break;
      }
      case "web": {
        const [sx, sy] = this.s(f.x, f.y);
        const w = f.w * z, h = f.h * z;
        p.rect(sx, sy, w, h, withAlpha(hex(this.t.codeBg), alpha));
        if (!opts.webLive) {
          const img = it.asset ? this.images?.(it.asset) : null;
          if (img) {
            p.text(sx, sy, w, h,
              { region: img.region, atlasSize: img.atlas.size, color: true, tex: img.atlas },
              [1, 1, 1, alpha]);
          } else {
            const c = withAlpha(hex(this.t.textDim), alpha * 0.78);
            const label = it.link ? "capturing webpage…" : "webpage frame";
            const url = it.link ?? "no URL";
            const fs0 = Math.max(8, Math.min(15, 13 * z, h * 0.12));
            const fs1 = Math.max(7, Math.min(12, 11 * z, h * 0.10));
            const face = faceFor("inter");
            const tw0 = this.advance(face, fs0, label);
            const maxUrl = Math.max(24, w - 24 * z);
            let shown = url;
            while (shown.length > 8 && this.advance(face, fs1, shown) > maxUrl) shown = shown.slice(0, -5) + "…";
            const tw1 = this.advance(face, fs1, shown);
            this.text(sx + (w - tw0) / 2, sy + h / 2 - fs0 * 1.1, face, fs0, label, c);
            this.text(sx + (w - tw1) / 2, sy + h / 2 + fs1 * 0.8, face, fs1, shown, withAlpha(c, 0.75));
          }
        }
        // Precise browser-window boundary — unlike sketch shapes, the texture
        // must terminate on a predictable pixel edge.
        this.styledStroke(rectCorners(f, 0, this), `${it.id}:web`, true, Math.max(1, 1.4 * z),
          withAlpha(color, alpha), 0, "solid");
        break;
      }
      case "image": {
        const [sx, sy] = this.s(f.x, f.y);
        const w = f.w * z, h = f.h * z;
        const img = it.asset ? this.images?.(it.asset) : null;
        if (img) {
          p.text(sx, sy, w, h,
            { region: img.region, atlasSize: img.atlas.size, color: true, tex: img.atlas },
            [1, 1, 1, alpha]);
        } else {
          // Missing/undecodable asset — dashed placeholder + label.
          const c = withAlpha(color, alpha * 0.7);
          this.roughStroke(rectCorners(f, 0, this), it.id, true, lw, c, 1,
            [Math.max(6, lw * 4.5), Math.max(4, lw * 3)]);
          const label = it.asset ? "image" : "missing image";
          const fsPx = Math.max(9, Math.min(18, 14 * z, h * 0.4));
          const face = faceFor("inter");
          const tw = this.advance(face, fsPx, label);
          this.text(sx + (w - tw) / 2, sy + h / 2 - fsPx * 0.4, face, fsPx, label, c);
        }
        break;
      }
      case "sticky": {
        const [sx, sy] = this.s(f.x, f.y);
        const w = f.w * z, h = f.h * z;
        const bg = STICKY_COLORS[it.fill >= 0 ? it.fill % STICKY_COLORS.length : 0]!;
        p.roundedRect(sx + 3 * z, sy + 5 * z, w, h, 7, [0, 0, 0, 0.35]);
        p.roundedRect(sx, sy, w, h, 7, bg);
        const corners = rectCorners(f, 6 / z, this);
        this.roughStroke(corners, it.id, true, Math.max(1, 1.2 * z), [0.96, 0.96, 0.96, 0.4], 1);
        p.roundedRect(sx, sy, w, Math.min(h, 26 * z), 7, [1, 1, 1, 0.06]);
        const str = it.text ?? "";
        this.containerText(it, str, opts.edit?.field === "text" ? opts.edit : undefined,
          [0.94, 0.94, 0.94, 0.95], f, 26 / 1);
        break;
      }
    }
    p.rotation = prevRot;
  }

  /** Bound label inside a container, centered + wrapped. */
  private boundText(it: WbItem, items: WbItem[], opts: { edit?: { field: "text" | "boundText"; caret: number; anchor: number; blinkOn: boolean } }, c: { x: number; y: number }): void {
    const editing = opts.edit?.field === "boundText";
    const str = it.boundText ?? "";
    if (!str && !editing) return;
    if (it.kind !== "rect" && it.kind !== "diamond" && it.kind !== "ellipse" &&
        it.kind !== "line" && it.kind !== "arrow") return;
    const color = withAlpha(STROKE_COLORS[it.color % STROKE_COLORS.length]!, it.opacity ?? 1);
    if (it.kind === "line" || it.kind === "arrow") {
      const label = connectorTextLayout(it, items, this.measure, this.zoom);
      const z = this.zoom;
      const lx = this.w2sX(label.frame.x), ly = this.w2sY(label.frame.y);
      this.pass.roundedRect(lx, ly, label.frame.w * z, label.frame.h * z,
        Math.max(3, 6 * z), [1, 1, 1, 0.82 * (it.opacity ?? 1)]);
      this.containerText(label.item, str, editing ? opts.edit : undefined, color, label.frame, 0);
    } else {
      this.containerText(it, str, editing ? opts.edit : undefined, color, frameOf(it, this.measure), 0);
    }
    void c;
  }

  /** Multi-line text with optional editing caret/selection. `topPad` = world
   *  px pushed down from the frame top (sticky header). Spans draw as
   *  baseline-aligned styled segments (bold/italic/underline/strike/color/
   *  font/size); unstyled items collapse to the single-span plain path. */
  private containerText(it: WbItem, str: string,
    edit: { field: "text" | "boundText"; caret: number; anchor: number; blinkOn: boolean } | undefined,
    color: Rgba, f: Frame, topPad: number): void {
    if (it.kind === "sticky" && !edit) {
      this.mdText(it, str, color, f, topPad, wbFontSize(it));
      return;
    }
    const field: SpanField = it.kind === "sticky" ? "text" : "boundText";
    const lay = richLayout(it, field, this.measure);
    const isBound = it.kind !== "sticky" && it.kind !== "text";
    const startWY = textStartY(it, field, f, lay);
    lay.lines.forEach(l => {
      this.richLine(l, lineBaseX(it, field, f, l, lay), startWY + l.y, it, color);
    });
    void isBound;
    if (edit) this.drawCaret(it, lay, edit, startWY, field === "boundText" && it.kind !== "sticky", f);
  }

  /** One laid-out line: styled segs on a shared baseline. Code/highlight
   *  backing rects paint in a first pass so they always sit under the text. */
  private richLine(l: RichLine, baseW: number, lineTopW: number,
    it: WbItem, color: Rgba): void {
    const z = this.zoom;
    const lineTopS = this.w2sY(lineTopW);
    const lineH = l.h * z;
    const itemA = it.opacity ?? 1;
    l.segs.forEach(seg => {
      if (!seg.str) return;
      const x0s = this.w2sX(baseW + seg.x);
      const w = seg.w * z;
      if (seg.r.code) {
        const padX = 4 * z;
        this.pass.roundedRect(x0s - padX, lineTopS + lineH * 0.1, w + padX * 2, lineH * 0.8,
          Math.max(1.5, 5 * z), withAlpha(hex(this.t.codeBg), itemA));
      }
      if (seg.r.h !== undefined) {
        const hi = INLINE_HIGHLIGHT_COLORS[seg.r.h % INLINE_HIGHLIGHT_COLORS.length]!;
        this.pass.rect(x0s, lineTopS + lineH * 0.12, w, lineH * 0.76, withAlpha(hi, itemA));
      }
    });
    // Baseline fraction matching the old chunk-top math for uniform lines:
    // bmpTop+0.0875·size then + baselineInBitmap ≈ lineH·0.71.
    const baselineS = lineTopS + lineH * 0.71;
    l.segs.forEach(seg => {
      if (!seg.str) return;
      const sizePx = Math.max(4, seg.r.px * z);
      const col = this.segColor(seg, it, color);
      const x0s = this.w2sX(baseW + seg.x);
      this.textAtBaseline(x0s, baselineS, seg.r.face, sizePx, seg.str, col);
      const thick = Math.max(1, sizePx * 0.055);
      const w = seg.w * z;
      if (seg.r.u) this.pass.rect(x0s, baselineS + Math.max(1, sizePx * 0.07), w, thick, col);
      if (seg.r.s) this.pass.rect(x0s, baselineS - sizePx * 0.30 - thick / 2, w, thick, col);
    });
  }

  /** Per-seg text color — a `c` override pulls the shared inline-text palette;
   *  code defaults to theme text like the doc editor, and plain spans inherit
   *  the item stroke/fallback color. */
  private segColor(seg: RichSeg, it: WbItem, color: Rgba): Rgba {
    if (seg.r.c !== undefined) {
      return withAlpha(INLINE_TEXT_COLORS[seg.r.c % INLINE_TEXT_COLORS.length]!, it.opacity ?? 1);
    }
    if (seg.r.code) return withAlpha(hex(this.t.text), it.opacity ?? 1);
    return color;
  }

  /** Measure a styled face directly (world px) — quantized to the integer
   *  physical raster size like `measure`, so md wrap/pen math tracks the
   *  bitmaps. */
  private measureFace(face: string, sizeW: number, str: string): number {
    if (!str) return 0;
    const adv = this.logicalAdvance(face, Math.max(5, sizeW * this.zoom), str);
    return adv === null ? str.length * sizeW * 0.52 : adv / this.zoom;
  }

  /** Markdown-rendered sticky body — per-line headings/bullets/quotes and
   *  inline bold/italic/code segments. */
  private mdText(it: WbItem, str: string, color: Rgba, f: Frame, topPad: number, fs: number): void {
    const z = this.zoom;
    const maxW = Math.max(24, f.w * 0.9 - 10);
    const x0 = f.x + 12;
    let wy = f.y + topPad;
    const rawLines = str.split("\n");
    for (let ri = 0; ri < rawLines.length; ri++) {
      const src = mdParseLine(rawLines[ri]!, it.font);
      const vlines = mdWrapLine(src, it.font, fs, maxW, (fc, px, s) => this.measureFace(fc, px, s));
      for (let vi = 0; vi < vlines.length; vi++) {
        const vl = vlines[vi]!;
        const pxW = fs * vl.sizeMul;
        const sizePx = Math.max(5, pxW * z);
        let wx = x0 + vl.indent;
        const bmpTop = this.s(0, wy)[1]! + (sizePx * LINE_H - sizePx) * 0.35;
        for (let gi = 0; gi < vl.segs.length; gi++) {
          const seg = vl.segs[gi]!;
          const [tx] = this.s(wx, 0);
          this.text(tx, bmpTop, seg.face, sizePx, seg.str || " ", color);
          wx += this.measureFace(seg.face, pxW, seg.str);
        }
        wy += pxW * LINE_H;
      }
    }
  }

  /** Caret + selection highlight for the active edit session. */
  private drawCaret(it: WbItem, lay: RichLayout,
    edit: { caret: number; anchor: number; blinkOn: boolean }, startWY: number,
    isBound: boolean, f: Frame): void {
    const z = this.zoom;
    const p = this.pass;
    const accent = hex(this.t.accent);
    const baseX = (l: RichLine): number =>
      isBound ? f.x + f.w / 2 - l.w / 2 : f.x + lay.padX;
    // Selection highlight.
    if (edit.anchor !== edit.caret) {
      const lo = Math.min(edit.anchor, edit.caret), hi = Math.max(edit.anchor, edit.caret);
      const sel = hex(this.t.selSoft);
      const rects: { x: number; y: number; w: number; h: number }[] = [];
      for (let i = 0; i < lay.lines.length; i++) {
        const l = lay.lines[i]!;
        const s = Math.max(lo, l.start), e = Math.min(hi, l.end + (i < lay.lines.length - 1 ? 1 : 0));
        if (s > e || (s === e && s !== l.start)) continue;
        const x0 = baseX(l) + xInLine(l, Math.min(s, l.end), this.measure);
        const x1 = baseX(l) + xInLine(l, Math.min(e, l.end), this.measure) + (e > l.end ? 6 : 0);
        const [sx, sy] = this.s(x0, startWY + l.y);
        rects.push({ x: sx, y: sy, w: Math.max(2, (x1 - x0) * z), h: l.h * z });
      }
      for (let i = 0; i < rects.length; i++) {
        const r = rects[i]!;
        // fragmentCorners squares off corners an abutting fragment covers —
        // translucent fills can't overlap, so seams share an edge instead
        // of bridging (a bridge double-blends into a darker stripe).
        p.roundedRect(r.x, r.y, r.w, r.h,
          Math.min(4.5, r.h * 0.22), sel, fragmentCorners(rects, i));
      }
    }
    if (!edit.blinkOn) return;
    const { line } = lineForOff(lay, edit.caret);
    const cx = baseX(line) + xInLine(line, edit.caret, this.measure);
    const [sx, sy] = this.s(cx, startWY + line.y);
    p.rect(sx, sy + line.basePx * 0.1 * z, Math.max(1.4, 1.4 * z * 0.5), line.h * z * 0.85, accent);
  }

  /** Free text item — styled spans, unwrapped. */
  private textItem(it: WbItem, str: string,
    edit: { field: "text" | "boundText"; caret: number; anchor: number; blinkOn: boolean } | undefined,
    color: Rgba, f: Frame): void {
    const lay = richLayout(it, "text", this.measure);
    const col = withAlpha(color, it.opacity ?? 1);
    lay.lines.forEach(l => this.richLine(l, f.x, f.y + l.y, it, col));
    if (edit) this.drawCaret(it, lay, edit, f.y, false, f);
    void str;
  }
}

// ── helpers ─────────────────────────────────────────────────────────────────

/** Screen-space rect corners, subdivided + corner-cut for rounding. */
function rectCorners(f: Frame, radWorld: number, pt: WbPainter): number[] {
  const [x0, y0] = pt.s(f.x, f.y);
  const [x1, y1] = pt.s(f.x + f.w, f.y + f.h);
  const r = Math.min(radWorld * pt.zoom, Math.abs(x1 - x0) / 2, Math.abs(y1 - y0) / 2);
  if (r < 1.5) return [x0, y0, x1, y0, x1, y1, x0, y1];
  // Chords per quarter-arc — scale with radius so big corners read as smooth
  // curves instead of a fixed 3-chord polygon.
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

/** Subdivide a screen-px polyline and jitter interior points — sketchy edge. */
function jitterPolyline(pts: number[], seed: string, passIdx: number,
  jitter: number, closed: boolean, roughness: number): number[] {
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
  void roughness;
  return out;
}

/** Quadratic-midpoint smoothing for pen strokes (screen px). */
export function smoothPath(pts: number[]): number[] {
  const n = pts.length / 2;
  if (n < 3) return pts;
  const out: number[] = [pts[0]!, pts[1]!];
  for (let i = 1; i < n - 1; i++) {
    const x0 = pts[i * 2]!, y0 = pts[i * 2 + 1]!;
    const x1 = pts[i * 2 + 2]!, y1 = pts[i * 2 + 3]!;
    const mx = (x0 + x1) / 2, my = (y0 + y1) / 2;
    // Sample a couple of points along the quadratic through midpoints.
    const px = pts[(i - 1) * 2]!, py = pts[(i - 1) * 2 + 1]!;
    const pmx = (px + x0) / 2, pmy = (py + y0) / 2;
    [0.4, 0.8].forEach(t => {
      out.push((1 - t) * (1 - t) * pmx + 2 * (1 - t) * t * x0 + t * t * mx,
        (1 - t) * (1 - t) * pmy + 2 * (1 - t) * t * y0 + t * t * my);
    });
  }
  out.push(pts[pts.length - 2]!, pts[pts.length - 1]!);
  return out;
}
