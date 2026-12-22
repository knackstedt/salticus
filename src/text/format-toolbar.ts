// ============================================================================
// format-toolbar.ts — shared inline-text formatting chrome.
//
// Both rich-text surfaces use the same glyph metrics, active-state treatment,
// and tone palettes here. The owning surfaces keep their own data models and
// hit-state; these renderers return the geometry they produced for hit tests.
// ============================================================================

import { drawTextChunk, type GpuTextPass, type Rgba } from "./gpu-text";
import type { RunCache } from "./run-cache";
import type { TextAtlas } from "./atlas";

export interface UiRect { x: number; y: number; w: number; h: number }

export const INLINE_TEXT_COLORS: Rgba[] = [
  // Neutrals — the clear swatch plus these five fill the popover's first row.
  [0.92, 0.92, 0.92, 1],
  [0.68, 0.70, 0.76, 1],
  [0.55, 0.55, 0.55, 1],
  [0.38, 0.40, 0.46, 1],
  [0.22, 0.23, 0.28, 1],
  // Red / orange.
  [0.96, 0.62, 0.64, 1],
  [0.93, 0.38, 0.42, 1],
  [0.76, 0.24, 0.30, 1],
  [0.98, 0.78, 0.48, 1],
  [0.94, 0.55, 0.18, 1],
  [0.78, 0.42, 0.12, 1],
  // Yellow / green.
  [0.98, 0.88, 0.55, 1],
  [0.98, 0.80, 0.18, 1],
  [0.78, 0.58, 0.08, 1],
  [0.66, 0.90, 0.64, 1],
  [0.25, 0.66, 0.40, 1],
  [0.16, 0.48, 0.28, 1],
  // Teal / blue.
  [0.55, 0.88, 0.82, 1],
  [0.30, 0.74, 0.71, 1],
  [0.15, 0.55, 0.54, 1],
  [0.62, 0.82, 1.00, 1],
  [0.25, 0.56, 0.94, 1],
  [0.21, 0.47, 0.84, 1],
  // Violet / pink.
  [0.80, 0.72, 1.00, 1],
  [0.57, 0.43, 0.91, 1],
  [0.49, 0.37, 0.84, 1],
  [0.97, 0.68, 0.82, 1],
  [0.88, 0.39, 0.62, 1],
  [0.76, 0.26, 0.48, 1],
];

/** Translucent counterparts of the text palette — chromatic swatches keep
 *  enough alpha to read as a marker over either theme; neutrals stay quieter. */
export const INLINE_HIGHLIGHT_COLORS: Rgba[] = INLINE_TEXT_COLORS.map((c, i) => [
  c[0], c[1], c[2], i < 5 ? 0.24 : 0.32,
]);

export interface FormatBarTheme {
  bg: Rgba;
  border: Rgba;
  text: Rgba;
  /** Quieter foreground used by the inherit/clear swatch. */
  muted?: Rgba;
  activeBg: Rgba;
}

export type FormatGlyph =
  | "bold" | "italic" | "underline" | "strike" | "code"
  | "color" | "highlight" | "font" | "size" | "clear";

export interface FormatButtonSpec {
  id: string;
  kind: FormatGlyph;
  w: number;
  active?: boolean;
  /** Dynamic label (the size button) — default glyph labels are intrinsic. */
  label?: string;
  /** Color bar / highlight fill preview. */
  tone?: Rgba;
}

export interface FormatBarGeometry {
  rect: UiRect;
  buttons: { id: string; r: UiRect }[];
}

export interface PopoverGeometry<T> {
  rect: UiRect;
  cells: { value: T | undefined; r: UiRect }[];
}

export interface ToneChoice<T> {
  value: T | undefined;
  color?: Rgba;
}

export interface RowChoice<T> {
  value: T | undefined;
  label: string;
  face?: string;
  size?: number;
}

const BAR_H = 32;
const BAR_PAD = 6;

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function alpha(c: Rgba, a: number): Rgba {
  return [c[0], c[1], c[2], c[3] * a];
}

export function formatBarWidth(buttons: Pick<FormatButtonSpec, "w">[]): number {
  return buttons.reduce((n, b) => n + b.w, 0) + BAR_PAD * 2;
}

function glyphFace(kind: FormatGlyph): { face: string; size: number; label: string } {
  switch (kind) {
    case "bold": return { face: "inter:700:normal", size: 13, label: "B" };
    case "italic": return { face: "inter:400:italic", size: 13, label: "I" };
    case "underline": return { face: "inter:400:normal", size: 13, label: "U" };
    case "strike": return { face: "inter:400:normal", size: 13, label: "S" };
    case "code": return { face: "inter:400:normal", size: 13, label: "</>" };
    case "color": return { face: "inter:400:normal", size: 13, label: "A" };
    case "highlight": return { face: "inter:400:normal", size: 13, label: "A" };
    case "font": return { face: "inter:400:normal", size: 12, label: "Aa" };
    case "size": return { face: "inter:500:normal", size: 10, label: "" };
    case "clear": return { face: "inter:400:normal", size: 14, label: "×" };
  }
}

