import { expect, test } from "bun:test";
import { evaluateCell, evaluateRangeValues, formatCellDisplay } from "../../src/sheet/formula";
import { activeSheet, emptySpreadsheet, parseRange, parseTsvMatrix, setCellInput } from "../../src/sheet/model";

function setup() {
  const book = emptySpreadsheet();
  const sheet = activeSheet(book);
  return { book, sheet };
}

test("arithmetic formulas follow spreadsheet precedence", () => {
  const { book, sheet } = setup();
  setCellInput(sheet, 0, 0, "2");
  setCellInput(sheet, 0, 1, "=1+A1*3^2");
  expect(evaluateCell({ book, sheet }, 0, 1)).toBe(19);
});

test("ranges and aggregate functions evaluate", () => {
  const { book, sheet } = setup();
  setCellInput(sheet, 0, 0, "2");
  setCellInput(sheet, 1, 0, "4");
  setCellInput(sheet, 2, 0, "6");
  setCellInput(sheet, 0, 1, "=SUM(A1:A3)");
  setCellInput(sheet, 1, 1, "=AVERAGE(A1:A3)");
  expect(evaluateCell({ book, sheet }, 0, 1)).toBe(12);
  expect(evaluateCell({ book, sheet }, 1, 1)).toBe(4);
  const values = evaluateRangeValues({ book, sheet }, parseRange("A1:A3")!);
  expect(values).toEqual([[2], [4], [6]]);
});

test("local sheet and cross-document references resolve", () => {
  const book = emptySpreadsheet();
  const first = book.sheets[0]!;
  const second = { ...first, id: "second", name: "Data", cells: {}, charts: [], freezeRows: 0, freezeCols: 0, rowCount: 10, colCount: 10 };
  book.sheets.push(second);
  setCellInput(second, 0, 0, "7");
  setCellInput(first, 0, 0, "='Data'!A1*2");
  expect(evaluateCell({ book, sheet: first }, 0, 0)).toBe(14);

  const external = emptySpreadsheet();
  setCellInput(activeSheet(external), 1, 1, "11");
  setCellInput(first, 0, 1, "=[[Budget]]!B2+1");
  expect(evaluateCell({
    book,
    sheet: first,
    resolveExternal: (name) => name === "Budget" ? external : null,
  }, 0, 1)).toBe(12);
});

test("cycles are errors rather than recursion overflows", () => {
  const { book, sheet } = setup();
  setCellInput(sheet, 0, 0, "=B1+1");
  setCellInput(sheet, 0, 1, "=A1+1");
  expect(evaluateCell({ book, sheet }, 0, 0)).toBe("#CYCLE!");
});

test("common text, comparison, conditional, and rounding functions", () => {
  const { book, sheet } = setup();
  setCellInput(sheet, 0, 0, "=IF(1+1=2,UPPER(\"yes\"),\"no\")");
  setCellInput(sheet, 0, 1, "=ROUND(1.2345,2)&\"-\"&LEFT(\"abcd\",2)");
  expect(evaluateCell({ book, sheet }, 0, 0)).toBe("YES");
  expect(evaluateCell({ book, sheet }, 0, 1)).toBe("1.23-ab");
});

test("TSV paste matrices parse quoted cells", () => {
  expect(parseTsvMatrix("a\tb\n1\t\"two\nlines\"")).toEqual([["a", "b"], ["1", "two\nlines"]]);
});

test("number formats render common spreadsheet types", () => {
  expect(formatCellDisplay(1234.5, { format: "number" })).toBe("1,234.5");
  expect(formatCellDisplay(0.125, { format: "percent" })).toBe("12.5%");
  expect(formatCellDisplay(12, { format: "currency" })).toContain("$12");
});


test("hash-prefixed plain text is not mistaken for a formula error", () => {
  const book = emptySpreadsheet();
  const sheet = activeSheet(book);
  setCellInput(sheet, 0, 0, "#tag");
  const v = evaluateCell({ book, sheet }, 0, 0);
  expect(formatCellDisplay(v)).toBe("#tag");
  setCellInput(sheet, 0, 1, "=A1&\"x\"");
  expect(evaluateCell({ book, sheet }, 0, 1)).toBe("#tagx");
});

test("IF evaluates only the selected branch", () => {
  const book = emptySpreadsheet();
  const sheet = activeSheet(book);
  setCellInput(sheet, 0, 0, "0");
  setCellInput(sheet, 0, 1, "=IF(A1=0,0,1/A1)");
  expect(evaluateCell({ book, sheet }, 0, 1)).toBe(0);
  setCellInput(sheet, 0, 0, "2");
  expect(evaluateCell({ book, sheet }, 0, 1)).toBe(0.5);
});
