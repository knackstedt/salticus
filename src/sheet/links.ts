import { store } from "../app/store";
import { loadPageContent } from "../app/workspace";
import type { BoardContent } from "../board/model";
import { normalizeSpreadsheet, type SpreadsheetContent } from "./model";

function pageByRef(ref: string): { id: string; title: string; type: string } | null {
  const clean = ref.trim().replace(/^\[\[/, "").replace(/\]\]$/, "");
  if (!clean) return null;
  const pages = Object.values(store.getState().pages).filter(p => !p.deleted);
  return pages.find(p => p.id === clean)
    ?? pages.find(p => p.title.trim().toLowerCase() === clean.toLowerCase())
    ?? null;
}

export function resolveSpreadsheetPage(ref: string | undefined, live?: { pageId: string | null; book: SpreadsheetContent }): SpreadsheetContent | null {
  if (!ref || ref === "current") return live?.book ?? null;
  const page = pageByRef(ref);
  if (!page || page.type !== "sheet") return null;
  if (live?.pageId === page.id) return live.book;
  const content = loadPageContent(page.id);
  return content?.type === "sheet" ? normalizeSpreadsheet(content.data) : null;
}

export function resolveBoardPage(ref: string | undefined): { pageId: string; board: BoardContent } | null {
  if (!ref) return null;
  const page = pageByRef(ref);
  if (!page || page.type !== "board") return null;
  const content = loadPageContent(page.id);
  return content?.type === "board" ? { pageId: page.id, board: content.data as BoardContent } : null;
}

export function spreadsheetPageRefs(): string[] {
  return Object.values(store.getState().pages)
    .filter(p => !p.deleted && p.type === "sheet")
    .map(p => p.title || p.id);
}

export function boardPageRefs(): string[] {
  return Object.values(store.getState().pages)
    .filter(p => !p.deleted && p.type === "board")
    .map(p => p.title || p.id);
}
