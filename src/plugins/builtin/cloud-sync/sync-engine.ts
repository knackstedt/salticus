import type { Api, RemoteFileStore, SyncTarget, TargetSyncState } from "./types";
import { deletePage } from "../../../app/actions";
import { deleteAsset, saveAsset } from "../../../wb/assets";
import { store as appStore } from "../../../app/store";
import { deletePageFile, loadPageContent } from "../../../app/workspace";
import { flushActivePageContent } from "../../../app/page-controller";
import { decodeUtf8, encodeUtf8, normalizeRemotePath, sha256Bytes, sha256Text } from "./util";
import { applyRemoteContent, applyRemoteManifest, captureLivePageData, contentToSyncText, exportWorkspace, manifestPageSyncState, migrateLocalPageId, parseSyncManifest, SYNC_MANIFEST_PATH, type SyncManifest, type WorkspaceExport } from "./workspace";

export interface SyncSummary {
  uploaded: number;
  downloaded: number;
  deletedRemote: number;
  deletedLocal: number;
  conflicts: number;
  unchanged: number;
  errors: string[];
}

function emptySummary(): SyncSummary {
  return { uploaded: 0, downloaded: 0, deletedRemote: 0, deletedLocal: 0, conflicts: 0, unchanged: 0, errors: [] };
}

interface RemoteRead {
  path: string;
  bytes: Uint8Array;
  hash: string;
  rev?: string;
}

function isSyncFile(path: string): boolean {
  const p = normalizeRemotePath(path);
  if (!p || p.startsWith(".salticus/conflicts/")) return false;
  if (isAssetPath(p)) return true;
  if (p === SYNC_MANIFEST_PATH) return true;
  if (p.endsWith(".md")) return true;
  // Salticus non-document pages use a double extension (".board.json",
  // ".sheet.json", plugin types likewise). Plain JSON such as package.json in
  // a git repository is not workspace content unless the manifest names it.
  return p.endsWith(".json") && /\.[A-Za-z0-9_-]+\.json$/.test(p);
}

function conflictPath(path: string, when: number): string {
  return `.salticus/conflicts/${new Date(when).toISOString().replace(/[:.]/g, "-")}/${normalizeRemotePath(path)}`;
}

const ASSET_PREFIX = ".salticus/assets/";

function isAssetPath(path: string): boolean {
  return /^\.salticus\/assets\/[a-f0-9]{24}\.png$/.test(normalizeRemotePath(path));
}

function assetIdFromPath(path: string): string {
  return normalizeRemotePath(path).slice(ASSET_PREFIX.length, -4);
}

async function readRemoteFiles(store: RemoteFileStore): Promise<Map<string, RemoteRead>> {
  const entries = await store.list();
  const out = new Map<string, RemoteRead>();
  const files = entries.filter(e => !e.isDir && isSyncFile(e.path));
  for (let i = 0; i < files.length; i++) {
    const e = files[i]!;
    const got = await store.read(e.path);
    if (!got) continue;
    const path = normalizeRemotePath(e.path);
    out.set(path, { path, bytes: got.bytes, hash: sha256Bytes(got.bytes), rev: got.entry?.rev ?? e.rev });
  }
  return out;
}

function loadTargetState(raw: TargetSyncState | undefined): TargetSyncState {
  return { files: { ...raw?.files }, remoteRevs: { ...raw?.remoteRevs }, lastSyncAt: raw?.lastSyncAt, manifestPages: raw?.manifestPages ? { ...raw.manifestPages } : undefined };
}

function mergeablePath(path: string): boolean {
  return path !== SYNC_MANIFEST_PATH;
}


export interface PlanInputFile {
  path: string;
  text: string;
  hash: string;
  pageId?: string;
  bytes?: Uint8Array;
}

export interface SyncPlan {
  uploads: Array<{ path: string; text: string; bytes?: Uint8Array }>;
  downloads: Array<{ path: string; text: string; bytes?: Uint8Array; pageId?: string }>;
  conflictCopies: Array<{ path: string; conflictPath: string; text: string; bytes?: Uint8Array }>;
  remoteDeletes: string[];
  deleteLocalPaths: string[];
  nextState: TargetSyncState;
  unchanged: number;
}

