// ============================================================================
// layout.ts — block → wrapped lines, positions ↔ geometry.
//
// Greedy word wrap. Runs are shaped once via the run cache; each laid-out
// line holds "segments" = (run, utf16 slice). Drawing rasterizes each
// segment substring; caret/selection math uses run clusterOffsets.
//
// Document space: y grows down, x=0 at the text origin. The surface adds
// its own origin/scroll when drawing.
// ============================================================================

import { RunCache, type RunShape } from "../text/run-cache";
import type { Rgba } from "../text/gpu-text";
import { FALLBACK_FACES, faceKey } from "../text/fonts";
import { blockBaseStyle, blockText, type Block, type Doc, type DocPos, type SpanStyle, type TextStyle } from "./model";
import { highlightLine, type SyntaxPalette } from "./highlight";
import { docLinks } from "./links";

/** Which visual line owns a caret at a soft-wrap boundary: the previous
 *  line's end or the next line's start. Hard newlines consume a character,
 *  so this only matters where adjacent laid lines share the same offset. */
export type LineBias = "prev" | "next";

export interface LaidSegment {
  /** Pen x of this slice within the line (doc space). */
  x: number;
  /** The run this slice belongs to. */
  run: RunShape;
  /** Full text of the run. */
  runText: string;
  /** utf16 slice of runText drawn on this line. */
  start: number;
  end: number;
  /** utf16 offset of slice start within the BLOCK's concatenated text. */
  blockOffset: number;
  style: TextStyle;
  faceKey: string;
  sizePx: number;
}

export interface LaidLine {
  /** Top of line box (doc space). */
  y: number;
  /** Line box height. */
  height: number;
  /** Baseline y (doc space). */
  baseline: number;
  /** Text-origin x (block indent) — caret position on empty lines. */
  indent: number;
  segments: LaidSegment[];
  /** Block index + utf16 range of this line within the block. */
  block: number;
  blockStart: number;
  blockEnd: number;
  /** First laid line of its block — drives markers/checkboxes (a leading
   *  space token is dropped, so blockStart alone can't identify it). */
  blockFirst: boolean;
}

export interface LaidBlock {
  block: number;
  y: number;
  height: number;
}

export interface TableCellLayout {
  row: number;
  col: number;
  /** Cell frame relative to the table's top-left corner (doc space). */
  x: number;
  y: number;
  w: number;
  h: number;
  /** Text layouts are relative to the cell's inner content box. Their caret
   *  offsets address only this cell's concatenated spans. */
  layout: DocLayout;
}

export interface TableLayout {
  block: number;
  y: number;
  width: number;
  height: number;
  colWidths: number[];
  rowHeights: number[];
  cells: TableCellLayout[];
}

export interface DocLayout {
  lines: LaidLine[];
  blocks: LaidBlock[];
  tables: TableLayout[];
  height: number;
  width: number;
}

export interface SelRect {
  x: number;
  y: number;
  w: number;
  h: number;
  /** Marks only the break AFTER a line (selected \n, wrap, or block edge) —
   *  no glyphs are covered. Excluded from the format toolbar's anchor check. */
  eol: boolean;
}

// Applied to the font's real ascent+descent (~1.21em for Inter) — lands body
// text at ≈1.5em leading.
const LINE_SPACING = 1.25;   // × (ascent + descent)
const CODE_SPACING = 1.15;
const BLOCK_GAP = 4;         // px between blocks — writer-tight, not double-spaced
const H_GAP = 8;             // extra gap around headings
export const CODE_BLOCK_PAD_X = 12;
export const CODE_BLOCK_PAD_Y = 10;
export const INDENT = 26;           // list/quote indent
export const TABLE_CELL_PAD_X = 10;
export const TABLE_CELL_PAD_Y = 7;
const TABLE_MIN_COL_W = 42;
const TABLE_EMPTY_COL_W = 64;
const TABLE_MAX_INTRINSIC_COL_W = 320;
const EOL_SELECTION_W = 6;

