// ============================================================================
// wbtext.test.ts — whiteboard rich-text: span ops (insert/splice/style/slice/
// merge), normalization round-trips, and richLayout caret geometry.
// ============================================================================

import { describe, expect, test } from "bun:test";
import {
  faceFor, normalizeWbContent, normalizeWbItem, wbFontSize, type WbItem, type WbSpan, type WbSpanStyle,
} from "../../src/wb/model";
import {
  commitSpans, insertSpans, insertSpansAt, lineAtY, lineBaseX, lineForOff,
  mergeSpans, offsetAtX, rangeAllHave, rangeAttr, richLayout, richStyleToWbPatch,
  sliceSpans, spansOf, spliceSpans, stEq, stNorm, styleAt, styleSpans, textStartY,
  wbPatchToRichStyle,
  xInLine,
} from "../../src/wb/richtext";
import { textFrame } from "../../src/wb/geometry";

// ── helpers ──────────────────────────────────────────────────────────────────

let seq = 0;
const item = (kind: WbItem["kind"], extra: Partial<WbItem> = {}): WbItem => ({
  id: `t${++seq}`, kind, x: 0, y: 0, w: 200, h: 100, angle: 0,
  color: 0, fill: -1, fillStyle: "hachure", strokeStyle: "solid",
  roughness: 0.5, size: 20, opacity: 1, seed: 1, group: null,
  bindStart: null, bindEnd: null,
  ...extra,
});

/** Deterministic measure: 0.5·px per char (hand 0.7). */
const M = (font: string | undefined, size: number, text: string) =>
  text.length * size * (font === "hand" ? 0.7 : 0.5);

const S = (text: string, st?: WbSpanStyle): WbSpan => ({ text, st });
const joined = (spans: WbSpan[]) => spans.map(s => s.text).join("");

// ── span ops ─────────────────────────────────────────────────────────────────