export function planSynchronization(
  localFiles: Map<string, PlanInputFile>,
  remoteFiles: Map<string, PlanInputFile>,
  priorRaw: TargetSyncState | undefined,
  now = Date.now(),
): SyncPlan {
  const prior = loadTargetState(priorRaw);
  const next: TargetSyncState = { files: {}, remoteRevs: {}, lastSyncAt: now };
  const uploads: SyncPlan["uploads"] = [];
  const downloads: SyncPlan["downloads"] = [];
  const conflictCopies: SyncPlan["conflictCopies"] = [];
  const remoteDeletes: string[] = [];
  const deleteLocalPaths: string[] = [];
  let unchanged = 0;
  const paths = new Set<string>();
  localFiles.forEach((_f, p) => paths.add(normalizeRemotePath(p)));
  remoteFiles.forEach((_f, p) => paths.add(normalizeRemotePath(p)));
  Object.keys(prior.files).forEach(p => paths.add(normalizeRemotePath(p)));
  const sorted = [...paths].sort();
  for (let i = 0; i < sorted.length; i++) {
    const path = normalizeRemotePath(sorted[i]!);
    const lf = localFiles.get(path);
    const rr = remoteFiles.get(path);
    const last = prior.files[path] ?? {};
    const localHash = lf?.hash;
    const remoteHash = rr?.hash;
    if (lf && rr) {
      if (localHash === remoteHash) {
        unchanged++;
        next.files[path] = { pageId: lf.pageId, localHash, remoteHash };
        continue;
      }
      const hadBaseline = !!(last.localHash || last.remoteHash);
      const localChanged = hadBaseline ? localHash !== last.localHash : true;
      const remoteChanged = hadBaseline ? remoteHash !== last.remoteHash : true;
      if (localChanged && !remoteChanged) {
        uploads.push({ path, text: lf.text, bytes: lf.bytes });
        next.files[path] = { pageId: lf.pageId, localHash, remoteHash: localHash };
      } else if (!localChanged && remoteChanged) {
        downloads.push({ path, text: rr.text, bytes: rr.bytes, pageId: lf.pageId });
        next.files[path] = { pageId: lf.pageId, localHash: remoteHash, remoteHash };
      } else if (!localChanged && !remoteChanged) {
        unchanged++;
        next.files[path] = { pageId: lf.pageId, localHash, remoteHash };
      } else {
        const cpath = conflictPath(path, now);
        conflictCopies.push({ path, conflictPath: cpath, text: lf.text, bytes: lf.bytes });
        downloads.push({ path, text: rr.text, bytes: rr.bytes, pageId: lf.pageId });
        next.files[path] = { pageId: lf.pageId, localHash: remoteHash, remoteHash };
      }
      continue;
    }
    if (lf && !rr) {
      const remoteExisted = !!last.remoteHash;
      const unchangedLocally = !last.localHash || localHash === last.localHash;
      if (remoteExisted && unchangedLocally && mergeablePath(path)) {
        deleteLocalPaths.push(path);
      } else {
        uploads.push({ path, text: lf.text, bytes: lf.bytes });
        next.files[path] = { pageId: lf.pageId, localHash, remoteHash: localHash };
      }
      continue;
    }
    if (!lf && rr) {
      const localExisted = !!last.localHash;
      const unchangedRemotely = !last.remoteHash || remoteHash === last.remoteHash;
      if (localExisted && unchangedRemotely) {
        remoteDeletes.push(path);
      } else {
        downloads.push({ path, text: rr.text, bytes: rr.bytes, pageId: rr.pageId });
        next.files[path] = { localHash: remoteHash, remoteHash };
      }
    }
  }
  return { uploads, downloads, conflictCopies, remoteDeletes, deleteLocalPaths, nextState: next, unchanged };
}


function inferredTypeForPath(path: string): string | null {
  if (path.endsWith(".md")) return "doc";
  const m = normalizeRemotePath(path).match(/\.([A-Za-z0-9_-]+)\.json$/);
  return m?.[1] ?? null;
}