interface Token {
  spanIdx: number;
  start: number;   // utf16 in run text
  end: number;
  blockOff: number;
  width: number;
  space: boolean;  // whitespace token
  brk?: boolean;   // forced line break (\n)
}

interface BlockRun {
  shape: RunShape | null;
  text: string;
  style: TextStyle;
  faceKey: string;
  sizePx: number;
  blockOff: number;
}

export class DocLayouter {
  constructor(private cache: RunCache) {}

  /** Wrap the whole document at `width` px (doc space). */
  layout(doc: Doc, width: number, theme: EditorTheme): DocLayout {
    const lines: LaidLine[] = [];
    const blocks: LaidBlock[] = [];
    const tables: TableLayout[] = [];
    let y = 0;

    for (let bi = 0; bi < doc.blocks.length; bi++) {
      const block = doc.blocks[bi]!;
      const blockY = y;
      const isCodeblock = block.kind === "codeblock";
      const insetX = isCodeblock ? CODE_BLOCK_PAD_X : 0;
      const indent = ((block.kind === "bullet" || block.kind === "number" ||
        block.kind === "todo" || block.kind === "quote") ? INDENT : 0) + insetX;
      const avail = Math.max(40, width - indent - insetX);

      if (block.kind === "table") {
        const table = this.layoutTable(block, width, theme, bi, y);
        tables.push(table);
        blocks.push({ block: bi, y, height: table.height });
        // One structural line reserves hit/navigation space for the table.
        // Cell text does not participate in the document's linear offsets —
        // the editor surface owns cell-level hit testing and carets.
        lines.push({
          y, height: table.height, baseline: y + table.height / 2, indent: 0,
          segments: [], block: bi, blockStart: 0, blockEnd: 0, blockFirst: true,
        });
        y += table.height + BLOCK_GAP;
        continue;
      }

      if (block.kind === "divider") {
        const h = 22;
        blocks.push({ block: bi, y, height: h });
        lines.push({ y, height: h, baseline: y + h / 2, indent: 0, segments: [], block: bi, blockStart: 0, blockEnd: 0, blockFirst: true });
        y += h + BLOCK_GAP;
        continue;
      }

      if (block.kind === "diagram") {
        const h = Math.max(80, Math.min(720, block.diagram?.height ?? 280));
        blocks.push({ block: bi, y, height: h });
        lines.push({ y, height: h, baseline: y + h / 2, indent: 0, segments: [], block: bi, blockStart: 0, blockEnd: 0, blockFirst: true });
        y += h + BLOCK_GAP;
        continue;
      }

      if (isCodeblock) y += CODE_BLOCK_PAD_Y;

      const runs = this.blockRuns(block, theme);
      const lineH = lineHeightFor(block, runs);

      // Tokenize into words/space runs.
      const tokens: Token[] = [];
      for (let si = 0; si < runs.length; si++) {
        const r = runs[si]!;
        if (!r.shape) continue;
        const t = r.text;
        for (let i = 0; i < t.length;) {
          let j = i;
          if (t[i] === "\n") {
            j++;
            tokens.push({ spanIdx: si, start: i, end: j, blockOff: r.blockOff + i, width: 0, space: true, brk: true });
            i = j;
            continue;
          }
          const space = isSpace(t[i]!);
          for (; j < t.length && isSpace(t[j]!) === space && t[j] !== "\n"; j++) {}
          tokens.push({
            spanIdx: si, start: i, end: j, blockOff: r.blockOff + i,
            // RTL runs have descending cluster offsets — width is the delta.
            width: Math.abs(r.shape.clusterOffsets[j]! - r.shape.clusterOffsets[i]!), space,
          });
          i = j;
        }
      }

      // Greedy line packing.
      let segs: LaidSegment[] = [];
      let segBlockStart = -1;
      let pendingSpace: Token | null = null;
      let blockFirst = true;
      let x = indent;
      const flush = (blockEnd: number) => {
        let asc = 0;
        let desc = 0;
        segs.forEach(s => { asc = Math.max(asc, s.run.ascent); desc = Math.max(desc, s.run.descent); });
        if (asc === 0) { asc = lineH * 0.75; desc = lineH * 0.25; }
        const baseline = y + lineH / 2 + (asc - desc) / 2;
        lines.push({
          y, height: lineH, baseline, indent, segments: segs,
          block: bi, blockStart: segBlockStart < 0 ? blockEnd : segBlockStart, blockEnd,
          blockFirst,
        });
        blockFirst = false;
        y += lineH;
        segs = [];
        segBlockStart = -1;
        pendingSpace = null;
        x = indent;
      };
      const push = (tok: Token, start: number, end: number, width: number, blockOff: number) => {
        const r = runs[tok.spanIdx]!;
        segs.push({
          x, run: r.shape!, runText: r.text, start, end,
          blockOffset: blockOff, style: r.style, faceKey: r.faceKey, sizePx: r.sizePx,
        });
        if (segBlockStart < 0) segBlockStart = blockOff;
        x += width;
      };

      // Whitespace is inkless but still needs caret positions — lay it like
      // any other run, splitting at the wrap boundary so a trailing space run
      // can't push the caret off the right edge (and a space before a wrapped
      // word keeps its segment instead of being dropped).
      const pushSpace = (tok: Token) => {
        const r = runs[tok.spanIdx]!;
        const co = r.shape!.clusterOffsets;
        let s = tok.start;
        for (let i = tok.start; i < tok.end; i++) {
          // Does the pending whitespace slice s..i still fit on this line?
          // (s < i covers lines holding only whitespace so far — flushing an
          // empty line is meaningless, but a pending slice can always wrap.)
          if (x + Math.abs(co[i + 1]! - co[s]!) > indent + avail && (segs.length > 0 || s < i)) {
            if (s < i) {
              const w = Math.abs(co[i]! - co[s]!);
              push(tok, s, i, w, tok.blockOff + (s - tok.start));
            }
            flush(tok.blockOff + (i - tok.start));
            s = i;
          }
        }
        if (s < tok.end) {
          const w = Math.abs(co[tok.end]! - co[s]!);
          push(tok, s, tok.end, w, tok.blockOff + (s - tok.start));
        }
      };

      const textLen = blockText(block).length;
      for (let ti = 0; ti < tokens.length; ti++) {
        const tok = tokens[ti]!;
        if (tok.brk) {
          flush(tok.blockOff);
          continue;
        }
        if (tok.space) {
          pendingSpace = tok;
          continue;
        }
        if (pendingSpace) {
          const ps = pendingSpace;
          pendingSpace = null;
          pushSpace(ps);
        }
        if (x + tok.width > indent + avail && segs.length > 0) {
          if (tok.width <= avail) {
            flush(tok.blockOff);
          } else {
            // Word wider than a line — hard-split at cluster boundaries.
            for (let si = tok.start; si < tok.end;) {
              const r = runs[tok.spanIdx]!;
              let ej = si;
              for (; ej < tok.end;) {
                const wNext = Math.abs(r.shape!.clusterOffsets[ej + 1]! - r.shape!.clusterOffsets[si]!);
                if (x + wNext > indent + avail) break;
                ej++;
              }
              if (ej === si) ej = si + 1; // always make progress
              const w = Math.abs(r.shape!.clusterOffsets[ej]! - r.shape!.clusterOffsets[si]!);
              push(tok, si, ej, w, tok.blockOff + (si - tok.start));
              si = ej;
              if (si < tok.end) flush(tok.blockOff + (si - tok.start));
            }
            continue;
          }
        }
        push(tok, tok.start, tok.end, tok.width, tok.blockOff);
      }
      // Trailing whitespace has no glyph but still advances the caret — lay
      // it (wrapping like any run) so caret/hit math can place the caret
      // past the space.
      if (pendingSpace) {
        const ps = pendingSpace;
        pendingSpace = null;
        pushSpace(ps);
      }
      if (segs.length > 0) {
        flush(textLen);
      } else if (textLen === 0) {
        // Empty paragraph → one blank line.
        lines.push({
          y, height: lineH, baseline: y + lineH * 0.72, indent, segments: [],
          block: bi, blockStart: 0, blockEnd: 0, blockFirst: true,
        });
        y += lineH;
      }

      if (isCodeblock) y += CODE_BLOCK_PAD_Y;

      blocks.push({ block: bi, y: blockY, height: y - blockY });
      const isHead = block.kind === "h1" || block.kind === "h2" || block.kind === "h3";
      y += isHead ? BLOCK_GAP + H_GAP : BLOCK_GAP;
    }

    return { lines, blocks, tables, height: y, width };
  }

