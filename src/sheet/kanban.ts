import type { BoardContent } from "../board/model";
import { emptySpreadsheet, setCellInput, type SpreadsheetContent } from "./model";

export interface CategorySeries {
  categories: string[];
  series: Array<{ name: string; values: number[] }>;
}

export function boardToSpreadsheet(board: BoardContent): SpreadsheetContent {
  const book = emptySpreadsheet();
  const sheet = book.sheets[0]!;
  sheet.name = "Cards";
  sheet.freezeRows = 1;
  sheet.freezeCols = 1;
  const headers = ["Card", "List", "Description", "Tags"];
  headers.forEach((h, c) => {
    setCellInput(sheet, 0, c, h);
    sheet.cells[`0,${c}`]!.style = { bold: true, bg: [0.38, 0.43, 0.52, 0.22] };
  });
  let row = 1;
  board.columns.forEach((col) => {
    col.cards.forEach((card) => {
      setCellInput(sheet, row, 0, card.title);
      setCellInput(sheet, row, 1, col.title);
      setCellInput(sheet, row, 2, card.desc ?? "");
      setCellInput(sheet, row, 3, card.tags.join(", "));
      row++;
    });
  });
  sheet.rowCount = Math.max(sheet.rowCount, row + 12);
  sheet.colCount = Math.max(sheet.colCount, 8);
  sheet.cols = { 0: { width: 220 }, 1: { width: 130 }, 2: { width: 280 }, 3: { width: 150 } };
  return book;
}

export function boardChartData(board: BoardContent, metric: "cards" | "completed" | "tags" = "cards"): CategorySeries {
  if (metric === "tags") {
    const counts = new Map<string, number>();
    board.columns.forEach((col) => col.cards.forEach((card) => {
      card.tags.forEach((tag) => counts.set(tag, (counts.get(tag) ?? 0) + 1));
    }));
    const entries = [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 12);
    return { categories: entries.map(e => e[0]), series: [{ name: "Cards", values: entries.map(e => e[1]) }] };
  }
  if (metric === "completed") {
    const done = board.columns.filter(c => /done|complete|finished/i.test(c.title))
      .reduce((n, c) => n + c.cards.length, 0);
    const total = board.columns.reduce((n, c) => n + c.cards.length, 0);
    return {
      categories: ["Completed", "Open"],
      series: [{ name: "Cards", values: [done, Math.max(0, total - done)] }],
    };
  }
  return {
    categories: board.columns.map(c => c.title),
    series: [{ name: "Cards", values: board.columns.map(c => c.cards.length) }],
  };
}

export function boardTotals(board: BoardContent): { lists: number; cards: number; done: number } {
  const cards = board.columns.reduce((n, c) => n + c.cards.length, 0);
  const done = board.columns.filter(c => /done|complete|finished/i.test(c.title))
    .reduce((n, c) => n + c.cards.length, 0);
  return { lists: board.columns.length, cards, done };
}
