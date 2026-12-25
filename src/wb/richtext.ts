// ============================================================================
// wb/richtext.ts — styled spans + layout for whiteboard text nodes.
//
// `text`/`boundText` stay plain strings; optional `spans`/`boundSpans` lists
// partition them into styled runs (bold/italic/underline/strike + per-span
// color, font, size). Editing ops keep both in sync. richLayout() turns the
// spans into wrapped lines of positioned segments — one code path shared by
// rendering, caret math, and SVG export so WYSIWYG stays exact.
// ============================================================================

import {
  LINE_H, faceFor, wbFontSize,
  type MeasureFn, type WbFont, type WbItem, type WbSpan, type WbSpanStyle,
} from "./model";
import { connectorBasePoints, pointAtPolylineFraction, type Frame } from "./geometry";
import {
  deleteRichRange, insertRichSpansAt, normalizeRichSpans, sliceRichSpans, styleRichRange,
  type RichInlineSpan, type RichInlineStyle,
} from "../text/rich-edit";

export type SpanField = "text" | "boundText";

// ── span access / normalization ──────────────────────────────────────────────

/** The span list for a field — validated against the text (a desynced list
 *  collapses to one plain span covering the string). */
export function spansOf(it: WbItem, field: SpanField): WbSpan[] {
  const text = (field === "text" ? it.text : it.boundText) ?? "";
  const raw = field === "text" ? it.spans : it.boundSpans;
  if (raw && raw.length) {
    let n = 0;
    for (const s of raw) n += s.text.length;
    if (n === text.length) return raw;
  }
  return [{ text }];
}

/** Strip absent/false keys so equal styles compare structurally. */
export function stNorm(st: WbSpanStyle | undefined): WbSpanStyle | undefined {
  if (!st) return undefined;
  const o: WbSpanStyle = {};
  if (st.b) o.b = true;
  if (st.i) o.i = true;
  if (st.u) o.u = true;
  if (st.s) o.s = true;
  if (st.m) o.m = true;
  if (typeof st.c === "number") o.c = st.c;
  if (typeof st.h === "number") o.h = st.h;
  if (st.f) o.f = st.f;
  if (typeof st.px === "number" && st.px > 0) o.px = st.px;
  return Object.keys(o).length ? o : undefined;
}

export function stEq(a: WbSpanStyle | undefined, b: WbSpanStyle | undefined): boolean {
  const A = stNorm(a), B = stNorm(b);
  if (!A || !B) return A === B;
  return A.b === B.b && A.i === B.i && A.u === B.u && A.s === B.s &&
    A.m === B.m && A.c === B.c && A.h === B.h && A.f === B.f && A.px === B.px;
}

// ── shared-core adapters ─────────────────────────────────────────────────────
// Whiteboard spans use compact persistent keys and palette indexes; the shared
// editor core uses explicit inline-text field names. These adapters are
// lossless for every WbSpanStyle key, while all partition/splice/style surgery
// below is performed by src/text/rich-edit.ts.

export function wbStyleToRich(st: WbSpanStyle | undefined): RichInlineStyle | undefined {
  const n = stNorm(st);
  if (!n) return undefined;
  const out: RichInlineStyle = {};
  if (n.b) out.weight = 700;
  if (n.i) out.italic = true;
  if (n.u) out.underline = true;
  if (n.s) out.strikethrough = true;
  if (n.m) out.code = true;
  if (n.c !== undefined) out.colorIndex = n.c;
  if (n.h !== undefined) out.highlightIndex = n.h;
  if (n.f) out.family = n.f === "mono" ? "jetbrains" : n.f;
  if (n.px !== undefined) out.sizePx = n.px;
  return Object.keys(out).length ? out : undefined;
}

