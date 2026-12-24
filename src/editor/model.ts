// ============================================================================
// model.ts — block-based document model.
//
// A document is an ordered list of blocks. Each block has inline content =
// a list of styled spans. This is the unit of editing (Phase 2) and the
// unit of layout (layout.ts).
// ============================================================================

import type { Rgba } from "../text/gpu-text";
import type { FontFamily } from "../text/fonts";
import type { WbContent } from "../wb/model";

export interface TextStyle {
  family: FontFamily;
  weight: number;
  italic: boolean;
  sizePx: number;
  /** Absent = theme's default text color (theme-switch safe). */
  color?: Rgba;
  highlight?: Rgba;
  /** Inline code — renders mono with a rounded bg. */
  code?: boolean;
  underline?: boolean;
  strikethrough?: boolean;
}

/** A span's style is a DELTA over the block's base style — unset fields
 *  inherit blockBaseStyle(kind) at layout, so "Turn into" restyles the
 *  whole block. (TextStyle stays the fully-resolved type used downstream.) */
export type SpanStyle = Partial<TextStyle>;

export interface Span {
  text: string;
  style: SpanStyle;
}

export type BlockKind =
  | "paragraph" | "h1" | "h2" | "h3"
  | "bullet" | "number" | "todo" | "table"
  | "quote" | "codeblock" | "divider" | "callout" | "diagram";

export type TableAlign = "left" | "center" | "right";

/** Semantic visual preset for a table. Absent means "default"; "clear" is
 *  the chrome-minimal booktabs look (no fills, horizontal rules only). */
export type TableStylePreset = "default" | "good" | "bad" | "neutral" | "clear";

export interface TableCell {
  spans: Span[];
  /** Per-cell background override — wins over the table body background. */
  bg?: Rgba;
}

export interface TableData {
  /** rows[0] is the markdown header row. Every row has the same width. */
  rows: TableCell[][];
  align: TableAlign[];
  /** Semantic color preset — tints header/body in one step. */
  style?: TableStylePreset;
  /** Custom color overrides; each wins over the preset's resolved color.
   *  None of these survive markdown serialization (same as span colors). */
  headerBg?: Rgba;
  bodyBg?: Rgba;
  borderColor?: Rgba;
  /** Pin the header row at the viewport top while body rows scroll. */
  freezeHeader?: boolean;
}

/** Cell-local caret position. `offset` is a utf16 offset into the cell's
 *  concatenated spans; unlike ordinary DocPos offsets it does not address a
 *  linear representation of the whole table. */
export interface TablePos {
  block: number;
  row: number;
  col: number;
  offset: number;
}

export interface DiagramEmbed {
  /** Workspace page id when the diagram is a live reference. */
  pageId?: string;
  /** Frozen/inline diagram content. Wins over pageId when present. */
  snapshot?: WbContent;
  /** Optional crop in diagram world coordinates; absent fits all content. */
  view?: { x: number; y: number; w: number; h: number };
  /** Display height in document layout px. Width follows the text column. */
  height?: number;
}

export interface Block {
  id: string;
  kind: BlockKind;
  spans: Span[];
  /** codeblock language / todo checked / number index — kind payload. */
  lang?: string;
  checked?: boolean;
  num?: number;
  /** Embedded whiteboard payload for diagram blocks. */
  diagram?: DiagramEmbed;
  /** Structured cell payload for table blocks. */
  table?: TableData;
}

export interface Doc {
  blocks: Block[];
}

/** A position in the document: block index + utf16 offset into that block's
 *  concatenated span text. */
export interface DocPos {
  block: number;
  offset: number;
}

export function blockText(b: Block): string {
  let s = "";
  for (const sp of b.spans) s += sp.text;
  return s;
}

export function spansText(spans: Span[]): string {
  let s = "";
  for (const sp of spans) s += sp.text;
  return s;
}

export function tableCellText(cell: TableCell): string {
  return spansText(cell.spans);
}

/** Human-readable table text for indexing/plain-text extraction. This is not
 *  a caret-addressable representation — table cells have their own offsets. */
export function tablePlainText(table: TableData | undefined): string {
  if (!table) return "";
  return table.rows.map(row => row.map(tableCellText).join("\t")).join("\n");
}

const wordChar = (c: string) => /\w/.test(c);

