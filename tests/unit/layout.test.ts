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
  faceKey: () => "f",
}));
const { DocLayouter } = await import("../../src/editor/layout");

const ADV = 8;
const WIDTH = 200;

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

const lay = (lines: LaidLine[]): DocLayout => ({ lines, blocks: [], height: 200, width: WIDTH });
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
    expect(r).toEqual([{ x: 3 * ADV, y: 20 * 0.08, w: WIDTH - 3 * ADV, h: 20 * 0.84, eol: true }]);
  });

  test("selection ending at EOL does NOT cover the \n", () => {
    const r = layouter.selectionRects(nlLayout(), { block: 0, offset: 0 }, { block: 0, offset: 3 });
    expect(r).toEqual([{ x: 0, y: 20 * 0.08, w: 3 * ADV, h: 20 * 0.84, eol: false }]);
  });

  test("mid-line into the next line fills to the column edge", () => {
    const r = layouter.selectionRects(nlLayout(), { block: 0, offset: 1 }, { block: 0, offset: 5 });
    expect(r[0]).toEqual({ x: ADV, y: 20 * 0.08, w: WIDTH - ADV, h: 20 * 0.84, eol: false });
    expect(r[1]).toEqual({ x: 0, y: 20 + 20 * 0.08, w: ADV, h: 20 * 0.84, eol: false });
  });

  test("a selection spanning only a block boundary stubs the earlier line", () => {
    const r = layouter.selectionRects(blkLayout(), { block: 0, offset: 3 }, { block: 1, offset: 0 });
    expect(r).toEqual([{ x: 3 * ADV, y: 20 * 0.08, w: WIDTH - 3 * ADV, h: 20 * 0.84, eol: true }]);
  });

  test("selection ending at a later block's start paints nothing there", () => {
    const r = layouter.selectionRects(blkLayout(), { block: 0, offset: 0 }, { block: 1, offset: 0 });
    expect(r.length).toBe(1);
    expect(r[0]!.eol).toBe(false);
    expect(r[0]!.w).toBe(WIDTH); // full line + boundary fill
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
    expect(r[1]).toEqual({ x: 0, y: 20 + 20 * 0.08, w: WIDTH, h: 20 * 0.84, eol: true });
  });

  test("wrapped continuation fills the first line to the edge", () => {
    // "abcdef" soft-wrapped after "abc" — no \n, blockEnd == next blockStart.
    const l = lay([
      line(0, 0, 0, 3, [seg(0, "abc", 0)]),
      line(20, 0, 3, 6, [seg(0, "def", 3)]),
    ]);
    const r = layouter.selectionRects(l, { block: 0, offset: 1 }, { block: 0, offset: 4 });
    expect(r[0]).toEqual({ x: ADV, y: 20 * 0.08, w: WIDTH - ADV, h: 20 * 0.84, eol: false });
    expect(r[1]).toEqual({ x: 0, y: 20 + 20 * 0.08, w: ADV, h: 20 * 0.84, eol: false });
  });

  test("a later same-block selection leaves the earlier line unpainted", () => {
    const r = layouter.selectionRects(nlLayout(), { block: 0, offset: 4 }, { block: 0, offset: 6 });
    expect(r).toEqual([{ x: 0, y: 20 + 20 * 0.08, w: 2 * ADV, h: 20 * 0.84, eol: false }]);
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
    expect(r[0]).toEqual({ x: 0, y: 20 * 0.08, w: ADV, h: 20 * 0.84, eol: false });
  });

  test("RTL \n-terminated line maps its end to the left edge", () => {
    const l = lay([
      line(0, 0, 0, 2, [seg(10, "אב", 0, true)]),
      line(20, 0, 3, 4, [seg(0, "c", 3)]),
    ]);
    const r = layouter.selectionRects(l, { block: 0, offset: 2 }, { block: 0, offset: 3 });
    // Bare \n selection on an RTL line: stub sits left of the run's edge.
    expect(r).toEqual([{ x: 0, y: 20 * 0.08, w: 10, h: 20 * 0.84, eol: true }]);
  });
});
