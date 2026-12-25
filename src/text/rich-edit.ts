// ============================================================================
// text/rich-edit.ts — shared inline rich-text editing model.
//
// This is the editing counterpart to rich-text.ts: spans partition one plain
// string, caret/anchor offsets address that string, and all mutation helpers
// preserve the partition invariant. The document editor, whiteboard/node
// editor adapters, and spreadsheet cell editor share these operations so
// selection replacement, pending typing styles, markdown autoformat, and
// inline mark toggles behave the same way.
// ============================================================================

import type { RunCache } from "./run-cache";
import {
  measureRichSpans, plainRichText, sliceRichSpans,
  type RichInlineBaseStyle, type RichInlineSpan, type RichInlineStyle,
} from "./rich-text";

export { sliceRichSpans };

export type { RichInlineSpan, RichInlineStyle };
export type RichTextFormat = "bold" | "italic" | "underline" | "strike" | "code";

export interface RichFormatDef {
  has: (style: RichInlineStyle | undefined) => boolean;
  on: RichInlineStyle;
  off: RichInlineStyle;
}

export const RICH_FORMATS: Record<RichTextFormat, RichFormatDef> = {
  bold: { has: s => (s?.weight ?? 400) >= 700, on: { weight: 700 }, off: { weight: 400 } },
  italic: { has: s => !!s?.italic, on: { italic: true }, off: { italic: false } },
  underline: { has: s => !!s?.underline, on: { underline: true }, off: { underline: false } },
  strike: { has: s => !!s?.strikethrough, on: { strikethrough: true }, off: { strikethrough: false } },
  code: { has: s => !!s?.code, on: { code: true }, off: { code: false } },
};

const STYLE_KEYS: Array<keyof RichInlineStyle> = [
  "family", "weight", "italic", "sizePx", "color", "highlight", "colorIndex", "highlightIndex", "code", "underline", "strikethrough",
];

function rgbaSame(a: unknown, b: unknown): boolean {
  return Array.isArray(a) && Array.isArray(b) && a.length === b.length &&
    a.every((v, i) => v === b[i]);
}

function valueSame(a: unknown, b: unknown): boolean {
  if (Array.isArray(a) || Array.isArray(b)) return rgbaSame(a, b);
  return a === b;
}

/** Clone a style and remove only absent (`undefined`) fields. Explicit false
 *  and weight=400 are meaningful overrides and must survive. */
export function cleanRichStyle(style: RichInlineStyle | undefined): RichInlineStyle | undefined {
  if (!style) return undefined;
  const out: RichInlineStyle = {};
  STYLE_KEYS.forEach((key) => {
    const value = style[key];
    if (value === undefined) return;
    if ((key === "color" || key === "highlight") && Array.isArray(value)) {
      (out as Record<string, unknown>)[key] = [...value];
    } else {
      (out as Record<string, unknown>)[key] = value;
    }
  });
  return Object.keys(out).length ? out : undefined;
}

export function richStyleEquals(a: RichInlineStyle | undefined, b: RichInlineStyle | undefined): boolean {
  const A = cleanRichStyle(a);
  const B = cleanRichStyle(b);
  if (!A || !B) return A === B;
  return STYLE_KEYS.every(key => valueSame(A[key], B[key]));
}

/** Drop empty spans and coalesce adjacent spans with identical styles. */
export function normalizeRichSpans(spans: RichInlineSpan[]): RichInlineSpan[] {
  const out: RichInlineSpan[] = [];
  spans.forEach((span) => {
    if (!span.text) return;
    const style = cleanRichStyle(span.style);
    const last = out[out.length - 1];
    if (last && richStyleEquals(last.style, style)) last.text += span.text;
    else out.push({ text: span.text, style });
  });
  return out;
}

export function richSpansText(spans: RichInlineSpan[]): string {
  return plainRichText(spans);
}

