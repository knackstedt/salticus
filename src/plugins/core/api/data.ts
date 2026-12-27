// ============================================================================
// api/data.ts — workspace, documents, search, and mcp namespace construction.
// ============================================================================

import { store } from "../../../app/store";
import {
  createPage, openPage, activatePage, renamePage, deletePage,
  restorePage, duplicatePage, reorderPage,
} from "../../../app/actions";
import { loadPageContent, savePageContent, onPageSaved } from "../../../app/workspace";
import { registerDocType } from "../../../app/doctypes";
import { serializeBlocks, parseMarkdownBlocks, itemToBlock } from "../../../editor/clipmd";
import { newBlockId, type Doc, type Block } from "../../../editor/model";
import { registry } from "../registry";
import { need, track, type ApiBuildContext } from "./context";
import type {
  WorkspaceApi, DocumentsApi, SearchApi, McpApi, DocTypeRegistration,
} from "./types";

// ── markdown helpers ────────────────────────────────────────────────────────

function docToMarkdown(doc: Doc): string {
  return serializeBlocks(doc.blocks);
}

function markdownToDoc(md: string): Doc {
  const blocks: Block[] = parseMarkdownBlocks(md.replace(/\r\n?/g, "\n")).map((it) => itemToBlock(it, {}));
  if (!blocks.length) blocks.push({ id: newBlockId(), kind: "paragraph", spans: [] });
  return { blocks };
}

function appendMarkdownToDoc(doc: Doc, md: string): Doc {
  const extra = markdownToDoc(md).blocks;
  return { blocks: [...doc.blocks, ...extra] };
}

// ── workspace ───────────────────────────────────────────────────────────────

export function buildWorkspaceApi(ctx: ApiBuildContext): WorkspaceApi {
  return {
    pages() {
      need(ctx, "workspace.read");
      return Object.values(store.getState().pages).map((p) => ({ ...p, children: [...p.children] }));
    },
    rootOrder() {
      need(ctx, "workspace.read");
      return [...store.getState().rootOrder];
    },
    onDidChange(cb) {
      need(ctx, "workspace.read");
      let prev: unknown[] | null = null;
      const unsub = store.subscribe((s) => {
        const cur = [s.pages, s.rootOrder];
        if (prev && cur[0] === prev[0] && cur[1] === prev[1]) return;
        prev = cur;
        try { void Promise.resolve(cb()).catch(() => {}); } catch { /* plugin errors don't wedge the store */ }
      });
      return track(ctx, unsub);
    },
    openPage(id) { need(ctx, "workspace.write"); openPage(id); },
    activatePage(id) { need(ctx, "workspace.write"); activatePage(id); },
    createPage(opts) {
      need(ctx, "workspace.write");
      return createPage(opts);
    },
    renamePage(id, title) { need(ctx, "workspace.write"); renamePage(id, title); },
    deletePage(id) { need(ctx, "workspace.write"); deletePage(id); },
    restorePage(id) { need(ctx, "workspace.write"); restorePage(id); },
    duplicatePage(id) { need(ctx, "workspace.write"); return duplicatePage(id); },
    reorderPage(id, targetId, position) {
      need(ctx, "workspace.write");
      return reorderPage(id, targetId, position);
    },
  };
}

// ── documents ───────────────────────────────────────────────────────────────