/** Draw a label centered by its ink bounds rather than its advance box. */
function drawInkLabel(pass: GpuTextPass, cache: RunCache, atlas: TextAtlas,
  r: UiRect, face: string, size: number, text: string, color: Rgba,
  pixelScale = 1): { gx: number; gy: number; iw: number; ih: number } | null {
  const scale = Math.max(1, pixelScale);
  const rasterSize = size * scale;
  const label = cache.getChunk(face, rasterSize, text);
  if (!label || !label.pieces.length) return null;
  const ink = cache.getInkBounds(face, rasterSize, text);
  const iw = (ink?.w ?? label.w) / scale;
  const ih = (ink?.h ?? label.h) / scale;
  const ix = (ink?.x ?? 0) / scale;
  const iy = (ink?.y ?? 0) / scale;
  const tx = r.x + (r.w - iw) / 2 - ix;
  const ty = r.y + (r.h - ih) / 2 - iy;
  const sx = Math.round(tx * scale) / scale;
  const sy = Math.round(ty * scale) / scale;
  drawTextChunk(pass, atlas, label, sx, sy, color, scale);
  return { gx: sx + ix, gy: sy + iy, iw, ih };
}

/** Render the floating inline-format bar. `alpha` drives the owning surface's
 *  pop-in fade; hit geometry is the final (unanimated x, animated y) rect. */
export function renderFormatBar(opts: {
  pass: GpuTextPass;
  cache: RunCache;
  atlas: TextAtlas;
  x: number;
  y: number;
  buttons: FormatButtonSpec[];
  theme: FormatBarTheme;
  alpha?: number;
  shadow?: boolean;
  /** Device px per logical surface px — rasterizes glyphs at physical size. */
  pixelScale?: number;
}): FormatBarGeometry {
  const { pass: p, cache, atlas, x, y, buttons, theme } = opts;
  const a = opts.alpha ?? 1;
  const w = formatBarWidth(buttons);
  const rect = { x, y, w, h: BAR_H };
  const fade = (c: Rgba) => alpha(c, a);
  if (opts.shadow) {
    p.roundedRect(x + 1.5, y + 3, w, BAR_H, 8, [0, 0, 0, 0.32 * a]);
  }
  if (theme.bg[0] > 0.5) {
    p.roundedRect(x - 1, y - 1, w + 2, BAR_H + 2, 9, fade(theme.border));
  }
  p.roundedRect(x, y, w, BAR_H, 8, fade(theme.bg));

  const out: { id: string; r: UiRect }[] = [];
  let cx = x + BAR_PAD;
  buttons.forEach(btn => {
    const r = { x: cx, y: y + 3, w: btn.w, h: BAR_H - 6 };
    out.push({ id: btn.id, r });
    if (btn.active) {
      p.roundedRect(cx + 1, y + 3, btn.w - 2, BAR_H - 6, 5, fade(theme.activeBg));
    }
    if (btn.kind === "highlight") {
      const hi = btn.tone ?? INLINE_HIGHLIGHT_COLORS[0]!;
      p.roundedRect(cx + 5, y + 6, btn.w - 10, BAR_H - 12, 3, fade(hi));
    }
    const g = glyphFace(btn.kind);
    const text = btn.label ?? g.label;
    const ink = drawInkLabel(p, cache, atlas, r, g.face, g.size, text, fade(theme.text), opts.pixelScale);
    if (ink && (btn.kind === "underline" || btn.kind === "strike")) {
      const ly = btn.kind === "underline"
        ? ink.gy + ink.ih + 1
        : ink.gy + ink.ih / 2 - 0.5;
      const overhang = btn.kind === "strike" ? 1 : 0.5;
      p.rect(ink.gx - overhang, ly, ink.iw + overhang * 2, 1, fade(theme.text));
    }
    if (btn.kind === "color") {
      p.roundedRect(cx + 6, y + BAR_H - 6, btn.w - 12, 2.5, 1.25, fade(btn.tone ?? theme.text));
    }
    cx += btn.w;
  });
  return { rect, buttons: out };
}

function popoverXY(anchorX: number, anchorW: number, bar: UiRect,
  bounds: UiRect, w: number, h: number): { x: number; y: number } {
  const x = clamp(anchorX + anchorW / 2 - w / 2, bounds.x + 4,
    Math.max(bounds.x + 4, bounds.x + bounds.w - w - 4));
  let y = bar.y + bar.h + 4;
  if (y + h > bounds.y + bounds.h - 4) y = bar.y - h - 4;
  y = clamp(y, bounds.y + 4, Math.max(bounds.y + 4, bounds.y + bounds.h - h - 4));
  return { x, y };
}