export function richSpansEqual(a: RichInlineSpan[], b: RichInlineSpan[]): boolean {
  const aa = normalizeRichSpans(a);
  const bb = normalizeRichSpans(b);
  return aa.length === bb.length && aa.every((span, i) =>
    span.text === bb[i]!.text && richStyleEquals(span.style, bb[i]!.style));
}

/** Style freshly typed text inherits at `off`: the first span whose end
 *  reaches the offset (left span at boundaries), else the last span. */
export function richStyleAt(spans: RichInlineSpan[], off: number): RichInlineStyle {
  let pos = 0;
  for (let i = 0; i < spans.length; i++) {
    const span = spans[i]!;
    if (off <= pos + span.text.length || i === spans.length - 1) return { ...span.style };
    pos += span.text.length;
  }
  return {};
}

/** Inline style at `off` overlaid on an owner-provided base style. Inline
 *  false/400 values win; absent fields inherit the base. This is essential in
 *  hosts such as spreadsheet cells where the container itself can be bold. */
export function effectiveRichStyleAt(spans: RichInlineSpan[], off: number,
  base: RichInlineStyle = {}): RichInlineStyle {
  return { ...base, ...richStyleAt(spans, off) };
}

/** Splice already styled spans into a span list at `off`. */
export function insertRichSpansAt(spans: RichInlineSpan[], off: number, ins: RichInlineSpan[]): RichInlineSpan[] {
  const insert = normalizeRichSpans(ins);
  if (!insert.length) return normalizeRichSpans(spans);
  const out: RichInlineSpan[] = [];
  let pos = 0;
  let done = false;
  spans.forEach((span) => {
    const s0 = pos;
    const s1 = pos + span.text.length;
    if (!done && off <= s1) {
      const head = span.text.slice(0, Math.max(0, off - s0));
      const tail = span.text.slice(Math.max(0, off - s0));
      if (head) out.push({ text: head, style: span.style });
      out.push(...insert.map(s => ({ text: s.text, style: cleanRichStyle(s.style) })));
      if (tail) out.push({ text: tail, style: span.style });
      done = true;
    } else {
      out.push(span);
    }
    pos = s1;
  });
  if (!done) out.push(...insert.map(s => ({ text: s.text, style: cleanRichStyle(s.style) })));
  return normalizeRichSpans(out);
}

export function insertRichText(spans: RichInlineSpan[], off: number, text: string,
  style?: RichInlineStyle): RichInlineSpan[] {
  if (!text) return normalizeRichSpans(spans);
  return insertRichSpansAt(spans, off, [{ text, style }]);
}

/** Remove the utf16 range [start,end). */
export function deleteRichRange(spans: RichInlineSpan[], start: number, end: number): RichInlineSpan[] {
  if (end <= start) return normalizeRichSpans(spans);
  const out: RichInlineSpan[] = [];
  let pos = 0;
  spans.forEach((span) => {
    const s0 = pos;
    const s1 = pos + span.text.length;
    if (s1 <= start || s0 >= end) {
      out.push(span);
    } else {
      const keepStart = Math.max(0, start - s0);
      const delEnd = Math.min(span.text.length, end - s0);
      const text = span.text.slice(0, keepStart) + span.text.slice(delEnd);
      if (text) out.push({ text, style: span.style });
    }
    pos = s1;
  });
  return normalizeRichSpans(out);
}

export function replaceRichRange(spans: RichInlineSpan[], start: number, end: number,
  insert: RichInlineSpan[]): RichInlineSpan[] {
  return insertRichSpansAt(deleteRichRange(spans, start, end), start, insert);
}

/** Split spans at `off` into normalized head/tail lists. */
export function splitRichSpansAt(spans: RichInlineSpan[], off: number): [RichInlineSpan[], RichInlineSpan[]] {
  return [
    normalizeRichSpans(sliceRichSpans(spans, 0, off)),
    normalizeRichSpans(sliceRichSpans(spans, off, richSpansText(spans).length)),
  ];
}

/** Apply a style patch over [start,end), splitting spans at the edges.
 *  Undefined patch values clear that override; explicit false/400 remain
 *  meaningful overrides of the surrounding/base style. */