export function buildDocumentsApi(ctx: ApiBuildContext): DocumentsApi {
  return {
    registerType(def: DocTypeRegistration) {
      need(ctx, "documents.write");
      const type = def.type.includes(":") ? def.type : `${ctx.pluginId}:${def.type}`;
      return track(ctx, registerDocType({
        type,
        displayName: def.displayName,
        icon: def.icon,
        surfaceKind: def.panel ? "panel" : "none",
        pluginId: ctx.pluginId,
        createEmpty: () => def.createEmpty(),
        extractText: (data) => def.extractText(data),
      }));
    },

    async getContent(id) {
      need(ctx, "documents.read");
      return loadPageContent(id);
    },

    async setContent(id, data) {
      need(ctx, "documents.write");
      const p = store.getState().pages[id];
      if (!p) throw new Error(`unknown page ${id}`);
      savePageContent(id, { v: 2, type: p.type, data });
    },

    async getMarkdown(id) {
      need(ctx, "documents.read");
      const c = loadPageContent(id);
      if (!c || c.type !== "doc") return null;
      const doc = c.data as Doc | undefined;
      if (!doc?.blocks) return "";
      return docToMarkdown(doc);
    },

    async setMarkdown(id, markdown) {
      need(ctx, "documents.write");
      const p = store.getState().pages[id];
      if (!p) throw new Error(`unknown page ${id}`);
      if (p.type !== "doc") throw new Error(`page ${id} is a ${p.type}, not a doc`);
      const doc = markdownToDoc(markdown);
      savePageContent(id, { v: 2, type: "doc", data: doc });
      refreshOpenEditor(id, doc);
    },

    async appendMarkdown(id, markdown) {
      need(ctx, "documents.write");
      const p = store.getState().pages[id];
      if (!p) throw new Error(`unknown page ${id}`);
      if (p.type !== "doc") throw new Error(`page ${id} is a ${p.type}, not a doc`);
      const c = loadPageContent(id);
      const cur = (c?.data as Doc | undefined) ?? { blocks: [] };
      const doc = appendMarkdownToDoc(cur, markdown);
      savePageContent(id, { v: 2, type: "doc", data: doc });
      refreshOpenEditor(id, doc);
    },

    onDidSave(cb) {
      need(ctx, "documents.read");
      return track(ctx, onPageSaved((id) => {
        try { void Promise.resolve(cb(id)).catch(() => {}); } catch { /* isolate plugin errors */ }
      }));
    },

    onDidChange(cb, debounceMs = 500) {
      need(ctx, "documents.read");
      // Page saves are the durable change signal at this layer — a true
      // keystroke-level stream would need surface cooperation, so debounced
      // saves ARE the change events.
      const timers = new Map<string, ReturnType<typeof setTimeout>>();
      const unsub = onPageSaved((id) => {
        const t = timers.get(id);
        if (t) clearTimeout(t);
        timers.set(id, setTimeout(() => {
          timers.delete(id);
          try { void Promise.resolve(cb(id)).catch(() => {}); } catch { /* isolate */ }
        }, debounceMs));
      });
      return track(ctx, () => {
        unsub();
        timers.forEach((t) => clearTimeout(t));
        timers.clear();
      });
    },

    registerExtractor(hook) {
      need(ctx, "documents.read");
      const unsub = onPageSaved((id) => {
        try {
          const c = loadPageContent(id);
          if (c) hook(id, c.type, c.data);
        } catch { /* isolate extractor errors */ }
      });
      return track(ctx, unsub);
    },
  };
}

/** If the page is currently open in the editor surface, swap the live doc
 *  so external edits are visible immediately. Lazy import avoids a
 *  load-time cycle with game-module. */
function refreshOpenEditor(id: string, doc: Doc): void {
  if (store.getState().activePageId !== id) return;
  void import("../../../game-module").then((mod) => {
    mod.editorSurface?.setDoc(doc);
  }).catch(() => { /* surface not ready */ });
}

// ── search ──────────────────────────────────────────────────────────────────

export function buildSearchApi(ctx: ApiBuildContext): SearchApi {
  return {
    registerProvider(def) {
      need(ctx, "search.provider");
      return track(ctx, registry.addSearchProvider({
        pluginId: ctx.pluginId,
        id: def.id,
        label: def.label,
        priority: def.priority ?? 100,
        search: (q, limit) => def.search(q, limit),
        activate: (row) => def.activate(row),
      }));
    },
    registerIndexer(def) {
      need(ctx, "search.index");
      return track(ctx, registry.addIndexer({
        pluginId: ctx.pluginId,
        id: def.id,
        scan: (pageId, type, data) => def.scan(pageId, type, data),
        delete: (pageId) => def.delete(pageId),
      }));
    },
  };
}

// ── mcp ─────────────────────────────────────────────────────────────────────

export function buildMcpApi(ctx: ApiBuildContext): McpApi {
  return {
    registerTool(def) {
      need(ctx, "mcp.tools");
      return track(ctx, registry.addMcpTool({ pluginId: ctx.pluginId, ...def }));
    },
    registerResource(def) {
      need(ctx, "mcp.tools");
      return track(ctx, registry.addMcpResource({ pluginId: ctx.pluginId, ...def }));
    },
    registerPrompt(def) {
      need(ctx, "mcp.tools");
      return track(ctx, registry.addMcpPrompt({ pluginId: ctx.pluginId, ...def }));
    },
  };
}
