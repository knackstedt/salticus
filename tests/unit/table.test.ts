// ============================================================================
// table.test.ts — structured table payload normalization, cloning, and
// row/column structural invariants.
// ============================================================================

import { describe, expect, test } from "bun:test";
import {
  cellLength, cloneTable, createTableData, deleteTableColumn, deleteTableRow,
  insertTableColumn, insertTableRow, moveTableColumn, moveTableRow, normalizeTable,
  resolveTableColors,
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


// ── Styling, moves, and color resolution ────────────────────────────────────

describe("table styling + structure operations", () => {
  test("cloneTable deep-copies style fields and per-cell colors", () => {
    const t = data([["a"]]);
    t.style = "good";
    t.headerBg = [0.1, 0.2, 0.3, 0.4];
    t.bodyBg = [0.5, 0.5, 0.5, 0.5];
    t.borderColor = [0.9, 0.9, 0.9, 1];
    t.freezeHeader = true;
    t.rows[0]![0]!.bg = [1, 0, 0, 0.3];
    const copy = cloneTable(t);
    expect(copy.style).toBe("good");
    expect(copy.freezeHeader).toBe(true);
    expect(copy.headerBg).toEqual([0.1, 0.2, 0.3, 0.4]);
    expect(copy.rows[0]![0]!.bg).toEqual([1, 0, 0, 0.3]);
    // Mutating the original's arrays must not leak into the clone.
    t.headerBg![0] = 9;
    t.rows[0]![0]!.bg![0] = 9;
    expect(copy.headerBg![0]).toBe(0.1);
    expect(copy.rows[0]![0]!.bg![0]).toBe(1);
  });

  test("cloneTable omits absent style fields", () => {
    const copy = cloneTable(data([["a"]]));
    expect("style" in copy).toBe(false);
    expect("headerBg" in copy).toBe(false);
    expect("freezeHeader" in copy).toBe(false);
  });

  test("normalizeTable keeps valid style fields and drops malformed ones", () => {
    const t = normalizeTable({
      align: ["left"], rows: [[cell("a")]],
      style: "bad", freezeHeader: true,
      headerBg: [0.1, 0.2, 0.3, 1], bodyBg: "not-a-color", borderColor: [1, 1, 1],
    } as never);
    expect(t.style).toBe("bad");
    expect(t.freezeHeader).toBe(true);
    expect(t.headerBg).toEqual([0.1, 0.2, 0.3, 1]);
    expect(t.bodyBg).toBeUndefined();
    expect(t.borderColor).toBeUndefined();
  });

  test("normalizeTable scrubs invalid style on the fast path too", () => {
    const t = data([["a"]]);
    (t as Record<string, unknown>).style = "nonsense";
    (t as Record<string, unknown>).headerBg = [1, 2];
    t.rows[0]![0]!.bg = [0.2, 0.4, 0.6, 0.8];
    const out = normalizeTable(t);
    expect(out).toBe(t); // grid already valid — identity preserved
    expect(out.style).toBeUndefined();
    expect(out.headerBg).toBeUndefined();
    expect(out.rows[0]![0]!.bg).toEqual([0.2, 0.4, 0.6, 0.8]);
  });

  test("moveTableRow swaps neighbors and rejects edge moves", () => {
    const t = data([["h"], ["a"], ["b"], ["c"]]);
    moveTableRow(t, 1, 1);
    expect(text(t)).toEqual([["h"], ["b"], ["a"], ["c"]]);
    moveTableRow(t, 1, -1);
    expect(text(t)).toEqual([["b"], ["h"], ["a"], ["c"]]);
    moveTableRow(t, 0, -1); // already at top — no-op
    expect(text(t)).toEqual([["b"], ["h"], ["a"], ["c"]]);
    moveTableRow(t, 3, 1); // at bottom — no-op
    expect(text(t)).toEqual([["b"], ["h"], ["a"], ["c"]]);
  });

  test("moveTableColumn carries cells and alignment together", () => {
    const t = data([["h1", "h2", "h3"], ["a", "b", "c"]]);
    t.align = ["left", "center", "right"];
    moveTableColumn(t, 1, -1);
    expect(text(t)).toEqual([["h2", "h1", "h3"], ["b", "a", "c"]]);
    expect(t.align).toEqual(["center", "left", "right"]);
    moveTableColumn(t, 0, -1); // edge — no-op
    expect(t.align).toEqual(["center", "left", "right"]);
    moveTableColumn(t, 2, 1); // edge — no-op
    expect(text(t)[1]).toEqual(["b", "a", "c"]);
  });

  test("moveTableColumn carries per-cell background colors", () => {
    const t = data([["h1", "h2"], ["a", "b"]]);
    t.rows[1]![0]!.bg = [1, 0, 0, 1];
    moveTableColumn(t, 0, 1);
    expect(t.rows[1]![1]!.bg).toEqual([1, 0, 0, 1]);
    expect(t.rows[1]![0]!.bg).toBeUndefined();
  });

  test("resolveTableColors — default matches the legacy look", () => {
    const theme = { codeBg: [0.2, 0.2, 0.25, 1], divider: [0.5, 0.5, 0.5, 1] } as never;
    const c = resolveTableColors(data([["a"]]), theme);
    expect(c.headerBg).toEqual([0.2, 0.2, 0.25, 0.72]);
    expect(c.bodyBg).toBeNull();
    expect(c.border).toEqual([0.5, 0.5, 0.5, 1]);
    expect(c.verticals).toBe(true);
  });

  test("resolveTableColors — presets tint, clear strips chrome", () => {
    const theme = { codeBg: [0.2, 0.2, 0.25, 1], divider: [0.5, 0.5, 0.5, 1] } as never;
    const good = resolveTableColors({ ...data([["a"]]), style: "good" }, theme);
    expect(good.headerBg).not.toBeNull();
    expect(good.headerBg![1]).toBeGreaterThan(good.headerBg![0]!); // green dominant
    expect(good.bodyBg).not.toBeNull();
    const clear = resolveTableColors({ ...data([["a"]]), style: "clear" }, theme);
    expect(clear.headerBg).toBeNull();
    expect(clear.bodyBg).toBeNull();
    expect(clear.verticals).toBe(false);
  });

  test("resolveTableColors — custom colors beat the preset", () => {
    const theme = { codeBg: [0.2, 0.2, 0.25, 1], divider: [0.5, 0.5, 0.5, 1] } as never;
    const t = data([["a"]]);
    t.style = "good";
    t.headerBg = [0.9, 0.1, 0.9, 0.5];
    t.borderColor = [0, 0, 0, 1];
    const c = resolveTableColors(t, theme);
    expect(c.headerBg).toEqual([0.9, 0.1, 0.9, 0.5]);
    expect(c.border).toEqual([0, 0, 0, 1]);
    expect(c.bodyBg).not.toBeNull(); // unset body still comes from the preset
  });
});
