// ============================================================================
// workspace.ts — JSON workspace directory: metadata + per-page content.
//
// Layout under <userData>/workspace/:
//   workspace.json       → { pages, rootOrder, openTabs, activePageId }
//   pages/<id>.json      → page content ({type:"doc",doc} | board | wb)
//
// Autosave: mutations mark dirty; a debounced writer flushes meta + the
// active page's content. Page switches save-then-load.
// ============================================================================

import { mkdirSync, readFileSync, writeFileSync, existsSync, readdirSync, renameSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { resolveNativeUserDataDir } from "@downdraft/platform-native";
import { createLogger } from "@downdraft/engine/util/logger";
import { LOCAL_CONTAINER_ID, newId, store, type PageMeta } from "./store";
import { type Doc, type Span } from "../editor/model";
import { normalizeTable } from "../editor/table";
import { migrateLegacyTableCodeblocks } from "../editor/clipmd";
import { demoDoc } from "./demo-doc";
import { extractTextForType } from "./doctypes";

const log = createLogger();

/** Page content envelope. v2 (`{v:2,type,data}`) is the canonical write
 *  format — the payload shape is owned by the document-type registry, so
 *  plugin types round-trip opaque data. v1 files (`{type,doc|board|wb}`)
 *  are normalized to v2 in memory on load and rewritten as v2 on the next
 *  save (lazy migration). The legacy fields remain on the type for read
 *  compat during the transition — consumers must use `.data`. */
export interface PageContent {
  v?: number;
  type: string;
  data?: unknown;
  /** @deprecated v1 read compat only — use data */
  doc?: Doc;
  /** @deprecated v1 read compat only — use data */
  board?: unknown;
  /** @deprecated v1 read compat only — use data */
  wb?: unknown;
}

/** Normalize any on-disk content shape to the in-memory v2 envelope. */
export function normalizeContent(raw: PageContent): PageContent {
  if (raw.v === 2) return raw;
  const data = raw.type === "doc" ? raw.doc
    : raw.type === "board" ? raw.board
    : raw.type === "whiteboard" ? raw.wb
    : (raw.data ?? raw.doc ?? raw.board ?? raw.wb);
  return { v: 2, type: raw.type, data };
}

let wsDir = "";
let dirtyMeta = false;
const dirtyPages = new Set<string>();
let flushTimer: ReturnType<typeof setTimeout> | null = null;
const FLUSH_MS = 800;

export function workspaceDir(): string {
  if (!wsDir) {
    wsDir = join(resolveNativeUserDataDir("downdraft-salticus"), "workspace");
  }
  return wsDir;
}

function metaPath(): string {
  return join(workspaceDir(), "workspace.json");
}

function pagePath(id: string): string {
  return join(workspaceDir(), "pages", `${id}.json`);
}

function atomicWrite(path: string, text: string): void {
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, text, "utf8");
  renameSync(tmp, path);
}

// ── Load ─────────────────────────────────────────────────────────────────────

/** Load workspace metadata into the store; seed a welcome page if empty. */
export function initWorkspace(): void {
  mkdirSync(join(workspaceDir(), "pages"), { recursive: true });
  let meta: {
    pages?: Record<string, PageMeta>;
    rootOrder?: string[];
    openTabs?: string[];
    activePageId?: string | null;
    containerExpanded?: Record<string, boolean>;
  } = {};
  try {
    if (existsSync(metaPath())) {
      meta = JSON.parse(readFileSync(metaPath(), "utf8"));
    }
  } catch (e) {
    log.warn("workspace", `workspace.json corrupt, starting fresh: ${e}`);
  }
  const pages = meta.pages ?? {};
  const rootOrder = meta.rootOrder ?? Object.keys(pages);

  // Recover any page files not listed in metadata; drop orphaned atomic-write
  // temp files left behind by a killed process.
  try {
    for (const f of readdirSync(join(workspaceDir(), "pages"))) {
      if (f.endsWith(".tmp")) {
        try { unlinkSync(join(workspaceDir(), "pages", f)); } catch { /* ignore */ }
        continue;
      }
      if (!f.endsWith(".json")) continue;
      const id = f.slice(0, -5);
      if (!pages[id]) {
        const c = loadPageContent(id);
        pages[id] = {
          id, title: "", type: (c?.type as PageMeta["type"]) ?? "doc",
          parentId: null, children: [], icon: null, favorite: false, deleted: false,
          expanded: true,
          createdAt: Date.now(), updatedAt: Date.now(),
        };
        rootOrder.push(id);
      }
    }
  } catch { /* pages dir may not exist yet */ }

  // Normalize fields added after the first workspace format.
  for (const p of Object.values(pages)) {
    if (p.expanded === undefined) p.expanded = true;
  }

  if (Object.keys(pages).length === 0) {
    // Seed the welcome document.
    const id = newId("page");
    const meta0: PageMeta = {
      id, title: "Welcome", type: "doc", parentId: null, children: [],
      icon: null, favorite: false, deleted: false, expanded: true,
      createdAt: Date.now(), updatedAt: Date.now(),
    };
    pages[id] = meta0;
    rootOrder.push(id);
    savePageContent(id, { v: 2, type: "doc", data: demoDoc() });
  }

  const openTabs = (meta.openTabs ?? []).filter((t) => pages[t] && !pages[t]!.deleted);
  const active = meta.activePageId && pages[meta.activePageId] && !pages[meta.activePageId]!.deleted
    ? meta.activePageId : (openTabs[0] ?? rootOrder.find((r) => !pages[r]!.deleted) ?? null);
  const persistedContainers = meta.containerExpanded && typeof meta.containerExpanded === "object" ? meta.containerExpanded : {};
  store.setState({
    pages, rootOrder,
    openTabs: openTabs.length ? openTabs : (active ? [active] : []),
    activePageId: active,
    containerExpanded: { [LOCAL_CONTAINER_ID]: true, ...persistedContainers },
  });
}

