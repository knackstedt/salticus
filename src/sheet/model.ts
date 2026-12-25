import type { Rgba } from "../text/gpu-text";
import { newId } from "../app/store";
import { normalizeRichSpans, richSpansText, type RichInlineSpan, type RichInlineStyle } from "../text/rich-edit";

export type SheetAlign = "left" | "center" | "right";
export type SheetNumberFormat = "auto" | "text" | "number" | "currency" | "percent" | "date";
export type SheetChartType = "line" | "bar" | "area" | "pie" | "scatter";

export interface SheetCellStyle {
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  strike?: boolean;
  color?: Rgba;
  bg?: Rgba;
  align?: SheetAlign;
  format?: SheetNumberFormat;
  fontSize?: number;
}

export interface SheetCell {
  /** Plain-text/formula source. When `spans` is present it partitions this
   *  string exactly and carries inline WYSIWYG formatting. */
  v?: string;
  spans?: RichInlineSpan[];
  style?: SheetCellStyle;
}

export interface SheetColumnMeta {
  width?: number;
  hidden?: boolean;
}

export interface SheetRowMeta {
  height?: number;
  hidden?: boolean;
}

export interface SheetRange {
  r0: number;
  c0: number;
  r1: number;
  c1: number;
}

export interface SheetChartSource {
  kind: "range" | "kanban";
  sheet?: string;
  range?: string;
  pageId?: string;
  metric?: "cards" | "completed" | "tags";
}

export interface SheetChart {
  id: string;
  type: SheetChartType;
  title: string;
  x: number;
  y: number;
  w: number;
  h: number;
  source: SheetChartSource;
}

export interface Sheet {
  id: string;
  name: string;
  cells: Record<string, SheetCell>;
  rowCount: number;
  colCount: number;
  cols?: Record<number, SheetColumnMeta>;
  rows?: Record<number, SheetRowMeta>;
  freezeRows: number;
  freezeCols: number;
  charts: SheetChart[];
}

export interface SpreadsheetContent {
  v: 1;
  sheets: Sheet[];
  activeSheet: number;
}

export interface ClipboardMatrix {
  cells: Array<Array<{ v: string; spans?: RichInlineSpan[]; style?: SheetCellStyle }>>;
  cut?: boolean;
  /** Source top-left — used to make pasted relative formula references act
   *  like spreadsheet copy/paste rather than verbatim text duplication. */
  baseRow?: number;
  baseCol?: number;
}

export const DEFAULT_COL_W = 96;
export const DEFAULT_ROW_H = 26;
export const MAX_ROWS = 1000;
export const MAX_COLS = 128;

export function cellKey(row: number, col: number): string {
  return `${row},${col}`;
}

export function parseCellKey(key: string): { row: number; col: number } {
  const comma = key.indexOf(",");
  return { row: Number(key.slice(0, comma)) || 0, col: Number(key.slice(comma + 1)) || 0 };
}