function inferredTitleForPath(path: string): string {
  const base = normalizeRemotePath(path).split("/").pop() ?? "Imported";
  if (base.endsWith(".md")) return base.slice(0, -3) || "Imported";
  return base.replace(/\.[A-Za-z0-9_-]+\.json$/, "") || "Imported";
}

export function inferredManifestPagesForDownloads(downloads: Array<{ path: string }>, existingPaths: Set<string>, now = Date.now()) {
  type InferredPage = { id: string; title: string; type: string; parentId: string | null; path: string; favorite: boolean; icon: null; children: string[]; createdAt: number; updatedAt: number };
  const pages = new Map<string, InferredPage>();
  const dirIds = new Map<string, string>();
  const neededDirs = new Set<string>();
  downloads.forEach(d => {
    const parts = normalizeRemotePath(d.path).split("/").filter(Boolean).slice(0, -1);
    let prefix = "";
    parts.forEach(part => {
      prefix = prefix ? `${prefix}/${part}` : part;
      neededDirs.add(prefix);
    });
  });

  const addPage = (page: InferredPage) => {
    if (!pages.has(page.id)) pages.set(page.id, page);
    return page.id;
  };
  const dirIdFor = (prefix: string): string => `page_sync_dir_${sha256Text(prefix).slice(0, 20)}`;
  const ensureDir = (dirPath: string): string | null => {
    const parts = normalizeRemotePath(dirPath).split("/").filter(Boolean);
    let parentId: string | null = null;
    let prefix = "";
    parts.forEach(part => {
      prefix = prefix ? `${prefix}/${part}` : part;
      if (!dirIds.has(prefix)) {
        const id = dirIdFor(prefix);
        dirIds.set(prefix, id);
        addPage({
          id,
          title: part,
          type: "doc",
          parentId,
          path: `${prefix}.md`,
          favorite: false,
          icon: null,
          children: [],
          createdAt: now,
          updatedAt: now,
        });
      }
      parentId = dirIds.get(prefix)!;
    });
    return parentId;
  };

  // Create the folder chain before files. A markdown file whose path exactly
  // matches a needed folder ("Manual.md" beside "Manual/…") is that folder's
  // index/content page, not a duplicate sibling page. Folders without such a
  // file remain metadata-only hierarchy pages and need not clutter the remote.
  downloads.forEach(d => {
    const path = normalizeRemotePath(d.path);
    if (path === SYNC_MANIFEST_PATH || existingPaths.has(path)) return;
    const type = inferredTypeForPath(path);
    if (!type) return;
    const slash = path.lastIndexOf("/");
    const parentId = slash >= 0 ? ensureDir(path.slice(0, slash)) : null;
    const dirIndex = type === "doc" && neededDirs.has(path.replace(/\.md$/i, ""));
    if (dirIndex) {
      // Emit the deterministic folder page for this exact path; the download
      // will populate its content through the normal pageByPath mapping.
      ensureDir(path.replace(/\.md$/i, ""));
      existingPaths.add(path);
      return;
    }
    addPage({
      id: `page_sync_${sha256Text(path).slice(0, 20)}`,
      title: inferredTitleForPath(path),
      type,
      parentId,
      path,
      favorite: false,
      icon: null,
      children: [],
      createdAt: now,
      updatedAt: now,
    });
    existingPaths.add(path);
  });
  const out = [...pages.values()];
  out.forEach(page => {
    if (page.parentId && pages.has(page.parentId)) pages.get(page.parentId)!.children.push(page.id);
  });
  return out;
}



