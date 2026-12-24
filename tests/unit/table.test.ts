// ============================================================================
// table.test.ts — structured table payload normalization, cloning, and
// row/column structural invariants.
// ============================================================================

import { describe, expect, test } from "bun:test";
import {
  cellLength, cloneTable, createTableData, deleteTableColumn, deleteTableRow,
  insertTableColumn, insertTableRow, normalizeTable,
} from "../../src/editor/table";
import type { Block, TableData, TablePos } from "../../src/editor/model";
import { History } from "../../src/editor/history";

const cell = (text: string) => ({ spans: text ? [{ text, style: {} }] : [] });
const data = (rows: string[][]): TableData => ({
  align: rows[0]?.map(() => "left" as const) ?? [],
  rows: rows.map(row => row.map(cell)),
});
const text = (t: TableData) => t.rows.map(row => row.map(c => c.spans.map(s => s.text).join("")));

describe("table data helpers", () => {
  test("normalizeTable pads ragged rows and align metadata", () => {
    const t = normalizeTable({
      align: ["right"],
      rows: [[cell("a"), cell("b")], [cell("c")]],
    });
    expect(t.align).toEqual(["right", "left"]);
    expect(text(t)).toEqual([["a", "b"], ["c", ""]]);
  });

  test("normalizeTable preserves identity for an already valid grid", () => {
    const table = createTableData(2, 1);
    expect(normalizeTable(table)).toBe(table);
  });

  test("normalizeTable never returns a zero-size grid", () => {
    const t = normalizeTable({ align: [], rows: [] });
    expect(t.rows.length).toBe(1);
    expect(t.rows[0]!.length).toBe(1);
    expect(t.align.length).toBe(1);
  });

  test("createTableData makes a blank bold header and normalized body", () => {
    const t = createTableData(2, 2);
    expect(t.rows.length).toBe(3); // header + 2 body rows
    expect(t.rows[0]!.length).toBe(2);
    expect(t.rows[0]!.every(c => c.spans[0]?.text === "" && c.spans[0]?.style.weight === 700)).toBe(true);
  });

  test("insert/delete rows and columns keep a rectangular minimum grid", () => {
    const t = data([["a", "b"], ["c", "d"]]);
    insertTableRow(t, 1);
    expect(text(t)).toEqual([["a", "b"], ["", ""], ["c", "d"]]);
    insertTableColumn(t, 1);
    expect(t.rows.every(row => row.length === 3)).toBe(true);
    deleteTableRow(t, 1);
    deleteTableColumn(t, 1);
    expect(text(t)).toEqual([["a", "b"], ["c", "d"]]);
    deleteTableRow(t, 0);
    deleteTableRow(t, 0);
    deleteTableColumn(t, 0);
    deleteTableColumn(t, 0);
    expect(t.rows.length).toBe(1);
    expect(t.rows[0]!.length).toBe(1);
  });

  test("cloneTable deep-copies cell spans and styles", () => {
    const src = data([["a"]]);
    const copy = cloneTable(src);
    src.rows[0]![0]!.spans[0]!.text = "changed";
    src.rows[0]![0]!.spans[0]!.style.weight = 700;
    expect(copy.rows[0]![0]!.spans[0]!.text).toBe("a");
    expect(copy.rows[0]![0]!.spans[0]!.style.weight).toBeUndefined();
  });

  test("history snapshots deep-copy tables and carry the cell caret", () => {
    const block: Block = {
      id: "t", kind: "table", spans: [],
      table: data([["h"], ["a"]]),
    };
    const blocks = [block];
    const cellCaret: TablePos = { block: 0, row: 1, col: 0, offset: 0 };
    const history = new History();
    history.push(blocks, { block: 0, offset: 0 }, null, "type", "title", cellCaret, null);
    block.table!.rows[1]![0]!.spans[0]!.text = "changed";
    const snap = history.undo(blocks, { block: 0, offset: 0 }, null, "title",
      { ...cellCaret, offset: 1 }, null);
    expect(snap?.blocks[0]?.table?.rows[1]?.[0]?.spans[0]?.text).toBe("a");
    expect(snap?.tableCaret).toEqual(cellCaret);
  });

  test("cellLength sums split spans", () => {
    expect(cellLength({ spans: [{ text: "ab", style: {} }, { text: "cd", style: {} }] })).toBe(4);
  });
});