  /** Lay out a structured table at the full document column width. Cell text
   *  reuses the ordinary paragraph layouter recursively, so wrapping, inline
   *  styles, fallback fonts, bidirectional text, and link styling behave the
   *  same inside cells as they do in prose. */
  private layoutTable(block: Block, width: number, theme: EditorTheme, blockIndex: number, y0: number): TableLayout {
    const data = block.table;
    const rowCount = Math.max(1, data?.rows.length ?? 0);
    let cols = Math.max(1, data?.align.length ?? 0);
    data?.rows.forEach(row => { cols = Math.max(cols, row.length); });

    // Intrinsic widths are measured on a very wide column (no soft wrap),
    // then compressed proportionally into the document column. Tables always
    // use the full column width — narrow grids otherwise read as floating
    // fragments and their right border drifts with content edits.
    const desired: number[] = [];
    for (let c = 0; c < cols; c++) {
      let intrinsic = 0;
      for (let r = 0; r < rowCount; r++) {
        const cell = data?.rows[r]?.[c];
        if (!cell) continue;
        const wide = this.layout({
          blocks: [{ id: "measure", kind: "paragraph", spans: cell.spans }],
        }, 10000, theme);
        wide.lines.forEach(line => { intrinsic = Math.max(intrinsic, laidLineWidth(line)); });
      }
      desired.push(Math.max(
        TABLE_EMPTY_COL_W,
        Math.min(TABLE_MAX_INTRINSIC_COL_W, intrinsic + TABLE_CELL_PAD_X * 2),
      ));
    }
    const total = desired.reduce((n, v) => n + v, 0);
    const scale = width / Math.max(1, total);
    const colWidths = desired.map(w => Math.max(TABLE_MIN_COL_W, w * scale));
    // Exact-fit correction lands on the widest column so rounding and the
    // minimum-width clamp don't leave a ragged right edge.
    const fitted = colWidths.reduce((n, v) => n + v, 0);
    let widest = 0;
    for (let i = 1; i < colWidths.length; i++) if (colWidths[i]! > colWidths[widest]!) widest = i;
    colWidths[widest] = Math.max(24, colWidths[widest]! + width - fitted);

    const cells: TableCellLayout[] = [];
    const rowHeights: number[] = [];
    let y = 0;
    for (let r = 0; r < rowCount; r++) {
      const laid: { col: number; layout: DocLayout; contentH: number }[] = [];
      let contentMax = 0;
      for (let c = 0; c < cols; c++) {
        const cell = data?.rows[r]?.[c];
        const innerW = Math.max(20, colWidths[c]! - TABLE_CELL_PAD_X * 2);
        const cellLayout = this.layout({
          blocks: [{ id: "cell", kind: "paragraph", spans: cell?.spans ?? [] }],
        }, innerW, theme);
        alignCellLines(cellLayout, data?.align[c] ?? "left", innerW);
        let contentH = 0;
        cellLayout.lines.forEach(line => { contentH = Math.max(contentH, line.y + line.height); });
        contentH = Math.max(contentH, 20);
        laid.push({ col: c, layout: cellLayout, contentH });
        contentMax = Math.max(contentMax, contentH);
      }
      const rowH = contentMax + TABLE_CELL_PAD_Y * 2;
      rowHeights.push(rowH);
      let x = 0;
      laid.forEach(entry => {
        const w = colWidths[entry.col]!;
        cells.push({
          row: r, col: entry.col, x, y, w, h: rowH, layout: entry.layout,
        });
        x += w;
      });
      y += rowH;
    }

    return { block: blockIndex, y: y0, width, height: Math.max(28, y), colWidths, rowHeights, cells };
  }