function popoverFrame(p: GpuTextPass, r: UiRect, theme: FormatBarTheme, a: number): void {
  if (theme.bg[0] > 0.5) {
    p.roundedRect(r.x - 1, r.y - 1, r.w + 2, r.h + 2, 9, alpha(theme.border, a));
  }
  p.roundedRect(r.x, r.y, r.w, r.h, 8, alpha(theme.bg, a));
}

/** Shared six-column color/highlight grid. The first choice is conventionally
 *  `undefined` and renders as the inherit/clear swatch. */
export function renderTonePopover<T>(opts: {
  pass: GpuTextPass;
  choices: ToneChoice<T>[];
  current: T | undefined;
  mixed?: boolean;
  equals?: (a: T | undefined, b: T | undefined) => boolean;
  anchorX: number;
  anchorW: number;
  bar: UiRect;
  bounds: UiRect;
  theme: FormatBarTheme;
  alpha?: number;
}): PopoverGeometry<T> {
  const p = opts.pass;
  const a = opts.alpha ?? 1;
  const eq = opts.equals ?? ((x: T | undefined, y: T | undefined) => x === y);
  const cols = 6;
  const rows = Math.ceil(opts.choices.length / cols);
  const cell = 24;
  const gap = 4;
  const pad = 6;
  const w = pad * 2 + cols * cell + (cols - 1) * gap;
  const h = pad * 2 + rows * cell + (rows - 1) * gap;
  const pos = popoverXY(opts.anchorX, opts.anchorW, opts.bar, opts.bounds, w, h);
  const rect = { x: pos.x, y: pos.y, w, h };
  popoverFrame(p, rect, opts.theme, a);

  const cells: { value: T | undefined; r: UiRect }[] = [];
  opts.choices.forEach((choice, i) => {
    const cx = pos.x + pad + (i % cols) * (cell + gap);
    const cy = pos.y + pad + Math.floor(i / cols) * (cell + gap);
    const hit = { x: cx, y: cy, w: cell, h: cell };
    cells.push({ value: choice.value, r: hit });
    const on = !opts.mixed && eq(choice.value, opts.current);
    if (on) {
      p.roundedRect(cx, cy, cell, cell, 6, alpha(opts.theme.activeBg, a));
    }
    const sx = cx + 3;
    const sy = cy + 3;
    const sw = cell - 6;
    if (choice.color) {
      p.roundedRect(sx, sy, sw, sw, 5, alpha(choice.color, a));
    } else {
      const muted = opts.theme.muted ?? opts.theme.text;
      p.roundedRect(sx, sy, sw, sw, 9,
        [muted[0], muted[1], muted[2], 0.14 * a]);
      p.capsule(sx + 3, sy + sw - 4, sx + sw - 3, sy + 4, 1.1,
        alpha(INLINE_TEXT_COLORS[0]!, a));
    }
  });
  return { rect, cells };
}

/** Compact one-row popover used by the diagram-only font/size controls. */
export function renderChoicePopover<T>(opts: {
  pass: GpuTextPass;
  cache: RunCache;
  atlas: TextAtlas;
  choices: RowChoice<T>[];
  current: T | undefined;
  mixed?: boolean;
  equals?: (a: T | undefined, b: T | undefined) => boolean;
  anchorX: number;
  anchorW: number;
  bar: UiRect;
  bounds: UiRect;
  theme: FormatBarTheme;
  alpha?: number;
  cellW?: number;
  cellH?: number;
}): PopoverGeometry<T> {
  const a = opts.alpha ?? 1;
  const eq = opts.equals ?? ((x: T | undefined, y: T | undefined) => x === y);
  const cw = opts.cellW ?? 32;
  const ch = opts.cellH ?? 24;
  const pad = 4;
  const gap = 2;
  const w = pad * 2 + opts.choices.length * (cw + gap) - gap;
  const h = pad * 2 + ch;
  const pos = popoverXY(opts.anchorX, opts.anchorW, opts.bar, opts.bounds, w, h);
  const rect = { x: pos.x, y: pos.y, w, h };
  popoverFrame(opts.pass, rect, opts.theme, a);

  const cells: { value: T | undefined; r: UiRect }[] = [];
  opts.choices.forEach((choice, i) => {
    const r = { x: pos.x + pad + i * (cw + gap), y: pos.y + pad, w: cw, h: ch };
    cells.push({ value: choice.value, r });
    const on = !opts.mixed && eq(choice.value, opts.current);
    if (on) opts.pass.roundedRect(r.x, r.y, r.w, r.h, 5, alpha(opts.theme.activeBg, a));
    drawInkLabel(opts.pass, opts.cache, opts.atlas, r,
      choice.face ?? "inter:400:normal", choice.size ?? 10, choice.label,
      alpha(opts.theme.text, a));
  });
  return { rect, cells };
}
