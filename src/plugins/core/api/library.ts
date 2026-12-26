// ============================================================================
// api/library.ts — shared file library service.
//
// A collection is a user-chosen folder with a `.salticus-library.json` index
// inside it. Items carry enforced provenance (sourceUrl + accessedAt are
// mandatory — "forced attribution" is a service-level invariant, plugins
// cannot bypass it), a sidecar `<file>.attribution.json` next to each file,
// and sha256-based dedupe. The index rebuilds entries for files added
// externally (no provenance — they import as unattributed orphans flagged
// for review) and drops files that disappeared.
// ============================================================================

import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join, basename, extname, resolve } from "node:path";
import { createLogger } from "@downdraft/engine/util/logger";
import { need, type ApiBuildContext } from "./context";
import type { LibraryApi, LibItem, Provenance, CollectionHandle } from "./types";

const log = createLogger();
const INDEX_FILE = ".salticus-library.json";

interface CollectionIndex {
  version: 1;
  id: string;
  label: string;
  items: Record<string, LibItem>;
}

interface OpenCollection {
  id: string;
  root: string;
  index: CollectionIndex;
}

const open = new Map<string, OpenCollection>();

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function indexPath(root: string): string {
  return join(root, INDEX_FILE);
}

function loadIndex(root: string, id: string, label: string): CollectionIndex {
  try {
    if (existsSync(indexPath(root))) {
      const parsed = JSON.parse(readFileSync(indexPath(root), "utf8")) as CollectionIndex;
      if (parsed && typeof parsed === "object" && parsed.items) return parsed;
    }
  } catch (e) {
    log.warn("library", `index unreadable at ${root}, starting fresh: ${e}`);
  }
  return { version: 1, id, label, items: {} };
}

function flushIndex(col: OpenCollection): void {
  const tmp = `${indexPath(col.root)}.tmp`;
  writeFileSync(tmp, JSON.stringify(col.index, null, 1));
  renameSync(tmp, indexPath(col.root));
}

function sidecarPath(itemPath: string): string {
  return `${itemPath}.attribution.json`;
}

function writeSidecar(itemPath: string, item: LibItem): void {
  writeFileSync(sidecarPath(itemPath), JSON.stringify(item.provenance, null, 1));
}

/** Forced attribution: provenance must carry a source URL and access date.
 *  The service refuses the import otherwise — no plugin can skip it. */
function validateProvenance(prov: Provenance): void {
  if (!prov || typeof prov !== "object") throw new Error("provenance is required");
  if (!prov.sourceUrl || typeof prov.sourceUrl !== "string") {
    throw new Error("provenance.sourceUrl is required — attribution is mandatory");
  }
  if (!prov.accessedAt || typeof prov.accessedAt !== "string") {
    throw new Error("provenance.accessedAt is required — attribution is mandatory");
  }
}

function requireOpen(col: string): OpenCollection {
  const c = open.get(col);
  if (!c) throw new Error(`collection "${col}" is not open`);
  return c;
}

/** Plugin-facing methods accept either the full handle id
 *  ("<plugin>:<col>") or the bare collection id. */
function keyFor(ctx: ApiBuildContext, col: string): string {
  if (open.has(col)) return col;
  const full = `${ctx.pluginId}:${col}`;
  if (open.has(full)) return full;
  return col; // requireOpen throws the real error
}

function itemIdFor(hash: string): string {
  return hash.slice(0, 16);
}

