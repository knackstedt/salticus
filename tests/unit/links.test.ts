// ============================================================================
// links.test.ts — wiki-link scan plus URL autodetection: range reporting,
// trailing-punctuation trims, www. scheme synthesis, overlap precedence,
// and the interior-only hit test used by click-follow.
// ============================================================================

import { describe, expect, test } from "bun:test";
import { docLinkAt, docLinks, wikiLinkAt, wikiLinks } from "../../src/editor/links";

const kinds = (text: string) => docLinks(text).map(l => `${l.kind}:${text.slice(l.start, l.end)}`);

describe("wiki links", () => {
  test("multiple links report whole-match ranges", () => {
    const t = "see [[Alpha]] and [[Beta Page]]";
    expect(wikiLinks(t)).toEqual([
      { start: 4, end: 13, target: "Alpha" },
      { start: 18, end: 31, target: "Beta Page" },
    ]);
  });

  test("empty target is not a link", () => {
    expect(wikiLinks("x [[  ]] y")).toEqual([]);
  });
});

describe("url detection", () => {
  test("http(s) and www. ranges", () => {
    expect(kinds("go to https://example.com/a?b=c now")).toEqual(["url:https://example.com/a?b=c"]);
    expect(kinds("go to http://localhost:3000/x now")).toEqual(["url:http://localhost:3000/x"]);
    expect(kinds("go to www.example.com/a now")).toEqual(["url:www.example.com/a"]);
  });

  test("www. targets gain an https:// scheme", () => {
    expect(docLinks("see www.example.com")).toEqual([
      { start: 4, end: 19, target: "https://www.example.com", kind: "url" },
    ]);
    expect(docLinks("see https://example.com")[0]!.target).toBe("https://example.com");
  });

  test("www. requires a domain.tld", () => {
    expect(docLinks("visit www. today")).toEqual([]);
    expect(docLinks("visit www.foo today")).toEqual([]);
  });

  test("trailing sentence punctuation is trimmed", () => {
    expect(kinds("see https://a.com.")).toEqual(["url:https://a.com"]);
    expect(kinds("see https://a.com/x, then")).toEqual(["url:https://a.com/x"]);
    expect(kinds("(see https://a.com/x)")).toEqual(["url:https://a.com/x"]);
    expect(kinds("(see https://a.com/x).")).toEqual(["url:https://a.com/x"]);
    expect(kinds("try https://a.com/x!")).toEqual(["url:https://a.com/x"]);
  });

  test("balanced trailing parens survive", () => {
    expect(kinds("https://en.wikipedia.org/wiki/A_(b)")).toEqual(["url:https://en.wikipedia.org/wiki/A_(b)"]);
  });

  test("URL inside brackets/quotes does not over-match", () => {
    expect(kinds(`<https://a.com/x>`)).toEqual(["url:https://a.com/x"]);
    expect(kinds(`"https://a.com/x"`)).toEqual(["url:https://a.com/x"]);
    expect(kinds(`[t](https://a.com/x)`)).toEqual(["url:https://a.com/x"]);
  });

  test("URL inside a wiki link yields to the wiki range", () => {
    const ls = docLinks("x [[https://a.com]] y");
    expect(ls).toEqual([{ start: 2, end: 19, target: "https://a.com", kind: "wiki" }]);
  });

  test("adjacent links stay separate", () => {
    expect(kinds("https://a.com https://b.com")).toEqual(["url:https://a.com", "url:https://b.com"]);
  });
});

describe("hit tests", () => {
  test("interior only — boundaries are caret positions", () => {
    const t = "see https://a.com ok";
    expect(docLinkAt(t, 4)).toBeNull();   // exactly the start
    expect(docLinkAt(t, 5)?.kind).toBe("url");
    expect(docLinkAt(t, 17)).toBeNull();  // exactly the end
    expect(docLinkAt(t, 19)).toBeNull();
    expect(docLinkAt(t, 4 + 3)?.target).toBe("https://a.com");
  });

  test("wikiLinkAt still matches interior offsets", () => {
    const t = "x [[Page]] y";
    expect(wikiLinkAt(t, 5)?.target).toBe("Page");
    expect(wikiLinkAt(t, 2)).toBeNull();
  });
});
