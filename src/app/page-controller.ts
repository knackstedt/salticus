// ============================================================================
// page-controller.ts — binds view surfaces to workspace pages.
//
// Each view (doc editor, kanban, whiteboard) edits ONE content model: the
// active page's. Switching pages saves the outgoing content and loads the
// incoming one by page type. Edits mark the page dirty and a debounced
// writer flushes to pages/<id>.json.
//
// Routing goes through the document-type registry: built-in types map to
// the singleton GPU surfaces; plugin types (surfaceKind "panel"/"custom")
// are handled by the plugin panel host — until then they show no surface,
// and their content is never overwritten by a surface save.
// ============================================================================

import { createLogger } from "@downdraft/engine/util/logger";
import { store } from "./store";
import { pinTab } from "./actions";
import { loadPageContent, savePageContent } from "./workspace";
import { getDocType, emptyContentForType } from "./doctypes";
import type { EditorSurface } from "../editor/surface";
import type { KanbanSurface } from "../board/surface";
import type { WhiteboardSurface } from "../wb/surface";
import type { SheetSurface } from "../sheet/surface";
import { type Doc } from "../editor/model";
import type { BoardContent } from "../board/model";
import type { WbContent } from "../wb/model";
import { normalizeSpreadsheet, type SpreadsheetContent } from "../sheet/model";
import { normalizeChartDocument, type ChartDocument } from "../chartdoc/model";

const log = createLogger();
const SAVE_MS = 700;

let activePageFlush: (() => void) | null = null;

/** Flush the page controller's debounced active-surface content immediately.
 *  Cloud sync uses this before snapshotting/overwriting workspace files so a
 *  stale timer cannot later re-write pre-sync content over downloaded data. */
export function flushActivePageContent(): void {
  activePageFlush?.();
}

export interface ViewSurfaces {
  editor: EditorSurface;
  kanban: KanbanSurface;
  whiteboard: WhiteboardSurface;
  sheet: SheetSurface;
}

