import { createPage, openPage } from "../app/actions";
import { savePageContent } from "../app/workspace";
import type { BoardContent } from "../board/model";
import { boardToSpreadsheet } from "./kanban";
import type { ChartDocument } from "../chartdoc/model";

/** Materialize a live kanban board as spreadsheet rows. This is a snapshot
 *  view deliberately opened as its own page; charts remain live references. */
export function openBoardAsSpreadsheet(board: BoardContent, boardTitle: string): string {
  const title = `${boardTitle || "Board"} — data`;
  const page = createPage({ type: "sheet", title, open: false });
  savePageContent(page.id, { v: 2, type: "sheet", data: boardToSpreadsheet(board) });
  openPage(page.id);
  return page.id;
}

/** Create a standalone live chart document bound to the board by stable page id. */
export function openBoardAsChart(board: BoardContent, boardTitle: string, boardPageId: string | null): string {
  void board;
  const title = `${boardTitle || "Board"} — chart`;
  const page = createPage({ type: "chart", title, open: false });
  const doc: ChartDocument = {
    v: 1,
    type: "bar",
    title: `${boardTitle || "Board"} overview`,
    source: { kind: "kanban", pageId: boardPageId ?? boardTitle, metric: "cards" },
  };
  savePageContent(page.id, { v: 2, type: "chart", data: doc });
  openPage(page.id);
  return page.id;
}
