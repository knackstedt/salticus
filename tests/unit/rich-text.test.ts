import { describe, expect, test } from "bun:test";
import type { RunCache } from "../../src/text/run-cache";
import {
  fitRichSpans, layoutRichLine, plainRichText, sliceRichSpans, splitRichLines,
  type RichInlineBaseStyle,
} from "../../src/text/rich-text";
import { sheetRichSpans } from "../../src/sheet/richtext";

const fakeCache = {
  hasFace: () => true,
  fallbackPieces: (_face: string, _size: number, text: string) => [{ face: _face, text, start: 0 }],
  getRun: (_face: string, size: number, text: string) => ({
    advance: text.length * size,
    ascent: size * 0.8,
    descent: size * 0.2,
  }),
} as unknown as RunCache;

const base: RichInlineBaseStyle = {
  family: "inter",
  weight: 400,
  italic: false,
  sizePx: 10,
  color: [1, 1, 1, 1],
  codeColor: [0.5, 1, 0.8, 1],
};

describe("sheet inline markdown spans", () => {
  test("maps inline markdown into rich spans without marker text", () => {
    const spans = sheetRichSpans("plain **bold** `code` ~~gone~~");
    expect(plainRichText(spans)).toBe("plain bold code gone");
    expect(spans.some(s => s.style?.weight === 700)).toBe(true);
    expect(spans.some(s => s.style?.code)).toBe(true);
    expect(spans.some(s => s.style?.strikethrough)).toBe(true);
  });

  test("splits styled spans across hard newlines", () => {
    const lines = splitRichLines(sheetRichSpans("**a\nb**"));
    expect(lines.length).toBe(2);
    expect(plainRichText(lines[0]!)).toBe("a");
    expect(plainRichText(lines[1]!)).toBe("b");
    expect(lines[0]![0]?.style?.weight).toBe(700);
    expect(lines[1]![0]?.style?.weight).toBe(700);
  });
});

describe("shared rich-text layout", () => {
  test("resolves base and inline styles into positioned runs", () => {
    const layout = layoutRichLine(fakeCache, sheetRichSpans("a **b** `c`"), base, 1);
    expect(layout.width).toBe(50);
    expect(layout.runs.map(r => r.text).join("")).toBe("a b c");
    expect(layout.runs.some(r => r.face === "inter:700:normal")).toBe(true);
    expect(layout.runs.some(r => r.face.startsWith("jetbrains:"))).toBe(true);
    expect(layout.runs[1]?.x).toBeGreaterThan(0);
  });

  test("slicing preserves span boundaries and styles", () => {
    const spans = sheetRichSpans("aa **bb** cc");
    const slice = sliceRichSpans(spans, 1, 7);
    expect(plainRichText(slice)).toBe("a bb c");
    expect(slice.some(s => s.style?.weight === 700)).toBe(true);
  });

  test("truncation appends an ellipsis while retaining inline styles", () => {
    const spans = sheetRichSpans("hello **world** beyond");
    const fitted = fitRichSpans(fakeCache, spans, base, 100, 1);
    expect(plainRichText(fitted).endsWith("…")).toBe(true);
    expect(fitted.some(s => s.style?.weight === 700)).toBe(true);
    expect(layoutRichLine(fakeCache, fitted, base, 1).width).toBeLessThanOrEqual(100);
  });
});