  private blockRuns(block: Block, theme: EditorTheme): BlockRun[] {
    const runs: BlockRun[] = [];
    let off = 0;
    // Emit one run per contiguous coverage slice — codepoints missing from
    // the primary face (emoji, CJK, rare symbols) get re-shaped against the
    // fallback chain instead of drawing tofu. Without any fallback face, text
    // stays in the primary face (same .notdef behavior as before).
    const chain = FALLBACK_FACES.map(f => f.key).filter(k => this.cache.hasFace(k));
    const emit = (text: string, style: TextStyle, fk: string) => {
      this.cache.fallbackPieces(fk, style.sizePx, text, chain).forEach(p => {
        runs.push({
          shape: p.text ? this.cache.getRun(p.face, style.sizePx, p.text) : null,
          text: p.text, style, faceKey: p.face, sizePx: style.sizePx, blockOff: off + p.start,
        });
      });
      off += text.length;
    };
    // Links re-style their range — `[[Title]]` wiki-links and autodetected
    // URLs alike. Derived from raw text like syntax highlight, so no model
    // state is involved (see editor/links.ts).
    const links = block.kind === "codeblock" ? [] : docLinks(blockText(block));
    let spanStart = 0;
    block.spans.forEach(span => {
      const style = resolveStyle(block, span.style, theme);
      if (block.kind === "codeblock" && span.text) {
        // Syntax-highlight: split the span into colored sub-spans. Line
        // boundaries (\n) stay as their own spans so the tokenizer sees them.
        const lines = span.text.split("\n");
        for (let li = 0; li < lines.length; li++) {
          const lineText = lines[li]!;
          const subs = highlightLine(lineText, block.lang, style, theme.syntax);
          subs.forEach(sub => {
            const fk = faceKey(sub.style.family, sub.style.weight, sub.style.italic ? "italic" : "normal");
            emit(sub.text, sub.style, fk);
          });
          if (li < lines.length - 1) {
            const fk = faceKey(style.family, style.weight, style.italic ? "italic" : "normal");
            const shape = this.cache.getRun(fk, style.sizePx, "\n");
            runs.push({ shape, text: "\n", style, faceKey: fk, sizePx: style.sizePx, blockOff: off });
            off += 1;
          }
        }
      } else {
        const fk = faceKey(style.family, style.weight, style.italic ? "italic" : "normal");
        if (links.length === 0 || span.style.code) {
          emit(span.text, style, fk);
        } else {
          // Split the span at link boundaries — linked slices draw accent +
          // underline; the pieces still flow through `emit` for font fallback.
          const linkStyle: TextStyle = { ...style, color: theme.link, underline: true };
          let cur = 0;
          links.forEach(l => {
            const a = Math.max(l.start - spanStart, cur);
            const z = Math.min(l.end - spanStart, span.text.length);
            if (z <= a) return;
            if (a > cur) emit(span.text.slice(cur, a), style, fk);
            emit(span.text.slice(a, z), linkStyle, fk);
            cur = z;
          });
          if (cur < span.text.length) emit(span.text.slice(cur), style, fk);
        }
      }
      spanStart += span.text.length;
    });
    return runs;
  }

