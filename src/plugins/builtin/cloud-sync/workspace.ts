import { store, type PageMeta } from "../../../app/store";
import { loadPageContent, renamePageFile, savePageContent, workspaceDir } from "../../../app/workspace";
import { serializeBlocks, parseMarkdownBlocks, itemToBlock } from "../../../editor/clipmd";
import { newBlockId, type Doc, type Block } from "../../../editor/model";
import { normalizeRemotePath, sanitizePathPart, sha256Bytes, sha256Text } from "./util";
import type { ManifestPageSyncState } from "./types";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

export const SYNC_MANIFEST_PATH = ".salticus/workspace.json";

export interface SyncManifestPage {
  id: string;
  title: string;
  type: string;
  parentId: string | null;
  path: string;
  favorite: boolean;
  icon?: string | null;
  children?: string[];
  createdAt: number;
  updatedAt: number;
}

export interface SyncManifest {
  format: "salticus-workspace";
  version: 1;
  exportedAt: number;
  rootOrder: string[];
  pages: SyncManifestPage[];
}

export interface ExportFile {
  path: string;
  text: string;
  hash: string;
  pageId?: string;
  type?: string;
  bytes?: Uint8Array;
  binary?: boolean;
}

export interface WorkspaceExport {
  manifest: SyncManifest;
  files: Map<string, ExportFile>;
}

function markdownToDoc(md: string): Doc {
  const blocks: Block[] = parseMarkdownBlocks(md.replace(/\r\n?/g, "\n")).map((it) => itemToBlock(it, {}));
  if (!blocks.length) blocks.push({ id: newBlockId(), kind: "paragraph", spans: [] });
  return { blocks };
}

export function contentToSyncText(type: string, data: unknown): string {
  if (type === "doc") {
    const doc = data as Doc | undefined;
    return serializeBlocks(doc?.blocks ?? []) + "\n";
  }
  return JSON.stringify({ v: 2, type, data: data ?? null }, null, 1) + "\n";
}

export function syncTextToContent(type: string, text: string): unknown {
  if (type === "doc") return markdownToDoc(text);
  const raw = JSON.parse(text) as { v?: number; type?: string; data?: unknown };
  if (raw && typeof raw === "object" && "data" in raw) return raw.data;
  return raw;
}

function pagePathBases(pages: Record<string, PageMeta>, rootOrder: string[]): Map<string, string> {
  const out = new Map<string, string>();
  const visiting = new Set<string>();
  const visit = (id: string, ancestors: string[]) => {
    if (visiting.has(id)) return;
    visiting.add(id);
    const p = pages[id];
    if (!p || p.deleted) return;
    const title = sanitizePathPart(p.title || "Untitled");
    const dir = ancestors.map(sanitizePathPart).filter(Boolean).join("/");
    const ext = p.type === "doc" ? ".md" : `.${p.type.replace(/[^\w-]+/g, "-")}.json`;
    out.set(id, normalizeRemotePath([dir, `${title}${ext}`].filter(Boolean).join("/")));
    p.children.forEach(cid => visit(cid, [...ancestors, p.title || "Untitled"]));
  };
  rootOrder.forEach(id => visit(id, []));
  Object.values(pages).forEach(p => {
    if (!out.has(p.id) && !p.deleted) {
      const title = sanitizePathPart(p.title || "Untitled");
      const ext = p.type === "doc" ? ".md" : `.${p.type.replace(/[^\w-]+/g, "-")}.json`;
      out.set(p.id, `${title}${ext}`);
    }
  });
  return out;
}


export interface LivePageData {
  type: string;
  data: unknown;
}

function cloneData<T>(v: T): T {
  return JSON.parse(JSON.stringify(v)) as T;
}

export async function captureLivePageData(): Promise<Map<string, LivePageData>> {
  const out = new Map<string, LivePageData>();
  const s = store.getState();
  const id = s.activePageId;
  const page = id ? s.pages[id] : null;
  if (!id || !page || page.deleted) return out;
  try {
    const mod = await import("../../../game-module");
    let data: unknown;
    if (page.type === "doc" && mod.editorSurface) data = mod.editorSurface.document;
    else if (page.type === "board" && mod.kanbanSurface) data = mod.kanbanSurface.getBoard();
    else if (page.type === "whiteboard" && mod.wbSurface) data = mod.wbSurface.getContent();
    else if (page.type === "sheet" && mod.sheetSurface) data = mod.sheetSurface.getSheet();
    else if (page.type === "chart" && mod.sheetSurface) data = mod.sheetSurface.getChartDoc();
    if (data !== undefined) out.set(id, { type: page.type, data: cloneData(data) });
  } catch {
  }
  return out;
}

