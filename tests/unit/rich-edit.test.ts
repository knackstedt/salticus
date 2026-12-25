import { describe, expect, test } from "bun:test";
import {
  InlineRichTextEditor, normalizeRichSpans, richLineRanges, richSpansText,
  sliceRichSpans, type RichInlineSpan,
} from "../../src/text/rich-edit";

function plainParts(spans: RichInlineSpan[]): string[] {
  return spans.map(s => s.text);
}

describe("shared inline rich editing core", () => {
  test("insertion and deletion preserve span partition and inherited typing style", () => {
    const ed = new InlineRichTextEditor([
      { text: "plain " },
      { text: "bold", style: { weight: 700 } },
    ]);
    ed.setCaret(ed.text.length);
    ed.insertText("!");
    expect(ed.text).toBe("plain bold!");
    expect(ed.spans.at(-1)?.text).toBe("bold!");
    expect(ed.spans.at(-1)?.style?.weight).toBe(700);
    ed.setCaret(1);
    ed.deleteForward();
    expect(ed.text).toBe("pain bold!");
    expect(richSpansText(ed.spans)).toBe(ed.text);
  });

  test("selection replacement and slicing retain inline styles", () => {
    const ed = new InlineRichTextEditor([
      { text: "aa" },
      { text: "bb", style: { italic: true } },
      { text: "cc" },
    ]);
    ed.anchor = 1;
    ed.caret = 5;
    const copied = ed.copySelection();
    expect(richSpansText(copied)).toBe("abbc");
    expect(copied.some(s => s.style?.italic)).toBe(true);
    ed.insertText("X");
    expect(ed.text).toBe("aXc");
    expect(ed.caret).toBe(2);
  });

  test("mixed selections toggle on first, then explicitly off", () => {
    const ed = new InlineRichTextEditor([
      { text: "aa" },
      { text: "bb", style: { weight: 700 } },
    ]);
    ed.selectAll();
    expect(ed.formatActive("bold")).toBe(false);
    ed.toggleFormat("bold");
    expect(ed.spans).toEqual([{ text: "aabb", style: { weight: 700 } }]);
    ed.selectAll();
    ed.toggleFormat("bold");
    expect(ed.spans).toEqual([{ text: "aabb", style: { weight: 400 } }]);
  });

  test("collapsed pending styles type explicit overrides and can disarm", () => {
    const ed = new InlineRichTextEditor([{ text: "abc" }]);
    ed.setCaret(3);
    ed.toggleFormat("bold");
    ed.insertText("D");
    expect(ed.spans.at(-1)?.style?.weight).toBe(700);
    ed.toggleFormat("bold");
    ed.insertText("e");
    expect(ed.spans.at(-1)?.text).toBe("e");
    expect(ed.spans.at(-1)?.style?.weight).toBe(400);
  });

  test("host base styles participate in format state and produce explicit off overrides", () => {
    const ed = new InlineRichTextEditor([{ text: "cell" }], undefined, { weight: 700 });
    expect(ed.formatActive("bold")).toBe(true);
    ed.selectAll();
    ed.toggleFormat("bold");
    expect(ed.spans).toEqual([{ text: "cell", style: { weight: 400 } }]);

    const pending = new InlineRichTextEditor([{ text: "abc" }], undefined, { weight: 700 });
    pending.setCaret(3);
    pending.toggleFormat("bold");
    pending.insertText("d");
    expect(pending.spans.at(-1)?.style?.weight).toBe(400);
  });

  test("markdown shortcut collapses delimiters into a real styled span", () => {
    const ed = new InlineRichTextEditor();
    ed.insertText("**bold** ", { autoformat: true });
    expect(ed.text).toBe("bold ");
    expect(ed.spans[0]).toEqual({ text: "bold", style: { weight: 700 } });
    expect(ed.caret).toBe(5);
  });


  test("caret movement is surrogate-pair safe and word-aware", () => {
    const ed = new InlineRichTextEditor([{ text: "a😀bc one" }], 0);
    ed.moveRight();
    ed.moveRight();
    expect(ed.caret).toBe(3);
    ed.moveLeft();
    expect(ed.caret).toBe(1);
    ed.moveRight(false, true);
    expect(ed.caret).toBe(3);
    ed.moveRight(false, true);
    expect(ed.caret).toBe(5);
    ed.moveRight(true, true);
    expect(ed.selectionRange()).toEqual({ lo: 5, hi: 9 });
  });

  test("hard-newline ranges keep source offsets for caret hit-testing", () => {
    const spans = normalizeRichSpans([{ text: "a\nbc\n", style: { italic: true } }]);
    const lines = richLineRanges(spans);
    expect(lines.map(l => [l.start, l.end, richSpansText(l.spans)])).toEqual([
      [0, 1, "a"],
      [2, 4, "bc"],
      [5, 5, ""],
    ]);
    expect(richSpansText(sliceRichSpans(spans, 1, 4))).toBe("\nbc");
  });
});
