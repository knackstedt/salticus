// ============================================================================
// table.ts — structured table block helpers.
//
// Tables are genuinely structured in the document model (rows of styled
// cells), not pipe-delimited prose. Markdown import/export lives in clipmd;
// these helpers own shape normalization, cloning, and row/column surgery.
// ============================================================================

import { newBlockId, spansText, type Block, type Span, type TableAlign, type TableCell, type TableData, type TableStylePreset } from "./model";
import type { Rgba } from "../text/gpu-text";
import type { EditorTheme } from "./layout";

export const TABLE_MIN_ROWS = 1;
export const TABLE_MIN_COLS = 1;

export function emptyCell(): TableCell {
  return { spans: [] };
}

export function cloneSpans(spans: Span[]): Span[] {
  return spans.map(s => ({ text: s.text, style: { ...s.style } }));
}

export function cloneCell(cell: TableCell): TableCell {
  const out: TableCell = { spans: cloneSpans(cell.spans) };
  if (cell.bg) out.bg = [...cell.bg] as Rgba;
  return out;
}

const cloneColor = (c: Rgba | undefined): Rgba | undefined => c ? [...c] as Rgba : undefined;

export function cloneTable(table: TableData): TableData {
  const out: TableData = {
    rows: table.rows.map(row => row.map(cloneCell)),
    align: [...table.align],
  };
  if (table.style) out.style = table.style;
  const headerBg = cloneColor(table.headerBg);
  const bodyBg = cloneColor(table.bodyBg);
  const borderColor = cloneColor(table.borderColor);
  if (headerBg) out.headerBg = headerBg;
  if (bodyBg) out.bodyBg = bodyBg;
  if (borderColor) out.borderColor = borderColor;
  if (table.freezeHeader) out.freezeHeader = true;
  return out;
}

export function createTableData(cols = 3, bodyRows = 2): TableData {
  const width = Math.max(TABLE_MIN_COLS, cols);
  const rows: TableCell[][] = [];
  const total = Math.max(TABLE_MIN_ROWS, bodyRows + 1); // bodyRows + header
  for (let r = 0; r < total; r++) {
    const row: TableCell[] = [];
    for (let c = 0; c < width; c++) {
      row.push(r === 0
        ? { spans: [{ text: "", style: { weight: 700 } }] }
        : emptyCell());
    }
    rows.push(row);
  }
  return { rows, align: Array.from({ length: width }, () => "left" as const) };
}

export function createTableBlock(cols = 3, bodyRows = 2): Block {
  return { id: newBlockId(), kind: "table", spans: [], table: createTableData(cols, bodyRows) };
}

/** Repair untrusted/persisted table JSON into the invariant the editor and
 *  exporters rely on: at least one row/column, rectangular rows, and one
 *  alignment entry per column. Existing cell/span objects are preserved when
 *  already valid so immutable-update reference comparisons still work. */
const TABLE_PRESETS: TableStylePreset[] = ["default", "good", "bad", "neutral", "clear"];

const isColor = (c: unknown): c is Rgba =>
  Array.isArray(c) && c.length === 4 && c.every(v => typeof v === "number");

const validColor = (c: unknown): Rgba | undefined => isColor(c) ? [...c] as Rgba : undefined;

/** Styling fields are validated independently of the grid shape: an unknown
 *  preset or malformed color drops back to absent rather than breaking the
 *  whole table. */
function normalizeTableStyle(src: TableData | undefined, dst: TableData): void {
  if (src?.style && TABLE_PRESETS.includes(src.style)) dst.style = src.style;
  const headerBg = validColor(src?.headerBg);
  const bodyBg = validColor(src?.bodyBg);
  const borderColor = validColor(src?.borderColor);
  if (headerBg) dst.headerBg = headerBg;
  if (bodyBg) dst.bodyBg = bodyBg;
  if (borderColor) dst.borderColor = borderColor;
  if (src?.freezeHeader === true) dst.freezeHeader = true;
  dst.rows.forEach(row => row.forEach(cell => {
    const bg = validColor((cell as TableCell).bg);
    if (bg) cell.bg = bg;
    else delete cell.bg;
  }));
}