export function exportWorkspace(liveOverrides: Map<string, LivePageData> = new Map()): WorkspaceExport {
  const s = store.getState();
  const live = Object.values(s.pages).filter(p => !p.deleted).sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
  const bases = pagePathBases(s.pages, s.rootOrder);
  const used = new Map<string, string>();
  const liveIds = new Set(live.map(p => p.id));
  const manifestPages: SyncManifestPage[] = [];
  const files = new Map<string, ExportFile>();
  live.forEach(p => {
    let path = bases.get(p.id)!;
    const owner = used.get(path);
    if (owner && owner !== p.id) {
      const dot = path.lastIndexOf(".");
      const suffix = p.id.replace(/^page_/, "").slice(-8);
      path = dot > 0 ? `${path.slice(0, dot)}~${suffix}${path.slice(dot)}` : `${path}~${suffix}`;
    }
    used.set(path, p.id);
    const liveOverride = liveOverrides.get(p.id);
    const content = liveOverride && liveOverride.type === p.type ? { v: 2 as const, type: p.type, data: liveOverride.data } : loadPageContent(p.id);
    const data = content?.data ?? null;
    const text = contentToSyncText(p.type, data);
    // Synthetic folders imported from plain markdown trees exist only to
    // represent hierarchy. Until the user puts content in one, keep it in the
    // manifest but do not materialize a noisy folder-marker markdown file in
    // the remote repository.
    const metadataOnlyFolder = p.id.startsWith("page_sync_dir_") && !content;
    if (!metadataOnlyFolder) files.set(path, { path, text, hash: sha256Text(text), pageId: p.id, type: p.type });
    manifestPages.push({
      id: p.id,
      title: p.title,
      type: p.type,
      parentId: p.parentId,
      path,
      favorite: p.favorite,
      icon: p.icon,
      children: [...new Set(p.children.filter(cid => liveIds.has(cid)))],
      createdAt: p.createdAt,
      updatedAt: p.updatedAt,
    });
  });
  const rootOrder = [...new Set(s.rootOrder.filter(id => manifestPages.some(p => p.id === id)))];
  const manifest: SyncManifest = { format: "salticus-workspace", version: 1, exportedAt: 0, rootOrder, pages: manifestPages };
  const manifestText = JSON.stringify(manifest, null, 1) + "\n";
  files.set(SYNC_MANIFEST_PATH, { path: SYNC_MANIFEST_PATH, text: manifestText, hash: sha256Text(manifestText) });
  const assetRoot = join(workspaceDir(), "assets");
  if (existsSync(assetRoot)) {
    readdirSync(assetRoot).filter(name => /^[a-f0-9]{24}\.png$/.test(name)).sort().forEach(name => {
      const bytes = new Uint8Array(readFileSync(join(assetRoot, name)));
      const path = `.salticus/assets/${name}`;
      files.set(path, { path, text: "", bytes, binary: true, hash: sha256Bytes(bytes) });
    });
  }
  return { manifest, files };
}

export function parseSyncManifest(text: string): SyncManifest | null {
  try {
    const raw = JSON.parse(text) as SyncManifest;
    if (raw?.format !== "salticus-workspace" || !Array.isArray(raw.pages)) return null;
    // Page ids become filenames under pages/<id>.json. Treat anything but
    // normal generated-id characters as a corrupt/hostile manifest rather
    // than letting a remote path escape the workspace directory.
    const safeId = /^[A-Za-z0-9_-]+$/;
    // Type names may carry plugin namespaces ("plugin:type"). Slash stays
    // forbidden because types are also used when deriving file extensions.
    const safeType = /^[A-Za-z0-9_:.+-]+$/;
    if (raw.pages.some(p => !safeId.test(String(p.id ?? "")) || !safeType.test(String(p.type ?? "")))) return null;
    raw.rootOrder = Array.isArray(raw.rootOrder) ? raw.rootOrder.filter(id => safeId.test(String(id))) : [];
    return raw;
  } catch {
    return null;
  }
}

function defaultMeta(mp: SyncManifestPage): PageMeta {
  return {
    id: mp.id,
    title: mp.title,
    type: mp.type,
    parentId: mp.parentId,
    children: [],
    icon: null,
    favorite: !!mp.favorite,
    deleted: false,
    expanded: true,
    createdAt: mp.createdAt || Date.now(),
    updatedAt: mp.updatedAt || Date.now(),
  };
}

function metaTuple(p: { title: string; type: string; parentId: string | null; favorite: boolean; icon?: string | null }): string {
  return JSON.stringify([p.title, p.type, p.parentId, p.favorite, p.icon ?? null]);
}