export function styleRichRange(spans: RichInlineSpan[], start: number, end: number,
  patch: RichInlineStyle): RichInlineSpan[] {
  if (start >= end) return normalizeRichSpans(spans);
  const out: RichInlineSpan[] = [];
  let pos = 0;
  spans.forEach((span) => {
    const s0 = pos;
    const s1 = pos + span.text.length;
    if (s1 <= start || s0 >= end) {
      out.push(span);
    } else {
      if (s0 < start) out.push({ text: span.text.slice(0, start - s0), style: span.style });
      const m0 = Math.max(s0, start);
      const m1 = Math.min(s1, end);
      const merged: RichInlineStyle = { ...span.style };
      STYLE_KEYS.forEach((key) => {
        if (!(key in patch)) return;
        const value = patch[key];
        if (value === undefined) delete merged[key];
        else (merged as Record<string, unknown>)[key] = value;
      });
      out.push({ text: span.text.slice(m0 - s0, m1 - s0), style: cleanRichStyle(merged) });
      if (s1 > end) out.push({ text: span.text.slice(end - s0), style: span.style });
    }
    pos = s1;
  });
  return normalizeRichSpans(out);
}

export function rangeAllRichStyle(spans: RichInlineSpan[], start: number, end: number,
  has: (style: RichInlineStyle | undefined) => boolean): boolean {
  let pos = 0;
  let seen = false;
  for (let i = 0; i < spans.length; i++) {
    const span = spans[i]!;
    const s0 = pos;
    const s1 = pos + span.text.length;
    if (s1 > start && s0 < end) {
      seen = true;
      if (!has(span.style)) return false;
    }
    pos = s1;
  }
  return seen;
}

/** Uniform attribute value over [start,end); "mixed" when spans disagree. */
export function rangeRichAttr<T>(spans: RichInlineSpan[], start: number, end: number,
  get: (style: RichInlineStyle | undefined) => T | undefined): T | undefined | "mixed" {
  let pos = 0;
  let out: T | undefined | "mixed" | null = null;
  spans.forEach((span) => {
    const s0 = pos;
    const s1 = pos + span.text.length;
    if (s1 > start && s0 < end) {
      const value = get(span.style);
      if (out === null) out = value;
      else if (!valueSame(out, value)) out = "mixed";
    }
    pos = s1;
  });
  return out === null ? undefined : out;
}

export function cloneRichSpans(spans: RichInlineSpan[]): RichInlineSpan[] {
  return normalizeRichSpans(spans).map(span => ({ text: span.text, style: cleanRichStyle(span.style) }));
}

// ── line offsets + hit testing ───────────────────────────────────────────────

export interface RichLineRange {
  spans: RichInlineSpan[];
  /** utf16 offset of the line start in the whole string. */
  start: number;
  /** utf16 offset after the last non-newline char in the line. */
  end: number;
}

/** splitRichLines plus source offsets — required for caret/selection math. */
export function richLineRanges(spans: RichInlineSpan[]): RichLineRange[] {
  const lines: RichLineRange[] = [{ spans: [], start: 0, end: 0 }];
  let off = 0;
  spans.forEach((span) => {
    const parts = span.text.split("\n");
    parts.forEach((part, pi) => {
      if (part) lines[lines.length - 1]!.spans.push({ text: part, style: span.style });
      off += part.length;
      lines[lines.length - 1]!.end = off;
      if (pi < parts.length - 1) {
        off += 1;
        lines.push({ spans: [], start: off, end: off });
      }
    });
  });
  return lines;
}

/** Approximate utf16 offset whose caret x is closest to `x` within one inline
 *  line. Width measurement is monotonic, so binary search then compare the
 *  neighboring caret positions. */