export function colName(index: number): string {
  let n = index + 1;
  let out = "";
  for (; n > 0;) {
    const rem = (n - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

export function colIndex(name: string): number {
  let n = 0;
  const clean = name.trim().toUpperCase().replace(/[^A-Z]/g, "");
  for (let i = 0; i < clean.length; i++) n = n * 26 + clean.charCodeAt(i) - 64;
  return n - 1;
}

export function a1(row: number, col: number): string {
  return `${colName(col)}${row + 1}`;
}

export function parseA1(ref: string): { row: number; col: number } | null {
  const m = /^\$?([A-Za-z]+)\$?([0-9]+)$/.exec(ref.trim());
  if (!m) return null;
  return { row: Math.max(0, Number(m[2]) - 1), col: colIndex(m[1]!) };
}

export function normalizeRange(range: SheetRange): SheetRange {
  return {
    r0: Math.min(range.r0, range.r1),
    c0: Math.min(range.c0, range.c1),
    r1: Math.max(range.r0, range.r1),
    c1: Math.max(range.c0, range.c1),
  };
}

export function parseRange(text: string): SheetRange | null {
  const parts = text.trim().split(":");
  if (parts.length === 1) {
    const one = parseA1(parts[0]!);
    return one ? { r0: one.row, c0: one.col, r1: one.row, c1: one.col } : null;
  }
  if (parts.length !== 2) return null;
  const a = parseA1(parts[0]!);
  const b = parseA1(parts[1]!);
  return a && b ? normalizeRange({ r0: a.row, c0: a.col, r1: b.row, c1: b.col }) : null;
}

export function rangeName(range: SheetRange): string {
  const r = normalizeRange(range);
  const a = a1(r.r0, r.c0);
  const b = a1(r.r1, r.c1);
  return a === b ? a : `${a}:${b}`;
}

/** Shift local A1 references in a formula by a cell delta. References behind
 *  `!` (sheet/cross-document qualifiers), inside string literals, and the
 *  absolute half of `$A$1`-style references stay fixed. */
export function translateFormulaRefs(formula: string, dr: number, dc: number): string {
  if (!formula.startsWith("=") || (!dr && !dc)) return formula;
  let out = "";
  let quoted = false;
  for (let i = 0; i < formula.length;) {
    const ch = formula[i]!;
    if (ch === "\"") {
      quoted = formula[i + 1] === "\"" && quoted ? quoted : !quoted;
      if (formula[i + 1] === "\"" && quoted) {
        out += "\"\"";
        i += 2;
        continue;
      }
      out += ch;
      i++;
      continue;
    }
    if (!quoted && (ch === "$" || /[A-Za-z]/.test(ch))) {
      const rest = formula.slice(i);
      const m = /^(\$?)([A-Za-z]{1,3})(\$?)([0-9]+)/.exec(rest);
      if (m) {
        const end = i + m[0].length;
        const before = formula[i - 1] ?? "";
        const after = formula[end] ?? "";
        const plausibleCell = after !== "(" && !/[A-Za-z0-9_.]/.test(after) && before !== "!" && !/[A-Za-z0-9_.]/.test(before);
        if (plausibleCell) {
          const colAbs = m[1] === "$";
          const rowAbs = m[3] === "$";
          const col = colIndex(m[2]!);
          const row = Number(m[4]) - 1;
          const nc = colAbs ? col : col + dc;
          const nr = rowAbs ? row : row + dr;
          if (nr >= 0 && nc >= 0 && nr < MAX_ROWS && nc < MAX_COLS) {
            out += `${colAbs ? "$" : ""}${colName(nc)}${rowAbs ? "$" : ""}${nr + 1}`;
          } else {
            out += "#REF!";
          }
          i = end;
          continue;
        }
      }
    }
    out += ch;
    i++;
  }
  return out;
}

export function newSheet(name = "Sheet1", rowCount = 100, colCount = 26): Sheet {
  return {
    id: newId("sheet"),
    name,
    cells: {},
    rowCount,
    colCount,
    cols: {},
    rows: {},
    freezeRows: 1,
    freezeCols: 0,
    charts: [],
  };
}

export function emptySpreadsheet(): SpreadsheetContent {
  return { v: 1, sheets: [newSheet()], activeSheet: 0 };
}

function normRgba(raw: unknown): Rgba | undefined {
  return Array.isArray(raw) && raw.length === 4 && raw.every(v => Number.isFinite(Number(v)))
    ? [Number(raw[0]), Number(raw[1]), Number(raw[2]), Number(raw[3])] as Rgba
    : undefined;
}

function normInlineStyle(raw: unknown): RichInlineStyle | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const src = raw as RichInlineStyle;
  const out: RichInlineStyle = {};
  if (src.family === "inter" || src.family === "jetbrains" || src.family === "hand") out.family = src.family;
  if (Number.isFinite(src.weight)) out.weight = Math.max(100, Math.min(900, Number(src.weight)));
  if (typeof src.italic === "boolean") out.italic = src.italic;
  if (Number.isFinite(src.sizePx)) out.sizePx = Math.max(4, Math.min(96, Number(src.sizePx)));
  const color = normRgba(src.color);
  if (color) out.color = color;
  const highlight = normRgba(src.highlight);
  if (highlight) out.highlight = highlight;
  if (typeof src.code === "boolean") out.code = src.code;
  if (typeof src.underline === "boolean") out.underline = src.underline;
  if (typeof src.strikethrough === "boolean") out.strikethrough = src.strikethrough;
  return Object.keys(out).length ? out : undefined;
}

export function cloneCellSpans(spans: RichInlineSpan[] | undefined): RichInlineSpan[] | undefined {
  return spans?.map(span => ({
    text: span.text,
    style: span.style ? { ...span.style } : undefined,
  }));
}

function normalizeCellSpans(raw: unknown, text: string): RichInlineSpan[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const spans = normalizeRichSpans(raw.map((span) => ({
    text: typeof span?.text === "string" ? span.text : "",
    style: normInlineStyle(span?.style),
  })));
  if (richSpansText(spans) !== text) return undefined;
  return spans.some(span => span.style) ? spans : undefined;
}

export function normalizeSpreadsheet(data: unknown): SpreadsheetContent {
  const raw = data as Partial<SpreadsheetContent> | undefined;
  const sheets = Array.isArray(raw?.sheets) && raw!.sheets.length
    ? raw!.sheets.map((s, i) => normalizeSheet(s, i))
    : [newSheet()];
  const activeSheet = Math.max(0, Math.min(sheets.length - 1, Number(raw?.activeSheet) || 0));
  return { v: 1, sheets, activeSheet };
}

function normalizeSheet(raw: Partial<Sheet>, index: number): Sheet {
  const base = newSheet(raw?.name || `Sheet${index + 1}`,
    Math.max(1, Math.min(MAX_ROWS, Number(raw?.rowCount) || 100)),
    Math.max(1, Math.min(MAX_COLS, Number(raw?.colCount) || 26)));
  base.id = raw?.id || base.id;
  base.cells = {};
  Object.entries(raw?.cells ?? {}).forEach(([key, cell]) => {
    const at = parseCellKey(key);
    if (at.row < 0 || at.col < 0 || at.row >= base.rowCount || at.col >= base.colCount) return;
    const v = typeof cell?.v === "string" ? cell.v : cell?.v == null ? "" : String(cell.v);
    const out: SheetCell = { v };
    const spans = normalizeCellSpans(cell?.spans, v);
    if (spans && !v.startsWith("=")) out.spans = spans;
    if (cell?.style && typeof cell.style === "object") out.style = { ...cell.style };
    if (v || out.style) base.cells[cellKey(at.row, at.col)] = out;
  });
  base.cols = { ...raw?.cols };
  base.rows = { ...raw?.rows };
  base.freezeRows = Math.max(0, Math.min(base.rowCount, Number(raw?.freezeRows) || 0));
  base.freezeCols = Math.max(0, Math.min(base.colCount, Number(raw?.freezeCols) || 0));
  base.charts = Array.isArray(raw?.charts) ? raw!.charts.map((chart) => ({
    id: chart.id || newId("chart"),
    type: chart.type === "bar" || chart.type === "area" || chart.type === "pie" || chart.type === "scatter" ? chart.type : "line",
    title: chart.title || "Chart",
    x: Number(chart.x) || 0,
    y: Number(chart.y) || 0,
    w: Math.max(160, Number(chart.w) || 420),
    h: Math.max(120, Number(chart.h) || 280),
    source: { ...(chart.source ?? { kind: "range", range: "A1:B2" }) },
  })) : [];
  return base;
}

export function activeSheet(book: SpreadsheetContent): Sheet {
  return book.sheets[Math.max(0, Math.min(book.sheets.length - 1, book.activeSheet))]!;
}

export function getCell(sheet: Sheet, row: number, col: number): SheetCell | undefined {
  return sheet.cells[cellKey(row, col)];
}

export function ensureCell(sheet: Sheet, row: number, col: number): SheetCell {
  const key = cellKey(row, col);
  let cell = sheet.cells[key];
  if (!cell) {
    cell = {};
    sheet.cells[key] = cell;
  }
  return cell;
}

export function setCellInput(sheet: Sheet, row: number, col: number, value: string): void {
  const key = cellKey(row, col);
  const old = sheet.cells[key];
  if (!value && !old?.style) delete sheet.cells[key];
  else if (old) {
    old.v = value;
    delete old.spans;
  } else sheet.cells[key] = { v: value };
  sheet.rowCount = Math.max(sheet.rowCount, Math.min(MAX_ROWS, row + 1));
  sheet.colCount = Math.max(sheet.colCount, Math.min(MAX_COLS, col + 1));
}

/** Commit a WYSIWYG inline-edited cell. The concatenated span text remains
 *  `v` for formulas, chart data, search, copy/paste interop, and caret offsets. */
export function setCellRich(sheet: Sheet, row: number, col: number, spans: RichInlineSpan[]): void {
  const normalized = normalizeRichSpans(spans);
  const value = richSpansText(normalized);
  const key = cellKey(row, col);
  const old = sheet.cells[key];
  const rich = !value.startsWith("=") && normalized.some(span => span.style) ? normalized : undefined;
  if (!value && !old?.style) delete sheet.cells[key];
  else if (old) {
    old.v = value;
    if (rich) old.spans = cloneCellSpans(rich);
    else delete old.spans;
  } else {
    sheet.cells[key] = { v: value, spans: cloneCellSpans(rich) };
  }
  sheet.rowCount = Math.max(sheet.rowCount, Math.min(MAX_ROWS, row + 1));
  sheet.colCount = Math.max(sheet.colCount, Math.min(MAX_COLS, col + 1));
}

export function styleSelection(sheet: Sheet, range: SheetRange, patch: SheetCellStyle): void {
  const r = normalizeRange(range);
  for (let row = r.r0; row <= r.r1; row++) {
    for (let col = r.c0; col <= r.c1; col++) {
      const cell = ensureCell(sheet, row, col);
      cell.style = { ...cell.style, ...patch };
      const style = cell.style;
      if (style) Object.keys(style).forEach((key) => {
        const k = key as keyof SheetCellStyle;
        if (style[k] === undefined) delete style[k];
      });
      if (!cell.v && cell.style && Object.keys(cell.style).length === 0) delete sheet.cells[cellKey(row, col)];
    }
  }
}

export function clearRange(sheet: Sheet, range: SheetRange, includeStyle = false): void {
  const r = normalizeRange(range);
  for (let row = r.r0; row <= r.r1; row++) {
    for (let col = r.c0; col <= r.c1; col++) {
      const key = cellKey(row, col);
      const cell = sheet.cells[key];
      if (!cell) continue;
      delete cell.v;
      delete cell.spans;
      if (includeStyle) delete cell.style;
      if (!cell.v && !cell.style) delete sheet.cells[key];
    }
  }
}

export function copyRange(sheet: Sheet, range: SheetRange, cut = false): ClipboardMatrix {
  const r = normalizeRange(range);
  const cells: ClipboardMatrix["cells"] = [];
  for (let row = r.r0; row <= r.r1; row++) {
    const outRow: ClipboardMatrix["cells"][number] = [];
    for (let col = r.c0; col <= r.c1; col++) {
      const cell = getCell(sheet, row, col);
      outRow.push({
        v: cell?.v ?? "",
        spans: cloneCellSpans(cell?.spans),
        style: cell?.style ? { ...cell.style } : undefined,
      });
    }
    cells.push(outRow);
  }
  return { cells, cut, baseRow: r.r0, baseCol: r.c0 };
}

export function pasteMatrix(sheet: Sheet, row: number, col: number, matrix: ClipboardMatrix | string[][]): void {
  const rows = Array.isArray(matrix) ? matrix : matrix.cells;
  rows.forEach((sourceRow, ri) => {
    sourceRow.forEach((source, ci) => {
      const r = row + ri;
      const c = col + ci;
      if (r < 0 || c < 0 || r >= MAX_ROWS || c >= MAX_COLS) return;
      let value = typeof source === "string" ? source : source.v;
      if (!Array.isArray(matrix) && typeof value === "string" && value.startsWith("=")) {
        value = translateFormulaRefs(value, row - (matrix.baseRow ?? row), col - (matrix.baseCol ?? col));
      }
      const key = cellKey(r, c);
      const old = sheet.cells[key];
      if (!value && !(typeof source !== "string" && source.style) && !old?.style) delete sheet.cells[key];
      else {
        const next: SheetCell = { v: value };
        if (typeof source !== "string" && source.spans && !value.startsWith("=")) {
          const spans = cloneCellSpans(source.spans);
          if (spans && richSpansText(spans) === value) next.spans = spans;
        }
        if (typeof source !== "string" && source.style) next.style = { ...source.style };
        else if (old?.style) next.style = { ...old.style };
        sheet.cells[key] = next;
      }
      sheet.rowCount = Math.max(sheet.rowCount, Math.min(MAX_ROWS, r + 1));
      sheet.colCount = Math.max(sheet.colCount, Math.min(MAX_COLS, c + 1));
    });
  });
}

export function parseTsvMatrix(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  const pushCell = () => { row.push(cell); cell = ""; };
  const pushRow = () => { pushCell(); rows.push(row); row = []; };
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quoted) {
      if (ch === "\"") {
        if (text[i + 1] === "\"") { cell += "\""; i++; }
        else quoted = false;
      } else cell += ch;
    } else if (ch === "\"" && cell === "") quoted = true;
    else if (ch === "\t") pushCell();
    else if (ch === "\n") pushRow();
    else if (ch !== "\r") cell += ch;
  }
  pushRow();
  if (rows.length && rows[rows.length - 1]!.length === 1 && rows[rows.length - 1]![0] === "") rows.pop();
  return rows.length ? rows : [[""]];
}