export function richStyleToWb(style: RichInlineStyle | undefined): WbSpanStyle | undefined {
  if (!style) return undefined;
  const out: WbSpanStyle = {};
  if ((style.weight ?? 400) >= 700) out.b = true;
  if (style.italic) out.i = true;
  if (style.underline) out.u = true;
  if (style.strikethrough) out.s = true;
  if (style.code) out.m = true;
  if (style.colorIndex !== undefined) out.c = style.colorIndex;
  if (style.highlightIndex !== undefined) out.h = style.highlightIndex;
  if (style.family) out.f = style.family === "jetbrains" ? "mono" : style.family;
  if (style.sizePx !== undefined) out.px = style.sizePx;
  return stNorm(out);
}

/** Lossless pending-style conversion. Unlike normalized span conversion,
 *  explicit false/400 values are meaningful here: they disarm an inherited mark. */
export function wbPatchToRichStyle(patch: Partial<WbSpanStyle> | null | undefined): RichInlineStyle | null {
  if (!patch) return null;
  const out: RichInlineStyle = {};
  if ("b" in patch) out.weight = patch.b ? 700 : 400;
  if ("i" in patch) out.italic = !!patch.i;
  if ("u" in patch) out.underline = !!patch.u;
  if ("s" in patch) out.strikethrough = !!patch.s;
  if ("m" in patch) out.code = !!patch.m;
  if ("c" in patch) out.colorIndex = patch.c;
  if ("h" in patch) out.highlightIndex = patch.h;
  if ("f" in patch) out.family = patch.f ? (patch.f === "mono" ? "jetbrains" : patch.f) : undefined;
  if ("px" in patch) out.sizePx = patch.px;
  return Object.keys(out).length ? out : null;
}

export function richStyleToWbPatch(style: RichInlineStyle | null | undefined): Partial<WbSpanStyle> | null {
  if (!style) return null;
  const out: Partial<WbSpanStyle> = {};
  if ("weight" in style) out.b = (style.weight ?? 400) >= 700;
  if ("italic" in style) out.i = !!style.italic;
  if ("underline" in style) out.u = !!style.underline;
  if ("strikethrough" in style) out.s = !!style.strikethrough;
  if ("code" in style) out.m = !!style.code;
  if ("colorIndex" in style) out.c = style.colorIndex;
  if ("highlightIndex" in style) out.h = style.highlightIndex;
  if ("family" in style) out.f = style.family === undefined ? undefined : style.family === "jetbrains" ? "mono" : style.family;
  if ("sizePx" in style) out.px = style.sizePx;
  return Object.keys(out).length ? out : null;
}

export function wbSpansToRich(spans: WbSpan[]): RichInlineSpan[] {
  return spans.map(span => ({ text: span.text, style: wbStyleToRich(span.st) }));
}

export function richSpansToWb(spans: RichInlineSpan[]): WbSpan[] {
  return spans.map(span => ({ text: span.text, st: richStyleToWb(span.style) }));
}

/** Drop empty spans and coalesce adjacent spans with equal styles. */
export function mergeSpans(spans: WbSpan[]): WbSpan[] {
  return richSpansToWb(normalizeRichSpans(wbSpansToRich(spans)));
}

/** Write spans back to the item: joins the text and drops the field entirely
 *  when the content is uniformly plain (keeps saves minimal). */
export function commitSpans(it: WbItem, field: SpanField, spans: WbSpan[]): void {
  const merged = mergeSpans(spans);
  const text = merged.map((s) => s.text).join("");
  const rich = merged.some((s) => s.st);
  if (field === "text") { it.text = text; it.spans = rich ? merged : undefined; }
  else { it.boundText = text; it.boundSpans = rich ? merged : undefined; }
}

/** Style freshly typed text inherits at `off`: the first span whose END
 *  reaches the offset (left span at boundaries), else the last span. */
export function styleAt(spans: WbSpan[], off: number): WbSpanStyle {
  let pos = 0;
  for (let i = 0; i < spans.length; i++) {
    const sp = spans[i]!;
    if (off <= pos + sp.text.length || i === spans.length - 1) {
      return sp.st ? { ...sp.st } : {};
    }
    pos += sp.text.length;
  }
  return {};
}