  // ── Position ↔ geometry ──────────────────────────────────────────────────

  /** Caret rect for a document position (doc space). */
  caretRect(layout: DocLayout, pos: DocPos, bias: LineBias = "prev"): { x: number; y: number; h: number } {
    const line = this.lineForPos(layout, pos, bias);
    if (!line) return { x: 0, y: 0, h: 20 };
    return { x: this.xForPos(line, pos), y: line.y + line.height * 0.12, h: line.height * 0.76 };
  }

  /** Selection highlight rects for [a,b] (doc space): per-line quads. */
  selectionRects(layout: DocLayout, a: DocPos, b: DocPos): SelRect[] {
    const out: SelRect[] = [];
    if (docOrder(a, b) === 0) return out;
    layout.lines.forEach((line, li) => {
      if (line.block < a.block || line.block > b.block) return;
      // Clamp the selection ends to THIS line's range — unclamped offsets on
      // wrapped blocks fell outside the line and produced phantom rects.
      const lo = Math.max(line.block === a.block ? a.offset : line.blockStart, line.blockStart);
      const hi = Math.min(line.block === b.block ? b.offset : line.blockEnd, line.blockEnd);
      // The break after a line (\n, soft wrap, or block edge) owns no segment
      // — its offset IS the line end. When the selection covers it, paint a
      // short stub past the glyphs (toward the LEFT for RTL runs) so it reads
      // without turning empty lines into full-column bars.
      const lineEnd = { block: line.block, offset: line.blockEnd };
      const through = docOrder(lineEnd, b) < 0;
      const last = line.segments[line.segments.length - 1];
      const rtl = !!last &&
        (last.run.clusterOffsets[last.end] ?? 0) < (last.run.clusterOffsets[last.start] ?? 0);
      // Full line height — adjacent selected lines butt together so the
      // highlight reads as one continuous band, not per-line pills. When
      // the break is selected too, stretch across the inter-line gap
      // (wrap pitch, block gap) to the next line's top.
      const next = through ? layout.lines[li + 1] : undefined;
      const y = line.y;
      const h = next ? next.y - y : line.height;
      if (hi <= lo) {
        // Only the break is on this line (bare \n, block boundary, empty
        // line) — still paint a stub or the selected break is invisible.
        if (through && docOrder(a, lineEnd) <= 0) {
          const x = this.xForPos(line, lineEnd);
          if (rtl) {
            const sx = Math.max(0, x - EOL_SELECTION_W);
            out.push({ x: sx, y, w: x - sx, h, eol: true });
          } else {
            const ex = Math.min(layout.width, x + EOL_SELECTION_W);
            out.push({ x, y, w: Math.max(0, ex - x), h, eol: true });
          }
        }
        return;
      }
      const x0 = this.xForPos(line, { block: line.block, offset: lo });
      const x1 = this.xForPos(line, { block: line.block, offset: hi });
      const lx = Math.min(x0, x1);
      const rx = Math.max(x0, x1);
      if (!through) {
        out.push({ x: lx, y, w: rx - lx, h, eol: false });
      } else if (rtl) {
        const sx = Math.max(0, lx - EOL_SELECTION_W);
        out.push({ x: sx, y, w: rx - sx, h, eol: false });
      } else {
        const ex = Math.min(layout.width, rx + EOL_SELECTION_W);
        out.push({ x: lx, y, w: Math.max(0, ex - lx), h, eol: false });
      }
    });
    return out;
  }