describe("span ops", () => {
  test("mergeSpans coalesces equal neighbors + drops empties", () => {
    const m = mergeSpans([S("a", { b: true }), S("b", { b: true }), S(""), S("c")]);
    expect(m).toEqual([{ text: "ab", st: { b: true } }, { text: "c" }]);
    expect(m[0]!.text).toBe("ab");
  });

  test("stNorm strips falses/undefined", () => {
    expect(stNorm({ b: false, i: true, c: undefined })).toEqual({ i: true });
    expect(stNorm({})).toBeUndefined();
    expect(stEq({ b: true }, { b: true, i: false })).toBe(true);
    expect(stEq(undefined, {})).toBe(true);
    expect(stEq({ c: 1 }, { c: 2 })).toBe(false);
    expect(stNorm({ m: true, h: 4 })).toEqual({ m: true, h: 4 });
    expect(stEq({ m: true }, { m: true, h: undefined })).toBe(true);
    expect(stEq({ h: 1 }, { h: 2 })).toBe(false);
  });

  test("styleAt picks the left span at boundaries", () => {
    const sp = [S("ab", { b: true }), S("cd")];
    expect(styleAt(sp, 0)).toEqual({ b: true });
    expect(styleAt(sp, 2)).toEqual({ b: true });   // end of span 0 → inherits bold
    expect(styleAt(sp, 3)).toEqual({});
    expect(styleAt(sp, 4)).toEqual({});
    expect(styleAt([], 0)).toEqual({});
  });

  test("insertSpans splits and merges", () => {
    const base = [S("hello")];
    expect(insertSpans(base, 5, "!")).toEqual([S("hello!")]);
    // Inside a styled span with same style → merged.
    const bold = [S("ab", { b: true })];
    expect(insertSpans(bold, 1, "X", { b: true })).toEqual([S("aXb", { b: true })]);
    // Different style → split.
    const ins = insertSpans(bold, 1, "X", undefined);
    expect(ins).toEqual([S("a", { b: true }), S("X"), S("b", { b: true })]);
    // Insert at a boundary stays inside the left span's style.
    const two = [S("aa", { b: true }), S("bb")];
    expect(insertSpans(two, 2, "Z", { b: true }))
      .toEqual([S("aaZ", { b: true }), S("bb")]);
    // Empty text.
    expect(insertSpans([{ text: "" }], 0, "hi", { i: true }))
      .toEqual([{ text: "hi", st: { i: true } }]);
  });

  test("insertSpansAt pastes a span list", () => {
    const base = [S("abcd")];
    const ins = [S("X", { b: true }), S("Y", { i: true })];
    expect(insertSpansAt(base, 2, ins))
      .toEqual([S("ab"), S("X", { b: true }), S("Y", { i: true }), S("cd")]);
    expect(insertSpansAt(base, 4, ins))
      .toEqual([S("abcd"), S("X", { b: true }), S("Y", { i: true })]);
  });

  test("spliceSpans removes mid-span ranges", () => {
    const sp = [S("aa", { b: true }), S("bbcc"), S("dd", { i: true })];
    const out = spliceSpans(sp, 1, 4);          // removes "abbc"
    expect(joined(out)).toBe("acdd");
    expect(out).toEqual([S("a", { b: true }), S("c"), S("dd", { i: true })]);
    // Delete across everything.
    expect(joined(spliceSpans(sp, 0, 8))).toBe("");
    expect(joined(spliceSpans(sp, 0, 6))).toBe("dd");
    // Partial deletion preserves the styles of what remains.
    const out2 = spliceSpans(sp, 2, 2);          // "bb" of the plain span
    expect(out2).toEqual([S("aa", { b: true }), S("cc"), S("dd", { i: true })]);
  });

  test("styleSpans splits at edges and patches", () => {
    const sp = [S("hello world")];
    const out = styleSpans(sp, 6, 11, { b: true });
    expect(out).toEqual([S("hello "), S("world", { b: true })]);
    // Sub-range of a styled span.
    const out2 = styleSpans([S("abcdef", { i: true })], 2, 4, { u: true });
    expect(out2).toEqual([
      S("ab", { i: true }), S("cd", { i: true, u: true }), S("ef", { i: true }),
    ]);
    // false/undefined clears the mark → merges back.
    const cleared = styleSpans(out, 6, 11, { b: false });
    expect(cleared).toEqual([S("hello world")]);
    // Patch over multiple spans — only equal-result styles merge.
    const sp2 = [S("aa", { b: true }), S("bb")];
    expect(styleSpans(sp2, 0, 4, { i: true }))
      .toEqual([S("aa", { b: true, i: true }), S("bb", { i: true })]);
    expect(styleSpans(sp2, 0, 4, { b: true }))
      .toEqual([S("aabb", { b: true })]);
  });

  test("rangeAllHave / rangeAttr", () => {
    const sp = [S("aa", { b: true }), S("bb", { b: true }), S("cc")];
    expect(rangeAllHave(sp, 0, 4, s => !!s.b)).toBe(true);
    expect(rangeAllHave(sp, 0, 5, s => !!s.b)).toBe(false);
    expect(rangeAllHave(sp, 4, 6, s => !!s.b)).toBe(false);
    expect(rangeAllHave(sp, 0, 0, s => !!s.b)).toBe(false); // empty → false
    expect(rangeAttr(sp, 0, 4, s => s.b)).toBe(true);
    expect(rangeAttr(sp, 0, 6, s => s.b)).toBe("mixed");
    expect(rangeAttr(sp, 4, 6, s => s.c)).toBeUndefined();
    expect(rangeAttr([S("x", { c: 2 }), S("y", { c: 2 })], 0, 2, s => s.c)).toBe(2);
  });

  test("pending-style adapter preserves explicit attribute clears", () => {
    const patch = { c: undefined, h: undefined, f: undefined, px: undefined, b: false };
    const rich = wbPatchToRichStyle(patch);
    expect(rich && "colorIndex" in rich).toBe(true);
    expect(rich?.colorIndex).toBeUndefined();
    const roundTrip = richStyleToWbPatch(rich);
    expect(roundTrip && "c" in roundTrip).toBe(true);
    expect(roundTrip?.c).toBeUndefined();
    expect(roundTrip?.b).toBe(false);
  });

  test("sliceSpans extracts a rich range", () => {
    const sp = [S("ab", { b: true }), S("cd")];
    expect(sliceSpans(sp, 1, 3)).toEqual([S("b", { b: true }), S("c")]);
    expect(sliceSpans(sp, 0, 4)).toEqual(sp);
    expect(sliceSpans(sp, 2, 2)).toEqual([]);
  });

  test("commitSpans writes text + drops plain lists", () => {
    const it = item("text", { text: "abc" });
    commitSpans(it, "text", [S("a", { b: true }), S("bc")]);
    expect(it.text).toBe("abc");
    expect(it.spans).toEqual([S("a", { b: true }), S("bc")]);
    commitSpans(it, "text", [S("abc")]);
    expect(it.spans).toBeUndefined();
    const it2 = item("rect", { boundText: "xy" });
    commitSpans(it2, "boundText", [S("x", { u: true }), S("y")]);
    expect(it2.boundText).toBe("xy");
    expect(it2.boundSpans).toHaveLength(2);
  });
});