/** Splice `ins` spans into `spans` at `off`. Returns a new merged list. */
export function insertSpansAt(spans: WbSpan[], off: number, ins: WbSpan[]): WbSpan[] {
  return richSpansToWb(insertRichSpansAt(wbSpansToRich(spans), off, wbSpansToRich(ins)));
}

/** Insert styled text at `off`. */
export function insertSpans(spans: WbSpan[], off: number, text: string, st?: WbSpanStyle): WbSpan[] {
  if (!text) return spans.slice();
  return insertSpansAt(spans, off, [{ text, st }]);
}

/** Remove `count` utf16 units starting at `off`. */
export function spliceSpans(spans: WbSpan[], off: number, count: number): WbSpan[] {
  return richSpansToWb(deleteRichRange(wbSpansToRich(spans), off, off + count));
}

/** Apply a style patch over [start,end) — splits spans at the edges.
 *  Patch values of `false`/`undefined` REMOVE the mark (inherit). */
export function styleSpans(spans: WbSpan[], start: number, end: number,
  patch: Partial<WbSpanStyle>): WbSpan[] {
  const rp: RichInlineStyle = {};
  if ("b" in patch) rp.weight = patch.b ? 700 : undefined;
  if ("i" in patch) rp.italic = patch.i ? true : undefined;
  if ("u" in patch) rp.underline = patch.u ? true : undefined;
  if ("s" in patch) rp.strikethrough = patch.s ? true : undefined;
  if ("m" in patch) rp.code = patch.m ? true : undefined;
  if ("c" in patch) rp.colorIndex = patch.c;
  if ("h" in patch) rp.highlightIndex = patch.h;
  if ("f" in patch) rp.family = patch.f ? (patch.f === "mono" ? "jetbrains" : patch.f) : undefined;
  if ("px" in patch) rp.sizePx = patch.px;
  return richSpansToWb(styleRichRange(wbSpansToRich(spans), start, end, rp));
}

/** True when every covered char satisfies `has` — toggle direction +
 *  toolbar button state. */
export function rangeAllHave(spans: WbSpan[], start: number, end: number,
  has: (st: WbSpanStyle) => boolean): boolean {
  let pos = 0;
  let seen = false;
  for (const sp of spans) {
    const s0 = pos, s1 = pos + sp.text.length;
    if (s1 > start && s0 < end) {
      seen = true;
      if (!has(sp.st ?? {})) return false;
    }
    pos = s1;
  }
  return seen;
}

/** Uniform attribute value across [lo,hi) — "mixed" when spans disagree
 *  (drives popover current-cell highlight). */
export function rangeAttr<T>(spans: WbSpan[], lo: number, hi: number,
  get: (st: WbSpanStyle) => T | undefined): T | undefined | "mixed" {
  let pos = 0;
  let out: T | undefined | "mixed" | null = null;
  for (const sp of spans) {
    const s0 = pos, s1 = pos + sp.text.length;
    if (s1 > lo && s0 < hi) {
      const v = get(sp.st ?? {});
      if (out === null) out = v;
      else if (out !== v) return "mixed";
    }
    pos = s1;
  }
  return out === null ? undefined : out;
}

/** Copy of the [s,e) range as a fresh span list (rich clipboard slices). */
export function sliceSpans(spans: WbSpan[], s: number, e: number): WbSpan[] {
  return richSpansToWb(normalizeRichSpans(sliceRichSpans(wbSpansToRich(spans), s, e)));
}

// ── resolved style ────────────────────────────────────────────────────────────

export interface ResolvedStyle {
  /** Effective family name passed to MeasureFn/faceFor. */
  font: WbFont;
  weight: number;
  ital: boolean;
  /** Font size, world px. */
  px: number;
  /** Inline-text palette color override (undefined = inherit). */
  c?: number;
  /** Inline-highlight palette override. */
  h?: number;
  u: boolean;
  s: boolean;
  /** Inline code chip — forces the mono face. */
  code: boolean;
  /** Run-cache face key. */
  face: string;
}

