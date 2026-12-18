// ============================================================================
// actions.ts — app-level mutations shared by UI actions, MCP tools, and the
// workspace layer. Storage wiring lands in Phase 3; these work in-memory.
// ============================================================================

import { newId, pageIcon, store, type PageMeta, type PageType } from "./store";
import { newBlockId } from "../editor/model";
import { savePageContent, deletePageFile, loadPageContent } from "./workspace";
import { deleteThumbFile } from "./thumbnails";
import { newColumn, type BoardContent } from "../board/model";
import { emptyWhiteboard, type WbContent } from "../wb/model";

export function createPage(opts: { title?: string; type?: PageType; parentId?: string | null; open?: boolean } = {}): PageMeta {
  const s = store.getState();
  const id = newId("page");
  const meta: PageMeta = {
    id,
    title: opts.title ?? "",
    type: opts.type ?? "doc",
    parentId: opts.parentId ?? null,
    children: [],
    icon: null,
    favorite: false,
    deleted: false,
    expanded: true,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
  const pages = { ...s.pages, [id]: meta };
  const patch: Partial<ReturnType<typeof store.getState>> = { pages };
  if (meta.parentId && pages[meta.parentId]) {
    const parent = pages[meta.parentId]!;
    pages[meta.parentId] = { ...parent, children: [...parent.children, id], expanded: true };
  } else {
    patch.rootOrder = [...s.rootOrder, id];
  }
  if (opts.open !== false) {
    patch.activePageId = id;
    patch.openTabs = s.openTabs.includes(id) ? s.openTabs : [...s.openTabs, id];
  }
  // Seed the content file BEFORE setState — the page controller's subscriber
  // reacts to activePageId immediately and must find the seeded file.
  const board: BoardContent | undefined = meta.type === "board"
    ? { columns: [newColumn("To Do", 0), newColumn("In Progress", 1), newColumn("Done", 3)] }
    : undefined;
  const wb: WbContent | undefined = meta.type === "whiteboard" ? emptyWhiteboard() : undefined;
  savePageContent(id, {
    type: meta.type,
    doc: meta.type === "doc" ? { blocks: [{ id: newBlockId(), kind: "paragraph", spans: [] }] } : undefined,
    board,
    wb,
  });
  store.setState(patch);
  return meta;
}

/** Deliberate open — activates the page AND pins a tab for it. Used by
 *  double-clicks, the palette, context-menu Open, and page creation. */
export function openPage(id: string): void {
  const s = store.getState();
  if (!s.pages[id]) return;
  store.setState({
    activePageId: id,
    openTabs: s.openTabs.includes(id) ? s.openTabs : [...s.openTabs, id],
  });
}

/** Tentative open — activates the page without adding a tab. The tab is
 *  pinned later by pinTab() on a deliberate open or an edit. */
export function activatePage(id: string): void {
  if (!store.getState().pages[id]) return;
  store.setState({ activePageId: id });
}

/** Add a page to the tab strip (no-op when unknown or already pinned). */
export function pinTab(id: string): void {
  const s = store.getState();
  if (!s.pages[id] || s.openTabs.includes(id)) return;
  store.setState({ openTabs: [...s.openTabs, id] });
}

/** Follow a `[[Title]]` wiki-link — opens the page with that title, or
 *  creates a fresh doc with it when none exists (Obsidian-style). */
export function openPageByTitle(title: string, opts: { pin?: boolean } = {}): void {
  const t = title.trim().toLowerCase();
  if (!t) return;
  const s = store.getState();
  const hit = Object.values(s.pages).find(
    (p) => !p.deleted && (p.title || "").trim().toLowerCase() === t);
  if (hit) {
    if (opts.pin) openPage(hit.id); else activatePage(hit.id);
    return;
  }
  createPage({ title: title.trim(), type: "doc" });
}

/** All descendant ids of `id` (depth-first). */
function descendants(s: ReturnType<typeof store.getState>, id: string): string[] {
  const out: string[] = [];
  const walk = (pid: string) => {
    for (const cid of s.pages[pid]?.children ?? []) {
      out.push(cid);
      walk(cid);
    }
  };
  walk(id);
  return out;
}

export function deletePage(id: string): void {
  const s = store.getState();
  const p = s.pages[id];
  if (!p) return;
  const pages = { ...s.pages, [id]: { ...p, deleted: true, updatedAt: Date.now() } };
  // Cascade the trashing to the whole subtree; descendants remember the
  // cascade root so restoring it can bring them back.
  const gone = [id];
  for (const cid of descendants(s, id)) {
    const c = pages[cid];
    if (c && !c.deleted) {
      pages[cid] = { ...c, deleted: true, deletedWith: id, updatedAt: Date.now() };
      gone.push(cid);
    }
  }
  const tabs = s.openTabs.filter((t) => !gone.includes(t));
  store.setState({
    pages,
    openTabs: tabs,
    activePageId: s.activePageId && gone.includes(s.activePageId) ? (tabs[tabs.length - 1] ?? null) : s.activePageId,
  });
}

export function renamePage(id: string, title: string): void {
  const s = store.getState();
  const p = s.pages[id];
  if (!p) return;
  store.setState({ pages: { ...s.pages, [id]: { ...p, title, updatedAt: Date.now() } } });
}

export function toggleFavorite(id: string): void {
  const s = store.getState();
  const p = s.pages[id];
  if (!p) return;
  store.setState({ pages: { ...s.pages, [id]: { ...p, favorite: !p.favorite } } });
}

export function restorePage(id: string): void {
  const s = store.getState();
  const p = s.pages[id];
  if (!p?.deleted) return;
  const pages = { ...s.pages, [id]: { ...p, deleted: false, deletedWith: null } };
  // Bring back descendants that were trashed with this page.
  for (const cid of Object.keys(pages)) {
    const c = pages[cid]!;
    if (c.deletedWith === id) pages[cid] = { ...c, deleted: false, deletedWith: null };
  }
  store.setState({ pages });
}

export function destroyPage(id: string): void {
  const s = store.getState();
  const pages = { ...s.pages };
  const gone = [id, ...descendants(s, id)];
  // Capture the parent before deleting the page record.
  const parentId = pages[id]?.parentId;
  for (const gid of gone) delete pages[gid];
  const parent = parentId ? pages[parentId] : null;
  if (parent) pages[parent.id] = { ...parent, children: parent.children.filter((c) => c !== id) };
  store.setState({
    pages,
    rootOrder: s.rootOrder.filter((r) => !gone.includes(r)),
    openTabs: s.openTabs.filter((t) => !gone.includes(t)),
    activePageId: s.activePageId && gone.includes(s.activePageId) ? null : s.activePageId,
  });
  for (const gid of gone) {
    deletePageFile(gid);
    deleteThumbFile(gid);
  }
}

export function toggleExpanded(id: string): void {
  const s = store.getState();
  const p = s.pages[id];
  if (!p) return;
  store.setState({ pages: { ...s.pages, [id]: { ...p, expanded: !p.expanded } } });
}

type State = ReturnType<typeof store.getState>;

function orderedIds(s: State, parentId: string | null): string[] {
  return parentId === null ? s.rootOrder : (s.pages[parentId]?.children ?? []);
}

function sameIds(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((id, i) => id === b[i]);
}

function parentChainIncludes(pages: State["pages"], pageId: string, ancestorId: string): boolean {
  let cur = pages[pageId]?.parentId ?? null;
  for (let guard = 0; cur && guard < 512; guard++) {
    if (cur === ancestorId) return true;
    cur = pages[cur]?.parentId ?? null;
  }
  return false;
}

export function canReorderPage(id: string, targetId: string): boolean {
  const s = store.getState();
  const page = s.pages[id];
  const target = s.pages[targetId];
  if (!page || !target || page.deleted || target.deleted || id === targetId) return false;
  return target.parentId === null || (target.parentId !== id && !parentChainIncludes(s.pages, target.parentId, id));
}

function movePageToIndex(id: string, parentId: string | null, index: number, opts: { expandParent?: boolean } = {}): boolean {
  const s = store.getState();
  const page = s.pages[id];
  if (!page || page.deleted) return false;
  if (parentId !== null) {
    const parent = s.pages[parentId];
    if (!parent || parent.deleted || parentId === id || parentChainIncludes(s.pages, parentId, id)) return false;
  }
  const sourceParentId = page.parentId;
  const sameList = sourceParentId === parentId;
  const sourceBefore = orderedIds(s, sourceParentId);
  const destBefore = sameList ? sourceBefore : orderedIds(s, parentId);
  const sourceAfter = sourceBefore.filter((x) => x !== id);
  const destBase = sameList ? sourceAfter : destBefore.filter((x) => x !== id);
  const at = Math.max(0, Math.min(index, destBase.length));
  const destAfter = [...destBase];
  destAfter.splice(at, 0, id);
  const changed = sameList
    ? !sameIds(sourceBefore, destAfter)
    : !sameIds(sourceBefore, sourceAfter) || !sameIds(destBefore, destAfter);
  if (!changed) return false;

  const pages = { ...s.pages };
  let rootOrder = s.rootOrder;
  const writeList = (listParent: string | null, ids: string[]) => {
    if (listParent === null) rootOrder = [...ids];
    else {
      const parent = pages[listParent];
      if (parent) pages[listParent] = { ...parent, children: [...ids] };
    }
  };
  if (sameList) writeList(sourceParentId, destAfter);
  else {
    writeList(sourceParentId, sourceAfter);
    writeList(parentId, destAfter);
  }
  if (opts.expandParent && parentId !== null) {
    const parent = pages[parentId];
    if (parent) pages[parentId] = { ...parent, expanded: true };
  }
  pages[id] = { ...page, parentId, updatedAt: Date.now() };
  store.setState({ pages, rootOrder });
  return true;
}

let reorderUndoTimer: ReturnType<typeof setTimeout> | null = null;
let reorderUndoToken = 0;

function clearReorderUndo(): void {
  if (reorderUndoTimer) {
    clearTimeout(reorderUndoTimer);
    reorderUndoTimer = null;
  }
  if (store.getState().reorderUndo) store.setState({ reorderUndo: null });
}

function offerReorderUndo(pageId: string, parentId: string | null, index: number): void {
  if (reorderUndoTimer) clearTimeout(reorderUndoTimer);
  const token = ++reorderUndoToken;
  store.setState({ reorderUndo: { token, pageId, parentId, index } });
  reorderUndoTimer = setTimeout(() => {
    reorderUndoTimer = null;
    const undo = store.getState().reorderUndo;
    if (undo?.token === token) store.setState({ reorderUndo: null });
  }, 5000);
  (reorderUndoTimer as unknown as { unref?: () => void }).unref?.();
}

export function reorderPage(id: string, targetId: string, position: "before" | "after" | "inside"): boolean {
  if (!canReorderPage(id, targetId)) return false;
  const s = store.getState();
  const page = s.pages[id]!;
  const target = s.pages[targetId]!;
  const sourceParentId = page.parentId;
  const sourceBefore = orderedIds(s, sourceParentId);
  const sourceIndex = sourceBefore.indexOf(id);
  if (sourceIndex < 0) return false;
  let destParentId: string | null;
  let insertIndex: number;
  if (position === "inside") {
    destParentId = targetId;
    insertIndex = orderedIds(s, targetId).filter((x) => x !== id).length;
  } else {
    destParentId = target.parentId;
    const sameList = sourceParentId === target.parentId;
    const sourceAfter = sourceBefore.filter((x) => x !== id);
    const destBase = sameList ? sourceAfter : orderedIds(s, target.parentId).filter((x) => x !== id);
    const targetIndex = destBase.indexOf(targetId);
    if (targetIndex < 0) return false;
    insertIndex = targetIndex + (position === "after" ? 1 : 0);
  }
  if (!movePageToIndex(id, destParentId, insertIndex, { expandParent: position === "inside" })) return false;
  offerReorderUndo(id, sourceParentId, sourceIndex);
  return true;
}

export function undoPageReorder(): void {
  const undo = store.getState().reorderUndo;
  if (!undo) return;
  if (reorderUndoTimer) {
    clearTimeout(reorderUndoTimer);
    reorderUndoTimer = null;
  }
  movePageToIndex(undo.pageId, undo.parentId, undo.index);
  clearReorderUndo();
}

export function closeTab(id: string): void {
  const s = store.getState();
  const tabs = s.openTabs.filter((t) => t !== id);
  store.setState({
    openTabs: tabs,
    activePageId: s.activePageId === id ? (tabs[tabs.length - 1] ?? null) : s.activePageId,
  });
}

export function closeOtherTabs(id: string): void {
  const s = store.getState();
  if (!s.openTabs.includes(id)) return;
  store.setState({ openTabs: [id], activePageId: s.pages[id] ? id : s.activePageId });
}

export function closeAllTabs(): void {
  store.setState({ openTabs: [], activePageId: null });
}

/** Deep-duplicate a page and its whole subtree — new ids, copied content
 *  files, inserted right after the source in its sibling list. */
export function duplicatePage(id: string): PageMeta | null {
  const s = store.getState();
  const src = s.pages[id];
  if (!src) return null;
  const ids = [id, ...descendants(s, id)];
  const idMap = new Map<string, string>();
  ids.forEach((old) => idMap.set(old, newId("page")));
  const pages = { ...s.pages };
  ids.forEach((old) => {
    const o = s.pages[old]!;
    const nid = idMap.get(old)!;
    pages[nid] = {
      ...o,
      id: nid,
      title: old === id && o.title ? `${o.title} copy` : o.title,
      parentId: old === id ? o.parentId : (o.parentId ? idMap.get(o.parentId) ?? null : null),
      children: o.children.filter((c) => idMap.has(c)).map((c) => idMap.get(c)!),
      deleted: false,
      deletedWith: null,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    const c = loadPageContent(old);
    if (c) savePageContent(nid, c);
  });
  const rootId = idMap.get(id)!;
  const patch: Partial<ReturnType<typeof store.getState>> = { pages };
  if (src.parentId && pages[src.parentId]) {
    const par = pages[src.parentId]!;
    const kids = [...par.children];
    kids.splice(par.children.indexOf(id) + 1 || kids.length, 0, rootId);
    pages[src.parentId] = { ...par, children: kids, expanded: true };
  } else {
    const rootOrder = [...s.rootOrder];
    const ri = rootOrder.indexOf(id);
    rootOrder.splice(ri < 0 ? rootOrder.length : ri + 1, 0, rootId);
    patch.rootOrder = rootOrder;
  }
  store.setState(patch);
  openPage(rootId);
  return pages[rootId]!;
}

export { pageIcon };