function rewriteExactPageId(value: unknown, from: string, to: string): { value: unknown; changed: boolean } {
  if (value === from) return { value: to, changed: true };
  if (Array.isArray(value)) {
    let changed = false;
    const out = value.map(item => {
      const next = rewriteExactPageId(item, from, to);
      changed ||= next.changed;
      return next.value;
    });
    return { value: changed ? out : value, changed };
  }
  if (value && typeof value === "object") {
    let changed = false;
    const out: Record<string, unknown> = {};
    Object.entries(value as Record<string, unknown>).forEach(([k, item]) => {
      const next = rewriteExactPageId(item, from, to);
      changed ||= next.changed;
      out[k] = next.value;
    });
    return { value: changed ? out : value, changed };
  }
  return { value, changed: false };
}

/** Re-identify a local page as the canonical id already used by a remote
 *  workspace manifest. File paths are the user-visible identity in a cloud
 *  folder/git repository; without this adoption two Salticus installs would
 *  duplicate the same note merely because their random local page ids differ.
 *  Metadata references (tree, tabs) and exact page-id references embedded in
 *  content (diagram embeds, chart data sources) move with the id. */
export function migrateLocalPageId(from: string, to: string): boolean {
  if (!from || !to || from === to) return false;
  if (!/^[A-Za-z0-9_-]+$/.test(to)) return false;
  const s = store.getState();
  const page = s.pages[from];
  if (!page || s.pages[to]) return false;
  if (!renamePageFile(from, to)) return false;
  const replace = (id: string | null | undefined) => id === from ? to : id;
  const pages: Record<string, PageMeta> = {};
  Object.entries(s.pages).forEach(([id, p]) => {
    if (id === from) return;
    pages[id] = {
      ...p,
      parentId: replace(p.parentId) ?? null,
      deletedWith: replace(p.deletedWith) ?? null,
      children: p.children.map(cid => replace(cid) ?? cid),
    };
  });
  pages[to] = { ...page, id: to };
  store.setState({
    pages,
    rootOrder: s.rootOrder.map(id => replace(id) ?? id),
    openTabs: s.openTabs.map(id => replace(id) ?? id),
    activePageId: replace(s.activePageId) ?? null,
  });

  Object.values(store.getState().pages).forEach(p => {
    if (p.deleted) return;
    const c = loadPageContent(p.id);
    if (!c) return;
    const rewritten = rewriteExactPageId(c.data, from, to);
    if (!rewritten.changed) return;
    savePageContent(p.id, { v: 2, type: c.type, data: rewritten.value });
    refreshOpenSurface(p.id, c.type, rewritten.value);
  });
  return true;
}

export function manifestPageSyncState(mp: SyncManifestPage): ManifestPageSyncState {
  return { title: mp.title, type: mp.type, parentId: mp.parentId, favorite: !!mp.favorite, icon: mp.icon ?? null, updatedAt: mp.updatedAt || 0 };
}