export function resolveStyle(it: WbItem, st: WbSpanStyle | undefined): ResolvedStyle {
  const font = st?.m ? "mono" : st?.f ?? it.font ?? (it.kind === "sticky" ? "inter" : "hand");
  const ital = !!st?.i;
  const weight = st?.b ? 700 : 400;
  const px = Math.max(4, st?.px ?? wbFontSize(it));
  return { font, weight, ital, px, c: st?.c, h: st?.h, u: !!st?.u, s: !!st?.s,
    code: !!st?.m, face: faceFor(font, weight, ital) };
}

// ── layout ────────────────────────────────────────────────────────────────────

export interface RichSeg {
  /** Text drawn by this segment on this line. */
  str: string;
  /** utf16 offset of str[0] in the item text. */
  src: number;
  /** Span style (undefined = plain). */
  st?: WbSpanStyle;
  /** Resolved style for measure/draw. */
  r: ResolvedStyle;
  /** Pen x within the line, world px (excluding line base offset). */
  x: number;
  /** Advance, world px. */
  w: number;
}

export interface RichLine {
  segs: RichSeg[];
  /** utf16 range covered by this line (trailing spaces included, the break
   *  itself excluded). */
  start: number;
  end: number;
  /** Line box height, world px. */
  h: number;
  /** Visual advance for centering — through the last non-space seg. */
  w: number;
  /** Top of the line box relative to the layout's first line, world px. */
  y: number;
  /** Largest seg px (or the item base on empty lines). */
  basePx: number;
}

export interface RichLayout {
  lines: RichLine[];
  /** Sum of line heights. */
  textH: number;
  boxW: number;
  boxH: number;
  padX: number;
  padY: number;
}

interface Run {
  str: string;
  src: number;
  st?: WbSpanStyle;
  r: ResolvedStyle;
}

function runsOf(it: WbItem, field: SpanField): Run[] {
  const text = (field === "text" ? it.text : it.boundText) ?? "";
  const spans = spansOf(it, field);
  const runs: Run[] = [];
  let pos = 0;
  for (const sp of spans) {
    if (sp.text) runs.push({ str: sp.text, src: pos, st: sp.st, r: resolveStyle(it, sp.st) });
    pos += sp.text.length;
  }
  if (!runs.length) runs.push({ str: "", src: 0, r: resolveStyle(it, undefined) });
  void text;
  return runs;
}

class LineSink {
  segs: RichSeg[] = [];
  x = 0;
  visW = 0;
  maxPx: number;
  start = 0;
  /** visW: line.w = visual width (no trailing spaces — wrapped lines center);
   *  false: full advance (free text items track real extents). */
  constructor(private basePx: number, private measure: MeasureFn,
    private visWMode: boolean) {
    this.maxPx = basePx;
  }
  seg(str: string, src: number, st: WbSpanStyle | undefined, r: ResolvedStyle): RichSeg {
    const w = this.measure(r.font, r.px, str, r.weight, r.ital);
    this.maxPx = Math.max(this.maxPx, r.px);
    return { str, src, st, r, x: 0, w };
  }
  push(s: RichSeg): void {
    s.x = this.x; // assigned here: pending spaces may still be held back
    this.segs.push(s);
    this.x += s.w;
    if (s.str.trim()) this.visW = this.x;
  }
  /** Emit the line covering [start, end). `next` = source index the NEXT
   *  line starts at — `end + 1` after a \n (the break is consumed), `end`
   *  after a word-wrap (nothing is consumed). */
  flush(end: number, lines: RichLine[], y: number, next = end + 1): number {
    const h = this.maxPx * LINE_H;
    const w = this.visWMode ? this.visW : this.x;
    lines.push({ segs: this.segs, start: this.start, end, h, w, y, basePx: this.maxPx });
    this.segs = []; this.x = 0; this.visW = 0; this.maxPx = this.basePx;
    this.start = next;
    return y + h;
  }
}

/**
 * Lay out an item's text field.
 * - text items: raw lines at \n (no wrapping — the frame tracks the text).
 * - boundText / sticky: wrapped to the inscribed box like the old
 *   wrapIndexed — spaces trail the previous line, index fidelity preserved.
 */
