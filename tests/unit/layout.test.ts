// ============================================================================
// layout.test.ts — selectionRects geometry: newline/block-boundary stubs,
// fill-to-edge continuation, RTL direction, and the reached-guard.
// Lines are hand-built — selectionRects/xForPos only read clusterOffsets, no
// shaping needed.
// ============================================================================

import { describe, expect, mock, test } from "bun:test";
import type { DocLayout, LaidLine, LaidSegment } from "../../src/editor/layout";
import type { RunCache, RunShape } from "../../src/text/run-cache";
import type { TextStyle } from "../../src/editor/model";

// layout.ts imports fonts.ts, whose import.meta.glob packaging side effect
// only exists under the bundler — mock before the dynamic import below.
// The geometry methods never touch it.
mock.module("../../src/text/fonts", () => ({
  FALLBACK_FACES: [],
  EMOJI_FACE: "emoji:400:normal",
  loadFaces: async () => [],
  bundledFacePath: (key: string) => key.startsWith("inter:") ? new URL("../../assets/fonts/Inter-Regular.ttf", import.meta.url).pathname : null,
  faceKey: (family: string, weight: number, style = "normal") => `${family}:${weight}:${style}`,
}));
const { DocLayouter, CODE_BLOCK_PAD_X, CODE_BLOCK_PAD_Y } = await import("../../src/editor/layout");
const { highlightLine, darkSyntax } = await import("../../src/editor/highlight");

const ADV = 8;
const WIDTH = 200;
const EOL = 6;

const shape = (len: number, rtl = false): RunShape => {
  const clusterOffsets = new Float32Array(len + 1);
  for (let i = 0; i <= len; i++) clusterOffsets[i] = rtl ? (len - i) * ADV : i * ADV;
  return { advance: len * ADV, clusterOffsets, ascent: 12, descent: 4, baselineInBitmap: 12 };
};

const seg = (x: number, text: string, blockOffset: number, rtl = false): LaidSegment => ({
  x, run: shape(text.length, rtl), runText: text, start: 0, end: text.length,
  blockOffset, style: {} as TextStyle, faceKey: "f", sizePx: 16,
});

const line = (y: number, block: number, blockStart: number, blockEnd: number,
  segments: LaidSegment[], indent = 0): LaidLine => ({
    y, height: 20, baseline: y + 15, indent, segments,
    block, blockStart, blockEnd, blockFirst: blockStart === 0,
  });

const lay = (lines: LaidLine[]): DocLayout => ({ lines, blocks: [], tables: [], height: 200, width: WIDTH });
const layouter = new DocLayouter(null as unknown as RunCache);

// Block "abc\ndef": \n sits at offset 3 — line1 [0,3], line2 [4,7].
const nlLayout = () => lay([
  line(0, 0, 0, 3, [seg(0, "abc", 0)]),
  line(20, 0, 4, 7, [seg(0, "def", 4)]),
]);

// Two paragraph blocks: block0 "abc" [0,3], block1 "de" [0,2].
const blkLayout = () => lay([
  line(0, 0, 0, 3, [seg(0, "abc", 0)]),
  line(30, 1, 0, 2, [seg(0, "de", 0)]),
]);