export function installPageController(views: ViewSurfaces): () => void {
  let currentId = store.getState().activePageId;
  let saveTimer: ReturnType<typeof setTimeout> | null = null;
  let pendingDoc: Doc | null = null;
  let pendingBoard: BoardContent | null = null;
  let pendingWb: WbContent | null = null;
  let pendingSheet: SpreadsheetContent | null = null;
  let pendingChart: ChartDocument | null = null;

  const flushSave = () => {
    if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
    if (!currentId) return;
    const s = store.getState();
    const p = s.pages[currentId];
    if (p?.type === "board" && pendingBoard) {
      savePageContent(currentId, { v: 2, type: "board", data: pendingBoard });
      pendingBoard = null;
      store.setState({ saveIndicator: "saved" });
    } else if (p?.type === "whiteboard" && pendingWb) {
      savePageContent(currentId, { v: 2, type: "whiteboard", data: pendingWb });
      pendingWb = null;
      store.setState({ saveIndicator: "saved" });
    } else if (p?.type === "sheet" && pendingSheet) {
      savePageContent(currentId, { v: 2, type: "sheet", data: pendingSheet });
      pendingSheet = null;
      store.setState({ saveIndicator: "saved" });
    } else if (p?.type === "chart" && pendingChart) {
      savePageContent(currentId, { v: 2, type: "chart", data: pendingChart });
      pendingChart = null;
      store.setState({ saveIndicator: "saved" });
    } else if (p?.type === "doc" && pendingDoc) {
      savePageContent(currentId, { v: 2, type: "doc", data: pendingDoc });
      pendingDoc = null;
      store.setState({ saveIndicator: "saved" });
    } else {
      // Unknown/plugin type or nothing pending — never clobber content we
      // don't own.
      pendingDoc = null;
      pendingBoard = null;
      pendingWb = null;
      pendingSheet = null;
      pendingChart = null;
      return;
    }
  };

  activePageFlush = flushSave;

  const scheduleDocSave = () => {
    if (!currentId) return;
    pinTab(currentId); // an edit pins a previewed page into the tab strip
    pendingDoc = views.editor.document;
    store.setState({ saveIndicator: "saving" });
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(flushSave, SAVE_MS);
  };

  const scheduleBoardSave = () => {
    if (!currentId) return;
    pinTab(currentId);
    pendingBoard = views.kanban.getBoard();
    store.setState({ saveIndicator: "saving" });
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(flushSave, SAVE_MS);
  };

  const scheduleWbSave = () => {
    if (!currentId) return;
    pinTab(currentId);
    pendingWb = views.whiteboard.getContent();
    store.setState({ saveIndicator: "saving" });
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(flushSave, SAVE_MS);
  };


  const scheduleSheetSave = () => {
    if (!currentId) return;
    pinTab(currentId);
    if (views.sheet.getMode() === "chart") pendingChart = views.sheet.getChartDoc();
    else pendingSheet = views.sheet.getSheet();
    store.setState({ saveIndicator: "saving" });
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(flushSave, SAVE_MS);
  };

  views.editor.onChange = scheduleDocSave;
  views.kanban.onChange = scheduleBoardSave;
  views.whiteboard.onChange = scheduleWbSave;
  views.sheet.onChange = scheduleSheetSave;

  const deactivateViews = () => {
    // Active edit sessions must commit into the OUTGOING page model before
    // pending content is snapshotted/flushed or a different page's content is
    // loaded. Loading first would both lose the edit and risk writing it into
    // the incoming document at the same coordinates.
    views.editor.setActive(false);
    views.kanban.setActive(false);
    views.whiteboard.setActive(false);
    views.sheet.setActive(false);
  };

  const routeViews = () => {
    const s = store.getState();
    const p = s.activePageId ? s.pages[s.activePageId] : null;
    const kind = p ? (getDocType(p.type)?.surfaceKind ?? "none") : "editor";
    views.editor.setActive(!p || kind === "editor");
    views.kanban.setActive(kind === "kanban");
    views.whiteboard.setActive(kind === "whiteboard");
    views.sheet.setActive(kind === "sheet" || kind === "chart");
    if (kind === "sheet" || kind === "chart") views.sheet.setMode(kind);
  };

  const loadInto = (id: string | null) => {
    const s = store.getState();
    const p = id ? s.pages[id] : null;
    if (!p) {
      views.editor.setDoc(emptyContentForType("doc") as Doc);
      views.editor.setActive(true);
      views.kanban.setActive(false);
      views.whiteboard.setActive(false);
      views.sheet.setActive(false);
      return;
    }
    const c = loadPageContent(id!);
    const def = getDocType(p.type);
    const kind = def?.surfaceKind ?? "none";
    if (kind === "kanban") {
      const board = (c?.data as BoardContent | undefined) ?? emptyContentForType("board") as BoardContent;
      views.kanban.setBoard(board);
      if (!c) scheduleBoardSave();
    } else if (kind === "whiteboard") {
      const wb = (c?.data as WbContent | undefined) ?? emptyContentForType("whiteboard") as WbContent;
      views.whiteboard.setContent(wb);
      if (!c) scheduleWbSave();
    } else if (kind === "sheet") {
      const book = (c?.data as SpreadsheetContent | undefined) ?? emptyContentForType("sheet") as SpreadsheetContent;
      views.sheet.setSheet(normalizeSpreadsheet(book));
      if (!c) scheduleSheetSave();
    } else if (kind === "chart") {
      const chart = (c?.data as ChartDocument | undefined) ?? emptyContentForType("chart") as ChartDocument;
      views.sheet.setChartDoc(normalizeChartDocument(chart));
      if (!c) scheduleSheetSave();
    } else if (kind === "editor") {
      const doc = c?.data as Doc | undefined;
      if (doc?.blocks?.length) {
        views.editor.setDoc(doc);
      } else {
        views.editor.setDoc(emptyContentForType("doc") as Doc);
      }
    } else {
      // Plugin/unknown type — no built-in surface owns it. Content stays
      // untouched on disk; the plugin panel host takes over when present.
      log.info("page-controller", `page ${id} type "${p.type}" has no built-in surface (kind=${kind})`);
    }
    routeViews();
    // Docs grab focus on open — typing should work without a click first.
    if (!p || kind === "editor") views.editor.focusEnd();
  };

  // Initial load.
  loadInto(currentId);

  let switchTimer: ReturnType<typeof setTimeout> | null = null;
  let pendingSwitch: string | null | undefined;
  const unsub = store.subscribe((s) => {
    if (s.activePageId === currentId) {
      routeViews(); // page type may have changed
      return;
    }
    // Defer the flush+load off the subscriber — heavy sync work (fs IO,
    // doc swap) inside a setState notification risks reentrant churn.
    pendingSwitch = s.activePageId;
    if (switchTimer) return;
    switchTimer = setTimeout(() => {
      switchTimer = null;
      if (pendingSwitch === undefined) return;
      const next = pendingSwitch;
      pendingSwitch = undefined;
      deactivateViews();
      flushSave();
      currentId = next;
      loadInto(currentId);
    }, 0);
  });

  log.info("page-controller", `installed (active=${currentId})`);

  return () => {
    deactivateViews();
    flushSave();
    if (activePageFlush === flushSave) activePageFlush = null;
    unsub();
  };
}