export function richLayout(it: WbItem, field: SpanField, measure: MeasureFn): RichLayout {
  const runs = runsOf(it, field);
  const basePx = wbFontSize(it);
  if (field === "text" && it.kind === "text") return freeLayout(runs, basePx, measure);
  return wrapLayout(it, runs, basePx, measure);
}

/** Free text item: lines split on \n only. */
function freeLayout(runs: Run[], basePx: number, measure: MeasureFn): RichLayout {
  const lines: RichLine[] = [];
  const sink = new LineSink(basePx, measure, false);
  let y = 0;
  let boxW = 4;
  runs.forEach(run => {
    let i = 0;
    for (;;) {
      const nl = run.str.indexOf("\n", i);
      const end = nl < 0 ? run.str.length : nl;
      const str = run.str.slice(i, end);
      if (str) sink.push(sink.seg(str, run.src + i, run.st, run.r));
      if (nl < 0) break;
      y = sink.flush(run.src + nl, lines, y);
      i = nl + 1;
    }
  });
  const total = runs.reduce((n, r) => n + r.str.length, 0);
  y = sink.flush(total, lines, y);
  lines.forEach(l => { boxW = Math.max(boxW, l.w + 2); });
  return { lines, textH: y, boxW, boxH: y, padX: 0, padY: 0 };
}

/** Wrapped container/sticky text — greedy word wrap at the inscribed box. */
function wrapLayout(it: WbItem, runs: Run[], basePx: number, measure: MeasureFn): RichLayout {
  const shrink = it.kind === "diamond" ? 0.52 : it.kind === "ellipse" ? 0.72 : 0.9;
  const boxW = Math.max(20, it.w * shrink);
  const padX = it.kind === "sticky" ? 12 : Math.max(6, (it.w - boxW) / 2);
  const padY = it.kind === "sticky" ? 34 : 8;
  const limit = Math.max(12, boxW - 8);
  const lines: RichLine[] = [];
  const sink = new LineSink(basePx, measure, true);
  let y = 0;

  // Pending spaces ride the END of the line they're typed on — held back
  // until the next word proves the line still fits (wrapIndexed semantics).
  let pend: RichSeg[] = [];
  let pendW = 0;
  let wordPlaced = false;
  const attachPend = () => {
    pend.forEach(s => sink.push(s));
    pend = [];
    pendW = 0;
  };
  const breakLine = (end: number, next = end + 1) => {
    attachPend();
    y = sink.flush(end, lines, y, next);
    wordPlaced = false;
  };

  runs.forEach(run => {
    const t = run.str;
    let i = 0;
    while (i < t.length) {
      const ch = t[i]!;
      if (ch === "\n") {
        breakLine(run.src + i);
        i++;
        continue;
      }
      if (ch === " ") {
        let j = i;
        for (; j < t.length && t[j] === " "; j++) {}
        const s = sink.seg(t.slice(i, j), run.src + i, run.st, run.r);
        pend.push(s);
        pendW += s.w;
        i = j;
        continue;
      }
      // Word run — spans never break inside a word token except at style
      // boundaries, which are still fine (they pack adjacently).
      let j = i;
      for (; j < t.length && t[j] !== " " && t[j] !== "\n"; j++) {}
      const seg = sink.seg(t.slice(i, j), run.src + i, run.st, run.r);
      if (wordPlaced && pend.length && sink.visW + pendW + seg.w > limit) {
        breakLine(run.src + i, run.src + i); // wrap: nothing consumed
      }
      attachPend();
      sink.push(seg);
      wordPlaced = true;
      i = j;
    }
  });
  attachPend();
  const total = runs.reduce((n, r) => n + r.str.length, 0);
  y = sink.flush(total, lines, y);
  return { lines, textH: y, boxW, boxH: y + padY * 2, padX, padY };
}

/** World-space top of the first line for a field — the same anchor the
 *  renderer uses, shared with click/hit mapping. */
