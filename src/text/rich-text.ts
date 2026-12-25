// ============================================================================
// text/rich-text.ts — shared inline rich-text measurement and GPU rendering.
//
// This is the low-level common denominator between the document editor,
// whiteboard/node text, and spreadsheet cells: styled inline runs with
// bold/italic/underline/strike/code/highlight/colors, fallback-face shaping,
// physical-pixel rasterization, and baseline-aligned drawing. Editing-model
// operations live in rich-edit.ts; owning surfaces supply geometry and input.
// ============================================================================

import { drawTextChunk, type GpuTextPass, type Rgba } from "./gpu-text";
import type { RunCache } from "./run-cache";
import type { TextAtlas } from "./atlas";
import { FALLBACK_FACES, faceKey, resolveWeight, type FontFamily } from "./fonts";

export interface RichInlineStyle {
  family?: FontFamily;
  weight?: number;
  italic?: boolean;
  sizePx?: number;
  color?: Rgba;
  highlight?: Rgba;
  /** Palette-indexed colors for hosts whose colors are theme/palette references
   *  rather than literal RGBA values (the whiteboard). Renderers that only
   *  understand literal colors intentionally ignore these. */
  colorIndex?: number;
  highlightIndex?: number;
  code?: boolean;
  underline?: boolean;
  strikethrough?: boolean;
}

export interface RichInlineSpan {
  text: string;
  style?: RichInlineStyle;
}

export interface RichInlineBaseStyle {
  family?: FontFamily;
  weight?: number;
  italic?: boolean;
  sizePx: number;
  color: Rgba;
  codeColor?: Rgba;
  underline?: boolean;
  strikethrough?: boolean;
}

export interface RichInlineRun {
  text: string;
  x: number;
  w: number;
  face: string;
  sizePx: number;
  color: Rgba;
  highlight?: Rgba;
  code: boolean;
  underline: boolean;
  strike: boolean;
}

export interface RichInlineLayout {
  runs: RichInlineRun[];
  width: number;
  height: number;
  /** Baseline offset from the line box top, logical px. */
  baseline: number;
}

function fallbackChain(cache: RunCache): string[] {
  return FALLBACK_FACES.map(f => f.key).filter(k => cache.hasFace(k));
}

function snap(v: number, scale: number): number {
  return Math.round(v * scale) / scale;
}

/** Width of a string in logical px, honoring fallback-face coverage and the
 *  physical-pixel size the rasterizer will actually use. Returns null when
 *  even the primary face is unavailable. */
export function measureTextWidth(cache: RunCache, face: string, sizePx: number, str: string, scale = 1): number | null {
  if (!str) return 0;
  if (!cache.hasFace(face)) return null;
  const rasterSize = Math.max(1, sizePx * scale);
  let total = 0;
  cache.fallbackPieces(face, rasterSize, str, fallbackChain(cache)).forEach(p => {
    total += cache.getRun(p.face, rasterSize, p.text)?.advance ?? 0;
  });
  return total / scale;
}

/** Draw text with x,y as its bitmap top-left, splitting uncovered glyphs into
 *  fallback faces. Coordinates/sizes are logical px; scale is display dpr. */
export function drawTextTop(pass: GpuTextPass, cache: RunCache, atlas: TextAtlas,
  x: number, y: number, face: string, sizePx: number, str: string, color: Rgba, scale = 1): number {
  if (!str) return 0;
  const size = Math.max(4, sizePx);
  const rasterSize = size * scale;
  let penX = x;
  cache.fallbackPieces(face, rasterSize, str, fallbackChain(cache)).forEach(p => {
    if (/^\u200D+$/.test(p.text)) return;
    const chunk = cache.getChunk(p.face, rasterSize, p.text);
    if (chunk?.pieces.length) {
      drawTextChunk(pass, atlas, chunk, snap(penX, scale), snap(y, scale), color, scale);
    }
    penX += (cache.getRun(p.face, rasterSize, p.text)?.advance ?? 0) / scale;
  });
  return penX - x;
}

/** Draw text at a shared baseline. Returns the logical advance. */
export function drawTextBaseline(pass: GpuTextPass, cache: RunCache, atlas: TextAtlas,
  x: number, baselineY: number, face: string, sizePx: number, str: string, color: Rgba, scale = 1): number {
  if (!str) return 0;
  const size = Math.max(4, sizePx);
  const rasterSize = size * scale;
  let penX = x;
  cache.fallbackPieces(face, rasterSize, str, fallbackChain(cache)).forEach(p => {
    if (/^\u200D+$/.test(p.text)) return;
    const chunk = cache.getChunk(p.face, rasterSize, p.text);
    if (chunk?.pieces.length) {
      drawTextChunk(pass, atlas, chunk, snap(penX, scale),
        snap(baselineY - chunk.baselineInBitmap / scale, scale), color, scale);
    }
    penX += (cache.getRun(p.face, rasterSize, p.text)?.advance ?? 0) / scale;
  });
  return penX - x;
}

function resolveRunStyle(base: RichInlineBaseStyle, st: RichInlineStyle | undefined): Required<Omit<RichInlineStyle, "highlight" | "color" | "sizePx" | "colorIndex" | "highlightIndex">> & { sizePx: number; color: Rgba; highlight?: Rgba } {
  const code = st?.code ?? false;
  const family = code ? "jetbrains" as const : st?.family ?? base.family ?? "inter";
  const weight = resolveWeight(family, st?.weight ?? base.weight ?? 400);
  const italic = st?.italic ?? base.italic ?? false;
  return {
    family,
    weight,
    italic,
    sizePx: Math.max(4, st?.sizePx ?? base.sizePx),
    color: st?.color ?? (code ? base.codeColor ?? base.color : base.color),
    highlight: st?.highlight,
    code,
    underline: st?.underline ?? base.underline ?? false,
    strikethrough: st?.strikethrough ?? base.strikethrough ?? false,
  };
}

