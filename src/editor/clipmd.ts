// ============================================================================
// clipmd.ts — markdown codec for the plain-text clipboard.
//
// The platform clipboard is plain-text only, so rich copy/paste travels as
// markdown: copy serializes the selection (block markers + inline marks,
// escaping marker-significant characters so literal text survives), paste
// parses it back into typed blocks and styled spans.
//
// Covered constructs (everything the block model can express):
//   blocks:  # h1-h3 (h4-6 → h3), -/*/• bullets, 1. numbers, - [ ] todos,
//            > quotes, > [!x] callouts, ```fenced``` code, --- dividers,
//            pipe tables (GFM header + delimiter rows → structured tables)
//   inline:  **bold** *italic* ***both*** __bold__ _italic_ ~~strike~~
//            `code` <u>underline</u> + <b>/<i>/<em>/<strong>/<s>/<del>
//            [text](url) ![img](url) <https://> autolinks
//            \* backslash escapes, &entity; decoding
// ============================================================================

import { blockText, newBlockId, takeSpansFrom, type Block, type BlockKind, type Doc, type DocPos, type Span, type SpanStyle, type TableAlign, type TextStyle } from "./model";
import { cloneBlockPayload } from "./table";

// ── Serialize ───────────────────────────────────────────────────────────────

/** Escape characters that would be reinterpreted as markdown on paste.
 *  `&` is only escaped when it already looks like an entity (so the entity
 *  survives a decode round-trip); `[`/`]` are left alone so `[[wiki]]` links
 *  stay readable. */