  private lineForPos(layout: DocLayout, pos: DocPos, bias: LineBias = "prev"): LaidLine | null {
    // Binary search: lines are ordered by (block, blockStart). Find the first
    // line that is not entirely before pos — it either contains pos or sits
    // just past the block's last line (in which case we take the previous).
    const lines = layout.lines;
    let lo = 0;
    let hi = lines.length;
    for (; lo < hi;) {
      const mid = (lo + hi) >> 1;
      const l = lines[mid]!;
      const before = l.block < pos.block || (l.block === pos.block && l.blockEnd < pos.offset);
      if (before) lo = mid + 1; else hi = mid;
    }
    let li = -1;
    if (lo < lines.length && lines[lo]!.block === pos.block && pos.offset >= lines[lo]!.blockStart) {
      li = lo;
    } else if (lo > 0 && lines[lo - 1]!.block === pos.block) {
      // pos fell between the block's lines or past them — use its last line.
      li = lo - 1;
    }
    if (li < 0) return null;
    // A soft wrap owns no character, so the offsets at the end of one visual
    // line and the start of the next are the same document position. The
    // caret's line bias decides which side of the seam it draws on.
    if (bias === "next" && lines[li]!.blockEnd === pos.offset) {
      const n = lines[li + 1];
      if (n && n.block === pos.block && n.blockStart === pos.offset) return n;
    }
    return lines[li]!;
  }