export function richOffsetAtX(cache: RunCache, spans: RichInlineSpan[], base: RichInlineBaseStyle,
  x: number, scale = 1): number {
  const total = plainRichText(spans).length;
  if (!total || x <= 0) return 0;
  const widthAt = (off: number) => measureRichSpans(cache, sliceRichSpans(spans, 0, off), base, scale);
  const full = widthAt(total);
  if (x >= full) return total;
  let lo = 0;
  let hi = total;
  for (; lo < hi;) {
    const mid = Math.ceil((lo + hi) / 2);
    if (widthAt(mid) <= x) lo = mid;
    else hi = mid - 1;
  }
  const left = Math.max(0, lo);
  const right = Math.min(total, left + 1);
  return Math.abs(widthAt(left) - x) <= Math.abs(widthAt(right) - x) ? left : right;
}

// ── inline markdown autoformat ───────────────────────────────────────────────

const INLINE_RE = /(\*\*|__|\*|_|~~|`)([^\n]*?)\1$/;

export interface InlineMarkdownMatch {
  start: number;
  end: number;
  style: RichInlineStyle;
}

/** Match a closed trailing inline-marker pattern before the caret. */
export function matchRichInlineShortcut(textBeforeCaret: string): InlineMarkdownMatch | null {
  const m = textBeforeCaret.match(INLINE_RE);
  if (!m || m.index === undefined) return null;
  const inner = m[2]!;
  if (!inner || !inner.trim()) return null;
  const marker = m[1]!;
  const style: RichInlineStyle =
    marker === "**" || marker === "__" ? { weight: 700 } :
    marker === "*" || marker === "_" ? { italic: true } :
    marker === "~~" ? { strikethrough: true } :
    { code: true };
  return { start: m.index, end: m.index + m[0].length, style };
}

export function richInlineMarkerLen(textBeforeCaret: string): number {
  const m = textBeforeCaret.match(INLINE_RE);
  return m ? m[1]!.length : 0;
}

/** Collapse a trailing markdown delimiter pair before `caret` into real
 *  styled spans. `caret` is the position after the trigger character, matching
 *  the document editor's convention. Returns null when nothing changed. */
export function collapseRichInlineMarkdown(spans: RichInlineSpan[], caret: number):
  { spans: RichInlineSpan[]; caret: number } | null {
  const text = richSpansText(spans);
  if (caret <= 0) return null;
  const scan = text.slice(0, Math.max(0, caret - 1));
  const match = matchRichInlineShortcut(scan);
  if (!match) return null;
  const markerLen = richInlineMarkerLen(scan);
  const innerStart = match.start + markerLen;
  const innerEnd = match.end - markerLen;
  if (innerStart >= innerEnd) return null;
  let out = deleteRichRange(spans, innerEnd, innerEnd + markerLen);
  out = deleteRichRange(out, match.start, match.start + markerLen);
  out = styleRichRange(out, match.start, innerEnd - markerLen, match.style);
  return { spans: out, caret: Math.max(0, caret - markerLen * 2) };
}

// ── editing session ──────────────────────────────────────────────────────────

function stepLeft(text: string, off: number): number {
  if (off <= 0) return 0;
  const lo = text.charCodeAt(off - 1);
  if (lo >= 0xdc00 && lo <= 0xdfff && off > 1) {
    const hi = text.charCodeAt(off - 2);
    if (hi >= 0xd800 && hi <= 0xdbff) return off - 2;
  }
  return off - 1;
}

function stepRight(text: string, off: number): number {
  if (off >= text.length) return text.length;
  const hi = text.charCodeAt(off);
  if (hi >= 0xd800 && hi <= 0xdbff && off + 1 < text.length) {
    const lo = text.charCodeAt(off + 1);
    if (lo >= 0xdc00 && lo <= 0xdfff) return off + 2;
  }
  return off + 1;
}

function wordStart(text: string, off: number): number {
  let i = Math.max(0, Math.min(text.length, off));
  const cls = (c: string) => /\w/.test(c);
  for (; i > 0 && /\s/.test(text[i - 1]!); i--);
  if (i > 0) {
    const c = cls(text[i - 1]!);
    for (; i > 0 && !/\s/.test(text[i - 1]!) && cls(text[i - 1]!) === c; i--);
  }
  return i;
}

function wordEnd(text: string, off: number): number {
  let i = Math.max(0, Math.min(text.length, off));
  const cls = (c: string) => /\w/.test(c);
  for (; i < text.length && /\s/.test(text[i]!); i++);
  if (i < text.length) {
    const c = cls(text[i]!);
    for (; i < text.length && !/\s/.test(text[i]!) && cls(text[i]!) === c; i++);
  }
  return i;
}

/** UI-independent inline editor state. Owning surfaces remain responsible for
 *  drawing, hit geometry, clipboard integration, and undo transactions. */
export class InlineRichTextEditor {
  spans: RichInlineSpan[];
  caret: number;
  anchor: number;
  /** Explicit typing-style overrides armed at a collapsed caret. Undefined
   *  values are significant here: they clear the inherited attribute. */
  pending: RichInlineStyle | null = null;

  constructor(spans: RichInlineSpan[] = [], caret?: number,
    /** Container/base formatting inherited by otherwise unstyled text. */
    private baseStyle: RichInlineStyle = {}) {
    this.spans = normalizeRichSpans(spans);
    const end = this.text.length;
    this.caret = Math.max(0, Math.min(end, caret ?? end));
    this.anchor = this.caret;
  }

  private effectiveAt(off: number): RichInlineStyle {
    return effectiveRichStyleAt(this.spans, off, this.baseStyle);
  }

  private effectiveHas(format: RichFormatDef, style: RichInlineStyle | undefined): boolean {
    return format.has({ ...this.baseStyle, ...style });
  }

  get text(): string {
    return plainRichText(this.spans);
  }

  selectionRange(): { lo: number; hi: number } | null {
    const lo = Math.min(this.caret, this.anchor);
    const hi = Math.max(this.caret, this.anchor);
    return lo === hi ? null : { lo, hi };
  }

  setCaret(offset: number, extend = false): void {
    const next = Math.max(0, Math.min(this.text.length, offset));
    if (!extend) this.pending = null;
    this.caret = next;
    if (!extend) this.anchor = next;
  }

  selectAll(): void {
    this.anchor = 0;
    this.caret = this.text.length;
  }

  selectWord(): void {
    const text = this.text;
    this.anchor = wordStart(text, this.caret);
    this.caret = wordEnd(text, this.anchor);
  }

  clearPending(): void {
    this.pending = null;
  }

  moveLeft(extend = false, word = false): void {
    const next = word ? wordStart(this.text, this.caret) : stepLeft(this.text, this.caret);
    this.setCaret(next, extend);
  }

  moveRight(extend = false, word = false): void {
    const next = word ? wordEnd(this.text, this.caret) : stepRight(this.text, this.caret);
    this.setCaret(next, extend);
  }

  /** The effective style newly typed text should carry at the caret. */
  typingStyle(): RichInlineStyle | undefined {
    const inherited = richStyleAt(this.spans, Math.min(this.caret, this.anchor));
    const out: RichInlineStyle = { ...inherited };
    if (this.pending) {
      STYLE_KEYS.forEach((key) => {
        if (!(key in this.pending!)) return;
        const value = this.pending![key];
        if (value === undefined) delete out[key];
        else (out as Record<string, unknown>)[key] = value;
      });
    }
    return cleanRichStyle(out);
  }

  insertText(text: string, opts: { autoformat?: boolean } = {}): void {
    if (!text) return;
    if (!opts.autoformat) {
      this.insertRaw(text);
      return;
    }
    for (let i = 0; i < text.length; i++) {
      const ch = text[i]!;
      this.insertRaw(ch);
      if (ch === " " || /^[.,;:!?)]$/.test(ch)) this.applyInlineMarkdownShortcut();
    }
  }

  insertRaw(text: string): void {
    if (!text) return;
    const sel = this.selectionRange();
    const lo = sel?.lo ?? this.caret;
    const hi = sel?.hi ?? this.caret;
    const style = this.typingStyle();
    this.spans = replaceRichRange(this.spans, lo, hi, [{ text, style }]);
    this.caret = lo + text.length;
    this.anchor = this.caret;
  }

  insertSpans(spans: RichInlineSpan[]): void {
    const insert = normalizeRichSpans(spans);
    if (!insert.length) return;
    const len = plainRichText(insert).length;
    const sel = this.selectionRange();
    const lo = sel?.lo ?? this.caret;
    const hi = sel?.hi ?? this.caret;
    this.spans = replaceRichRange(this.spans, lo, hi, insert);
    this.caret = lo + len;
    this.anchor = this.caret;
  }

  deleteBackward(): boolean {
    const sel = this.selectionRange();
    if (sel) return this.deleteRange(sel.lo, sel.hi);
    const at = stepLeft(this.text, this.caret);
    return this.deleteRange(at, this.caret);
  }

  deleteForward(): boolean {
    const sel = this.selectionRange();
    if (sel) return this.deleteRange(sel.lo, sel.hi);
    const next = stepRight(this.text, this.caret);
    return this.deleteRange(this.caret, next);
  }

  deleteRange(start: number, end: number): boolean {
    if (end <= start) return false;
    this.spans = deleteRichRange(this.spans, start, end);
    this.caret = start;
    this.anchor = start;
    return true;
  }

  copySelection(): RichInlineSpan[] {
    const sel = this.selectionRange();
    return sel ? sliceRichSpans(this.spans, sel.lo, sel.hi) : [];
  }

  formatActive(id: RichTextFormat): boolean {
    const format = RICH_FORMATS[id];
    const sel = this.selectionRange();
    if (sel) return rangeAllRichStyle(this.spans, sel.lo, sel.hi,
      style => this.effectiveHas(format, style));
    const inherited = this.effectiveAt(this.caret);
    if (this.pending) {
      const probe = { ...inherited, ...this.pending };
      if (Object.keys(format.on).some(key => key in this.pending!)) return format.has(probe);
    }
    return format.has(inherited);
  }

  toggleFormat(id: RichTextFormat): void {
    const format = RICH_FORMATS[id];
    const sel = this.selectionRange();
    if (sel) {
      const all = rangeAllRichStyle(this.spans, sel.lo, sel.hi,
        style => this.effectiveHas(format, style));
      this.spans = styleRichRange(this.spans, sel.lo, sel.hi, all ? format.off : format.on);
      return;
    }
    const inherited = this.effectiveAt(this.caret);
    const current = this.formatActive(id);
    const next = !current;
    const patch = next ? format.on : format.off;
    const pending: RichInlineStyle = { ...this.pending };
    Object.entries(patch).forEach(([key, value]) => {
      const k = key as keyof RichInlineStyle;
      const inheritedActive = format.has(inherited);
      if (next === inheritedActive) delete pending[k];
      else (pending as Record<string, unknown>)[k] = value;
    });
    this.pending = Object.keys(pending).length ? pending : null;
  }

  applyStylePatch(patch: RichInlineStyle): void {
    const sel = this.selectionRange();
    if (sel) {
      this.spans = styleRichRange(this.spans, sel.lo, sel.hi, patch);
      return;
    }
    this.pending = { ...this.pending, ...patch };
  }

  clearFormatting(): void {
    const patch: RichInlineStyle = {
      weight: undefined, italic: false, underline: false, strikethrough: false,
      code: false, color: undefined, highlight: undefined, colorIndex: undefined, highlightIndex: undefined, family: undefined, sizePx: undefined,
    };
    const sel = this.selectionRange();
    if (!sel) {
      this.pending = null;
      return;
    }
    this.spans = styleRichRange(this.spans, sel.lo, sel.hi, patch);
  }

  /** Collapse a trailing markdown delimiter pair into a real styled span.
   *  Returns true when a transformation happened. */
  applyInlineMarkdownShortcut(): boolean {
    if (this.caret !== this.anchor) return false;
    const out = collapseRichInlineMarkdown(this.spans, this.caret);
    if (!out) return false;
    this.spans = out.spans;
    this.caret = out.caret;
    this.anchor = this.caret;
    return true;
  }
}
