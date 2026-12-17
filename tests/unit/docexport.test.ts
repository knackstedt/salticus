// ============================================================================
// docexport.test.ts — PDF pagination boundaries + image-backed PDF structure.
// ============================================================================

import { describe, expect, mock, test } from "bun:test";
import type { DocLayout, LaidLine } from "../../src/editor/layout";

mock.module("../../src/text/fonts", () => ({
  FALLBACK_FACES: [],
  faceKey: () => "f",
}));

const { paginateDocLayout, DOC_EXPORT_PAGE_H, DOC_EXPORT_HEADER_H, DOC_EXPORT_PAGE_BOTTOM } = await import("../../src/editor/export");
const { cropRgba, pdfFromRgbaPages } = await import("../../src/app/raster");

function line(y: number, height = 20): LaidLine {
  return {
    y, height, baseline: y + height * 0.75, indent: 0, segments: [],
    block: 0, blockStart: 0, blockEnd: 0, blockFirst: y === 0,
  };
}

function layoutOf(count: number, pitch = 20): DocLayout {
  const lines: LaidLine[] = [];
  for (let i = 0; i < count; i++) lines.push(line(i * pitch, pitch));
  return { lines, blocks: [], height: count * pitch, width: 682 };
}

describe("paginateDocLayout", () => {
  test("keeps a short document on one page", () => {
    const slices = paginateDocLayout(layoutOf(10));
    expect(slices).toEqual([{ start: 0, end: 200, first: true }]);
  });

  test("breaks at line bottoms rather than slicing through a line", () => {
    const firstCapacity = DOC_EXPORT_PAGE_H - DOC_EXPORT_HEADER_H - DOC_EXPORT_PAGE_BOTTOM;
    expect(firstCapacity).toBe(1003);
    const slices = paginateDocLayout(layoutOf(100));
    expect(slices.length).toBe(2);
    expect(slices[0]).toEqual({ start: 0, end: 1000, first: true });
    expect(slices[1]).toEqual({ start: 1000, end: 2000, first: false });
  });

  test("ignores trailing block-gap whitespace so it cannot create a blank page", () => {
    const layout = layoutOf(50);
    layout.height = 1004;
    expect(paginateDocLayout(layout)).toEqual([{ start: 0, end: 1000, first: true }]);
  });

  test("always makes progress when one line exceeds the page capacity", () => {
    const layout: DocLayout = { lines: [line(0, 1500)], blocks: [], height: 1500, width: 682 };
    const slices = paginateDocLayout(layout);
    expect(slices.length).toBe(2);
    expect(slices[0]!.end).toBeGreaterThan(slices[0]!.start);
    expect(slices[1]!.end).toBe(1500);
  });
});

describe("raster/PDF helpers", () => {
  test("cropRgba extracts a clamped pixel rect", () => {
    const data = new Uint8Array(4 * 4 * 4);
    for (let i = 0; i < 16; i++) data.fill(i, i * 4, i * 4 + 4);
    const img = cropRgba({ w: 4, h: 4, data }, 1, 1, 2, 2);
    expect(img.w).toBe(2);
    expect(img.h).toBe(2);
    expect(Array.from(img.data.slice(0, 8))).toEqual([5, 5, 5, 5, 6, 6, 6, 6]);
  });

  test("pdfFromRgbaPages emits valid multi-page object/xref structure", () => {
    const img = { w: 2, h: 2, data: new Uint8Array(16).fill(255) };
    const pdf = pdfFromRgbaPages([img, img], { widthPt: 10, heightPt: 20 });
    const text = Buffer.from(pdf).toString("latin1");
    expect(text.startsWith("%PDF-1.4\n")).toBe(true);
    expect(text).toContain("/Type /Pages /Kids [3 0 R 6 0 R] /Count 2");
    expect(text.match(/\/Type \/Page \/Parent/g)?.length).toBe(2);
    expect(text.match(/\/MediaBox \[0 0 10 20\]/g)?.length).toBe(2);
    const m = /startxref\n(\d+)/.exec(text);
    expect(m).not.toBeNull();
    expect(text.slice(Number(m![1]), Number(m![1]) + 4)).toBe("xref");
    expect(text.endsWith("%%EOF")).toBe(true);
  });
});