describe("selectionRects — line breaks", () => {
  test("a selection covering only the \n paints a stub at line end", () => {
    const r = layouter.selectionRects(nlLayout(), { block: 0, offset: 3 }, { block: 0, offset: 4 });
    expect(r).toEqual([{ x: 3 * ADV, y: 0, w: EOL, h: 20, eol: true }]);
  });

  test("selection ending at EOL does NOT cover the \n", () => {
    const r = layouter.selectionRects(nlLayout(), { block: 0, offset: 0 }, { block: 0, offset: 3 });
    expect(r).toEqual([{ x: 0, y: 0, w: 3 * ADV, h: 20, eol: false }]);
  });

  test("mid-line into the next line extends past the glyphs", () => {
    const r = layouter.selectionRects(nlLayout(), { block: 0, offset: 1 }, { block: 0, offset: 5 });
    expect(r[0]).toEqual({ x: ADV, y: 0, w: 2 * ADV + EOL, h: 20, eol: false });
    expect(r[1]).toEqual({ x: 0, y: 20, w: ADV, h: 20, eol: false });
  });

  test("a selection spanning only a block boundary stubs the earlier line", () => {
    const r = layouter.selectionRects(blkLayout(), { block: 0, offset: 3 }, { block: 1, offset: 0 });
    // Through-selection stretches the stub across the 10px block gap to the
    // next line's top (y=30) so contiguous selection paints unbroken.
    expect(r).toEqual([{ x: 3 * ADV, y: 0, w: EOL, h: 30, eol: true }]);
  });

  test("selection ending at a later block's start paints nothing there", () => {
    const r = layouter.selectionRects(blkLayout(), { block: 0, offset: 0 }, { block: 1, offset: 0 });
    expect(r.length).toBe(1);
    expect(r[0]!.eol).toBe(false);
    expect(r[0]!.w).toBe(3 * ADV + EOL);
  });

  test("empty middle line inside a spanned selection gets a stub", () => {
    // "a\n\nb" → lines [0,1], empty [2,2], [3,4].
    const l = lay([
      line(0, 0, 0, 1, [seg(0, "a", 0)]),
      line(20, 0, 2, 2, []),
      line(40, 0, 3, 4, [seg(0, "b", 3)]),
    ]);
    const r = layouter.selectionRects(l, { block: 0, offset: 0 }, { block: 0, offset: 4 });
    expect(r.length).toBe(3);
    expect(r[1]).toEqual({ x: 0, y: 20, w: EOL, h: 20, eol: true });
  });

  test("wrapped continuation extends past the first line's glyphs", () => {
    // "abcdef" soft-wrapped after "abc" — no \n, blockEnd == next blockStart.
    const l = lay([
      line(0, 0, 0, 3, [seg(0, "abc", 0)]),
      line(20, 0, 3, 6, [seg(0, "def", 3)]),
    ]);
    const r = layouter.selectionRects(l, { block: 0, offset: 1 }, { block: 0, offset: 4 });
    expect(r[0]).toEqual({ x: ADV, y: 0, w: 2 * ADV + EOL, h: 20, eol: false });
    expect(r[1]).toEqual({ x: 0, y: 20, w: ADV, h: 20, eol: false });
  });

  test("a later same-block selection leaves the earlier line unpainted", () => {
    const r = layouter.selectionRects(nlLayout(), { block: 0, offset: 4 }, { block: 0, offset: 6 });
    expect(r).toEqual([{ x: 0, y: 20, w: 2 * ADV, h: 20, eol: false }]);
  });

  test("RTL line fills toward the left edge", () => {
    // RTL "אב" at [0,2] + \n at 2, "c" at [3,4].
    const l = lay([
      line(0, 0, 0, 2, [seg(0, "אב", 0, true)]),
      line(20, 0, 3, 4, [seg(0, "c", 3)]),
    ]);
    const r = layouter.selectionRects(l, { block: 0, offset: 1 }, { block: 0, offset: 3 });
    // Glyph coverage runs [0, ADV] (logical offset 1 = one glyph in from the
    // right edge); the break fill continues left to x=0.
    expect(r[0]).toEqual({ x: 0, y: 0, w: ADV, h: 20, eol: false });
  });

  test("RTL \n-terminated line maps its end to the left edge", () => {
    const l = lay([
      line(0, 0, 0, 2, [seg(10, "אב", 0, true)]),
      line(20, 0, 3, 4, [seg(0, "c", 3)]),
    ]);
    const r = layouter.selectionRects(l, { block: 0, offset: 2 }, { block: 0, offset: 3 });
    // Bare \n selection on an RTL line: stub sits left of the run's edge.
    expect(r).toEqual([{ x: 10 - EOL, y: 0, w: EOL, h: 20, eol: true }]);
  });
});

