// ============================================================================
// links.ts — clickable text ranges: Obsidian-style `[[Page Title]]` wiki-links
// plus autodetected URLs (https?://…, www.…).
//
// Purely derived state — the text stays literal in the document; layout.ts
// re-styles the ranges and surface.ts hit-tests clicks against the same scan,
// so links light up the moment they parse (and die when they stop parsing).
// Wiki targets resolve by title at click time; URLs hand off to the OS.
// ============================================================================

export interface WikiLink {
  /** utf16 range of the whole `[[Title]]` match within the block text. */
  start: number;
  end: number;
  /** Trimmed link target (the page title between the brackets). */
  target: string;
}

export interface DocLink {
  /** utf16 range of the link text within the block. */
  start: number;
  end: number;
  /** Where the link goes — page title for wiki links; an absolute URL for
   *  `url` (`www.` targets gain an https:// scheme). */
  target: string;
  /** `wiki` opens a doc page by title; `url` hands off to the OS browser. */
  kind: "wiki" | "url";
}

const WIKI_RE = /\[\[([^[\]\n]+)\]\]/g;

// URLs run to whitespace; brackets/quotes/braces are excluded so `[[https://x]]`
// and `(see https://x)` don't over-match — trailing sentence punctuation is
// trimmed post-match. A bare `www.` requires at least domain.tld after it.
const URL_RE = /(?:https?:\/\/[^\s<>"'`[\]{}\\]+|www\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+[^\s<>"'`[\]{}\\]*)/gi;

/** Strip sentence punctuation the match's non-space tail grabbed —
 *  `(see https://x.com/a).` should link only the URL. A trailing `)` is
 *  stripped only while parens are unbalanced so wiki-style `(disambiguation)`
 *  paths survive. */
function trimUrlTail(s: string): string {
  let out = s;
  const opens = (out.match(/\(/g) ?? []).length;
  let closes = (out.match(/\)/g) ?? []).length;
  for (;;) {
    const n = out.length;
    while (out.endsWith(")") && closes > opens) { out = out.slice(0, -1); closes--; }
    while (out.length && /[.,;:!?'"’”]/.test(out[out.length - 1]!)) out = out.slice(0, -1);
    if (out.length === n) return out;
  }
}

/** All wiki-links in a block's text, in document order. */
export function wikiLinks(text: string): WikiLink[] {
  const out: WikiLink[] = [];
  WIKI_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = WIKI_RE.exec(text))) {
    const target = m[1]!.trim();
    if (!target) continue;
    out.push({ start: m.index, end: m.index + m[0].length, target });
  }
  return out;
}

/** All clickable ranges in a block's text — wiki-links plus autodetected
 *  URLs, in document order. Overlaps resolve in favor of the earlier match
 *  (a `[[wiki]]` wins over a URL inside its brackets). */
export function docLinks(text: string): DocLink[] {
  const out: DocLink[] = wikiLinks(text).map(l => ({ ...l, kind: "wiki" as const }));
  URL_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = URL_RE.exec(text))) {
    const raw = trimUrlTail(m[0]);
    if (!raw) continue;
    out.push({
      start: m.index,
      end: m.index + raw.length,
      target: /^www\./i.test(raw) ? `https://${raw}` : raw,
      kind: "url",
    });
  }
  out.sort((a, b) => a.start - b.start);
  // Drop links that start inside an earlier link's range.
  let end = -1;
  return out.filter(l => l.start >= end ? (end = l.end, true) : false);
}

/** The link whose interior contains `offset`, or null. Boundary offsets
 *  (exactly the match start/end) are excluded — they double as the caret
 *  positions adjacent to the link for editing. */
export function wikiLinkAt(text: string, offset: number): WikiLink | null {
  const links = wikiLinks(text);
  for (let i = 0; i < links.length; i++) {
    const l = links[i]!;
    if (offset > l.start && offset < l.end) return l;
    if (l.start >= offset) break;
  }
  return null;
}

/** The doc link whose interior contains `offset` — same boundary semantics
 *  as wikiLinkAt. */
export function docLinkAt(text: string, offset: number): DocLink | null {
  const links = docLinks(text);
  for (let i = 0; i < links.length; i++) {
    const l = links[i]!;
    if (offset > l.start && offset < l.end) return l;
    if (l.start >= offset) break;
  }
  return null;
}
