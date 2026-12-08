import { describe, expect, test } from "bun:test";
import { fitTextToWidth } from "../../src/ui/shell-markup";

const len = (s: string) => s.length;

describe("fitTextToWidth", () => {
  test("returns text unchanged when it fits", () => {
    expect(fitTextToWidth("abc", 3, len)).toBe("abc");
  });

  test("uses the longest fitting prefix plus an ellipsis", () => {
    expect(fitTextToWidth("abcdef", 4, len)).toBe("abc…");
  });

  test("trims trailing whitespace before the ellipsis", () => {
    expect(fitTextToWidth("hello world", 7, len)).toBe("hello…");
  });

  test("does not split a grapheme cluster", () => {
    const family = "👨‍👩‍👧‍👦";
    expect(fitTextToWidth(`ab${family}zz`, 14, len)).toBe(`ab${family}…`);
  });

  test("returns empty when even the ellipsis cannot fit", () => {
    expect(fitTextToWidth("abcdef", 0, len)).toBe("");
  });
});