export function textStartY(it: WbItem, field: SpanField, f: { y: number; h: number },
  lay: RichLayout): number {
  if (it.kind === "sticky") return f.y + 26;
  if (field === "boundText") return f.y + Math.max(8, (f.h - lay.textH) / 2);
  return f.y;
}

/** Left edge (world x) of a line — bound text centers each line. */
export function lineBaseX(it: WbItem, field: SpanField, f: { x: number; w: number },
  line: RichLine, lay: RichLayout): number {
  const bound = field === "boundText" && it.kind !== "sticky";
  return bound ? f.x + f.w / 2 - line.w / 2 : f.x + lay.padX;
}

// ── connector labels ─────────────────────────────────────────────────────────

export interface ConnectorTextLayout {
  /** Probe item with the compact label width used for wrapping. */
  item: WbItem;
  /** Unrotated world-space label frame centered on the connector path. */
  frame: Frame;
  lay: RichLayout;
}

/** Layout geometry for a line/arrow label. Unlike container text, connector
 *  labels belong at the arc-length midpoint of the routed path and use a
 *  compact text-measured width instead of the connector's whole AABB. */
export function connectorTextLayout(it: WbItem, items: WbItem[], measure: MeasureFn, zoom = 1): ConnectorTextLayout {
  const text = it.boundText ?? "";
  const basePx = wbFontSize(it);
  let widest = 0;
  text.split("\n").forEach(line => {
    widest = Math.max(widest, measure(it.font, basePx, line, 400, false));
  });
  const w = Math.max(56, Math.min(240, widest + 24));
  const probe: WbItem = { ...it, w, h: 1000 };
  const lay = richLayout(probe, "boundText", measure);
  const pts = connectorBasePoints(it, items, measure, zoom);
  const mid = pointAtPolylineFraction(pts, 0.5);
  const h = lay.textH + 16;
  return {
    item: probe,
    frame: { x: mid.x - w / 2, y: mid.y - h / 2, w, h },
    lay,
  };
}

// ── caret math ────────────────────────────────────────────────────────────────

export function lineForOff(lay: RichLayout, off: number): { line: RichLine; li: number } {
  for (let i = 0; i < lay.lines.length; i++) {
    const l = lay.lines[i]!;
    if (off <= l.end || i === lay.lines.length - 1) return { line: l, li: i };
  }
  const l = lay.lines[lay.lines.length - 1]!;
  return { line: l, li: lay.lines.length - 1 };
}

/** X offset (world px, from the line's base x) of a caret offset. */
export function xInLine(line: RichLine, off: number, measure: MeasureFn): number {
  let x = 0;
  for (const s of line.segs) {
    if (off < s.src) break;
    if (off <= s.src + s.str.length) {
      const col = Math.max(0, off - s.src);
      return s.x + measure(s.r.font, s.r.px, s.str.slice(0, col), s.r.weight, s.r.ital);
    }
    x = s.x + s.w;
  }
  return x;
}

/** Caret offset nearest a pen-x inside the line (click/drag hit-mapping). */
export function offsetAtX(line: RichLine, targetX: number, measure: MeasureFn): number {
  let best = line.start;
  let bestD = Infinity;
  for (const s of line.segs) {
    for (let i = 0; i <= s.str.length; i++) {
      const x = s.x + measure(s.r.font, s.r.px, s.str.slice(0, i), s.r.weight, s.r.ital);
      const d = Math.abs(targetX - x);
      if (d <= bestD) { bestD = d; best = s.src + i; }
    }
  }
  return best;
}

/** Line whose box contains layout-relative y (clamped to the extremes). */
export function lineAtY(lay: RichLayout, y: number): { line: RichLine; li: number } {
  for (let i = 0; i < lay.lines.length; i++) {
    const l = lay.lines[i]!;
    if (y < l.y + l.h) return { line: l, li: i };
  }
  const l = lay.lines[lay.lines.length - 1]!;
  return { line: l, li: lay.lines.length - 1 };
}
