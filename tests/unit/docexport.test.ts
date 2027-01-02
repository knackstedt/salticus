// ============================================================================
// docexport.test.ts — PDF pagination boundaries + image-backed PDF structure.
// ============================================================================

import { describe, expect, mock, test } from "bun:test";
import type { DocLayout, LaidLine } from "../../src/editor/layout";

mock.module("../../src/text/fonts", () => ({
  FALLBACK_FACES: [],
  EMOJI_FACE: "emoji:400:normal",
  loadFaces: async () => [],
  bundledFacePath: (key: string) => key.startsWith("inter:") ? new URL("../../assets/fonts/Inter-Regular.ttf", import.meta.url).pathname : null,
  faceKey: (family: string, weight: number, style = "normal") => `${family}:${weight}:${style}`,
}));

const { paginateDocLayout, docExportGeometry, DOC_EXPORT_PAGE_H, DOC_EXPORT_HEADER_H, DOC_EXPORT_PAGE_BOTTOM } = await import("../../src/editor/export");
const { cropRgba, pdfFromRgbaPages, pdfFromRgbaPageSource } = await import("../../src/app/raster");
const { PdfContext } = await import("../../src/pdf/core");
const { whiteboardSourceBytes } = await import("../../src/pdf/source");
const { encodePNG } = await import("@downdraft/platform-native");

function line(y: number, height = 20): LaidLine {
  return {
    y, height, baseline: y + height * 0.75, indent: 0, segments: [],
    block: 0, blockStart: 0, blockEnd: 0, blockFirst: y === 0,
  };
}

function layoutOf(count: number, pitch = 20): DocLayout {
  const lines: LaidLine[] = [];
  for (let i = 0; i < count; i++) lines.push(line(i * pitch, pitch));
  return { lines, blocks: [], tables: [], height: count * pitch, width: 682 };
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

  test("padded block bottoms are content and preferred break points", () => {
    const padded = layoutOf(1);
    padded.blocks = [{ block: 0, y: 0, height: 34 }];
    padded.height = 38;
    expect(paginateDocLayout(padded, 50, 50)).toEqual([{ start: 0, end: 34, first: true }]);

    const twoBlocks = layoutOf(2, 20);
    twoBlocks.lines[1]!.y = 44;
    twoBlocks.blocks = [
      { block: 0, y: 0, height: 34 },
      { block: 1, y: 44, height: 20 },
    ];
    twoBlocks.height = 68;
    expect(paginateDocLayout(twoBlocks, 35, 35)[0]).toEqual({ start: 0, end: 34, first: true });
  });

  test("slices tall tables at row boundaries", () => {
    const layout: DocLayout = {
      lines: [line(0, 90)],
      blocks: [],
      tables: [{
        block: 0, y: 0, width: 682, height: 90,
        colWidths: [682], rowHeights: [30, 30, 30], cells: [],
      }],
      height: 90,
      width: 682,
    };
    expect(paginateDocLayout(layout, 50, 50)).toEqual([
      { start: 0, end: 30, first: true },
      { start: 30, end: 60, first: false },
      { start: 60, end: 90, first: false },
    ]);
  });

  test("always makes progress when one line exceeds the page capacity", () => {
    const layout: DocLayout = { lines: [line(0, 1500)], blocks: [], tables: [], height: 1500, width: 682 };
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

  test("pdfFromRgbaPageSource reports each compressed page", () => {
    const img = { w: 2, h: 2, data: new Uint8Array(16).fill(255) };
    const seen: [number, number][] = [];
    pdfFromRgbaPageSource(2, () => img, { widthPt: 10, heightPt: 20 }, (page, pages) => {
      seen.push([page, pages]);
    });
    expect(seen).toEqual([[1, 2], [2, 2]]);
  });
});


describe("document PDF export geometry options", () => {
  test("defaults preserve the legacy A4 portrait layout", () => {
    const g = docExportGeometry();
    expect(g.pageW).toBeCloseTo(794, 0);
    expect(g.pageH).toBeCloseTo(1123, 0);
    expect(g.pdfW).toBeCloseTo(595.28, 2);
    expect(g.pdfH).toBeCloseTo(841.89, 2);
    expect(g.marginX).toBe(56);
    expect(g.headerH).toBe(72);
    expect(g.pageTop).toBe(48);
    expect(g.pageBottom).toBe(48);
    expect(g.includeTitle).toBe(true);
  });

  test("letter landscape and margin presets change pagination geometry", () => {
    const g = docExportGeometry({ pageSize: "letter", orientation: "landscape", margins: "narrow", includeTitle: false });
    expect(g.pdfW).toBe(792);
    expect(g.pdfH).toBe(612);
    expect(g.pageW).toBeGreaterThan(g.pageH);
    expect(g.marginX).toBe(36);
    expect(g.headerH).toBe(36);
    expect(g.pageTop).toBe(36);
    expect(g.pageBottom).toBe(36);
    expect(g.includeTitle).toBe(false);
  });
});


describe("PDFKit core resource reuse", () => {
  test("identical image bytes reuse one image object and one embedded-file stream", async () => {
    const rgba = new Uint8Array(4 * 4 * 4);
    for (let i = 0; i < rgba.length; i += 4) {
      rgba[i] = 200; rgba[i + 1] = 20; rgba[i + 2] = 80; rgba[i + 3] = 255;
    }
    const png = encodePNG(4, 4, rgba);
    const pdf = new PdfContext({ title: "dedupe" });
    pdf.addPage(100, 100);
    const a = pdf.images.register(png, "asset-a");
    const b = pdf.images.register(png, "asset-b");
    expect(b).toBe(a);
    pdf.images.draw(a, 0, 0, 20, 20);
    pdf.images.draw(b, 30, 0, 20, 20);
    const fa = pdf.attachments.attach(png, "asset-a.png", "image/png", "Data", "a");
    const fb = pdf.attachments.attach(png, "asset-b.png", "image/png", "Data", "b");
    expect(fb.sha256).toBe(fa.sha256);
    expect(fb.name).toBe(fa.name);
    const bytes = await pdf.finish();
    const raw = Buffer.from(bytes).toString("latin1");
    expect(raw).toContain("/Type /EmbeddedFile");
    expect((raw.match(/\/ColorSpace \/DeviceRGB/g) ?? []).length).toBe(1);
    expect((raw.match(/\/Type \/EmbeddedFile/g) ?? []).length).toBe(1);
  });

  test("whiteboard source manifest records scoped exports and asset hashes", () => {
    const bytes = whiteboardSourceBytes({ v: 3, items: [], cam: { x: 0, y: 0, zoom: 1 } }, [
      { id: "a", file: "salticus-asset-a.png", mime: "image/png", sha256: "hash" },
    ], "selection");
    const parsed = JSON.parse(new TextDecoder().decode(bytes));
    expect(parsed.format).toBe("salticus/whiteboard");
    expect(parsed.exportedScope).toBe("selection");
    expect(parsed.assets[0].sha256).toBe("hash");
  });
});
