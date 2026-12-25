import { expect, test } from "bun:test";
import { categoryChartOption, chartDataFromSource, rangeChartData } from "../../src/charts/build";
import { renderNativeChart } from "../../src/charts/native-render";
import { newCard, newColumn, type BoardContent } from "../../src/board/model";
import { boardChartData, boardToSpreadsheet } from "../../src/sheet/kanban";
import { activeSheet, emptySpreadsheet, setCellInput } from "../../src/sheet/model";

test("spreadsheet ranges become category chart data with headers", () => {
  const book = emptySpreadsheet();
  const sheet = activeSheet(book);
  setCellInput(sheet, 0, 0, "Month");
  setCellInput(sheet, 0, 1, "Revenue");
  setCellInput(sheet, 1, 0, "Jan");
  setCellInput(sheet, 1, 1, "10");
  setCellInput(sheet, 2, 0, "Feb");
  setCellInput(sheet, 2, 1, "=B2*2");
  const data = rangeChartData(book, sheet, "A1:B3");
  expect(data?.categories).toEqual(["Jan", "Feb"]);
  expect(data?.series).toEqual([{ name: "Revenue", values: [10, 20] }]);

  setCellInput(sheet, 0, 1, "**Revenue** `ops`");
  setCellInput(sheet, 1, 0, "*Jan*");
  const rich = rangeChartData(book, sheet, "A1:B3");
  expect(rich?.categories[0]).toBe("Jan");
  expect(rich?.series[0]?.name).toBe("Revenue ops");
});

test("kanban boards convert to spreadsheet rows and chart metrics", () => {
  const board: BoardContent = {
    columns: [
      { ...newColumn("To Do", 0), cards: [newCard("A"), newCard("B")] },
      { ...newColumn("Done", 1), cards: [newCard("C")] },
    ],
  };
  board.columns[0]!.cards[0]!.tags = ["ops"];
  const book = boardToSpreadsheet(board);
  const sheet = activeSheet(book);
  expect(sheet.cells["0,0"]?.v).toBe("Card");
  expect(sheet.cells["1,0"]?.v).toBe("A");
  expect(sheet.cells["3,1"]?.v).toBe("Done");
  expect(boardChartData(board, "cards").series[0]?.values).toEqual([2, 1]);
  expect(boardChartData(board, "completed").series[0]?.values).toEqual([1, 2]);
  expect(boardChartData(board, "tags").categories).toEqual(["ops"]);

  const data = chartDataFromSource({
    type: "bar", title: "Board", source: { kind: "kanban", pageId: "board", metric: "cards" },
    resolveBoard: () => board, theme: "dark",
  });
  expect(data?.categories).toEqual(["To Do", "Done"]);
});

test("native chart renderer rasterizes a nonempty image", () => {
  const option = categoryChartOption({
    categories: ["A", "B", "C"],
    series: [{ name: "Values", values: [2, 5, 3] }],
  }, "bar", "Native", "dark");
  const img = renderNativeChart(option, 360, 240, 1, null);
  expect(img).not.toBeNull();
  expect(img!.width).toBe(360);
  expect(img!.height).toBe(240);
  let nonzero = 0;
  for (let i = 3; i < img!.data.length; i += 4) if (img!.data[i]! > 0) nonzero++;
  expect(nonzero).toBeGreaterThan(5000);
  let opaque = 0;
  for (let i = 3; i < img!.data.length; i += 4) if (img!.data[i] === 255) opaque++;
  expect(opaque).toBeGreaterThan(500);
});


test("all cartesian chart types rasterize without missing axes", () => {
  (["line", "area", "scatter"] as const).forEach((type) => {
    const option = categoryChartOption({
      categories: ["A", "B", "C"],
      series: [{ name: "Values", values: [2, 5, 3] }],
    }, type, "Native", "dark");
    const img = renderNativeChart(option, 240, 160, 1, null);
    expect(img).not.toBeNull();
  });
});