export function applyRemoteManifest(manifest: SyncManifest, baselinePages: Record<string, ManifestPageSyncState> = {}): void {
  const s = store.getState();
  const pages: Record<string, PageMeta> = {};
  Object.entries(s.pages).forEach(([id, p]) => {
    pages[id] = { ...p, children: [...p.children] };
  });
  const remoteIds = new Set(manifest.pages.map(p => p.id));
  manifest.pages.forEach(mp => {
    const cur = pages[mp.id];
    const remoteUpdated = mp.updatedAt || 0;
    const base = baselinePages[mp.id];
    let localWins: boolean;
    if (cur && base) {
      const localChanged = metaTuple(cur) !== metaTuple(base);
      const remoteChanged = metaTuple({ ...mp, favorite: !!mp.favorite, icon: mp.icon ?? null }) !== metaTuple(base);
      // True three-way metadata behavior: an unchanged side yields to the
      // changed side. If both changed, updatedAt is the deterministic-ish
      // conflict tiebreak; equal/unknown timestamps prefer the remote side so
      // replicas converge instead of ping-ponging.
      localWins = localChanged && !remoteChanged ? true
        : !localChanged && remoteChanged ? false
        : localChanged && remoteChanged ? cur.updatedAt > remoteUpdated
        : false;
    } else {
      // Legacy states do not have a manifest baseline. Timestamps are less
      // precise, but still prevent a stale remote union manifest from wiping
      // out a rename that is already represented in this pass's file plan.
      localWins = !!(cur && !cur.deleted && cur.updatedAt > remoteUpdated);
    }
    pages[mp.id] = {
      ...(cur ?? defaultMeta(mp)),
      title: localWins ? cur!.title : mp.title,
      type: localWins ? cur!.type : mp.type,
      parentId: localWins ? cur!.parentId : mp.parentId,
      favorite: localWins ? cur!.favorite : !!mp.favorite,
      icon: localWins ? cur!.icon : (mp.icon ?? null),
      // Trash state is local deletion intent. Reapplying a stale remote
      // manifest must not resurrect a page before the file-level deletion
      // has had a chance to propagate to the target.
      deleted: cur?.deleted ?? false,
      deletedWith: cur?.deletedWith,
      updatedAt: Math.max(cur?.updatedAt ?? 0, remoteUpdated),
    };
  });
  Object.keys(pages).forEach(id => {
    const p = pages[id]!;
    p.children = p.children.filter(cid => !remoteIds.has(cid));
  });
  const hasRemoteChildOrder = manifest.pages.length > 0 && manifest.pages.every(mp => Array.isArray(mp.children));
  if (hasRemoteChildOrder) {
    manifest.pages.forEach(mp => {
      const p = pages[mp.id];
      if (!p) return;
      // Remote child arrays provide ordering, but local-only pages are not
      // present in the remote manifest at all. Preserve those local children
      // after the remotely ordered ones instead of orphaning them.
      const localOnly = p.children.filter(cid => pages[cid] && !remoteIds.has(cid));
      const remoteOrdered = (mp.children ?? []).filter((cid, i) => cid !== mp.id && pages[cid] && (mp.children ?? []).indexOf(cid) === i);
      p.children = [...remoteOrdered];
      localOnly.forEach(cid => { if (!p.children.includes(cid)) p.children.push(cid); });
    });
  } else {
    manifest.pages.forEach(mp => {
      Object.keys(pages).forEach(id => {
        const p = pages[id]!;
        p.children = p.children.filter(cid => cid !== mp.id);
      });
      if (mp.parentId && pages[mp.parentId]) {
        const parent = pages[mp.parentId]!;
        if (!parent.children.includes(mp.id)) parent.children.push(mp.id);
      }
    });
  }
  // parentId and children are redundant in the app model. Remote manifests
  // can be stale or partially merged, so reconcile them in both directions:
  // a page belongs only to its current parent, and every parent must list
  // that child even if an older child-order array omitted it.
  Object.keys(pages).forEach(id => {
    const p = pages[id]!;
    if (p.parentId && !pages[p.parentId]) p.parentId = null;
  });
  Object.keys(pages).forEach(id => {
    const p = pages[id]!;
    Object.values(pages).forEach(parent => {
      if (parent.id !== p.parentId) parent.children = parent.children.filter(cid => cid !== id);
    });
    if (p.parentId && pages[p.parentId] && !pages[p.parentId]!.children.includes(id)) {
      pages[p.parentId]!.children.push(id);
    }
  });
  Object.keys(pages).forEach(id => {
    const p = pages[id]!;
    p.children = p.children.filter((cid, i) => pages[cid] && cid !== id && p.children.indexOf(cid) === i);
  });
  // Remote manifests are untrusted input. Break parent cycles before export
  // path derivation ever has a chance to recurse through them.
  Object.keys(pages).forEach(id => {
    const seen = new Set<string>([id]);
    let cur = pages[id]?.parentId ?? null;
    let cyclic = false;
    while (cur) {
      if (seen.has(cur)) { cyclic = true; break; }
      seen.add(cur);
      cur = pages[cur]?.parentId ?? null;
    }
    if (cyclic) pages[id]!.parentId = null;
  });
  Object.keys(pages).forEach(id => {
    const p = pages[id]!;
    Object.values(pages).forEach(parent => {
      if (parent.id !== p.parentId) parent.children = parent.children.filter(cid => cid !== id);
    });
    if (p.parentId && pages[p.parentId] && !pages[p.parentId]!.children.includes(id)) pages[p.parentId]!.children.push(id);
  });
  const remoteRoots = [...new Set(manifest.rootOrder)].filter(id => pages[id] && !pages[id]!.deleted);
  const existingRoots = s.rootOrder.filter(id => pages[id] && !remoteIds.has(id) && !pages[id]!.deleted);
  const rootOrder = [...remoteRoots];
  existingRoots.forEach(id => { if (!rootOrder.includes(id)) rootOrder.push(id); });
  Object.values(pages).forEach(p => {
    if (!p.parentId && !p.deleted && !rootOrder.includes(p.id)) rootOrder.push(p.id);
  });
  store.setState({ pages, rootOrder });
}

export function applyRemoteContent(pageId: string, type: string, text: string): void {
  const data = syncTextToContent(type, text);
  savePageContent(pageId, { v: 2, type, data });
  refreshOpenSurface(pageId, type, data);
}

export function refreshOpenSurface(pageId: string, type: string, data: unknown): void {
  if (store.getState().activePageId !== pageId) return;
  void import("../../../game-module").then(mod => {
    if (type === "doc") mod.editorSurface?.setDoc(data as Doc);
    else if (type === "board") mod.kanbanSurface?.setBoard(data as never);
    else if (type === "whiteboard") mod.wbSurface?.setContent(data as never);
    else if (type === "sheet") mod.sheetSurface?.setSheet(data as never);
    else if (type === "chart") mod.sheetSurface?.setChartDoc(data as never);
  }).catch(() => {});
}