/** Resolve styled spans into positioned single-line runs. Newlines must be
 *  split first with splitRichLines — this layout is intentionally inline-only. */
export function layoutRichLine(cache: RunCache, spans: RichInlineSpan[], base: RichInlineBaseStyle, scale = 1): RichInlineLayout {
  const runs: RichInlineRun[] = [];
  let x = 0;
  let maxAscent = base.sizePx * 0.78;
  let maxDescent = base.sizePx * 0.24;
  spans.forEach(span => {
    if (!span.text) return;
    const st = resolveRunStyle(base, span.style);
    const face = faceKey(st.family, st.weight, st.italic ? "italic" : "normal");
    const rasterSize = st.sizePx * scale;
    const w = measureTextWidth(cache, face, st.sizePx, span.text, scale) ?? span.text.length * st.sizePx * 0.52;
    const shape = cache.hasFace(face) ? cache.getRun(face, rasterSize, span.text) : null;
    if (shape) {
      maxAscent = Math.max(maxAscent, shape.ascent / scale);
      maxDescent = Math.max(maxDescent, shape.descent / scale);
    }
    runs.push({
      text: span.text,
      x,
      w,
      face,
      sizePx: st.sizePx,
      color: st.color,
      highlight: st.highlight,
      code: st.code,
      underline: st.underline,
      strike: st.strikethrough,
    });
    x += w;
  });
  const height = Math.max(base.sizePx * 1.22, (maxAscent + maxDescent) * 1.12);
  const baseline = maxAscent + Math.max(0, (height - maxAscent - maxDescent) / 2);
  return { runs, width: x, height, baseline };
}

/** Split inline spans at hard newlines, preserving styles. Always returns at
 *  least one line; trailing newlines produce a trailing empty line. */
export function splitRichLines(spans: RichInlineSpan[]): RichInlineSpan[][] {
  const lines: RichInlineSpan[][] = [[]];
  spans.forEach(span => {
    const parts = span.text.split("\n");
    parts.forEach((part, i) => {
      if (part) lines[lines.length - 1]!.push({ text: part, style: span.style });
      if (i < parts.length - 1) lines.push([]);
    });
  });
  return lines;
}

export function plainRichText(spans: RichInlineSpan[]): string {
  return spans.map(s => s.text).join("");
}

/** Copy the utf16 [start,end) slice of a span list, preserving styles. */
export function sliceRichSpans(spans: RichInlineSpan[], start: number, end: number): RichInlineSpan[] {
  const out: RichInlineSpan[] = [];
  let pos = 0;
  spans.forEach(span => {
    const s0 = pos;
    const s1 = pos + span.text.length;
    const a = Math.max(s0, start);
    const b = Math.min(s1, end);
    if (b > a) out.push({ text: span.text.slice(a - s0, b - s0), style: span.style });
    pos = s1;
  });
  return out;
}

export function measureRichSpans(cache: RunCache, spans: RichInlineSpan[], base: RichInlineBaseStyle, scale = 1): number {
  return layoutRichLine(cache, spans, base, scale).width;
}

/** Truncate a single rich line to `maxWidth`, appending an ellipsis in the
 *  base style. The input must not contain hard newlines. */
export function fitRichSpans(cache: RunCache, spans: RichInlineSpan[], base: RichInlineBaseStyle,
  maxWidth: number, scale = 1): RichInlineSpan[] {
  if (measureRichSpans(cache, spans, base, scale) <= maxWidth) return spans;
  const ellipsisBase: RichInlineSpan[] = [{ text: "…" }];
  const ellipsisW = measureRichSpans(cache, ellipsisBase, base, scale);
  if (maxWidth <= ellipsisW + 1) return [];
  const total = plainRichText(spans).length;
  let lo = 0;
  let hi = total;
  for (; lo < hi;) {
    const mid = Math.ceil((lo + hi) / 2);
    const width = measureRichSpans(cache, sliceRichSpans(spans, 0, mid), base, scale) + ellipsisW;
    if (width <= maxWidth) lo = mid;
    else hi = mid - 1;
  }
  return lo > 0 ? [...sliceRichSpans(spans, 0, lo), { text: "…" }] : [];
}

/** Paint one laid-out rich line. x,y are the line box top-left in logical px.
 *  Backing chips/highlights paint first, then glyphs, then decorations. */
export function drawRichLine(pass: GpuTextPass, cache: RunCache, atlas: TextAtlas,
  layout: RichInlineLayout, x: number, y: number, opts: { codeBg: Rgba; scale?: number }): void {
  const scale = opts.scale ?? 1;
  const lineH = layout.height;
  layout.runs.forEach(run => {
    if (!run.text) return;
    const x0 = x + run.x;
    if (run.code) {
      pass.roundedRect(x0 - 3, y + lineH * 0.10, run.w + 6, lineH * 0.80,
        Math.min(4, lineH * 0.18), opts.codeBg);
    }
    if (run.highlight) {
      pass.rect(x0, y + lineH * 0.12, run.w, lineH * 0.76, run.highlight);
    }
  });
  const baseline = y + layout.baseline;
  layout.runs.forEach(run => {
    if (!run.text) return;
    const x0 = x + run.x;
    drawTextBaseline(pass, cache, atlas, x0, baseline, run.face, run.sizePx, run.text, run.color, scale);
    const thick = Math.max(1, run.sizePx * 0.055);
    if (run.underline) pass.rect(x0, baseline + Math.max(1, run.sizePx * 0.07), run.w, thick, run.color);
    if (run.strike) pass.rect(x0, baseline - run.sizePx * 0.30 - thick / 2, run.w, thick, run.color);
  });
}