export function loadPageContent(id: string): PageContent | null {
  try {
    if (!existsSync(pagePath(id))) return null;
    const raw = JSON.parse(readFileSync(pagePath(id), "utf8")) as PageContent;
    const c = normalizeContent(raw);
    sanitizeDoc(c);
    return c;
  } catch (e) {
    log.warn("workspace", `page ${id} load failed: ${e}`);
    return null;
  }
}

// Stray "\r" chars were persisted by an earlier textinput bug (winit emits
// "\r" for Enter while keydown already split the block). Strip them from
// prose blocks; in codeblocks they mean a line break, so map to "\n".
// Also drop span colors that just re-state a theme's text color — those
// were baked at insert time and break theme switching.
function sanitizeDoc(c: PageContent): void {
  const doc = c.data as Doc | undefined;
  if (c.type !== "doc" || !doc?.blocks) return;
  const themeTexts = [
    [0.82, 0.84, 0.90, 1], // darkTheme().text (pre-grayscale)
    [0.16, 0.17, 0.21, 1], // lightTheme().text (pre-grayscale)
    [0.78, 0.82, 0.95, 1], // darkTheme().codeText (pre-grayscale)
    [0.25, 0.28, 0.50, 1], // lightTheme().codeText (pre-grayscale)
    [0.86, 0.86, 0.86, 1], // darkTheme().text / codeText
    [0.18, 0.18, 0.18, 1], // lightTheme().text
    [0.25, 0.25, 0.25, 1], // lightTheme().codeText
  ];
  const cleanSpan = (sp: Span, map: string) => {
    if (sp.text.includes("\r")) sp.text = sp.text.replace(/\r\n?/g, map).replace(/\r/g, map);
    const col = sp.style?.color;
    if (col && themeTexts.some(t => Math.abs(t[0]! - col[0]) < 0.02 && Math.abs(t[1]! - col[1]) < 0.02 && Math.abs(t[2]! - col[2]) < 0.02)) {
      delete sp.style.color;
    }
    // Span styles are deltas over the block base — older saves baked the
    // paragraph defaults into every span, which pins headings/code to
    // body size+weight. Strip values that just restate the default.
    if (sp.style?.family === "inter") delete sp.style.family;
    if (sp.style?.weight === 400) delete sp.style.weight;
    if (sp.style?.sizePx === 16) delete sp.style.sizePx;
    if (sp.style?.italic === false) delete sp.style.italic;
  };
  for (const b of doc.blocks) {
    const map = b.kind === "codeblock" ? "\n" : "";
    b.spans.forEach(sp => cleanSpan(sp, map));
    if (b.kind === "table") {
      const table = normalizeTable(b.table);
      b.table = table;
      b.spans = [];
      table.rows.forEach(row => row.forEach(cell => cell.spans.forEach(sp => cleanSpan(sp, " "))));
    }
  }
  // Legacy migration — runs after the \r cleanup so codeblocks with stray
  // carriage returns still parse. Pre-table-support saves stored pasted
  // markdown tables as plain codeblocks holding the pipe source.
  migrateLegacyTableCodeblocks(doc);
}

// ── Save ─────────────────────────────────────────────────────────────────────

export function savePageContent(id: string, content: PageContent): void {
  try {
    mkdirSync(join(workspaceDir(), "pages"), { recursive: true });
    // Canonical v2 write — legacy v1 fields never reach disk.
    const v2 = normalizeContent(content);
    atomicWrite(pagePath(id), JSON.stringify({ v: 2, type: v2.type, data: v2.data ?? null }, null, 1));
    searchTextCache.set(id, contentText(v2));
    const s = store.getState();
    const p = s.pages[id];
    if (p) store.setState({ pages: { ...s.pages, [id]: { ...p, updatedAt: Date.now() } } });
    emitPageSaved(id);
  } catch (e) {
    log.warn("workspace", `page ${id} save failed: ${e}`);
    store.setState({ saveIndicator: "error" });
  }
}

export function deletePageFile(id: string): void {
  searchTextCache.delete(id);
  try {
    if (existsSync(pagePath(id))) unlinkSync(pagePath(id));
  } catch { /* best-effort */ }
}