describe("soft-wrap caret affinity", () => {
  // "abcdef" soft-wrapped after "abc": offset 3 is both line 0's end and
  // line 1's start because the wrap consumes no character.
  const wrapLayout = () => lay([
    line(0, 0, 0, 3, [seg(0, "abc", 0)]),
    line(20, 0, 3, 6, [seg(0, "def", 3)]),
    line(40, 0, 6, 9, [seg(0, "ghi", 6)]),
  ]);

  test("lineIndexOf uses the caret's visual side of the seam", () => {
    const l = wrapLayout();
    const pos = { block: 0, offset: 3 };
    expect(layouter.lineIndexOf(l, pos, "prev")).toBe(0);
    expect(layouter.lineIndexOf(l, pos, "next")).toBe(1);
    // A hard newline consumes its offset, so there is no shared seam.
    const hard = nlLayout();
    expect(layouter.lineIndexOf(hard, pos, "next")).toBe(0);
  });

  test("caretRect draws the seam position on the owned line", () => {
    const l = wrapLayout();
    const pos = { block: 0, offset: 3 };
    const prev = layouter.caretRect(l, pos, "prev");
    const next = layouter.caretRect(l, pos, "next");
    expect(prev.x).toBeCloseTo(3 * ADV);
    expect(next.x).toBeCloseTo(0);
    expect(next.y - prev.y).toBeCloseTo(20);
  });

  test("hit tests report the side of the line they hit", () => {
    const l = wrapLayout();
    expect(layouter.posAtWithBias(l, 999, 5)).toEqual({
      pos: { block: 0, offset: 3 }, bias: "prev",
    });
    expect(layouter.posAtWithBias(l, 0, 25)).toEqual({
      pos: { block: 0, offset: 3 }, bias: "next",
    });
  });

  test("vertical movement can advance past a seam it already owns", () => {
    const l = wrapLayout();
    // The caret logically sits at offset 3 but visually owns line 1's start.
    // Down must therefore index from line 1, not line 0, or it lands back on
    // offset 3 forever.
    const li = layouter.lineIndexOf(l, { block: 0, offset: 3 }, "next");
    expect(li).toBe(1);
    const target = l.lines[li + 1]!;
    expect(layouter.offsetNearX(target, 0)).toBe(6);
  });
});


describe("syntax highlighting comment tokens", () => {
  const base = { family: "jetbrains", weight: 400, italic: false, sizePx: 13 } as TextStyle;

  test("bash long flags are not swallowed as comments", () => {
    const spans = highlightLine("--region us-east-2 \\", "bash", base, darkSyntax);
    expect(spans.some(s => s.style.color === darkSyntax.comment)).toBe(false);
    expect(spans.find(s => s.text.includes("region"))?.style.color).toBe(darkSyntax.plain);
  });

  test("bash hash and TypeScript slashes still mark comments", () => {
    expect(highlightLine("# comment", "bash", base, darkSyntax)[0]?.style.color).toBe(darkSyntax.comment);
    expect(highlightLine("// comment", "ts", base, darkSyntax)[0]?.style.color).toBe(darkSyntax.comment);
  });
});

describe("codeblock layout padding", () => {
  const stubCache = {
    hasFace: () => false,
    fallbackPieces: (_face: string, _size: number, text: string) => [{ face: "f", text, start: 0 }],
    getRun: (_face: string, _size: number, text: string) => shape(text.length),
  } as unknown as RunCache;
  const layouter = new DocLayouter(stubCache);
  const theme = {
    bg: [1, 1, 1, 1], text: [0, 0, 0, 1], textMuted: [0.5, 0.5, 0.5, 1],
    caret: [0, 0, 0, 1], selection: [0, 0, 1, 0.2], codeBg: [0.9, 0.9, 0.9, 1],
    codeText: [0, 0, 0, 1], calloutBg: [0.9, 0.9, 0.9, 1], quoteBar: [0, 0, 0, 1],
    divider: [0.8, 0.8, 0.8, 1], bulletColor: [0.5, 0.5, 0.5, 1],
    toolbarBg: [1, 1, 1, 1], toolbarText: [0, 0, 0, 1], link: [0, 0, 1, 1],
    syntax: {} as never,
  };

  test("padding is part of the laid block geometry", () => {
    const out = layouter.layout({
      blocks: [{ id: "c", kind: "codeblock" as const, spans: [{ text: "alpha", style: {} }], lang: "ts" }],
    }, 160, theme);
    const line = out.lines[0]!;
    const block = out.blocks[0]!;
    expect(line.y).toBe(CODE_BLOCK_PAD_Y);
    expect(line.indent).toBe(CODE_BLOCK_PAD_X);
    expect(line.segments[0]!.x).toBe(CODE_BLOCK_PAD_X);
    expect(block.y).toBe(0);
    expect(block.height).toBeCloseTo(line.height + CODE_BLOCK_PAD_Y * 2);
  });

  test("bottom padding hit-tests back into the codeblock", () => {
    const out = layouter.layout({
      blocks: [
        { id: "c", kind: "codeblock" as const, spans: [{ text: "alpha", style: {} }], lang: "ts" },
        { id: "p", kind: "paragraph" as const, spans: [{ text: "after", style: {} }] },
      ],
    }, 160, theme);
    const block = out.blocks[0]!;
    const hit = layouter.posAtWithBias(out, CODE_BLOCK_PAD_X, block.y + block.height - 1);
    expect(hit.pos.block).toBe(0);
  });
});