// ── normalization / persistence ──────────────────────────────────────────────

describe("normalizeWbItem spans", () => {
  test("validates spans partition the text", () => {
    const it = normalizeWbItem({
      kind: "text", x: 0, y: 0, w: 10, h: 10, angle: 0, color: 0, fill: -1,
      fillStyle: "hachure", strokeStyle: "solid", roughness: 1, size: 20,
      opacity: 1, seed: 1, text: "ab",
      spans: [{ text: "a", st: { b: true } }, { text: "b" }],
    } as WbItem);
    expect(it.spans).toEqual([S("a", { b: true }), S("b")]);
  });

  test("drops desynced span lists (plain string wins)", () => {
    const it = normalizeWbItem({
      kind: "text", x: 0, y: 0, w: 10, h: 10, angle: 0, color: 0, fill: -1,
      fillStyle: "hachure", strokeStyle: "solid", roughness: 1, size: 20,
      opacity: 1, seed: 1, text: "ab",
      spans: [{ text: "a", st: { b: true } }, { text: "ZZ" }],
    } as WbItem);
    expect(it.spans).toBeUndefined();
  });

  test("drops uniformly plain + malformed styles, sanitizes keys", () => {
    const it = normalizeWbItem({
      kind: "text", x: 0, y: 0, w: 10, h: 10, angle: 0, color: 0, fill: -1,
      fillStyle: "hachure", strokeStyle: "solid", roughness: 1, size: 20,
      opacity: 1, seed: 1, text: "ab",
      spans: [{ text: "a" }, { text: "b" }],
    } as WbItem);
    expect(it.spans).toBeUndefined();
    const it2 = normalizeWbItem({
      kind: "text", x: 0, y: 0, w: 10, h: 10, angle: 0, color: 0, fill: -1,
      fillStyle: "hachure", strokeStyle: "solid", roughness: 1, size: 20,
      opacity: 1, seed: 1, text: "ab",
      spans: [{ text: "ab", st: { b: true, c: -3, f: "bogus", px: -1, junk: 1 } }],
    } as unknown as WbItem);
    expect(it2.spans).toEqual([{ text: "ab", st: { b: true } }]);
  });

  test("boundSpans survive a JSON round trip", () => {
    const it = normalizeWbItem({
      kind: "rect", x: 0, y: 0, w: 10, h: 10, angle: 0, color: 0, fill: -1,
      fillStyle: "hachure", strokeStyle: "solid", roughness: 1, size: 20,
      opacity: 1, seed: 1, boundText: "ab",
      boundSpans: [{ text: "a", st: { s: true } }, { text: "b" }],
    } as WbItem);
    expect(it.boundSpans).toEqual([S("a", { s: true }), S("b")]);
    expect(normalizeWbItem(JSON.parse(JSON.stringify(it)) as WbItem).boundSpans)
      .toEqual(it.boundSpans);
  });

  test("v2 span colors migrate to the shared inline palette", () => {
    const wb = normalizeWbContent({
      v: 2,
      cam: { x: 0, y: 0, zoom: 1 },
      items: [{
        kind: "text", x: 0, y: 0, w: 10, h: 10, color: 0, fill: -1,
        text: "ab", spans: [{ text: "a", st: { c: 1, m: true, h: 7 } }, { text: "b", st: { c: 26 } }],
      }],
    });
    expect(wb.v).toBe(4);
    expect(wb.items[0]!.spans).toEqual([
      S("a", { c: 6, m: true, h: 7 }),
      S("b", { c: 28 }),
    ]);
  });

  test("v3 span colors are already inline-palette indexes", () => {
    const wb = normalizeWbContent({
      v: 3,
      cam: { x: 0, y: 0, zoom: 1 },
      items: [{
        kind: "text", x: 0, y: 0, w: 10, h: 10, color: 0, fill: -1,
        text: "a", spans: [{ text: "a", st: { c: 1 } }],
      }],
    });
    expect(wb.items[0]!.spans).toEqual([S("a", { c: 1 })]);
  });
});