  private xForPos(line: LaidLine, pos: DocPos): number {
    for (let si = 0; si < line.segments.length; si++) {
      const s = line.segments[si]!;
      if (pos.offset < s.blockOffset || pos.offset > s.blockOffset + (s.end - s.start)) continue;
      const inner = Math.max(s.start, Math.min(s.end, pos.offset - s.blockOffset + s.start));
      const lo = Math.min(s.run.clusterOffsets[s.start] ?? 0, s.run.clusterOffsets[s.end] ?? 0);
      const at = s.run.clusterOffsets[inner] ?? lo;
      return s.x + (at - lo);
    }
    // Offsets before the first segment map to the line start — falling
    // through to the last segment would park the caret at the line end.
    const first = line.segments[0];
    if (first && pos.offset <= first.blockOffset) return first.x;
    const last = line.segments[line.segments.length - 1];
    if (last) {
      // A position just past the last segment (a \n's own offset) is the
      // line's logical end — the right edge for LTR runs, left for RTL.
      const lo = Math.min(last.run.clusterOffsets[last.end] ?? 0, last.run.clusterOffsets[last.start] ?? 0);
      return last.x + ((last.run.clusterOffsets[last.end] ?? lo) - lo);
    }
    return line.indent;
  }

  /** Hit test: doc position nearest to a point (doc space), plus the visual
   *  line side when that position is a soft-wrap boundary. */
  posAtWithBias(layout: DocLayout, px: number, py: number): { pos: DocPos; bias: LineBias } {
    const lines = layout.lines;
    if (lines.length === 0) return { pos: { block: 0, offset: 0 }, bias: "prev" };
    // Binary search for the first line whose bottom edge is below py.
    let lo = 0;
    let hi = lines.length - 1;
    for (; lo < hi;) {
      const mid = (lo + hi) >> 1;
      if (py < lines[mid]!.y + lines[mid]!.height) hi = mid; else lo = mid + 1;
    }
    let line = lines[lo]!;
    if (py < line.y && lo > 0) {
      const prev = lines[lo - 1]!;
      const prevBlock = layout.blocks[prev.block];
      if (prevBlock && py < prevBlock.y + prevBlock.height) line = prev;
    }
    const segs = line.segments;
    const edgeBias = (offset: number): LineBias => offset === line.blockStart ? "next" : "prev";
    if (segs.length === 0) return { pos: { block: line.block, offset: line.blockStart }, bias: edgeBias(line.blockStart) };
    for (let si = 0; si < segs.length; si++) {
      const s = segs[si]!;
      const sLo = Math.min(s.run.clusterOffsets[s.start] ?? 0, s.run.clusterOffsets[s.end] ?? 0);
      const sHi = Math.max(s.run.clusterOffsets[s.start] ?? 0, s.run.clusterOffsets[s.end] ?? 0);
      const segEnd = s.x + (sHi - sLo);
      if (px <= segEnd || s === segs[segs.length - 1]) {
        let best = s.start;
        let bestDist = Infinity;
        for (let i = s.start; i <= s.end; i++) {
          const x = s.x + ((s.run.clusterOffsets[i] ?? 0) - sLo);
          const d = Math.abs(px - x);
          if (d < bestDist) { bestDist = d; best = i; }
        }
        const offset = s.blockOffset + (best - s.start);
        return { pos: { block: line.block, offset }, bias: edgeBias(offset) };
      }
    }
    const last = segs[segs.length - 1]!;
    const offset = last.blockOffset + (last.end - last.start);
    return { pos: { block: line.block, offset }, bias: edgeBias(offset) };
  }

  /** Hit test: doc position nearest to a point (doc space). */
  posAt(layout: DocLayout, px: number, py: number): DocPos {
    return this.posAtWithBias(layout, px, py).pos;
  }

