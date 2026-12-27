import type { BoardCard, BoardColumn, BoardContent, BoardFilter, BoardView } from "./model";
import { newId } from "../app/store";

const norm = (s: string): string => s.trim().toLowerCase();

export function normalizeBoardViews(board: BoardContent): BoardContent {
  if (!board.views) board.views = [];
  if (board.activeViewId && !board.views.some(v => v.id === board.activeViewId)) board.activeViewId = null;
  return board;
}

export function activeBoardView(board: BoardContent): BoardView | null {
  return board.views?.find(v => v.id === board.activeViewId) ?? null;
}

export function cardMatchesFilter(card: BoardCard, filter: BoardFilter | undefined): boolean {
  if (!filter) return true;
  if (filter.sources?.length) {
    const src = card.external?.provider ?? "local";
    if (!filter.sources.includes(src)) return false;
  }
  if (filter.states?.length) {
    const state = norm(card.external?.state ?? "");
    if (!filter.states.some(s => norm(s) === state)) return false;
  }
  if (filter.assignees?.length) {
    const assignee = norm(card.external?.assignee ?? "");
    if (!filter.assignees.some(a => norm(a) === assignee)) return false;
  }
  if (filter.tags?.length) {
    const tags = new Set(card.tags.map(norm));
    if (!filter.tags.every(t => tags.has(norm(t)))) return false;
  }
  const q = norm(filter.query ?? "");
  if (q) {
    const hay = `${card.title}\n${card.desc}\n${card.tags.join(" ")}\n${card.external?.key ?? ""}`.toLowerCase();
    if (!hay.includes(q)) return false;
  }
  return true;
}

export function visibleCards(col: BoardColumn, view: BoardView | null): BoardCard[] {
  if (!view) return col.cards;
  return col.cards.filter(c => cardMatchesFilter(c, view.filter));
}

export function visibleCardCount(board: BoardContent): number {
  const view = activeBoardView(board);
  return board.columns.reduce((n, c) => n + visibleCards(c, view).length, 0);
}

export function createBoardView(title: string, filter: BoardFilter): BoardView {
  return { id: newId("view"), title, filter };
}

export function upsertBoardView(board: BoardContent, view: BoardView): void {
  normalizeBoardViews(board);
  const i = board.views!.findIndex(v => v.id === view.id);
  if (i >= 0) board.views![i] = view;
  else board.views!.push(view);
}

/** Insert `card` into `dst` at an index expressed in the visible projection.
 *  Hidden neighbors remain anchored in the backing array. */
export function insertCardAtVisibleIndex(dst: BoardColumn, card: BoardCard, visibleIndex: number, view: BoardView | null): void {
  if (!view) {
    dst.cards.splice(Math.min(visibleIndex, dst.cards.length), 0, card);
    return;
  }
  const vis = visibleCards(dst, view).filter(c => c.id !== card.id);
  if (visibleIndex >= vis.length) {
    dst.cards.push(card);
    return;
  }
  const before = vis[Math.max(0, visibleIndex)];
  const backingIndex = before ? dst.cards.findIndex(c => c.id === before.id) : dst.cards.length;
  dst.cards.splice(backingIndex < 0 ? dst.cards.length : backingIndex, 0, card);
}

export function removeBoardView(board: BoardContent, viewId: string): boolean {
  normalizeBoardViews(board);
  const before = board.views!.length;
  board.views = board.views!.filter(v => v.id !== viewId);
  if (board.activeViewId === viewId) board.activeViewId = null;
  return board.views.length !== before;
}