function deleteSyncedPage(pageId: string): void {
  const s = appStore.getState();
  const page = s.pages[pageId];
  if (!page || page.deleted) return;
  const liveChildren = page.children.filter(cid => {
    const child = s.pages[cid];
    return child && !child.deleted;
  });
  if (!liveChildren.length) {
    deletePage(pageId);
    return;
  }
  if (pageId.startsWith("page_sync_dir_")) {
    deletePageFile(pageId);
    return;
  }
  const pages = { ...s.pages };
  const parentId = page.parentId && s.pages[page.parentId] && !s.pages[page.parentId]!.deleted ? page.parentId : null;
  liveChildren.forEach(cid => {
    const child = pages[cid];
    if (child) pages[cid] = { ...child, parentId, updatedAt: Date.now() };
  });
  if (page.parentId && pages[page.parentId]) {
    const parent = pages[page.parentId]!;
    const siblings = parent.children.filter(cid => cid !== pageId);
    const at = siblings.length;
    liveChildren.forEach((cid, i) => siblings.splice(at + i, 0, cid));
    pages[page.parentId] = { ...parent, children: [...new Set(siblings)] };
  }
  pages[pageId] = { ...page, children: [], deleted: true, deletedWith: null, updatedAt: Date.now() };
  const rootOrder = s.rootOrder.filter(id => id !== pageId);
  if (!parentId) liveChildren.forEach((cid, i) => {
    if (!rootOrder.includes(cid)) rootOrder.splice(Math.min(rootOrder.length, i), 0, cid);
  });
  const tabs = s.openTabs.filter(t => t !== pageId);
  appStore.setState({
    pages,
    rootOrder,
    openTabs: tabs,
    activePageId: s.activePageId === pageId ? (tabs[tabs.length - 1] ?? null) : s.activePageId,
  });
}

function pruneEmptySyntheticFolders(): void {
  // Imported markdown folders are metadata-only unless the user edits their
  // index page. Once their last child disappears they have no remote file of
  // their own, so prune them bottom-up instead of leaving permanent empty
  // hierarchy shells that every replica keeps republishing.
  for (let pass = 0; pass < 32; pass++) {
    const pages = Object.values(appStore.getState().pages)
      .filter(p => p.id.startsWith("page_sync_dir_") && !p.deleted && p.children.filter(cid => {
        const child = appStore.getState().pages[cid];
        return child && !child.deleted;
      }).length === 0 && !loadPageContent(p.id));
    if (!pages.length) return;
    pages.forEach(p => deletePage(p.id));
  }
}

export interface PageIdentityMigration {
  from: string;
  to: string;
}

/** Adopt canonical remote page ids for local pages already occupying the
 *  same synchronized file path. Paths are the interoperable identity in git
 *  and cloud folders; random Salticus page ids are only local storage details
 *  until the first manifest merge chooses the remote identity. */
function adoptRemotePageIdentities(manifest: SyncManifest, local: WorkspaceExport): PageIdentityMigration[] {
  const localPaths = new Map<string, { id: string; type: string; count: number }>();
  local.manifest.pages.forEach(mp => {
    const path = normalizeRemotePath(mp.path);
    const hit = localPaths.get(path);
    if (hit) hit.count++;
    else localPaths.set(path, { id: mp.id, type: mp.type, count: 1 });
  });
  const remotePathCounts = new Map<string, number>();
  manifest.pages.forEach(mp => {
    const path = normalizeRemotePath(mp.path);
    remotePathCounts.set(path, (remotePathCounts.get(path) ?? 0) + 1);
  });
  const out: PageIdentityMigration[] = [];
  const current = () => appStore.getState().pages;
  manifest.pages.forEach(mp => {
    if (current()[mp.id]) return;
    const path = normalizeRemotePath(mp.path);
    if ((remotePathCounts.get(path) ?? 0) !== 1) return;
    const localPage = localPaths.get(path);
    if (!localPage || localPage.count !== 1 || localPage.type !== mp.type || localPage.id === mp.id) return;
    if (migrateLocalPageId(localPage.id, mp.id)) out.push({ from: localPage.id, to: mp.id });
  });
  return out;
}

