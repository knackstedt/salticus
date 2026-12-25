// ============================================================================
// markdown.ts — AppFlowy-style autoformatting.
//
// Block shortcuts: typing a marker + space at block start transforms the
// block kind ("- " → bullet, "# " → h1, "```" → codeblock…).
// Inline shortcuts: delimiters closed before the caret wrap the enclosed
// text into a styled span ("**bold** " → bold span).
// ============================================================================

import { blockText, type Block, type BlockKind, type Span, type TextStyle } from "./model";
import {
  matchRichInlineShortcut, richInlineMarkerLen, styleRichRange,
} from "../text/rich-edit";

export interface BlockShortcut {
  /** Marker text at offset 0 (without the trailing space). */
  marker: RegExp;
  kind: BlockKind;
  extra?: (b: Block, m: RegExpMatchArray) => void;
}

export const BLOCK_SHORTCUTS: BlockShortcut[] = [
  { marker: /^#$/, kind: "h1" },
  { marker: /^##$/, kind: "h2" },
  { marker: /^###$/, kind: "h3" },
  { marker: /^[-*•]$/, kind: "bullet" },
  { marker: /^\d+[.)]$/, kind: "number",
    extra: (b, m) => { b.num = parseInt(m[0], 10) || 1; } },
  { marker: /^>$/, kind: "quote" },
  { marker: /^(?:\[\s?\]|todo)$/i, kind: "todo" },
  { marker: /^```(\w*)$/, kind: "codeblock",
    extra: (b, m) => { b.lang = m[1] || "ts"; } },
  { marker: /^---$/, kind: "divider" },
];

/** Match a block-start shortcut against the text before the caret when the
 *  user just typed a space (space not yet inserted). Returns the new kind,
 *  how many marker chars to strip, and an optional apply fn. */
export function matchBlockShortcut(textBeforeCaret: string, kind: BlockKind):
  { kind: BlockKind; strip: number; apply?: (b: Block) => void } | null {
  if (kind === "codeblock" || kind === "divider") return null;
  for (const sc of BLOCK_SHORTCUTS) {
    const m = textBeforeCaret.match(sc.marker);
    if (m && m.index === 0 && m[0].length === textBeforeCaret.length) {
      return { kind: sc.kind, strip: m[0].length, apply: sc.extra ? (b) => sc.extra!(b, m) : undefined };
    }
  }
  return null;
}

// ── Inline markdown ─────────────────────────────────────────────────────────

/** If the text just before the caret ends in a closed inline pattern
 *  (e.g. "**bold**"), return its span so the caller can split spans and
 *  apply the style. Triggered after typing a space or punctuation. */
export function matchInlineShortcut(textBeforeCaret: string): { start: number; end: number; style: Partial<TextStyle> } | null {
  return matchRichInlineShortcut(textBeforeCaret);
}

export function inlineMarkerLen(textBeforeCaret: string): number {
  return richInlineMarkerLen(textBeforeCaret);
}

/** Split block.spans to apply `patch` over [start,end) of block text.
 *  Returns true if anything changed. */
export function styleRange(b: { spans: Span[] }, start: number, end: number, patch: Partial<TextStyle>): boolean {
  if (start >= end) return false;
  const before = b.spans;
  const next = styleRichRange(before, start, end, patch).map(span => ({
    text: span.text,
    style: { ...span.style },
  }));
  const changed = next.length !== before.length || next.some((span, i) =>
    span.text !== before[i]?.text || JSON.stringify(span.style) !== JSON.stringify(before[i]?.style ?? {}));
  b.spans = next;
  return changed;
}

/** Strip `count` utf16 units from the start of a block's spans. */
export function stripBlockPrefix(b: Block, count: number): void {
  let remaining = count;
  const out: Span[] = [];
  for (const sp of b.spans) {
    if (remaining <= 0) { out.push(sp); continue; }
    if (sp.text.length <= remaining) { remaining -= sp.text.length; continue; }
    out.push({ text: sp.text.slice(remaining), style: sp.style });
    remaining = 0;
  }
  b.spans = out;
}

export { blockText };