  /** X position at line boundaries for vertical caret motion: the offset on
   *  `line` whose caret-x is closest to `goalX`. */
  offsetNearX(line: LaidLine, goalX: number): number {
    const segs = line.segments;
    if (segs.length === 0) return line.blockStart;
    let best = segs[0]!.blockOffset;
    let bestDist = Infinity;
    segs.forEach(s => {
      const sLo = Math.min(s.run.clusterOffsets[s.start] ?? 0, s.run.clusterOffsets[s.end] ?? 0);
      for (let i = s.start; i <= s.end; i++) {
        const x = s.x + ((s.run.clusterOffsets[i] ?? 0) - sLo);
        const d = Math.abs(goalX - x);
        if (d < bestDist) { bestDist = d; best = s.blockOffset + (i - s.start); }
      }
    });
    return best;
  }

  /** Line index containing pos (or -1). */
  lineIndexOf(layout: DocLayout, pos: DocPos, bias: LineBias = "prev"): number {
    for (let i = 0; i < layout.lines.length; i++) {
      const l = layout.lines[i]!;
      if (l.block === pos.block && pos.offset >= l.blockStart && pos.offset <= l.blockEnd) {
        if (bias === "next" && pos.offset === l.blockEnd) {
          const n = layout.lines[i + 1];
          if (n && n.block === pos.block && n.blockStart === pos.offset) return i + 1;
        }
        return i;
      }
    }
    for (let i = layout.lines.length - 1; i >= 0; i--) {
      if (layout.lines[i]!.block === pos.block) return i;
    }
    return -1;
  }
}

function segmentWidth(seg: LaidSegment): number {
  return Math.abs((seg.run.clusterOffsets[seg.end] ?? 0) - (seg.run.clusterOffsets[seg.start] ?? 0));
}

function laidLineWidth(line: LaidLine): number {
  let max = 0;
  line.segments.forEach(seg => { max = Math.max(max, seg.x + segmentWidth(seg)); });
  return max;
}

function alignCellLines(layout: DocLayout, align: "left" | "center" | "right", width: number): void {
  if (align === "left") return;
  layout.lines.forEach(line => {
    const used = laidLineWidth(line);
    const dx = align === "right" ? width - used : (width - used) / 2;
    if (Math.abs(dx) < 0.01) return;
    line.indent += dx;
    line.segments.forEach(seg => { seg.x += dx; });
  });
}

function isSpace(ch: string): boolean {
  return ch === " " || ch === "\t" || ch === "\n";
}

function docOrder(a: DocPos, b: DocPos): number {
  if (a.block !== b.block) return a.block - b.block;
  return a.offset - b.offset;
}

function lineHeightFor(block: Block, runs: { shape: RunShape | null; sizePx: number }[]): number {
  let max = 0;
  runs.forEach(r => {
    max = Math.max(max, r.shape ? r.shape.ascent + r.shape.descent : r.sizePx);
  });
  const base = blockBaseStyle(block.kind);
  return Math.max(max, base.sizePx) * (block.kind === "codeblock" ? CODE_SPACING : LINE_SPACING);
}

function resolveStyle(block: Block, s: SpanStyle, theme: EditorTheme): TextStyle {
  const base = blockBaseStyle(block.kind);
  const isCode = block.kind === "codeblock";
  return {
    family: s.code || isCode ? "jetbrains" : (s.family ?? base.family),
    weight: s.weight ?? base.weight,
    italic: s.italic ?? false,
    sizePx: s.sizePx ?? base.sizePx,
    color: s.code || isCode ? (s.color ?? theme.codeText) : (s.color ?? theme.text),
    highlight: s.highlight,
    code: s.code,
    underline: s.underline,
    strikethrough: s.strikethrough,
  };
}

export interface EditorTheme {
  /** Page background behind the text column. */
  bg: Rgba;
  text: Rgba;
  textMuted: Rgba;
  caret: Rgba;
  selection: Rgba;
  codeBg: Rgba;
  codeText: Rgba;
  /** Callout block background — soft tinted surface. */
  calloutBg: Rgba;
  quoteBar: Rgba;
  divider: Rgba;
  bulletColor: Rgba;
  /** Floating format-toolbar surface + label colors. */
  toolbarBg: Rgba;
  toolbarText: Rgba;
  /** Wiki-link `[[Page Title]]` color (accent). */
  link: Rgba;
  syntax: SyntaxPalette;
}