// ── Save/change events (plugin extraction pipelines subscribe here) ────────

const saveListeners = new Set<(pageId: string) => void>();

/** Fires after a page's content file is persisted. */
export function onPageSaved(cb: (pageId: string) => void): () => void {
  saveListeners.add(cb);
  return () => saveListeners.delete(cb);
}

function emitPageSaved(id: string): void {
  saveListeners.forEach((cb) => {
    try { cb(id); } catch (e) { log.warn("workspace", `save listener failed: ${e}`); }
  });
}

function flushMeta(): void {
  const s = store.getState();
  atomicWrite(metaPath(), JSON.stringify({
    version: 1,
    pages: s.pages,
    rootOrder: s.rootOrder,
    openTabs: s.openTabs,
    activePageId: s.activePageId,
    containerExpanded: s.containerExpanded,
    savedAt: Date.now(),
  }, null, 1));
  dirtyMeta = false;
}

/** Mark the active page + metadata dirty; a debounced flush writes soon. */
export function markDirty(pageId?: string): void {
  dirtyMeta = true;
  if (pageId) dirtyPages.add(pageId);
  store.setState({ saveIndicator: "saving" });
  if (flushTimer) clearTimeout(flushTimer);
  flushTimer = setTimeout(flushNow, FLUSH_MS);
}

/** Flush immediately (page switch, shutdown). */
export function flushNow(): void {
  if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
  try {
    if (dirtyMeta) flushMeta();
    dirtyPages.clear(); // page contents are flushed by their owners
    store.setState({ saveIndicator: "saved" });
  } catch (e) {
    log.warn("workspace", `flush failed: ${e}`);
    store.setState({ saveIndicator: "error" });
  }
}

// ── Search ──────────────────────────────────────────────────────────────────

export interface PageHit {
  pageId: string;
  title: string;
  type: PageMeta["type"];
  /** First matching text snippet, if the hit came from content. */
  snippet: string | null;
}

/** Extraction delegates to the document-type registry — plugin types index
 *  through their own extractText. */
function contentText(c: PageContent): string {
  return extractTextForType(c.type, c.data);
}

/** Search page titles + content text. Non-deleted pages only.
 *  Content text is cached in memory — the palette re-queries on every
 *  keystroke, and readFileSync+JSON.parse of every page per keystroke was a
 *  major churn/latency source. Saves and deletes keep the cache coherent. */
const searchTextCache = new Map<string, string>();

/** Move a page content file to a replacement id without rewriting timestamps
 *  or emitting save events. Cloud sync uses this when adopting the canonical
 *  page identity already published in a shared remote manifest. */
export function renamePageFile(oldId: string, newId: string): boolean {
  if (oldId === newId) return true;
  try {
    const from = pagePath(oldId);
    const to = pagePath(newId);
    if (existsSync(to)) return false;
    if (!existsSync(from)) return true;
    mkdirSync(join(workspaceDir(), "pages"), { recursive: true });
    renameSync(from, to);
    const cached = searchTextCache.get(oldId);
    if (cached !== undefined) {
      searchTextCache.delete(oldId);
      searchTextCache.set(newId, cached);
    }
    return true;
  } catch {
    return false;
  }
}

function cachedSearchText(id: string): string {
  const hit = searchTextCache.get(id);
  if (hit !== undefined) return hit;
  const c = loadPageContent(id);
  const text = c ? contentText(c) : "";
  searchTextCache.set(id, text);
  return text;
}

export function searchPages(query: string): PageHit[] {
  const q = query.trim().toLowerCase();
  const s = store.getState();
  const hits: PageHit[] = [];
  for (const p of Object.values(s.pages)) {
    if (p.deleted) continue;
    if (!q) { hits.push({ pageId: p.id, title: p.title, type: p.type, snippet: null }); continue; }
    const titleHit = (p.title || "").toLowerCase().includes(q);
    let snippet: string | null = null;
    const text = cachedSearchText(p.id);
    if (text) {
      const idx = text.toLowerCase().indexOf(q);
      if (idx >= 0) {
        snippet = text.slice(Math.max(0, idx - 30), idx + q.length + 50).replace(/\n+/g, " · ").trim();
      }
    }
    if (titleHit || snippet) hits.push({ pageId: p.id, title: p.title, type: p.type, snippet });
  }
  return hits;
}

/** Subscribe: workspace metadata autosaves on relevant store changes. The
 *  store is immutable-updated, so a reference check on the persisted slices
 *  is a complete change test — no per-notification serialization. */
export function installAutosave(): () => void {
  let prev: unknown[] | null = null;
  const unsub = store.subscribe((s) => {
    const cur = [s.pages, s.rootOrder, s.openTabs, s.activePageId, s.containerExpanded];
    if (prev && cur.every((v, i) => v === prev![i])) return;
    prev = cur;
    dirtyMeta = true;
    if (flushTimer) clearTimeout(flushTimer);
    flushTimer = setTimeout(flushNow, FLUSH_MS);
  });
  return unsub;
}