export async function synchronizeTarget(api: Api, target: SyncTarget, store: RemoteFileStore, priorRaw: TargetSyncState | undefined): Promise<{ state: TargetSyncState; summary: SyncSummary; identityMigrations: PageIdentityMigration[] }> {
  const summary = emptySummary();
  const prior = loadTargetState(priorRaw);
  await store.prepare?.();
  flushActivePageContent();
  const local = exportWorkspace(await captureLivePageData());
  const remote = await readRemoteFiles(store);
  const priorContentCount = Object.keys(prior.files).filter(p => p !== SYNC_MANIFEST_PATH).length;
  if (!remote.size && priorContentCount) {
    throw new Error(`remote listing is empty while ${priorContentCount} synced file(s) have a local baseline; refusing to interpret a possible provider/root failure as a mass deletion — remove and re-add the target to reseed it intentionally`);
  }
  const now = Date.now();
  const localPlanFiles = new Map<string, PlanInputFile>();
  local.files.forEach((f, path) => {
    if (path !== SYNC_MANIFEST_PATH) localPlanFiles.set(path, { path, text: f.text, hash: f.hash, pageId: f.pageId, bytes: f.bytes });
  });
  const remotePlanFiles = new Map<string, PlanInputFile>();
  remote.forEach((f, path) => {
    if (path !== SYNC_MANIFEST_PATH) remotePlanFiles.set(path, { path, text: isAssetPath(path) ? "" : decodeUtf8(f.bytes), hash: f.hash, bytes: isAssetPath(path) ? f.bytes : undefined });
  });
  const plan = planSynchronization(localPlanFiles, remotePlanFiles, prior, now);
  const next = plan.nextState;
  const downloaded = plan.downloads;
  const deleteLocalPaths = plan.deleteLocalPaths;
  const uploads = plan.uploads;
  const remoteDeletes = plan.remoteDeletes;
  summary.unchanged = plan.unchanged;
  summary.conflicts = plan.conflictCopies.length;

  const failedConflictCopies = new Set<string>();
  for (let i = 0; i < plan.conflictCopies.length; i++) {
    const cc = plan.conflictCopies[i]!;
    try {
      await store.write(cc.conflictPath, cc.bytes ? new Uint8Array(cc.bytes) : encodeUtf8(cc.text));
    } catch (e) {
      failedConflictCopies.add(cc.path);
      summary.errors.push(`conflict copy ${cc.path}: ${(e as Error).message}`);
    }
  }

  // The manifest is derived metadata rather than independent user content.
  // Keep it out of the normal three-way file plan: applying an unchanged remote
  // manifest every run would erase local renames before they can upload, while
  // treating it as a regular conflicting file can strand a target with an
  // invalid/foreign workspace.json. Instead apply it only when its remote hash
  // changed, import unmanifested markdown with deterministic ids, then write
  // the merged manifest back after content mutations below.
  const remoteManifestEntry = remote.get(SYNC_MANIFEST_PATH);
  const remoteManifestText = remoteManifestEntry ? decodeUtf8(remoteManifestEntry.bytes) : "";
  const existingRemoteManifest = remoteManifestText ? parseSyncManifest(remoteManifestText) : null;
  const priorManifestRemoteHash = prior.files[SYNC_MANIFEST_PATH]?.remoteHash;
  const remoteManifestChanged = !!(existingRemoteManifest && remoteManifestEntry && remoteManifestEntry.hash !== priorManifestRemoteHash);
  const shouldApplyManifest = !!(existingRemoteManifest && (remoteManifestChanged || !priorManifestRemoteHash));
  const baseManifest = existingRemoteManifest;
  const knownPaths = new Set<string>();
  baseManifest?.pages.forEach(p => knownPaths.add(normalizeRemotePath(p.path)));
  local.manifest.pages.forEach(p => knownPaths.add(normalizeRemotePath(p.path)));
  const inferredPages = inferredManifestPagesForDownloads(downloaded, knownPaths, now);
  const remoteManifest = inferredPages.length
    ? {
        format: "salticus-workspace" as const,
        version: 1 as const,
        exportedAt: baseManifest?.exportedAt ?? now,
        rootOrder: [...new Set([...(baseManifest?.rootOrder ?? []), ...inferredPages.filter(p => !p.parentId).map(p => p.id)])],
        pages: [...(baseManifest?.pages ?? []), ...inferredPages],
      }
    : baseManifest;
  let manifestApplyFailed = false;
  let identityMigrations: PageIdentityMigration[] = [];
  if (remoteManifest && (shouldApplyManifest || inferredPages.length)) {
    try {
      identityMigrations = adoptRemotePageIdentities(remoteManifest, local);
      applyRemoteManifest(remoteManifest, prior.manifestPages ?? {});
    } catch (e) {
      manifestApplyFailed = true;
      summary.errors.push(`manifest apply failed: ${(e as Error).message}`);
    }
  }

  const pageByPath = new Map<string, { id: string; type: string }>();
  remoteManifest?.pages.forEach(p => pageByPath.set(normalizeRemotePath(p.path), { id: p.id, type: p.type }));
  local.manifest.pages.forEach(p => {
    if (!pageByPath.has(normalizeRemotePath(p.path))) pageByPath.set(normalizeRemotePath(p.path), { id: p.id, type: p.type });
  });

  for (let i = 0; i < downloaded.length; i++) {
    const d = downloaded[i]!;
    if (d.path === SYNC_MANIFEST_PATH) continue;
    if (failedConflictCopies.has(d.path)) {
      // Never overwrite the local copy when its preservation copy could not
      // be written. Keep the old baseline so the conflict is retried instead
      // of silently becoming remote-wins data loss.
      if (prior.files[d.path]) next.files[d.path] = { ...prior.files[d.path] };
      else delete next.files[d.path];
      continue;
    }
    if (isAssetPath(d.path)) {
      try {
        const id = assetIdFromPath(d.path);
        if (!d.bytes || saveAsset(d.bytes) !== id) throw new Error("asset bytes do not match their content-addressed id");
        summary.downloaded++;
      } catch (e) {
        summary.errors.push(`${d.path}: ${(e as Error).message}`);
        if (prior.files[d.path]) next.files[d.path] = { ...prior.files[d.path] };
        else delete next.files[d.path];
      }
      continue;
    }
    const meta = pageByPath.get(d.path);
    if (!meta) {
      summary.errors.push(`no manifest page for ${d.path}`);
      if (prior.files[d.path]) next.files[d.path] = { ...prior.files[d.path] };
      else delete next.files[d.path];
      continue;
    }
    try {
      const live = (await captureLivePageData()).get(meta.id);
      const snapshotHash = local.files.get(d.path)?.hash;
      if (live && live.type === meta.type && snapshotHash && sha256Text(contentToSyncText(meta.type, live.data)) !== snapshotHash) {
        if (prior.files[d.path]) next.files[d.path] = { ...prior.files[d.path] };
        else delete next.files[d.path];
        continue;
      }
      applyRemoteContent(meta.id, meta.type, d.text);
      summary.downloaded++;
    } catch (e) {
      summary.errors.push(`${d.path}: ${(e as Error).message}`);
      if (prior.files[d.path]) next.files[d.path] = { ...prior.files[d.path] };
      else delete next.files[d.path];
    }
  }

  // A rename/move exports the same page at a new path and makes the old path
  // look remotely deleted. Never trash the page for the old path when the
  // post-manifest workspace still has that page living somewhere else —
  // otherwise a cross-device rename would download the renamed copy and then
  // immediately delete the page through its stale old path.
  const postManifestExport = exportWorkspace();
  const currentPathByPageId = new Map<string, string>();
  postManifestExport.files.forEach((f, p) => {
    if (f.pageId) currentPathByPageId.set(f.pageId, p);
  });
  for (let i = 0; i < deleteLocalPaths.length; i++) {
    const path = deleteLocalPaths[i]!;
    if (isAssetPath(path)) {
      try {
        deleteAsset(assetIdFromPath(path));
        summary.deletedLocal++;
      } catch (e) {
        summary.errors.push(`local delete ${path}: ${(e as Error).message}`);
        next.files[path] = { ...prior.files[path] };
      }
      continue;
    }
    const rawPageId = prior.files[path]?.pageId ?? pageByPath.get(path)?.id;
    const pageId = rawPageId ? (identityMigrations.find(m => m.from === rawPageId)?.to ?? rawPageId) : undefined;
    if (pageId) {
      const currentPath = currentPathByPageId.get(pageId);
      if (currentPath && currentPath !== path) continue;
      try {
        deleteSyncedPage(pageId);
        summary.deletedLocal++;
      } catch (e) {
        summary.errors.push(`local delete ${path}: ${(e as Error).message}`);
        next.files[path] = { ...prior.files[path] };
      }
    }
  }

  pruneEmptySyntheticFolders();

  // Downloads are parsed into Salticus' canonical document model, which need
  // not byte-for-byte reproduce arbitrary markdown/JSON formatting. Re-export
  // after applying them and remember the canonical local hash; otherwise the
  // next run would mistake formatting normalization for a user edit and
  // upload it back over the remote file.
  const finalLocal = exportWorkspace();
  Object.keys(next.files).forEach(path => {
    const lf = finalLocal.files.get(path);
    if (!lf) return;
    next.files[path] = { ...next.files[path], pageId: lf.pageId, localHash: lf.hash };
  });

  for (let i = 0; i < uploads.length; i++) {
    const u = uploads[i]!;
    try {
      await store.write(u.path, u.bytes ? new Uint8Array(u.bytes) : encodeUtf8(u.text));
      summary.uploaded++;
    } catch (e) {
      summary.errors.push(`upload ${u.path}: ${(e as Error).message}`);
      const lf = local.files.get(u.path);
      if (lf) next.files[u.path] = { pageId: lf.pageId, localHash: lf.hash, remoteHash: prior.files[u.path]?.remoteHash };
    }
  }
  for (let i = 0; i < remoteDeletes.length; i++) {
    const path = remoteDeletes[i]!;
    try {
      await store.delete(path);
      summary.deletedRemote++;
    } catch (e) {
      summary.errors.push(`remote delete ${path}: ${(e as Error).message}`);
      next.files[path] = { ...prior.files[path] };
    }
  }

  let manifestConverged = false;
  const finalManifestFile = finalLocal.files.get(SYNC_MANIFEST_PATH);
  if (finalManifestFile) {
    const remoteMatches = !!(remoteManifestEntry && remoteManifestEntry.hash === finalManifestFile.hash);
    if (remoteMatches) {
      manifestConverged = true;
      next.files[SYNC_MANIFEST_PATH] = { localHash: finalManifestFile.hash, remoteHash: finalManifestFile.hash };
    } else if (!manifestApplyFailed) {
      try {
        await store.write(SYNC_MANIFEST_PATH, encodeUtf8(finalManifestFile.text));
        summary.uploaded++;
        manifestConverged = true;
        next.files[SYNC_MANIFEST_PATH] = { localHash: finalManifestFile.hash, remoteHash: finalManifestFile.hash };
      } catch (e) {
        summary.errors.push(`upload ${SYNC_MANIFEST_PATH}: ${(e as Error).message}`);
        next.files[SYNC_MANIFEST_PATH] = {
          localHash: finalManifestFile.hash,
          remoteHash: prior.files[SYNC_MANIFEST_PATH]?.remoteHash,
        };
      }
    } else {
      next.files[SYNC_MANIFEST_PATH] = {
        localHash: finalManifestFile.hash,
        remoteHash: prior.files[SYNC_MANIFEST_PATH]?.remoteHash,
      };
    }
  }

  if (!summary.errors.length) {
    try {
      await store.finalize?.(`Salticus workspace sync ${new Date(now).toISOString()}`);
    } catch (e) {
      summary.errors.push(`finalize: ${(e as Error).message}`);
    }
  }

  if (manifestConverged) {
    next.manifestPages = {};
    finalLocal.manifest.pages.forEach(mp => {
      next.manifestPages![mp.id] = manifestPageSyncState(mp);
    });
  } else if (prior.manifestPages) {
    next.manifestPages = JSON.parse(JSON.stringify(prior.manifestPages)) as typeof prior.manifestPages;
  }
  return { state: next, summary, identityMigrations };
}

export function summaryText(s: SyncSummary): string {
  const parts = [`↑${s.uploaded}`, `↓${s.downloaded}`];
  if (s.deletedRemote) parts.push(`remote deletes ${s.deletedRemote}`);
  if (s.deletedLocal) parts.push(`local deletes ${s.deletedLocal}`);
  if (s.conflicts) parts.push(`conflicts ${s.conflicts}`);
  if (s.errors.length) parts.push(`errors ${s.errors.length}`);
  return parts.join(" · ");
}