export function escInline(t: string): string {
  return t
    .replace(/&(?=(?:amp|lt|gt|quot|apos|nbsp|#[0-9]+|#x[0-9a-f]+);)/gi, "&amp;")
    .replace(/\\/g, "\\\\")
    .replace(/([*_~`])/g, "\\$1")
    .replace(/<(?=\/?[a-zA-Z])/g, "\\<")
    .replace(/!(?=\[[^\]\n]*\]\()/g, "\\!");
}

/** Escape a leading block-marker pattern on a content line so it reimports
 *  as literal text instead of restructuring the paste. */
export function escLineStart(line: string): string {
  return line
    .replace(/^(\s{0,3})(#{1,6})(?=\s|$)/, "$1\\$2")
    .replace(/^(\s{0,3})>/, "$1\\>")
    .replace(/^(\s{0,3})([-*+•])(?=\s|$)/, "$1\\$2")
    .replace(/^(\s{0,3})(\d{1,9})([.)])(?=\s|$)/, "$1$2\\$3")
    .replace(/^(\s{0,3})(`{3,}|~{3,})\s*$/, "$1\\$2")
    .replace(/^(\s{0,3})([-*_])(\2{2,})(\s*)$/, "$1\\$2$3$4")
    .replace(/^(\s{0,3})\[!/, "$1\\[!");
}

/** Backtick-wrap inline code — the run is one longer than any run inside. */
export function wrapCode(t: string): string {
  const runs = t.match(/`+/g) ?? [];
  const fence = "`".repeat(runs.length ? Math.max(...runs.map(r => r.length)) + 1 : 1);
  const pad = t.startsWith("`") || t.endsWith("`") || !t.trim() ? " " : "";
  return fence + pad + t + pad + fence;
}

/** Serialize one text piece (no newlines) with its inline marks. */
function wrapMarks(t: string, st: SpanStyle): string {
  if (!t) return "";
  let out = st.code ? wrapCode(t) : escInline(t);
  if (st.strikethrough) out = `~~${out}~~`;
  if (st.underline) out = `<u>${out}</u>`;
  const bold = (st.weight ?? 400) >= 700;
  if (bold && st.italic) out = `***${out}***`;
  else if (bold) out = `**${out}**`;
  else if (st.italic) out = `*${out}*`;
  return out;
}

/** Serialize inline spans to markdown (marks only, no block prefix). */
export function serializeInline(spans: Span[]): string {
  return spans.map(s =>
    s.text.split("\n").map(piece => wrapMarks(piece, s.style)).join("\n"),
  ).join("");
}

/** Serialize a within-block slice — inline marks plus line-start escapes so
 *  a fragment (e.g. literal "- text") can't turn into a block on paste. */
export function serializeFragment(spans: Span[]): string {
  return serializeInline(spans).split("\n").map(escLineStart).join("\n");
}

/** Escape cell delimiter pipes in serialized inline markdown. Backslashes are
 *  counted in the source so an already-escaped pipe stays single-escaped,
 *  while a pipe following an escaped backslash still gets its own escape. */
export function escapeTablePipes(t: string): string {
  let out = "";
  for (let i = 0; i < t.length; i++) {
    const ch = t[i]!;
    if (ch === "|") {
      let slashes = 0;
      for (let j = i - 1; j >= 0 && t[j] === "\\"; j--) slashes++;
      if (slashes % 2 === 0) out += "\\";
    }
    out += ch;
  }
  return out;
}

/** Markdown table cells are single-line in the pipe-table format. Embedded
 *  newlines collapse to spaces; delimiter pipes are escaped. */
export function serializeTableCell(spans: Span[], header = false): string {
  // The header row is structurally bold in rendered markdown tables; don't
  // noise up the source with ** around every header cell just to preserve
  // that default presentation.
  const effective = header
    ? spans.map(sp => ({
      text: sp.text,
      style: { ...sp.style, weight: sp.style.weight === 700 ? undefined : sp.style.weight },
    }))
    : spans;
  const inline = escapeTablePipes(serializeInline(effective).replace(/\s*\n\s*/g, " "));
  // Pipe-table parsing trims unescaped edge whitespace. Numeric character
  // references survive that trim and decode back to exact spaces/tabs, so
  // significant boundary whitespace round-trips instead of evaporating.
  return inline
    .replace(/^[ \t]+/, m => Array.from(m, ch => `&#${ch.charCodeAt(0)};`).join(""))
    .replace(/[ \t]+$/, m => Array.from(m, ch => `&#${ch.charCodeAt(0)};`).join(""));
}

function serializeTable(block: Block): string[] {
  const rows = block.table?.rows ?? [];
  if (rows.length === 0) return [];
  const cols = Math.max(1, ...rows.map(r => r.length));
  const cellLines = rows.map((row, ri) => Array.from({ length: cols }, (_, c) =>
    serializeTableCell(row[c]?.spans ?? [], ri === 0)));
  const delim = Array.from({ length: cols }, (_, c) => {
    const a = block.table?.align?.[c] ?? "left";
    return a === "center" ? ":---:" : a === "right" ? "---:" : "---";
  });
  const line = (cells: string[]) => `| ${cells.join(" | ")} |`;
  return [line(cellLines[0]!), line(delim), ...cellLines.slice(1).map(line)];
}

/** Serialize blocks to markdown — one line per block (quote/callout/codebody
 *  span text can carry embedded newlines, one output line each). */
export function serializeBlocks(blocks: Block[]): string {
  const lines: string[] = [];
  let nextNum = 1;
  for (const b of blocks) {
    // Quote/callout bodies sit behind a "> " prefix that already shields
    // their content from block-marker parsing — no line-start escapes there.
    const shielded = b.kind === "quote" || b.kind === "callout";
    const raw = serializeInline(b.spans).split("\n");
    const body = shielded
      ? raw.map(l => l.replace(/^(\s{0,3})\[!/, "$1\\[!"))
      : raw.map(escLineStart);
    switch (b.kind) {
      case "h1": case "h2": case "h3":
        lines.push(`${"#".repeat(b.kind === "h1" ? 1 : b.kind === "h2" ? 2 : 3)} ${body.join("\n")}`);
        break;
      case "bullet":
        lines.push(`- ${body.join("\n")}`);
        break;
      case "number": {
        const n = b.num ?? nextNum;
        lines.push(`${n}. ${body.join("\n")}`);
        nextNum = n + 1;
        break;
      }
      case "todo":
        lines.push(`- [${b.checked ? "x" : " "}] ${body.join("\n")}`);
        break;
      case "quote":
        body.forEach(l => lines.push(`> ${l}`));
        break;
      case "callout":
        lines.push("> [!callout]");
        body.forEach(l => lines.push(`> ${l}`));
        break;
      case "divider":
        lines.push("---");
        break;
      case "table":
        if (lines.length && lines[lines.length - 1] !== "") lines.push("");
        lines.push(...serializeTable(b), "");
        break;
      case "codeblock": {
        const text = blockText(b);
        const runs = text.match(/`{3,}|~{3,}/g) ?? [];
        const len = Math.max(3, ...runs.map(r => r.length + 1));
        const fence = "`".repeat(len);
        lines.push(fence + (b.lang && /^\w+$/.test(b.lang) ? b.lang : ""), ...text.split("\n"), fence);
        break;
      }
      default:
        lines.push(body.join("\n"));
        break;
    }
    if (b.kind !== "number") nextNum = 1;
  }
  while (lines.length && lines[lines.length - 1] === "") lines.pop();
  return lines.join("\n");
}

// ── Parse: inline ───────────────────────────────────────────────────────────

export interface MdSpan {
  text: string;
  /** Style delta over the paste target's base style. */
  patch: Partial<TextStyle>;
}

const MUTED_PATCH: Partial<TextStyle> = { color: [0.55, 0.55, 0.55, 1] };
const ESCAPABLE = new Set("\\`*_{}[]()#+-.!|~<>•");

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ",
};

export function decodeEntities(t: string): string {
  return t.replace(/&(amp|lt|gt|quot|apos|nbsp);|&#(\d+);|&#x([0-9a-f]+);/gi,
    (m, named: string | undefined, dec: string | undefined, hex: string | undefined) => {
      if (named) return NAMED_ENTITIES[named.toLowerCase()] ?? m;
      try {
        return String.fromCodePoint(dec ? parseInt(dec, 10) : parseInt(hex!, 16));
      } catch {
        return m;
      }
    });
}

/** Find a backtick run identical to `run` at/after `from` — CommonMark code
 *  spans close on a run of equal length. */
function findRun(text: string, run: string, from: number): number {
  let j = from;
  for (;;) {
    j = text.indexOf("`", j);
    if (j < 0) return -1;
    const m = text.slice(j).match(/^`+/)![0];
    if (m === run) return j;
    j += m.length;
  }
}

/** Find the closing delimiter for an emphasis mark opened at `from - d.len`.
 *  A closer needs a non-space, non-escaped char before it; `_`-family closers
 *  additionally can't sit inside a word (snake_case stays literal). */
function findCloser(text: string, d: string, from: number, word: boolean): number {
  let j = from;
  for (;;) {
    j = text.indexOf(d, j);
    if (j < 0) return -1;
    const prev = text[j - 1]!;
    if (prev === "\\" || /\s/.test(prev)) { j += 1; continue; }
    if (word && /\w/.test(text[j + d.length] ?? "")) { j += 1; continue; }
    return j;
  }
}

const HTML_STYLE: Record<string, Partial<TextStyle>> = {
  b: { weight: 700 }, strong: { weight: 700 },
  i: { italic: true }, em: { italic: true },
  s: { strikethrough: true }, strike: { strikethrough: true }, del: { strikethrough: true },
  u: { underline: true },
};

/** Parse inline markdown into styled segments. Recursive: marks of different
 *  types nest (`**a ~~b~~ c**` → bold + bold-strike). Single delimiter type
 *  does not nest (the first valid closer wins). */
export function parseInline(text: string, patch: Partial<TextStyle> = {}): MdSpan[] {
  const out: MdSpan[] = [];
  let buf = "";
  const flush = () => {
    if (buf) { out.push({ text: decodeEntities(buf), patch }); buf = ""; }
  };
  const inner = (t: string, p: Partial<TextStyle>) => out.push(...parseInline(t, { ...patch, ...p }));

  let i = 0;
  const n = text.length;
  while (i < n) {
    const c = text[i]!;
    if (c === "\\" && i + 1 < n && ESCAPABLE.has(text[i + 1]!)) {
      buf += text[i + 1]!;
      i += 2;
      continue;
    }
    if (c === "`") {
      const run = text.slice(i).match(/^`+/)![0];
      const close = findRun(text, run, i + run.length);
      if (close < 0) { buf += run; i += run.length; continue; }
      flush();
      let code = text.slice(i + run.length, close);
      // CommonMark strips one padding space pair around the content.
      if (code.length > 1 && code.startsWith(" ") && code.endsWith(" ") && code.trim()) {
        code = code.slice(1, -1);
      }
      out.push({ text: code, patch: { ...patch, code: true } });
      i = close + run.length;
      continue;
    }
    if (c === "!" && text[i + 1] === "[") {
      const m = text.slice(i).match(/^!\[([^\]\n]*)\]\(([^)\n]*)\)/);
      if (!m) { buf += c; i++; continue; }
      flush();
      out.push({ text: `[image: ${m[1] || "image"}]`, patch: { ...patch, ...MUTED_PATCH } });
      if (m[2]) out.push({ text: ` (${m[2]})`, patch: { ...patch, ...MUTED_PATCH } });
      i += m[0].length;
      continue;
    }
    if (c === "[") {
      const m = text.slice(i).match(/^\[([^\]\n]+)\]\(([^)\n]*)\)/);
      if (!m) { buf += c; i++; continue; }
      flush();
      inner(m[1]!, { underline: true });
      if (m[2]) out.push({ text: ` (${m[2]})`, patch: { ...patch, ...MUTED_PATCH } });
      i += m[0].length;
      continue;
    }
    if (c === "<") {
      const rest = text.slice(i);
      const auto = rest.match(/^<(https?:\/\/[^>\s]+)>/i);
      if (auto) {
        flush();
        out.push({ text: auto[1]!, patch: { ...patch, underline: true } });
        i += auto[0].length;
        continue;
      }
      const tag = rest.match(/^<([a-zA-Z][a-zA-Z0-9]*)[^>\n]*>/);
      if (tag) {
        const name = tag[1]!.toLowerCase();
        const p = HTML_STYLE[name];
        if (p) {
          const close = rest.slice(tag[0].length).match(new RegExp(`</${name}\\s*>`, "i"));
          if (close && close.index !== undefined) {
            flush();
            inner(rest.slice(tag[0].length, tag[0].length + close.index), p);
            i += tag[0].length + close.index + close[0].length;
            continue;
          }
          // Unclosed style tag — keep it literal rather than eating text.
          buf += tag[0];
          i += tag[0].length;
          continue;
        }
        if (name === "br") buf += " ";
        i += tag[0].length; // other tag — drop it
        continue;
      }
      const closeTag = rest.match(/^<\/[a-zA-Z][^>\n]*>/);
      if (closeTag) { i += closeTag[0].length; continue; }
      buf += c;
      i++;
      continue;
    }
    if (c === "*" || c === "_" || (c === "~" && text[i + 1] === "~")) {
      const d = c === "~" ? "~~"
        : (text.slice(i).match(c === "*" ? /^\*+/ : /^_+/)![0]).slice(0, 3);
      const word = d[0] === "_";
      const after = text[i + d.length];
      const before = i > 0 ? text[i - 1]! : "";
      // Opener flanking: followed by non-space; `_` can't open inside a word.
      if (after !== undefined && !/\s/.test(after) && !(word && /\w/.test(before))) {
        const close = findCloser(text, d, i + d.length, word);
        if (close >= 0) {
          flush();
          const p: Partial<TextStyle> = d.length === 3 ? { weight: 700, italic: true }
            : d === "~~" ? { strikethrough: true }
            : d.length === 2 ? { weight: 700 } : { italic: true };
          inner(text.slice(i + d.length, close), p);
          i = close + d.length;
          continue;
        }
      }
      buf += d;
      i += d.length;
      continue;
    }
    buf += c;
    i++;
  }
  flush();
  return out;
}

// ── Parse: blocks ───────────────────────────────────────────────────────────

export interface MdTableCell {
  spans: MdSpan[];
}

export interface MdTableData {
  rows: MdTableCell[][];
  align: TableAlign[];
}

export interface MdItem {
  kind: BlockKind;
  spans: MdSpan[];
  checked?: boolean;
  num?: number;
  lang?: string;
  table?: MdTableData;
  /** True when the item came from a ``` fence. */
  fenced?: boolean;
}

const FENCE_RE = /^\s{0,3}(`{3,}|~{3,})(\w*)\s*$/;
const CALLOUT_RE = /^\s{0,3}>\s*\[!(\w+)\]\s?(.*)$/;
const QUOTE_RE = /^\s{0,3}>\s?(.*)$/;
const HEAD_RE = /^\s{0,3}(#{1,6})(?:\s+|$)(.*)$/;
const TODO_RE = /^\s{0,3}[-*+•]\s+\[([ xX])\]\s*(.*)$/;
const BULLET_RE = /^\s{0,3}[-*+•](?:\s+|$)(.*)$/;
const NUMBER_RE = /^\s{0,3}(\d{1,9})[.)](?:\s+|$)(.*)$/;
const DIVIDER_RE = /^\s{0,3}([-*_])\1{2,}\s*$/;

/** Split one pipe-table row on unescaped pipes. Outer pipes are optional;
 *  escaped pipes remain in the cell text so parseInline decodes them later. */
export function splitTableRow(line: string): string[] | null {
  if (/^(?: {4}|\t)/.test(line)) return null;
  const trimmed = line.trim();
  if (!trimmed.includes("|")) return null;
  const raw: string[] = [];
  let buf = "";
  let escaped = false;
  let pipes = 0;
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i]!;
    if (escaped) {
      buf += ch;
      escaped = false;
      continue;
    }
    if (ch === "\\") {
      buf += ch;
      escaped = true;
      continue;
    }
    if (ch === "|") {
      raw.push(buf);
      buf = "";
      pipes++;
      continue;
    }
    buf += ch;
  }
  raw.push(buf);
  if (pipes === 0) return null;
  let trailingSlashes = 0;
  for (let i = trimmed.length - 2; i >= 0 && trimmed[i] === "\\"; i--) trailingSlashes++;
  const trailingOuterPipe = trimmed.endsWith("|") && trailingSlashes % 2 === 0;
  if (trimmed.startsWith("|") && raw[0]?.trim() === "") raw.shift();
  if (trailingOuterPipe && raw[raw.length - 1]?.trim() === "") raw.pop();
  const cells = raw.map(c => c.trim());
  // One-column rows are still rows when the leading outer pipe disambiguates
  // them, even if the closing pipe was omitted (or the final pipe is escaped
  // cell content rather than a delimiter).
  return cells.length >= 2 || (trimmed.startsWith("|") && cells.length === 1) ? cells : null;
}

function parseTableDelimiter(line: string): TableAlign[] | null {
  const cells = splitTableRow(line);
  if (!cells) return null;
  const align: TableAlign[] = [];
  for (const cell of cells) {
    const compact = cell.replace(/\s+/g, "");
    if (!/^:?-+:?$/.test(compact)) return null;
    align.push(compact.startsWith(":") && compact.endsWith(":") ? "center"
      : compact.endsWith(":") ? "right" : "left");
  }
  return align;
}

function tableCellSource(text: string): string {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === "|") {
      let slashes = 0;
      for (let j = out.length - 1; j >= 0 && out[j] === "\\"; j--) slashes++;
      if (slashes % 2 === 1) out = out.slice(0, -1);
    }
    out += ch;
  }
  return out;
}

function parseTableCell(text: string, header: boolean): MdTableCell {
  const spans = parseInline(tableCellSource(text));
  if (!header) return { spans };
  return {
    spans: spans.map(s => ({
      text: s.text,
      patch: { weight: 700, ...s.patch },
    })),
  };
}

/** Strict whole-text pipe-table parse: the text must be exactly one table —
 *  header, delimiter, and nothing but table rows (outer blank lines
 *  tolerated). Returns null when any line falls outside the grid or a row is
 *  wider than the header (GFM would drop those cells — unacceptable for a
 *  silent migration). Unlike the greedy scan in parseMarkdownBlocks this
 *  never partially matches, which makes it safe for recognizing legacy
 *  codeblocks that hold a pasted markdown table. */
export function parsePipeTableText(text: string): MdTableData | null {
  const lines = text.split("\n");
  while (lines.length > 0 && !lines[0]!.trim()) lines.shift();
  while (lines.length > 0 && !lines[lines.length - 1]!.trim()) lines.pop();
  if (lines.length < 2) return null;
  const header = splitTableRow(lines[0]!);
  const align = header ? parseTableDelimiter(lines[1]!) : null;
  if (!header || !align || header.length !== align.length) return null;
  const cols = header.length;
  const rows: MdTableCell[][] = [header.map(cell => parseTableCell(cell, true))];
  for (let i = 2; i < lines.length; i++) {
    const cells = splitTableRow(lines[i]!);
    if (!cells || cells.length > cols) return null;
    const normalized = Array.from({ length: cols }, (_, c) => cells[c] ?? "");
    rows.push(normalized.map(cell => parseTableCell(cell, false)));
  }
  return { rows, align };
}

/** Legacy storage migration: before tables were a block kind, pasted
 *  markdown tables were stored as plain codeblocks holding the pipe source.
 *  Rewrite any lang-less codeblock whose entire text is exactly one pipe
 *  table into a real table block. A language tag skips the block — fenced
 *  source with a declared language is deliberate example code, not a legacy
 *  paste. Mutates `doc`; returns true when any block migrated. */
export function migrateLegacyTableCodeblocks(doc: Doc): boolean {
  let changed = false;
  for (let i = 0; i < doc.blocks.length; i++) {
    const b = doc.blocks[i]!;
    if (b.kind !== "codeblock" || b.lang) continue;
    const parsed = parsePipeTableText(blockText(b));
    if (!parsed) continue;
    b.kind = "table";
    b.spans = [];
    delete b.lang;
    b.table = {
      align: [...parsed.align],
      rows: parsed.rows.map(row => row.map(cell => ({
        spans: cell.spans.filter(s => s.text).map(s => ({ text: s.text, style: { ...s.patch } })),
      }))),
    };
    changed = true;
  }
  return changed;
}

/** Markdown source → block items. Every nonblank line maps to exactly one
 *  item; blank lines are skipped (they're block spacing, not content). */
export function parseMarkdownBlocks(text: string): MdItem[] {
  const lines = text.split("\n");
  const items: MdItem[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    const fence = line.match(FENCE_RE);
    if (fence) {
      const ch = fence[1]![0] === "`" ? "`" : "~";
      const close = new RegExp(`^\\s{0,3}${ch === "`" ? "`" : "~"}{${fence[1]!.length},}\\s*$`);
      const body: string[] = [];
      i++;
      while (i < lines.length && !close.test(lines[i]!)) body.push(lines[i++]!);
      i++; // consume the closer (or run off the end)
      const t = body.join("\n");
      items.push({
        kind: "codeblock", lang: fence[2] || "", fenced: true,
        spans: t ? [{ text: t, patch: {} }] : [],
      });
      continue;
    }
    const header = splitTableRow(line);
    const align = header && i + 1 < lines.length ? parseTableDelimiter(lines[i + 1]!) : null;
    if (header && align && header.length === align.length) {
      const cols = header.length;
      const rows: MdTableCell[][] = [
        header.map(cell => parseTableCell(cell, true)),
      ];
      i += 2;
      while (i < lines.length) {
        const cells = splitTableRow(lines[i]!);
        if (!cells) break;
        const normalized = Array.from({ length: cols }, (_, c) => cells[c] ?? "");
        rows.push(normalized.map(cell => parseTableCell(cell, false)));
        i++;
      }
      items.push({ kind: "table", spans: [], table: { rows, align } });
      continue;
    }
    const cal = line.match(CALLOUT_RE);
    if (cal) {
      const body: string[] = cal[2] ? [cal[2]] : [];
      i++;
      for (; i < lines.length;) {
        const q = lines[i]!.match(QUOTE_RE);
        if (!q || CALLOUT_RE.test(lines[i]!)) break;
        body.push(q[1]!);
        i++;
      }
      items.push({ kind: "callout", spans: parseInline(body.join("\n")) });
      continue;
    }
    const q = line.match(QUOTE_RE);
    if (q) {
      const body: string[] = [q[1]!];
      i++;
      for (; i < lines.length;) {
        const nq = lines[i]!.match(QUOTE_RE);
        if (!nq || CALLOUT_RE.test(lines[i]!)) break;
        body.push(nq[1]!);
        i++;
      }
      items.push({ kind: "quote", spans: parseInline(body.join("\n")) });
      continue;
    }
    const h = line.match(HEAD_RE);
    if (h) {
      items.push({ kind: h[1]!.length === 1 ? "h1" : h[1]!.length === 2 ? "h2" : "h3", spans: parseInline(h[2]!) });
      i++;
      continue;
    }
    const td = line.match(TODO_RE);
    if (td) {
      items.push({ kind: "todo", checked: td[1]!.toLowerCase() === "x", spans: parseInline(td[2]!) });
      i++;
      continue;
    }
    const bu = line.match(BULLET_RE);
    if (bu) {
      items.push({ kind: "bullet", spans: parseInline(bu[1]!) });
      i++;
      continue;
    }
    const nu = line.match(NUMBER_RE);
    if (nu) {
      items.push({ kind: "number", num: parseInt(nu[1]!, 10) || 1, spans: parseInline(nu[2]!) });
      i++;
      continue;
    }
    if (DIVIDER_RE.test(line)) {
      items.push({ kind: "divider", spans: [] });
      i++;
      continue;
    }
    if (!line.trim()) {
      i++;
      continue;
    }
    items.push({ kind: "paragraph", spans: parseInline(line) });
    i++;
  }
  return items;
}

/** Gated parse for paste: returns items only when the text actually reads as
 *  markdown — i.e. parsing produced typed blocks, styled spans, or text that
 *  differs from verbatim lines (escapes, entities, dropped tags). Plain
 *  prose returns null so paste stays a literal text insert. */
export function markdownToItems(text: string): MdItem[] | null {
  const items = parseMarkdownBlocks(text);
  if (items.length === 0) return null;
  const verbatim = text.split("\n").filter(l => l.trim() !== "").join("\n");
  const flat = items.map(it => it.spans.map(s => s.text).join("")).join("\n");
  const changed = items.some(it => it.kind !== "paragraph" || it.spans.some(s => Object.keys(s.patch).length > 0));
  return changed || flat !== verbatim ? items : null;
}

// ── Paste merge ─────────────────────────────────────────────────────────────

/** Build a real Block from a parsed item — parsed style patches compose
 *  over the paste target's base style. */
export function itemToBlock(it: MdItem, base: SpanStyle): Block {
  const styleSpans = (spans: MdSpan[]): Span[] =>
    spans.filter(s => s.text).map(s => ({ text: s.text, style: { ...base, ...s.patch } }));
  return {
    id: newBlockId(),
    kind: it.kind,
    checked: it.checked,
    num: it.num,
    lang: it.lang,
    spans: styleSpans(it.spans),
    table: it.table ? {
      align: [...it.table.align],
      rows: it.table.rows.map(row => row.map(cell => ({ spans: styleSpans(cell.spans) }))),
    } : undefined,
  };
}

/** Insert blocks at the caret: the first block merges into the caret block
 *  (adopting its kind if the caret block is empty), the rest splice in below
 *  with kinds/spans intact; the caret's old tail follows the last inserted
 *  block. Mutates `blocks`; returns the new caret position. */
export function mergeBlocksAtCaret(blocks: Block[], caret: DocPos, items: Block[]): DocPos {
  const b = blocks[caret.block];
  if (!b || items.length === 0) return caret;
  const cloneSpans = (ss: Span[]): Span[] => ss.map(s => ({ text: s.text, style: { ...s.style } }));
  const copyPayload = (dst: Block, src: Block) => {
    cloneBlockPayload(src, dst);
  };
  const cloneBlock = (src: Block): Block => {
    const out: Block = { id: newBlockId(), kind: src.kind, spans: cloneSpans(src.spans) };
    copyPayload(out, src);
    return out;
  };
  const first = items[0]!;

  // Tables are atomic structure: they can't be concatenated into the caret
  // block's inline text. Split surrounding prose around the grid instead —
  // head stays in the original block, the table goes below it, any following
  // pasted blocks go below the table, and the caret's original tail resumes
  // after everything inserted.
  if (first.kind === "table") {
    const tail = takeSpansFrom(b, caret.offset);
    let tableIndex = caret.block;
    if (blockText(b).length === 0) {
      b.kind = "table";
      b.spans = [];
      copyPayload(b, first);
    } else {
      const table = cloneBlock(first);
      blocks.splice(caret.block + 1, 0, table);
      tableIndex = caret.block + 1;
    }
    const rest = items.slice(1).map(cloneBlock);
    blocks.splice(tableIndex + 1, 0, ...rest);
    if (tail.length > 0) {
      if (rest.length > 0) {
        const last = rest[rest.length - 1]!;
        if (last.kind === "table" || last.kind === "divider") {
          // Atomic blocks can't carry the caret block's tail as inline text.
          // Give that tail its own paragraph instead of hiding it in spans
          // the atomic renderer/serializer ignores.
          blocks.splice(tableIndex + rest.length + 1, 0,
            { id: newBlockId(), kind: "paragraph", spans: tail });
          return { block: tableIndex + rest.length + 1, offset: 0 };
        }
        const endOff = blockText(last).length;
        last.spans.push(...tail);
        return { block: tableIndex + rest.length, offset: endOff };
      }
      blocks.splice(tableIndex + 1, 0, { id: newBlockId(), kind: "paragraph", spans: tail });
      return { block: tableIndex + 1, offset: 0 };
    }
    if (rest.length > 0) {
      const last = rest[rest.length - 1]!;
      return { block: tableIndex + rest.length, offset: blockText(last).length };
    }
    return { block: tableIndex, offset: 0 };
  }

  const firstLen = blockText(first).length;
  let pos: DocPos;
  if (first.kind !== "paragraph" && blockText(b).length === 0) {
    b.kind = first.kind;
    copyPayload(b, first);
    b.spans = cloneSpans(first.spans);
    pos = { block: caret.block, offset: firstLen };
  } else {
    const tail = takeSpansFrom(b, caret.offset);
    b.spans.push(...cloneSpans(first.spans), ...tail);
    pos = { block: caret.block, offset: caret.offset + firstLen };
  }
  if (items.length > 1) {
    const tail = takeSpansFrom(b, pos.offset);
    const mid: Block[] = items.slice(1).map(cloneBlock);
    const last = mid[mid.length - 1]!;
    blocks.splice(caret.block + 1, 0, ...mid);
    if (tail.length > 0 && (last.kind === "table" || last.kind === "divider")) {
      // Same atomic-tail rule as a leading table paste: structural blocks
      // don't have writable inline spans, so the tail becomes a paragraph.
      blocks.splice(caret.block + mid.length + 1, 0,
        { id: newBlockId(), kind: "paragraph", spans: tail });
      pos = { block: caret.block + mid.length + 1, offset: 0 };
    } else {
      const endOff = blockText(last).length;
      last.spans.push(...tail);
      pos = { block: caret.block + mid.length, offset: endOff };
    }
  }
  return pos;
}