export function normalizeTable(input: unknown): TableData {
  const src = input as TableData | undefined;
  if (src && Array.isArray(src.rows) && src.rows.length >= TABLE_MIN_ROWS &&
    Array.isArray(src.align) && src.align.length >= TABLE_MIN_COLS &&
    src.align.every(a => a === "left" || a === "center" || a === "right") &&
    src.rows.every(row => Array.isArray(row) && row.length === src.align.length &&
      row.every(cell => cell && Array.isArray(cell.spans)))) {
    // Grid is already sound — scrub styling fields in place. Cells are
    // preserved by reference, so invalid per-cell colors drop off the same
    // objects rather than forcing a rebuild.
    const stale = ["style", "headerBg", "bodyBg", "borderColor", "freezeHeader"] as const;
    const keep = new Set<string>();
    if (src.style && TABLE_PRESETS.includes(src.style)) keep.add("style");
    if (isColor(src.headerBg)) keep.add("headerBg");
    if (isColor(src.bodyBg)) keep.add("bodyBg");
    if (isColor(src.borderColor)) keep.add("borderColor");
    if (src.freezeHeader === true) keep.add("freezeHeader");
    stale.forEach(k => { if (!keep.has(k)) delete (src as unknown as Record<string, unknown>)[k]; });
    src.rows.forEach(row => row.forEach(cell => {
      if (!isColor(cell.bg)) delete cell.bg;
    }));
    return src;
  }
  const srcRows = Array.isArray(src?.rows) ? src!.rows : [];
  let cols = Array.isArray(src?.align) ? src!.align.length : 0;
  srcRows.forEach(row => { if (Array.isArray(row)) cols = Math.max(cols, row.length); });
  cols = Math.max(TABLE_MIN_COLS, cols);
  const rows: TableCell[][] = [];
  const rowCount = Math.max(TABLE_MIN_ROWS, srcRows.length);
  for (let r = 0; r < rowCount; r++) {
    const sr = Array.isArray(srcRows[r]) ? srcRows[r]! : [];
    const row: TableCell[] = [];
    for (let c = 0; c < cols; c++) {
      const cell = sr[c];
      row.push(cell && Array.isArray(cell.spans) ? cell : emptyCell());
    }
    rows.push(row);
  }
  const align: TableAlign[] = [];
  for (let c = 0; c < cols; c++) {
    const a = src?.align?.[c];
    align.push(a === "center" || a === "right" ? a : "left");
  }
  const out: TableData = { rows, align };
  normalizeTableStyle(src, out);
  return out;
}

export function tableOf(block: Block | undefined): TableData | null {
  if (!block || block.kind !== "table") return null;
  if (!block.table) block.table = createTableData(1, 0);
  else block.table = normalizeTable(block.table);
  return block.table;
}

export function tableColumnCount(table: TableData): number {
  return Math.max(TABLE_MIN_COLS, table.rows[0]?.length ?? table.align.length ?? 1);
}

export function insertTableRow(table: TableData, index: number): void {
  const cols = tableColumnCount(table);
  const row = Array.from({ length: cols }, () => emptyCell());
  table.rows.splice(Math.max(0, Math.min(table.rows.length, index)), 0, row);
}

export function deleteTableRow(table: TableData, index: number): void {
  if (table.rows.length <= TABLE_MIN_ROWS) return;
  table.rows.splice(Math.max(0, Math.min(table.rows.length - 1, index)), 1);
}

export function insertTableColumn(table: TableData, index: number): void {
  const at = Math.max(0, Math.min(tableColumnCount(table), index));
  table.rows.forEach(row => row.splice(at, 0, emptyCell()));
  table.align.splice(at, 0, "left");
}

