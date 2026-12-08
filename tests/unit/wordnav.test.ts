// ============================================================================
// wordnav.test.ts — word-boundary scans used by Ctrl+Arrow movement,
// Ctrl+Shift+Arrow selection, and Ctrl+Backspace/Delete.
// ============================================================================

import { describe, expect, test } from "bun:test";
import {
  wordBackInDoc, wordEndOffset, wordForwardInDoc, wordStartOffset,
  type Block,
} from "../../src/editor/model";

const blk = (text: string): Block => ({
  id: text, kind: "paragraph", spans: [{ text, style: {} }],
});

describe("word boundary scans", () => {
  test("forward scan stops at the word end without eating trailing spaces", () => {
    const t = "alpha beta  gamma";
    expect(wordEndOffset(t, 0)).toBe(5);
    expect(t.slice(0, wordEndOffset(t, 0))).toBe("alpha");
  });

  test("a later forward scan crosses intervening whitespace with the next word", () => {
    const t = "alpha beta  gamma";
    expect(wordEndOffset(t, 5)).toBe(10);
    expect(wordEndOffset(t, 10)).toBe(17);
  });

  test("backward scan mirrors the forward scan", () => {
    const t = "alpha beta  gamma";
    expect(wordStartOffset(t, 10)).toBe(6);
    expect(wordStartOffset(t, 6)).toBe(0);
    expect(wordStartOffset(t, 14)).toBe(12);
  });

  test("punctuation remains its own scan class", () => {
    const t = "foo, bar";
    expect(wordEndOffset(t, 0)).toBe(3);
    expect(wordEndOffset(t, 3)).toBe(4);
    expect(wordEndOffset(t, 4)).toBe(8);
    expect(wordStartOffset(t, 8)).toBe(5);
    expect(wordStartOffset(t, 5)).toBe(3);
  });

  test("document forward/backward scans use the same boundaries", () => {
    const blocks = [blk("alpha beta")];
    expect(wordForwardInDoc(blocks, { block: 0, offset: 0 }))
      .toEqual({ block: 0, offset: 5 });
    expect(wordBackInDoc(blocks, { block: 0, offset: 10 }))
      .toEqual({ block: 0, offset: 6 });
  });
});