// ── Structured table layout ────────────────────────────────────────────────

describe("table layout", () => {
  // A deterministic shaping stub: every utf16 unit advances 8px. This
  // exercises the real table sizing/wrapping code without depending on
  // native font rasterization in unit tests.
  const stubCache = {
    hasFace: () => false,
    fallbackPieces: (_face: string, _size: number, text: string) => [{ face: "f", text, start: 0 }],
    getRun: (_face: string, _size: number, text: string) => shape(text.length),
  } as unknown as RunCache;
  const tableLayouter = new DocLayouter(stubCache);
  const theme = {
    bg: [1, 1, 1, 1], text: [0, 0, 0, 1], textMuted: [0.5, 0.5, 0.5, 1],
    caret: [0, 0, 0, 1], selection: [0, 0, 1, 0.2], codeBg: [0.9, 0.9, 0.9, 1],
    codeText: [0, 0, 0, 1], calloutBg: [0.9, 0.9, 0.9, 1], quoteBar: [0, 0, 0, 1],
    divider: [0.8, 0.8, 0.8, 1], bulletColor: [0.5, 0.5, 0.5, 1],
    toolbarBg: [1, 1, 1, 1], toolbarText: [0, 0, 0, 1], link: [0, 0, 1, 1],
    syntax: {} as never,
  };
  const span = (text: string) => ({ text, style: {} });
  const tableBlock = (rows: string[][][], align: ("left" | "center" | "right")[]) => ({
    id: "table", kind: "table" as const, spans: [],
    table: {
      align,
      rows: rows.map(row => row.map(cells => ({ spans: cells.filter(Boolean).map(span) }))),
    },
  });
  const textOf = (line: LaidLine) => line.segments.map(sg => sg.runText.slice(sg.start, sg.end)).join("");

  test("tables reserve one structural document line and push following blocks down", () => {
    const table = tableBlock([[["h"]], [["a"]]], ["left"]);
    const doc = {
      blocks: [
        { id: "p", kind: "paragraph" as const, spans: [span("before")] },
        table,
        { id: "q", kind: "paragraph" as const, spans: [span("after")] },
      ],
    };
    const out = tableLayouter.layout(doc, 240, theme);
    expect(out.tables.length).toBe(1);
    expect(out.lines.map(l => l.block)).toEqual([0, 1, 2]);
    expect(textOf(out.lines[0]!)).toBe("before");
    expect(textOf(out.lines[1]!)).toBe("");
    expect(textOf(out.lines[2]!)).toBe("after");
    expect(out.lines[2]!.y).toBeGreaterThan(out.lines[1]!.y + out.tables[0]!.height - 1);
  });

  test("cell text wraps within its column and rows share the max cell height", () => {
    const table = tableBlock([
      [["h1"], ["h2"]],
      [["x"], ["alpha beta gamma delta"]],
    ], ["left", "left"]);
    const out = tableLayouter.layout({ blocks: [table] }, 160, theme);
    const t = out.tables[0]!;
    const long = t.cells.find(c => c.row === 1 && c.col === 1)!;
    expect(long.layout.lines.length).toBeGreaterThan(1);
    expect(t.rowHeights[1]).toBe(long.h);
    const short = t.cells.find(c => c.row === 1 && c.col === 0)!;
    expect(short.h).toBe(long.h);
  });

  test("short and empty columns keep equal default width", () => {
    const table = tableBlock([[["h"], [""], [""]]], ["left", "left", "left"]);
    const out = tableLayouter.layout({ blocks: [table] }, 240, theme);
    const widths = out.tables[0]!.colWidths;
    expect(Math.max(...widths) - Math.min(...widths)).toBeLessThan(2);
  });
  test("right alignment offsets text inside the cell content width", () => {
    const table = tableBlock([[["h"], ["ab"]]], ["left", "right"]);
    const out = tableLayouter.layout({ blocks: [table] }, 240, theme);
    const right = out.tables[0]!.cells.find(c => c.col === 1)!;
    const line = right.layout.lines[0]!;
    expect(textOf(line)).toBe("ab");
    expect(line.segments[0]!.x).toBeGreaterThan(0);
  });
});