export function deleteTableColumn(table: TableData, index: number): void {
  const cols = tableColumnCount(table);
  if (cols <= TABLE_MIN_COLS) return;
  const at = Math.max(0, Math.min(cols - 1, index));
  table.rows.forEach(row => row.splice(at, 1));
  table.align.splice(at, 1);
}

export function cellLength(cell: TableCell): number {
  return spansText(cell.spans).length;
}

/** Swap a row with its neighbor — per-cell colors ride along because they
 *  live on the cells themselves. No-op at the grid edges. */
export function moveTableRow(table: TableData, index: number, delta: -1 | 1): void {
  const to = index + delta;
  if (index < 0 || index >= table.rows.length || to < 0 || to >= table.rows.length) return;
  const [row] = table.rows.splice(index, 1);
  table.rows.splice(to, 0, row!);
}

/** Swap a column with its neighbor. Cells and the alignment entry move
 *  together so the column keeps its presentation. */
export function moveTableColumn(table: TableData, index: number, delta: -1 | 1): void {
  const cols = tableColumnCount(table);
  const to = index + delta;
  if (index < 0 || index >= cols || to < 0 || to >= cols) return;
  table.rows.forEach(row => {
    const [cell] = row.splice(index, 1);
    row.splice(to, 0, cell!);
  });
  const [a] = table.align.splice(index, 1);
  table.align.splice(to, 0, a ?? "left");
}

// ── Color resolution ────────────────────────────────────────────────────────

/** Fully resolved paint colors for one table — preset first, then the
 *  table's custom overrides on top. Fills are translucent overlays so they
 *  read on both light and dark pages. */
export interface TableColors {
  /** Header-row fill; null = no fill (clear preset). */
  headerBg: Rgba | null;
  /** Body-wide fill painted under every cell before per-cell overrides. */
  bodyBg: Rgba | null;
  border: Rgba;
  /** Clear drops vertical rules — booktabs-style horizontal-only chrome. */
  verticals: boolean;
}

const tint = (r: number, g: number, b: number, a: number): Rgba => [r, g, b, a];

/** Preset hues — mid-saturation so a translucent overlay reads on either
 *  theme without per-theme variants. */
const PRESET_HUES: Record<Exclude<TableStylePreset, "default" | "clear">, [number, number, number]> = {
  good: [0.30, 0.72, 0.45],
  bad: [0.92, 0.38, 0.40],
  neutral: [0.95, 0.76, 0.28],
};

export function resolveTableColors(table: TableData | undefined, theme: EditorTheme): TableColors {
  const style = table?.style ?? "default";
  let headerBg: Rgba | null = null;
  let bodyBg: Rgba | null = null;
  let verticals = true;
  if (style === "default") {
    headerBg = [theme.codeBg[0], theme.codeBg[1], theme.codeBg[2], 0.72];
  } else if (style !== "clear") {
    const [r, g, b] = PRESET_HUES[style];
    headerBg = tint(r, g, b, 0.30);
    bodyBg = tint(r, g, b, 0.07);
  } else {
    verticals = false;
  }
  if (table?.headerBg) headerBg = table.headerBg;
  if (table?.bodyBg) bodyBg = table.bodyBg;
  return {
    headerBg,
    bodyBg,
    border: table?.borderColor ?? theme.divider,
    verticals,
  };
}

/** Clone a block's kind payload. History, duplication, and paste all need a
 *  structurally independent copy — especially table cells, which are nested. */
export function cloneBlockPayload<T extends Block>(src: T, dst: T): void {
  dst.lang = src.lang;
  dst.checked = src.checked;
  dst.num = src.num;
  if (src.table) dst.table = cloneTable(src.table);
  else delete dst.table;
  if (src.diagram) {
    dst.diagram = {
      ...src.diagram,
      view: src.diagram.view ? { ...src.diagram.view } : undefined,
      // Whiteboard snapshots are immutable once embedded; sharing the object
      // keeps per-keystroke history snapshots cheap.
      snapshot: src.diagram.snapshot,
    };
  } else delete dst.diagram;
}
