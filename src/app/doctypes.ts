// ============================================================================
// doctypes.ts — document type registry.
//
// Page types used to be a closed union ("doc"|"board"|"whiteboard") with
// hardcoded routing in the page controller, search extraction, and the
// new-page buttons. The registry opens the system: plugins contribute new
// types at runtime and the shell picks them up automatically.
//
// A type definition carries everything type-specific the app needs:
// empty-content seeding, search-text extraction, display metadata, and which
// editing surface handles it. Built-in types map onto the singleton GPU
// surfaces ("editor"/"kanban"/"whiteboard"); plugin types created through
// the panel system get surfaceKind "panel" and are routed by the plugin
// panel host instead.
// ============================================================================

import { createLogger } from "@downdraft/engine/util/logger";
import { blockText, newBlockId, tablePlainText, type Doc } from "../editor/model";
import { newColumn, type BoardContent } from "../board/model";
import { emptyWhiteboard, type WbContent } from "../wb/model";
import { emptySpreadsheet, normalizeSpreadsheet, plainText } from "../sheet/model";
import { chartText, emptyChartDocument, normalizeChartDocument } from "../chartdoc/model";
import type { Doc as DocType } from "../editor/model";

const log = createLogger();

/** Which editing surface implementation renders this type. Built-ins use
 *  the singleton GPU surfaces; plugin types register "panel" (or supply a
 *  trusted custom surface through the plugin API). */
export type SurfaceKind = "editor" | "kanban" | "whiteboard" | "sheet" | "chart" | "panel" | "custom" | "none";

export interface DocumentTypeDef {
  /** Type id — built-ins are bare ("doc"); plugin types are namespaced
   *  ("<pluginId>:<type>"). */
  type: string;
  displayName: string;
  /** Icon key from src/ui/icons.ts (or a plugin-registered svg id). */
  icon: string;
  /** Empty content payload for a freshly created page (the `data` field of
   *  the v2 content envelope). */
  createEmpty(): unknown;
  /** Plain-text extraction for search indexing. */
  extractText(data: unknown): string;
  /** Which surface renders/edits this type. */
  surfaceKind: SurfaceKind;
  /** Owning plugin id — undefined for built-ins. Used to cascade-remove
   *  types when a plugin unloads. */
  pluginId?: string;
  /** Optional per-type content migration, applied on load. */
  migrate?(data: unknown): unknown;
}

const defs = new Map<string, DocumentTypeDef>();
const listeners = new Set<() => void>();

export function registerDocType(def: DocumentTypeDef): () => void {
  if (defs.has(def.type)) {
    log.warn("doctypes", `type "${def.type}" re-registered — replacing`);
  }
  defs.set(def.type, def);
  listeners.forEach((cb) => cb());
  return () => {
    if (defs.get(def.type) === def) {
      defs.delete(def.type);
      listeners.forEach((cb) => cb());
    }
  };
}

export function getDocType(type: string): DocumentTypeDef | undefined {
  return defs.get(type);
}

export function listDocTypes(): DocumentTypeDef[] {
  return [...defs.values()];
}

/** Types creatable through the "new page" UI — built-ins plus any plugin
 *  type with a real editing surface. */
export function creatableDocTypes(): DocumentTypeDef[] {
  return listDocTypes().filter((d) => d.surfaceKind !== "none");
}

/** Subscribe to registry changes (type registered/unregistered). */
export function onDocTypesChanged(cb: () => void): () => void {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

/** Remove every type owned by a plugin (unload cascade). */
export function unregisterPluginDocTypes(pluginId: string): void {
  for (const def of [...defs.values()]) {
    if (def.pluginId === pluginId) defs.delete(def.type);
  }
  listeners.forEach((cb) => cb());
}

// ── Text extraction helpers for built-in types ──────────────────────────────

function docText(data: unknown): string {
  const doc = data as DocType | undefined;
  if (!doc?.blocks) return "";
  return doc.blocks.map((b) => b.kind === "table" ? tablePlainText(b.table) : blockText(b)).join("\n");
}

function boardText(data: unknown): string {
  const board = data as BoardContent | undefined;
  if (!board?.columns) return "";
  let out = "";
  for (const col of board.columns) {
    out += "\n" + col.title;
    for (const card of col.cards ?? []) out += "\n" + card.title + "\n" + (card.desc ?? "");
  }
  return out;
}

function wbText(data: unknown): string {
  const wb = data as WbContent | undefined;
  if (!wb?.items) return "";
  let out = "";
  for (const it of wb.items) {
    const item = it as { text?: string; boundText?: string };
    if (item.text) out += "\n" + item.text;
    if (item.boundText) out += "\n" + item.boundText;
  }
  return out;
}

// ── Built-in registrations ──────────────────────────────────────────────────

let builtinsInstalled = false;

/** Register the three built-in types. Idempotent — safe across HMR restarts
 *  of this module graph. */
export function installBuiltinDocTypes(): void {
  if (builtinsInstalled) return;
  builtinsInstalled = true;

  registerDocType({
    type: "doc",
    displayName: "Document",
    icon: "doc",
    surfaceKind: "editor",
    createEmpty: (): Doc => ({ blocks: [{ id: newBlockId(), kind: "paragraph", spans: [] }] }),
    extractText: docText,
  });

  registerDocType({
    type: "board",
    displayName: "Board",
    icon: "board",
    surfaceKind: "kanban",
    createEmpty: (): BoardContent => ({
      columns: [newColumn("To Do", 0), newColumn("In Progress", 1), newColumn("Done", 3)],
    }),
    extractText: boardText,
  });

  registerDocType({
    type: "whiteboard",
    displayName: "Whiteboard",
    icon: "canvas",
    surfaceKind: "whiteboard",
    createEmpty: (): WbContent => emptyWhiteboard(),
    extractText: wbText,
  });

  registerDocType({
    type: "sheet",
    displayName: "Spreadsheet",
    icon: "grid",
    surfaceKind: "sheet",
    createEmpty: () => emptySpreadsheet(),
    migrate: (data) => normalizeSpreadsheet(data),
    extractText: (data) => plainText(normalizeSpreadsheet(data)),
  });

  registerDocType({
    type: "chart",
    displayName: "Chart",
    icon: "chart",
    surfaceKind: "chart",
    createEmpty: () => emptyChartDocument(),
    migrate: (data) => normalizeChartDocument(data),
    extractText: (data) => chartText(normalizeChartDocument(data)),
  });
}

/** Extract search text for a content envelope via the registry. Unknown
 *  types index as empty string rather than throwing. */
export function extractTextForType(type: string, data: unknown): string {
  const def = defs.get(type);
  if (!def) return "";
  try {
    return def.extractText(data) ?? "";
  } catch (e) {
    log.warn("doctypes", `extractText for "${type}" failed: ${e}`);
    return "";
  }
}

/** Seed payload for a new page of `type`; null when the type is unknown. */
export function emptyContentForType(type: string): unknown {
  const def = defs.get(type);
  if (!def) return null;
  try {
    return def.createEmpty();
  } catch (e) {
    log.warn("doctypes", `createEmpty for "${type}" failed: ${e}`);
    return null;
  }
}