export function matrixToTsv(matrix: ClipboardMatrix | string[][]): string {
  const rows = Array.isArray(matrix) ? matrix : matrix.cells.map(row => row.map(cell => cell.v));
  return rows.map(row => row.map((value) => {
    const v = String(value ?? "");
    return /[\t\r\n"]/.test(v) ? `"${v.replace(/"/g, "\"\"")}"` : v;
  }).join("\t")).join("\n");
}

function remapKeys(sheet: Sheet, mapCell: (row: number, col: number) => { row: number; col: number } | null): void {
  const next: Record<string, SheetCell> = {};
  Object.entries(sheet.cells).forEach(([key, cell]) => {
    const at = parseCellKey(key);
    const mapped = mapCell(at.row, at.col);
    if (!mapped || mapped.row < 0 || mapped.col < 0 || mapped.row >= MAX_ROWS || mapped.col >= MAX_COLS) return;
    next[cellKey(mapped.row, mapped.col)] = cell;
  });
  sheet.cells = next;
}

function adjustFormulaForGridMutation(formula: string, axis: "row" | "col", at: number, count: number, insert: boolean): string {
  if (!formula.startsWith("=")) return formula;
  let out = "";
  let quoted = false;
  for (let i = 0; i < formula.length;) {
    const ch = formula[i]!;
    if (ch === "\"") {
      if (quoted && formula[i + 1] === "\"") {
        out += "\"\"";
        i += 2;
        continue;
      }
      quoted = !quoted;
      out += ch;
      i++;
      continue;
    }
    if (!quoted && (ch === "$" || /[A-Za-z]/.test(ch))) {
      const m = /^(\$?)([A-Za-z]{1,3})(\$?)([0-9]+)/.exec(formula.slice(i));
      if (m) {
        const end = i + m[0].length;
        const before = formula[i - 1] ?? "";
        const after = formula[end] ?? "";
        const plausibleCell = after !== "(" && !/[A-Za-z0-9_.]/.test(after) && before !== "!" && !/[A-Za-z0-9_.]/.test(before);
        if (plausibleCell) {
          let col = colIndex(m[2]!);
          let row = Number(m[4]) - 1;
          let invalid = false;
          if (axis === "row") {
            if (insert) {
              if (row >= at) row += count;
            } else if (row >= at && row < at + count) invalid = true;
            else if (row >= at + count) row -= count;
          } else {
            if (insert) {
              if (col >= at) col += count;
            } else if (col >= at && col < at + count) invalid = true;
            else if (col >= at + count) col -= count;
          }
          out += invalid ? "#REF!" : `${m[1]}${colName(col)}${m[3]}${row + 1}`;
          i = end;
          continue;
        }
      }
    }
    out += ch;
    i++;
  }
  return out;
}

function adjustFormulasForGridMutation(sheet: Sheet, axis: "row" | "col", at: number, count: number, insert: boolean): void {
  Object.values(sheet.cells).forEach((cell) => {
    if (cell.v?.startsWith("=")) cell.v = adjustFormulaForGridMutation(cell.v, axis, at, count, insert);
  });
}

export function insertRows(sheet: Sheet, at: number, count: number): void {
  adjustFormulasForGridMutation(sheet, "row", at, count, true);
  remapKeys(sheet, (row, col) => ({ row: row >= at ? row + count : row, col }));
  const rows: Record<number, SheetRowMeta> = {};
  Object.entries(sheet.rows ?? {}).forEach(([k, meta]) => {
    const row = Number(k);
    rows[row >= at ? row + count : row] = meta;
  });
  sheet.rows = rows;
  sheet.rowCount = Math.min(MAX_ROWS, sheet.rowCount + count);
}

export function deleteRows(sheet: Sheet, at: number, count: number): void {
  adjustFormulasForGridMutation(sheet, "row", at, count, false);
  remapKeys(sheet, (row, col) => row >= at && row < at + count ? null : { row: row >= at + count ? row - count : row, col });
  const rows: Record<number, SheetRowMeta> = {};
  Object.entries(sheet.rows ?? {}).forEach(([k, meta]) => {
    const row = Number(k);
    if (row >= at && row < at + count) return;
    rows[row >= at + count ? row - count : row] = meta;
  });
  sheet.rows = rows;
  sheet.rowCount = Math.max(1, sheet.rowCount - count);
}

export function insertCols(sheet: Sheet, at: number, count: number): void {
  adjustFormulasForGridMutation(sheet, "col", at, count, true);
  remapKeys(sheet, (row, col) => ({ row, col: col >= at ? col + count : col }));
  const cols: Record<number, SheetColumnMeta> = {};
  Object.entries(sheet.cols ?? {}).forEach(([k, meta]) => {
    const col = Number(k);
    cols[col >= at ? col + count : col] = meta;
  });
  sheet.cols = cols;
  sheet.colCount = Math.min(MAX_COLS, sheet.colCount + count);
}

export function deleteCols(sheet: Sheet, at: number, count: number): void {
  adjustFormulasForGridMutation(sheet, "col", at, count, false);
  remapKeys(sheet, (row, col) => col >= at && col < at + count ? null : { row, col: col >= at + count ? col - count : col });
  const cols: Record<number, SheetColumnMeta> = {};
  Object.entries(sheet.cols ?? {}).forEach(([k, meta]) => {
    const col = Number(k);
    if (col >= at && col < at + count) return;
    cols[col >= at + count ? col - count : col] = meta;
  });
  sheet.cols = cols;
  sheet.colCount = Math.max(1, sheet.colCount - count);
}

export function sortRange(sheet: Sheet, range: SheetRange, descending = false): void {
  const r = normalizeRange(range);
  const rows: SheetCell[][] = [];
  for (let row = r.r0; row <= r.r1; row++) {
    const cells: SheetCell[] = [];
    for (let col = r.c0; col <= r.c1; col++) {
      const cell = getCell(sheet, row, col);
      cells.push(cell ? { v: cell.v, spans: cloneCellSpans(cell.spans), style: cell.style ? { ...cell.style } : undefined } : {});
    }
    rows.push(cells);
  }
  rows.sort((a, b) => {
    const av = a[0]?.v ?? "";
    const bv = b[0]?.v ?? "";
    const an = Number(av);
    const bn = Number(bv);
    let cmp: number;
    if (av !== "" && bv !== "" && Number.isFinite(an) && Number.isFinite(bn)) cmp = an - bn;
    else cmp = av.localeCompare(bv, undefined, { numeric: true, sensitivity: "base" });
    return descending ? -cmp : cmp;
  });
  rows.forEach((cells, ri) => {
    cells.forEach((cell, ci) => {
      const key = cellKey(r.r0 + ri, r.c0 + ci);
      if (!cell.v && !cell.style) delete sheet.cells[key];
      else sheet.cells[key] = { v: cell.v, spans: cloneCellSpans(cell.spans), style: cell.style ? { ...cell.style } : undefined };
    });
  });
}

export function colWidth(sheet: Sheet, col: number): number {
  const meta = sheet.cols?.[col];
  return Math.max(24, meta?.width ?? DEFAULT_COL_W);
}

export function rowHeight(sheet: Sheet, row: number): number {
  const meta = sheet.rows?.[row];
  return Math.max(18, meta?.height ?? DEFAULT_ROW_H);
}

export function cloneSpreadsheet(book: SpreadsheetContent): SpreadsheetContent {
  return normalizeSpreadsheet(JSON.parse(JSON.stringify(book)));
}

export function plainText(book: SpreadsheetContent): string {
  let out = "";
  book.sheets.forEach((sheet) => {
    out += `\n${sheet.name}`;
    Object.keys(sheet.cells).forEach((key) => {
      const cell = sheet.cells[key];
      if (cell?.v) out += `\n${cell.v}`;
    });
    sheet.charts.forEach((chart) => { out += `\n${chart.title}`; });
  });
  return out;
}