/** Scan backward to a word start: skip whitespace, then same-class chars. */
export function wordStartOffset(text: string, offset: number): number {
  let i = Math.max(0, Math.min(text.length, offset));
  while (i > 0 && /\s/.test(text[i - 1]!)) i--;
  if (i > 0) {
    const c = wordChar(text[i - 1]!);
    while (i > 0 && !/\s/.test(text[i - 1]!) && wordChar(text[i - 1]!) === c) i--;
  }
  return i;
}

/** Scan forward to a word end: skip whitespace, then same-class chars.
 *  Trailing whitespace after the word is deliberately left outside the
 *  range — it belongs to the next scan, not this word. */
export function wordEndOffset(text: string, offset: number): number {
  let i = Math.max(0, Math.min(text.length, offset));
  while (i < text.length && /\s/.test(text[i]!)) i++;
  if (i < text.length) {
    const c = wordChar(text[i]!);
    while (i < text.length && !/\s/.test(text[i]!) && wordChar(text[i]!) === c) i++;
  }
  return i;
}

export function wordBackInDoc(blocks: Block[], pos: DocPos): DocPos {
  let { block, offset } = pos;
  while (block >= 0) {
    const i = wordStartOffset(blockText(blocks[block]!), offset);
    if (i !== offset || block === 0) return { block, offset: i };
    block--;
    offset = blockText(blocks[block]!).length;
  }
  return { block: 0, offset: 0 };
}

export function wordForwardInDoc(blocks: Block[], pos: DocPos): DocPos {
  let { block, offset } = pos;
  while (block < blocks.length) {
    const i = wordEndOffset(blockText(blocks[block]!), offset);
    if (i !== offset || block === blocks.length - 1) return { block, offset: i };
    block++;
    offset = 0;
  }
  const last = blocks.length - 1;
  return { block: last, offset: blockText(blocks[last]!).length };
}

export function docCompare(a: DocPos, b: DocPos): number {
  if (a.block !== b.block) return a.block - b.block;
  return a.offset - b.offset;
}

let nextId = 1;
export function newBlockId(): string {
  return `b${(nextId++).toString(36)}${Date.now().toString(36).slice(-4)}`;
}

/** Remove `count` utf16 units of text starting at `off` from a block's spans. */
export function spliceSpans(b: { spans: Span[] }, off: number, count: number): void {
  const end = off + count;
  let pos = 0;
  const out: Span[] = [];
  for (const sp of b.spans) {
    const s0 = pos;
    const s1 = pos + sp.text.length;
    if (s1 <= off || s0 >= end) {
      out.push(sp);
    } else {
      const keepStart = Math.max(0, off - s0);
      const delEnd = Math.min(sp.text.length, end - s0);
      const text = sp.text.slice(0, keepStart) + sp.text.slice(delEnd);
      if (text) out.push({ text, style: sp.style });
    }
    pos = s1;
  }
  b.spans = out;
}

/** Split spans at `off`: the block keeps the head, the tail is returned. */
export function takeSpansFrom(b: { spans: Span[] }, off: number): Span[] {
  const tail: Span[] = [];
  let pos = 0;
  const keep: Span[] = [];
  for (const sp of b.spans) {
    const s1 = pos + sp.text.length;
    if (off >= s1) { keep.push(sp); }
    else if (off <= pos) { tail.push(sp); }
    else {
      keep.push({ text: sp.text.slice(0, off - pos), style: sp.style });
      tail.push({ text: sp.text.slice(off - pos), style: sp.style });
    }
    pos = s1;
  }
  b.spans = keep;
  return tail;
}

/** Default style for a block kind (base — theme colors applied by caller). */
export function blockBaseStyle(kind: BlockKind): Pick<TextStyle, "sizePx" | "weight" | "family"> {
  switch (kind) {
    case "h1": return { sizePx: 30, weight: 700, family: "inter" };
    case "h2": return { sizePx: 24, weight: 700, family: "inter" };
    case "h3": return { sizePx: 19, weight: 600, family: "inter" };
    case "quote": return { sizePx: 16, weight: 400, family: "inter" };
    case "codeblock": return { sizePx: 13, weight: 400, family: "jetbrains" };
    case "callout": return { sizePx: 15, weight: 400, family: "inter" };
    default: return { sizePx: 16, weight: 400, family: "inter" };
  }
}