// ── spansOf fallback ─────────────────────────────────────────────────────────

describe("spansOf", () => {
  test("synthesizes a single plain span when absent or desynced", () => {
    const it = item("text", { text: "abc" });
    expect(spansOf(it, "text")).toEqual([{ text: "abc" }]);
    it.spans = [S("ab")]; // wrong length
    expect(spansOf(it, "text")).toEqual([{ text: "abc" }]);
    it.spans = [S("a", { b: true }), S("bc")];
    expect(spansOf(it, "text")).toHaveLength(2);
  });
});

// ── richLayout ───────────────────────────────────────────────────────────────

describe("richLayout free text", () => {
  test("splits on \\n with source offsets, uniform line heights", () => {
    const it = item("text", { text: "ab\ncd" });
    const lay = richLayout(it, "text", M);
    expect(lay.lines).toHaveLength(2);
    expect(lay.lines[0]!.start).toBe(0);
    expect(lay.lines[0]!.end).toBe(2);
    expect(lay.lines[1]!.start).toBe(3);
    expect(lay.lines[1]!.end).toBe(5);
    expect(lay.lines[0]!.h).toBeCloseTo(20 * 1.25);
    expect(lay.lines[1]!.y).toBeCloseTo(20 * 1.25);
    // Empty text → one empty line.
    const empty = richLayout(item("text", { text: "" }), "text", M);
    expect(empty.lines).toHaveLength(1);
    expect(empty.lines[0]!.segs).toHaveLength(0);
    // Trailing newline → trailing empty line.
    const trail = richLayout(item("text", { text: "a\n" }), "text", M);
    expect(trail.lines).toHaveLength(2);
    expect(trail.lines[1]!.start).toBe(2);
  });

  test("styled spans become segs with per-span sizes and faces", () => {
    const it = item("text", {
      text: "abCD",
      spans: [S("ab"), S("CD", { b: true, px: 40 })],
      font: "inter",
    });
    const lay = richLayout(it, "text", M);
    const l = lay.lines[0]!;
    expect(l.segs).toHaveLength(2);
    expect(l.segs[0]!.src).toBe(0);
    expect(l.segs[0]!.w).toBeCloseTo(2 * 10);      // 2 chars × 0.5 × 20
    expect(l.segs[1]!.src).toBe(2);
    expect(l.segs[1]!.x).toBeCloseTo(20);
    expect(l.segs[1]!.w).toBeCloseTo(2 * 20);      // 0.5 × 40
    expect(l.segs[1]!.r.weight).toBe(700);
    expect(l.segs[1]!.r.px).toBe(40);
    expect(l.h).toBeCloseTo(40 * 1.25);            // line grows for the big seg
    expect(lay.boxW).toBeCloseTo(60 + 2);
    expect(lay.textH).toBeCloseTo(50);
  });

  test("spans split across \\n keep their style on both lines", () => {
    const it = item("text", {
      text: "a\nb", spans: [S("a\nb", { i: true })], font: "inter",
    });
    const lay = richLayout(it, "text", M);
    expect(lay.lines).toHaveLength(2);
    expect(lay.lines[0]!.segs[0]!.st?.i).toBe(true);
    expect(lay.lines[1]!.segs[0]!.st?.i).toBe(true);
    expect(lay.lines[1]!.segs[0]!.src).toBe(2);
  });
});