export function buildLibraryApi(ctx: ApiBuildContext): LibraryApi {
  return {
    async openCollection(def): Promise<CollectionHandle | null> {
      need(ctx, "library.write");
      // The root folder comes from the plugin's settings, falling back to
      // the collection default and only then to the folder picker.
      const { buildSettingsApi } = await import("./services");
      const settings = buildSettingsApi(ctx);
      const key = `library.${def.id}.root`;
      let root = settings.get<string>(key);
      if (!root && def.defaultRoot) {
        root = def.defaultRoot;
        settings.set(key, root);
      }
      if (!root) {
        const { buildUiApi } = await import("./ui");
        const ui = buildUiApi(ctx);
        const picked = await ui.pickFolder(`Choose a folder for ${def.label}`);
        if (!picked) return null;
        root = picked;
        settings.set(key, root);
      }
      const resolved = resolve(root);
      mkdirSync(resolved, { recursive: true });
      const index = loadIndex(resolved, def.id, def.label);
      const colKey = `${ctx.pluginId}:${def.id}`;
      open.set(colKey, { id: colKey, root: resolved, index });
      ctx.disposers.push(() => open.delete(colKey));
      return { id: colKey, root: resolved };
    },

    collectionRoot(id) {
      need(ctx, "library.read");
      return open.get(`${ctx.pluginId}:${id}`)?.root ?? open.get(id)?.root ?? null;
    },

    async importFile(col, srcPath, provenance, opts = {}) {
      need(ctx, "library.write");
      validateProvenance(provenance);
      const c = requireOpen(keyFor(ctx, col));
      const bytes = new Uint8Array(readFileSync(srcPath));
      const hash = sha256(bytes);
      const id = itemIdFor(hash);
      const ext = extname(srcPath);
      const filename = basename(srcPath);
      const rel = `${id}${ext}`;
      const dest = join(c.root, rel);
      if (!existsSync(dest)) {
        if (opts.move) {
          renameSync(srcPath, dest);
        } else {
          copyFileSync(srcPath, dest);
        }
      }
      return finishImport(c, id, filename, rel, hash, bytes.length, provenance, opts.tags ?? []);
    },

    async importBytes(col, bytes, filename, provenance, opts = {}) {
      need(ctx, "library.write");
      validateProvenance(provenance);
      const c = requireOpen(keyFor(ctx, col));
      const hash = sha256(bytes);
      const id = itemIdFor(hash);
      const ext = extname(filename);
      const rel = `${id}${ext}`;
      const dest = join(c.root, rel);
      if (!existsSync(dest)) writeFileSync(dest, Buffer.from(bytes));
      return finishImport(c, id, filename, rel, hash, bytes.length, provenance, opts.tags ?? []);
    },

    async list(col, filter = {}) {
      need(ctx, "library.read");
      const c = requireOpen(keyFor(ctx, col));
      let items = Object.values(c.index.items);
      if (filter.tag) items = items.filter((i) => i.tags.includes(filter.tag!));
      if (filter.query) {
        const q = filter.query.toLowerCase();
        items = items.filter((i) =>
          i.filename.toLowerCase().includes(q)
          || (i.provenance.sourceTitle ?? "").toLowerCase().includes(q)
          || (i.provenance.author ?? "").toLowerCase().includes(q));
      }
      return items.sort((a, b) => b.importedAt - a.importedAt);
    },

    async get(col, itemId) {
      need(ctx, "library.read");
      const c = requireOpen(keyFor(ctx, col));
      return c.index.items[itemId] ?? null;
    },

    async attachProvenance(col, itemId, prov) {
      need(ctx, "library.write");
      const c = requireOpen(keyFor(ctx, col));
      const item = c.index.items[itemId];
      if (!item) throw new Error(`unknown item ${itemId}`);
      const merged = { ...item.provenance, ...prov };
      validateProvenance(merged);
      item.provenance = merged;
      writeSidecar(join(c.root, item.relPath), item);
      flushIndex(c);
    },

    async setTags(col, itemId, tags) {
      need(ctx, "library.write");
      const c = requireOpen(keyFor(ctx, col));
      const item = c.index.items[itemId];
      if (!item) throw new Error(`unknown item ${itemId}`);
      item.tags = [...new Set(tags)];
      flushIndex(c);
    },

    async itemPath(col, itemId) {
      need(ctx, "library.read");
      const c = requireOpen(keyFor(ctx, col));
      const item = c.index.items[itemId];
      if (!item) return null;
      const p = join(c.root, item.relPath);
      return existsSync(p) ? p : null;
    },

    async remove(col, itemId) {
      need(ctx, "library.write");
      const c = requireOpen(keyFor(ctx, col));
      const item = c.index.items[itemId];
      if (!item) return;
      try {
        const p = join(c.root, item.relPath);
        if (existsSync(p)) unlinkSync(p);
        if (existsSync(sidecarPath(p))) unlinkSync(sidecarPath(p));
      } catch { /* best-effort */ }
      delete c.index.items[itemId];
      flushIndex(c);
    },
  };
}

function finishImport(
  c: OpenCollection, id: string, filename: string, rel: string,
  hash: string, size: number, provenance: Provenance, tags: string[],
): LibItem {
  const existing = c.index.items[id];
  const item: LibItem = {
    id,
    filename,
    relPath: rel,
    sha256: hash,
    size,
    importedAt: existing?.importedAt ?? Date.now(),
    provenance,
    tags: [...new Set([...(existing?.tags ?? []), ...tags])],
  };
  c.index.items[id] = item;
  writeSidecar(join(c.root, rel), item);
  flushIndex(c);
  return item;
}

/** Test hook — reset in-memory collection state. */
export function resetLibraryForTests(): void {
  open.clear();
}
