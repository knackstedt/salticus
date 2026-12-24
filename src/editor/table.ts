// ============================================================================
// table.ts — structured table block helpers.
//
// Tables are genuinely structured in the document model (rows of styled
// cells), not pipe-delimited prose. Markdown import/export lives in clipmd;
// these helpers own shape normalization, cloning, and row/column surgery.
// ============================================================================

import { newBlockId, spansText, type Block, type Span, type TableAlign, type TableCell, type TableData } from "./model";

export const TABLE_MIN_ROWS = 1;
export const TABLE_MIN_COLS = 1;

export function emptyCell(): TableCell {
  return { spans: [] };
}

export function cloneSpans(spans: Span[]): Span[] {
  return spans.map(s => ({ text: s.text, style: { ...s.style } }));
}

export function cloneCell(cell: TableCell): TableCell {
  return { spans: cloneSpans(cell.spans) };
}

export function cloneTable(table: TableData): TableData {
  return {
    rows: table.rows.map(row => row.map(cloneCell)),
    align: [...table.align],
  };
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
export function normalizeTable(input: unknown): TableData {
  const src = input as TableData | undefined;
  if (src && Array.isArray(src.rows) && src.rows.length >= TABLE_MIN_ROWS &&
    Array.isArray(src.align) && src.align.length >= TABLE_MIN_COLS &&
    src.align.every(a => a === "left" || a === "center" || a === "right") &&
    src.rows.every(row => Array.isArray(row) && row.length === src.align.length &&
      row.every(cell => cell && Array.isArray(cell.spans)))) {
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
  return { rows, align };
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