describe("richLayout bound text", () => {
  test("wraps words at the inscribed box, spaces trail the break", () => {
    // 0.5·20 = 10w per char; box = 200·0.9 - 8 = 172 → "four" won't fit.
    const it = item("rect", {
      boundText: "one two three four",
      boundSpans: undefined, w: 200, h: 100, font: "inter", fontSize: 20,
    });
    const lay = richLayout(it, "boundText", M);
    expect(lay.lines.length).toBeGreaterThan(1);
    expect(lay.lines[0]!.end).toBe(14);           // "one two three " — space trails
    expect(lay.lines[1]!.start).toBe(14);
    // Every index accounted for (partition of the string).
    expect(lay.lines[lay.lines.length - 1]!.end).toBe(it.boundText!.length);
  });

  test("line w excludes trailing spaces (centering)", () => {
    const it = item("rect", {
      boundText: "aa bb cc dd ee ff gg hh ii", w: 200, h: 200,
      font: "inter", fontSize: 20,
    });
    const lay = richLayout(it, "boundText", M);
    lay.lines.forEach(l => {
      const lastNonSpace = [...l.segs].reverse().find(s => s.str.trim());
      expect(l.w).toBeCloseTo((lastNonSpace?.x ?? 0) + (lastNonSpace?.w ?? 0));
    });
  });

  test("mixed sizes on wrapped lines keep src fidelity", () => {
    const it = item("rect", {
      boundText: "small BIG small",
      boundSpans: [S("small "), S("BIG", { px: 40 }), S(" small")],
      w: 200, h: 200, font: "inter", fontSize: 20,
    });
    const lay = richLayout(it, "boundText", M);
    lay.lines.forEach(l => {
      const text = l.segs.map(s => s.str).join("");
      expect(it.boundText!.slice(l.start, l.end)).toBe(text);
    });
  });
});

// ── caret geometry ───────────────────────────────────────────────────────────

describe("caret math", () => {
  const it = item("text", {
    text: "aabb", font: "inter",
    spans: [S("aa"), S("bb", { px: 40 })],
  });
  const lay = richLayout(it, "text", M);

  test("xInLine respects per-seg sizes", () => {
    const l = lay.lines[0]!;
    expect(xInLine(l, 0, M)).toBe(0);
    expect(xInLine(l, 2, M)).toBeCloseTo(20);      // end of plain "aa"
    expect(xInLine(l, 3, M)).toBeCloseTo(20 + 20); // mid of big "bb" (0.5·40)
    expect(xInLine(l, 4, M)).toBeCloseTo(60);
  });

  test("offsetAtX hit-maps back across styles", () => {
    const l = lay.lines[0]!;
    expect(offsetAtX(l, 0, M)).toBe(0);
    expect(offsetAtX(l, 15, M)).toBe(2);          // closer to 20 than 10
    expect(offsetAtX(l, 60, M)).toBe(4);
    expect(offsetAtX(l, 999, M)).toBe(4);
  });

  test("lineForOff / lineAtY", () => {
    const it2 = item("text", { text: "ab\ncd", font: "inter" });
    const lay2 = richLayout(it2, "text", M);
    expect(lineForOff(lay2, 0).li).toBe(0);
    expect(lineForOff(lay2, 2).li).toBe(0);       // caret after "ab"
    expect(lineForOff(lay2, 3).li).toBe(1);       // start of line 2
    expect(lineForOff(lay2, 99).li).toBe(1);
    expect(lineAtY(lay2, 0).li).toBe(0);
    expect(lineAtY(lay2, 26).li).toBe(1);
    expect(lineAtY(lay2, -5).li).toBe(0);
    expect(lineAtY(lay2, 999).li).toBe(1);
  });

  test("textFrame tracks styled extents", () => {
    const f = textFrame(item("text", {
      text: "aA", font: "inter", spans: [S("a"), S("A", { px: 40 })],
    }), M);
    expect(f.h).toBeCloseTo(40 * 1.25);
    expect(f.w).toBeCloseTo(10 + 20 + 2);          // 0.5·20 + 0.5·40
  });

  test("textStartY / lineBaseX center bound text", () => {
    const itB = item("rect", {
      boundText: "hi", w: 200, h: 100, font: "inter", fontSize: 20,
    });
    const layB = richLayout(itB, "boundText", M);
    const y = textStartY(itB, "boundText", { y: 10, h: 100 }, layB);
    expect(y).toBeCloseTo(10 + (100 - 25) / 2);
    const l = layB.lines[0]!;
    expect(lineBaseX(itB, "boundText", { x: 5, w: 200 }, l, layB))
      .toBeCloseTo(5 + 100 - l.w / 2);
    // Sticky stays top-left padded.
    const itS = item("sticky", { text: "hi", w: 200, h: 200, font: "inter" });
    const layS = richLayout(itS, "text", M);
    expect(textStartY(itS, "text", { y: 10, h: 200 }, layS)).toBe(36);
    expect(lineBaseX(itS, "text", { x: 5, w: 200 }, layS.lines[0]!, layS)).toBe(17);
  });
});

