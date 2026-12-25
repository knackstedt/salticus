import { afterAll, expect, mock, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import ExcelJS from "exceljs";

const dir = `/tmp/salticus-sheet-export-test-${process.pid}`;
mkdirSync(dir, { recursive: true });

mock.module("../../src/app/downloads", () => ({
  downloadsDir: () => dir,
}));

const { activeSheet, emptySpreadsheet, setCellInput, setCellRich, styleSelection } = await import("../../src/sheet/model");
const { exportSpreadsheetPdf, exportSpreadsheetXlsx } = await import("../../src/sheet/export");

function fixture() {
  const book = emptySpreadsheet();
  const sheet = activeSheet(book);
  setCellInput(sheet, 0, 0, "Name");
  setCellInput(sheet, 0, 1, "Value");
  setCellInput(sheet, 1, 0, "Alpha");
  setCellInput(sheet, 1, 1, "3");
  setCellInput(sheet, 2, 0, "Beta");
  setCellInput(sheet, 2, 1, "4");
  setCellInput(sheet, 3, 0, "Total");
  setCellInput(sheet, 3, 1, "=SUM(B2:B3)");
  setCellInput(sheet, 4, 0, "**Bold** `code`");
  setCellRich(sheet, 5, 0, [
    { text: "Real " },
    { text: "bold", style: { weight: 700 } },
    { text: " " },
    { text: "code", style: { code: true } },
  ]);
  styleSelection(sheet, { r0: 0, c0: 0, r1: 0, c1: 1 }, { bold: true, bg: [0.3, 0.4, 0.9, 0.2] });
  sheet.charts.push({ id: "chart", type: "bar", title: "Demo", x: 0, y: 0, w: 420, h: 280, source: { kind: "range", range: "A1:B3" } });
  return book;
}

test("XLSX export writes a real workbook archive", async () => {
  const path = await exportSpreadsheetXlsx(fixture(), "unit");
  expect(existsSync(path)).toBe(true);
  const bytes = readFileSync(path);
  expect(bytes[0]).toBe(0x50);
  expect(bytes[1]).toBe(0x4b);
  expect(bytes.length).toBeGreaterThan(2000);
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(bytes);
  const ws = wb.getWorksheet("Sheet1");
  expect(ws).toBeTruthy();
  expect(ws!.getCell("B4").value).toMatchObject({ formula: "SUM(B2:B3)", result: 7 });
  expect(ws!.getCell("A1").font?.bold).toBe(true);
  expect(ws!.views?.[0]).toMatchObject({ state: "frozen", ySplit: 1 });
  const rich = ws!.getCell("A5").value as ExcelJS.CellRichTextValue;
  expect(rich.richText.map(part => part.text).join("")).toBe("Bold code");
  expect(rich.richText.find(part => part.text === "Bold")?.font?.bold).toBe(true);
  expect(rich.richText.find(part => part.text === "code")?.font?.name).toBe("JetBrains Mono");
  const real = ws!.getCell("A6").value as ExcelJS.CellRichTextValue;
  expect(real.richText.map(part => part.text).join("")).toBe("Real bold code");
  expect(real.richText.find(part => part.text === "bold")?.font?.bold).toBe(true);
  expect(real.richText.find(part => part.text === "code")?.font?.name).toBe("JetBrains Mono");
});

test("PDF export writes a multipage PDF including chart output", async () => {
  const path = await exportSpreadsheetPdf(fixture(), "unit", "dark", null);
  expect(existsSync(path)).toBe(true);
  const bytes = readFileSync(path);
  expect(Buffer.from(bytes).subarray(0, 5).toString()).toBe("%PDF-");
  expect(Buffer.from(bytes).toString("latin1")).toContain("/Type /Page");
  expect(bytes.length).toBeGreaterThan(5000);
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});
