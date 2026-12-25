import { expect, test } from "bun:test";
import {
  activeSheet, copyRange, deleteCols, deleteRows, emptySpreadsheet, getCell, insertCols, insertRows,
  matrixToTsv, normalizeSpreadsheet, parseTsvMatrix, pasteMatrix, setCellInput, setCellRich, sortRange, styleSelection,
} from "../../src/sheet/model";

test("multi-cell copy/paste preserves values and styles", () => {
  const book = emptySpreadsheet();
  const sheet = activeSheet(book);
  setCellInput(sheet, 0, 0, "alpha");
  setCellInput(sheet, 0, 1, "2");
  setCellInput(sheet, 1, 0, "beta");
  setCellInput(sheet, 1, 1, "=B1*2");
  styleSelection(sheet, { r0: 0, c0: 0, r1: 1, c1: 1 }, { bold: true, align: "right" });
  const matrix = copyRange(sheet, { r0: 0, c0: 0, r1: 1, c1: 1 });
  pasteMatrix(sheet, 4, 3, matrix);
  expect(getCell(sheet, 4, 3)?.v).toBe("alpha");
  expect(getCell(sheet, 5, 4)?.v).toBe("=E5*2");
  expect(getCell(sheet, 4, 3)?.style?.bold).toBe(true);
  expect(getCell(sheet, 5, 4)?.style?.align).toBe("right");
});

test("TSV matrix round-trips multiline and quoted values", () => {
  const input = [["plain", "two\nlines"], ["quote \"inside\"", "tab\tinside"]];
  expect(parseTsvMatrix(matrixToTsv(input))).toEqual(input);
});

test("TSV paste treats one trailing newline as a row terminator", () => {
  expect(parseTsvMatrix("a\tb\n")).toEqual([["a", "b"]]);
  expect(parseTsvMatrix("a\tb\n\n")).toEqual([["a", "b"], [""]]);
});

test("row and column insertion/deletion shift cells and metadata", () => {
  const book = emptySpreadsheet();
  const sheet = activeSheet(book);
  setCellInput(sheet, 0, 0, "a");
  setCellInput(sheet, 2, 2, "target");
  sheet.rows = { 2: { height: 44 } };
  sheet.cols = { 2: { width: 140 } };
  insertRows(sheet, 1, 2);
  insertCols(sheet, 1, 2);
  expect(getCell(sheet, 4, 4)?.v).toBe("target");
  expect(sheet.rows?.[4]?.height).toBe(44);
  expect(sheet.cols?.[4]?.width).toBe(140);
  deleteRows(sheet, 1, 2);
  deleteCols(sheet, 1, 2);
  expect(getCell(sheet, 2, 2)?.v).toBe("target");
});

test("sortRange orders numerically and carries row styles", () => {
  const book = emptySpreadsheet();
  const sheet = activeSheet(book);
  setCellInput(sheet, 0, 0, "10");
  setCellInput(sheet, 1, 0, "2");
  setCellInput(sheet, 2, 0, "1");
  setCellInput(sheet, 1, 1, "keep-with-two");
  styleSelection(sheet, { r0: 1, c0: 0, r1: 1, c1: 1 }, { italic: true });
  sortRange(sheet, { r0: 0, c0: 0, r1: 2, c1: 1 });
  expect(getCell(sheet, 0, 0)?.v).toBe("1");
  expect(getCell(sheet, 1, 0)?.v).toBe("2");
  expect(getCell(sheet, 1, 1)?.v).toBe("keep-with-two");
  expect(getCell(sheet, 1, 1)?.style?.italic).toBe(true);
  sortRange(sheet, { r0: 0, c0: 0, r1: 2, c1: 1 }, true);
  expect(getCell(sheet, 0, 0)?.v).toBe("10");
});


test("relative formula references translate on internal copy/paste", () => {
  const book = emptySpreadsheet();
  const sheet = activeSheet(book);
  setCellInput(sheet, 0, 0, "2");
  setCellInput(sheet, 0, 1, "=A1*$C$3+Data!A1");
  const matrix = copyRange(sheet, { r0: 0, c0: 1, r1: 0, c1: 1 });
  pasteMatrix(sheet, 2, 3, matrix);
  expect(getCell(sheet, 2, 3)?.v).toBe("=C3*$C$3+Data!A1");
});


test("structural row/column mutations update formulas and invalidate deleted refs", () => {
  const book = emptySpreadsheet();
  const sheet = activeSheet(book);
  setCellInput(sheet, 0, 0, "1");
  setCellInput(sheet, 3, 0, "=A1+A4");
  insertRows(sheet, 1, 2);
  expect(getCell(sheet, 5, 0)?.v).toBe("=A1+A6");
  deleteRows(sheet, 1, 2);
  expect(getCell(sheet, 3, 0)?.v).toBe("=A1+A4");
  deleteRows(sheet, 0, 1);
  expect(getCell(sheet, 2, 0)?.v).toBe("=#REF!+A3");
});


test("rich cell spans persist, copy, paste, and survive normalization", () => {
  const book = emptySpreadsheet();
  const sheet = activeSheet(book);
  setCellRich(sheet, 0, 0, [
    { text: "plain " },
    { text: "bold", style: { weight: 700 } },
    { text: " code", style: { code: true } },
  ]);
  expect(getCell(sheet, 0, 0)?.v).toBe("plain bold code");
  expect(getCell(sheet, 0, 0)?.spans?.some(s => s.style?.weight === 700)).toBe(true);

  const matrix = copyRange(sheet, { r0: 0, c0: 0, r1: 0, c1: 0 });
  pasteMatrix(sheet, 2, 2, matrix);
  expect(getCell(sheet, 2, 2)?.v).toBe("plain bold code");
  expect(getCell(sheet, 2, 2)?.spans?.some(s => s.style?.code)).toBe(true);

  const roundTrip = normalizeSpreadsheet(JSON.parse(JSON.stringify(book)));
  const persisted = getCell(roundTrip.sheets[0]!, 2, 2);
  expect(persisted?.spans?.some(s => s.style?.weight === 700)).toBe(true);

  const malformed = normalizeSpreadsheet({
    v: 1,
    sheets: [{ ...sheet, cells: { "0,0": { v: "abc", spans: [{ text: "ab", style: { weight: 700 } }] } } }],
    activeSheet: 0,
  });
  expect(getCell(malformed.sheets[0]!, 0, 0)?.spans).toBeUndefined();
});

test("rich spans are dropped for formula input", () => {
  const book = emptySpreadsheet();
  const sheet = activeSheet(book);
  setCellRich(sheet, 0, 0, [{ text: "=1+1", style: { weight: 700 } }]);
  expect(getCell(sheet, 0, 0)?.spans).toBeUndefined();
});