// ── resolved style ───────────────────────────────────────────────────────────

describe("style resolution", () => {
  test("px/font/color overrides fall back to item props", () => {
    const it = item("text", { text: "ab", font: "inter", size: 28 });
    it.spans = [S("a", { f: "mono", px: 40, c: 3 }), S("b")];
    const lay = richLayout(it, "text", M);
    const [a, b] = lay.lines[0]!.segs;
    expect(a!.r.face).toBe("jetbrains:400:normal");
    expect(a!.r.px).toBe(40);
    expect(a!.r.c).toBe(3);
    expect(b!.r.face).toBe("inter:400:normal");
    expect(b!.r.px).toBe(28);
    expect(b!.r.c).toBeUndefined();
  });

  test("inline code forces mono and carries highlight", () => {
    const it = item("text", { text: "ab", font: "hand" });
    it.spans = [S("ab", { m: true, h: 12, f: "inter" })];
    const seg = richLayout(it, "text", M).lines[0]!.segs[0]!;
    expect(seg.r.code).toBe(true);
    expect(seg.r.font).toBe("mono");
    expect(seg.r.face).toBe("jetbrains:400:normal");
    expect(seg.r.h).toBe(12);
  });

  test("hand font italic resolves the Shantell italic face", () => {
    const it = item("text", { text: "ab", font: "hand" });
    it.spans = [S("ab", { i: true })];
    const lay = richLayout(it, "text", M);
    expect(lay.lines[0]!.segs[0]!.r.face).toBe("hand:400:italic");
    expect(lay.lines[0]!.segs[0]!.r.ital).toBe(true);
  });

  test("bold italic resolves the combined face", () => {
    const it = item("text", { text: "ab", font: "inter" });
    it.spans = [S("ab", { b: true, i: true })];
    const lay = richLayout(it, "text", M);
    expect(lay.lines[0]!.segs[0]!.r.face).toBe("inter:700:italic");
  });

  test("faceFor clamps to registered weights/styles", () => {
    // Nearest shipped weight wins; missing combos drop italic before weight.
    expect(faceFor("hand", 600, false)).toBe("hand:700:normal");
    expect(faceFor("mono", 700, true)).toBe("jetbrains:700:italic");
    expect(faceFor("inter", 600, true)).toBe("inter:600:italic");
    expect(faceFor(undefined, 400, true)).toBe("inter:400:italic");
  });

  test("wbFontSize honors fontSize for bound items", () => {
    const it = item("rect", { boundText: "x", fontSize: 30, size: 2.5 });
    expect(wbFontSize(it)).toBe(30);
  });
});
