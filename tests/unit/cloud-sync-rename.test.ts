import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const temps: string[] = [];
function temp(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  temps.push(d);
  return d;
}

afterEach(() => {
  while (temps.length) rmSync(temps.pop()!, { recursive: true, force: true });
});

describe("workspace sync metadata merge", () => {
  test("a stale remote union manifest does not erase an in-flight local rename", async () => {
    process.env.XDG_DATA_HOME = temp("salticus-sync-data-");
    process.env.XDG_CONFIG_HOME = temp("salticus-sync-config-");
    const { store } = await import("../../src/app/store");
    const { createPage, renamePage } = await import("../../src/app/actions");
    const { savePageContent } = await import("../../src/app/workspace");
    const { synchronizeTarget } = await import("../../src/plugins/builtin/cloud-sync/sync-engine");
    const { SYNC_MANIFEST_PATH } = await import("../../src/plugins/builtin/cloud-sync/workspace");
    const priorState = store.getState();
    store.setState({ pages: {}, rootOrder: [], openTabs: [], activePageId: null });
    try {
      const mem = new Map<string, Uint8Array>();
      const remote = {
        kind: "git" as const,
        label: "mem",
        async list() { return [...mem.keys()].map(path => ({ path, size: mem.get(path)!.length })); },
        async read(path: string) {
          const bytes = mem.get(path);
          return bytes ? { bytes, entry: { path, size: bytes.length } } : null;
        },
        async write(path: string, bytes: Uint8Array) {
          mem.set(path, new Uint8Array(bytes));
          return { path, size: bytes.length };
        },
        async delete(path: string) { mem.delete(path); },
      };
      const target = { id: "t", kind: "git" as const, label: "t", enabled: true, remotePath: "", createdAt: 1 };
      const api = {} as never;
      const page = createPage({ title: "Rename Me", type: "doc" });
      savePageContent(page.id, { v: 2, type: "doc", data: { blocks: [] } });
      let result = await synchronizeTarget(api, target, remote, undefined);
      expect(result.summary.errors).toEqual([]);

      // Another device publishes an unrelated manifest union before it has
      // seen this device's rename. The target page metadata in that manifest
      // is therefore stale.
      const manifest = JSON.parse(new TextDecoder().decode(mem.get(SYNC_MANIFEST_PATH)!)) as {
        rootOrder: string[];
        pages: Array<Record<string, unknown>>;
      };
      manifest.pages.push({
        id: "page_other", title: "Other Welcome", type: "doc", parentId: null,
        path: "Other Welcome.md", favorite: false, icon: null, children: [], createdAt: 2, updatedAt: 2,
      });
      manifest.rootOrder.push("page_other");
      mem.set(SYNC_MANIFEST_PATH, new TextEncoder().encode(JSON.stringify(manifest, null, 1) + "\n"));

      renamePage(page.id, "Renamed Correctly");
      savePageContent(page.id, { v: 2, type: "doc", data: { blocks: [] } });
      result = await synchronizeTarget(api, target, remote, result.state);
      expect(result.summary.errors).toEqual([]);
      expect(mem.has("Renamed Correctly.md")).toBe(true);
      expect(mem.has("Rename Me.md")).toBe(false);
      const merged = JSON.parse(new TextDecoder().decode(mem.get(SYNC_MANIFEST_PATH)!)) as {
        pages: Array<{ id: string; title: string; path: string }>;
      };
      expect(merged.pages.find(p => p.id === page.id)).toMatchObject({ title: "Renamed Correctly", path: "Renamed Correctly.md" });
      expect(merged.pages.some(p => p.id === "page_other")).toBe(true);
    } finally {
      store.setState({ pages: priorState.pages, rootOrder: priorState.rootOrder, openTabs: priorState.openTabs, activePageId: priorState.activePageId });
    }
  });

  test("plain markdown folders import as metadata-only hierarchy without marker files", async () => {
    process.env.XDG_DATA_HOME = temp("salticus-sync-data-");
    process.env.XDG_CONFIG_HOME = temp("salticus-sync-config-");
    const { store } = await import("../../src/app/store");
    const { synchronizeTarget } = await import("../../src/plugins/builtin/cloud-sync/sync-engine");
    const priorState = store.getState();
    store.setState({ pages: {}, rootOrder: [], openTabs: [], activePageId: null });
    try {
      const mem = new Map<string, Uint8Array>();
      mem.set("Manual/Sub/Nested.md", new TextEncoder().encode("# Nested\n"));
      const remote = {
        kind: "git" as const,
        label: "mem",
        async list() { return [...mem.keys()].map(path => ({ path, size: mem.get(path)!.length })); },
        async read(path: string) {
          const bytes = mem.get(path);
          return bytes ? { bytes, entry: { path, size: bytes.length } } : null;
        },
        async write(path: string, bytes: Uint8Array) {
          mem.set(path, new Uint8Array(bytes));
          return { path, size: bytes.length };
        },
        async delete(path: string) { mem.delete(path); },
      };
      const target = { id: "t2", kind: "git" as const, label: "t", enabled: true, remotePath: "", createdAt: 1 };
      const result = await synchronizeTarget({} as never, target, remote, undefined);
      expect(result.summary.errors).toEqual([]);
      expect(mem.has("Manual/Sub/Nested.md")).toBe(true);
      expect(mem.has("Manual.md")).toBe(false);
      expect(mem.has("Manual/Sub.md")).toBe(false);
      const pages = Object.values(store.getState().pages);
      const manual = pages.find(p => p.title === "Manual");
      const sub = pages.find(p => p.title === "Sub");
      const nested = pages.find(p => p.title === "Nested");
      expect(manual?.id.startsWith("page_sync_dir_")).toBe(true);
      expect(sub?.parentId).toBe(manual?.id);
      expect(nested?.parentId).toBe(sub?.id);

      const second = await synchronizeTarget({} as never, target, remote, result.state);
      expect(second.summary.errors).toEqual([]);
      expect(second.summary.uploaded).toBe(0);
      expect(second.summary.downloaded).toBe(0);

      mem.delete("Manual/Sub/Nested.md");
      const third = await synchronizeTarget({} as never, target, remote, second.state);
      expect(third.summary.errors).toEqual([]);
      expect(third.summary.deletedLocal).toBe(1);
      const afterDelete = store.getState().pages;
      expect(afterDelete[nested!.id]?.deleted).toBe(true);
      expect(afterDelete[sub!.id]?.deleted).toBe(true);
      expect(afterDelete[manual!.id]?.deleted).toBe(true);
    } finally {
      store.setState({ pages: priorState.pages, rootOrder: priorState.rootOrder, openTabs: priorState.openTabs, activePageId: priorState.activePageId });
    }
  });

  test("deleting a remote folder index does not cascade-delete surviving children", async () => {
    process.env.XDG_DATA_HOME = temp("salticus-sync-data-");
    process.env.XDG_CONFIG_HOME = temp("salticus-sync-config-");
    const { store } = await import("../../src/app/store");
    const { synchronizeTarget } = await import("../../src/plugins/builtin/cloud-sync/sync-engine");
    const priorState = store.getState();
    store.setState({ pages: {}, rootOrder: [], openTabs: [], activePageId: null });
    try {
      const mem = new Map<string, Uint8Array>([
        ["Manual.md", new TextEncoder().encode("# Manual\n")],
        ["Manual/Sub/Nested.md", new TextEncoder().encode("# Nested\n")],
      ]);
      const remote = {
        kind: "git" as const,
        label: "mem",
        async list() { return [...mem.keys()].map(path => ({ path, size: mem.get(path)!.length })); },
        async read(path: string) {
          const bytes = mem.get(path);
          return bytes ? { bytes, entry: { path, size: bytes.length } } : null;
        },
        async write(path: string, bytes: Uint8Array) {
          mem.set(path, new Uint8Array(bytes));
          return { path, size: bytes.length };
        },
        async delete(path: string) { mem.delete(path); },
      };
      const target = { id: "t3", kind: "git" as const, label: "t", enabled: true, remotePath: "", createdAt: 1 };
      const first = await synchronizeTarget({} as never, target, remote, undefined);
      expect(first.summary.errors).toEqual([]);
      const pages = () => store.getState().pages;
      const manual = Object.values(pages()).find(p => p.title === "Manual")!;
      const nested = Object.values(pages()).find(p => p.title === "Nested")!;
      mem.delete("Manual.md");
      const second = await synchronizeTarget({} as never, target, remote, first.state);
      expect(second.summary.errors).toEqual([]);
      expect(pages()[manual.id]?.deleted).toBe(false);
      expect(pages()[nested.id]?.deleted).toBe(false);
      expect(Object.values(pages()).find(p => p.title === "Sub")?.deleted).toBe(false);
      mem.delete("Manual/Sub/Nested.md");
      const third = await synchronizeTarget({} as never, target, remote, second.state);
      expect(third.summary.errors).toEqual([]);
      expect(pages()[nested.id]?.deleted).toBe(true);
      expect(pages()[manual.id]?.deleted).toBe(true);
    } finally {
      store.setState({ pages: priorState.pages, rootOrder: priorState.rootOrder, openTabs: priorState.openTabs, activePageId: priorState.activePageId });
    }
  });

  test("whiteboard image assets round-trip as binary sync files and propagate deletion", async () => {
    process.env.XDG_DATA_HOME = temp("salticus-sync-data-");
    process.env.XDG_CONFIG_HOME = temp("salticus-sync-config-");
    const { store } = await import("../../src/app/store");
    const { synchronizeTarget } = await import("../../src/plugins/builtin/cloud-sync/sync-engine");
    const { saveAsset, loadAsset, deleteAsset } = await import("../../src/wb/assets");
    const priorState = store.getState();
    store.setState({ pages: {}, rootOrder: [], openTabs: [], activePageId: null });
    try {
      const bytes = new Uint8Array([137, 80, 78, 71, 1, 2, 3, 4, 255]);
      const id = saveAsset(bytes);
      const path = `.salticus/assets/${id}.png`;
      const mem = new Map<string, Uint8Array>();
      const remote = {
        kind: "git" as const,
        label: "mem",
        async list() { return [...mem.keys()].map(path => ({ path, size: mem.get(path)!.length })); },
        async read(path: string) {
          const bytes = mem.get(path);
          return bytes ? { bytes, entry: { path, size: bytes.length } } : null;
        },
        async write(path: string, bytes: Uint8Array) {
          mem.set(path, new Uint8Array(bytes));
          return { path, size: bytes.length };
        },
        async delete(path: string) { mem.delete(path); },
      };
      const target = { id: "t4", kind: "git" as const, label: "t", enabled: true, remotePath: "", createdAt: 1 };
      const first = await synchronizeTarget({} as never, target, remote, undefined);
      expect(first.summary.errors).toEqual([]);
      expect([...mem.get(path)!]).toEqual([...bytes]);

      mem.delete(path);
      const second = await synchronizeTarget({} as never, target, remote, first.state);
      expect(second.summary.errors).toEqual([]);
      expect(loadAsset(id)).toBeNull();

      mem.set(path, bytes);
      const third = await synchronizeTarget({} as never, target, remote, second.state);
      expect(third.summary.errors).toEqual([]);
      expect([...loadAsset(id)!]).toEqual([...bytes]);
      deleteAsset(id);
    } finally {
      store.setState({ pages: priorState.pages, rootOrder: priorState.rootOrder, openTabs: priorState.openTabs, activePageId: priorState.activePageId });
    }
  });

  test("an empty remote listing after a non-empty baseline is refused as a mass-delete ambiguity", async () => {
    process.env.XDG_DATA_HOME = temp("salticus-sync-data-");
    process.env.XDG_CONFIG_HOME = temp("salticus-sync-config-");
    const { store } = await import("../../src/app/store");
    const { createPage } = await import("../../src/app/actions");
    const { savePageContent } = await import("../../src/app/workspace");
    const { synchronizeTarget } = await import("../../src/plugins/builtin/cloud-sync/sync-engine");
    const priorState = store.getState();
    store.setState({ pages: {}, rootOrder: [], openTabs: [], activePageId: null });
    try {
      const mem = new Map<string, Uint8Array>();
      const remote = {
        kind: "git" as const,
        label: "mem",
        async list() { return [...mem.keys()].map(path => ({ path, size: mem.get(path)!.length })); },
        async read(path: string) {
          const bytes = mem.get(path);
          return bytes ? { bytes, entry: { path, size: bytes.length } } : null;
        },
        async write(path: string, bytes: Uint8Array) {
          mem.set(path, new Uint8Array(bytes));
          return { path, size: bytes.length };
        },
        async delete(path: string) { mem.delete(path); },
      };
      const target = { id: "t5", kind: "git" as const, label: "t", enabled: true, remotePath: "", createdAt: 1 };
      const page = createPage({ title: "Guarded", type: "doc" });
      savePageContent(page.id, { v: 2, type: "doc", data: { blocks: [] } });
      const first = await synchronizeTarget({} as never, target, remote, undefined);
      expect(first.summary.errors).toEqual([]);
      mem.clear();
      await expect(synchronizeTarget({} as never, target, remote, first.state)).rejects.toThrow(/refusing to interpret/);
      expect(store.getState().pages[page.id]?.deleted).not.toBe(true);
    } finally {
      store.setState({ pages: priorState.pages, rootOrder: priorState.rootOrder, openTabs: priorState.openTabs, activePageId: priorState.activePageId });
    }
  });

  test("same-path pages adopt the canonical remote page id without duplicating or breaking references", async () => {
    process.env.XDG_DATA_HOME = temp("salticus-sync-data-");
    process.env.XDG_CONFIG_HOME = temp("salticus-sync-config-");
    const { store } = await import("../../src/app/store");
    const { createPage } = await import("../../src/app/actions");
    const { savePageContent, loadPageContent } = await import("../../src/app/workspace");
    const { synchronizeTarget } = await import("../../src/plugins/builtin/cloud-sync/sync-engine");
    const { SYNC_MANIFEST_PATH } = await import("../../src/plugins/builtin/cloud-sync/workspace");
    const priorState = store.getState();
    store.setState({ pages: {}, rootOrder: [], openTabs: [], activePageId: null });
    try {
      const local = createPage({ title: "Shared", type: "doc", open: false });
      savePageContent(local.id, { v: 2, type: "doc", data: { blocks: [] } });
      const board = createPage({ title: "References", type: "board", open: false });
      savePageContent(board.id, { v: 2, type: "board", data: { columns: [], views: [], activeViewId: null, sourcePageId: local.id } });

      const remoteManifest = {
        format: "salticus-workspace", version: 1, exportedAt: 0,
        rootOrder: ["page_remote"],
        pages: [{ id: "page_remote", title: "Shared", type: "doc", parentId: null, path: "Shared.md", favorite: false, icon: null, children: [], createdAt: 1, updatedAt: 1 }],
      };
      const mem = new Map<string, Uint8Array>([
        ["Shared.md", new TextEncoder().encode("\n")],
        [SYNC_MANIFEST_PATH, new TextEncoder().encode(JSON.stringify(remoteManifest, null, 1) + "\n")],
      ]);
      const remote = {
        kind: "git" as const,
        label: "mem",
        async list() { return [...mem.keys()].map(path => ({ path, size: mem.get(path)!.length })); },
        async read(path: string) {
          const bytes = mem.get(path);
          return bytes ? { bytes, entry: { path, size: bytes.length } } : null;
        },
        async write(path: string, bytes: Uint8Array) {
          mem.set(path, new Uint8Array(bytes));
          return { path, size: bytes.length };
        },
        async delete(path: string) { mem.delete(path); },
      };
      const target = { id: "t6", kind: "git" as const, label: "t", enabled: true, remotePath: "", createdAt: 1 };
      const result = await synchronizeTarget({} as never, target, remote, undefined);
      expect(result.summary.errors).toEqual([]);
      expect(result.identityMigrations).toEqual([{ from: local.id, to: "page_remote" }]);
      expect(store.getState().pages[local.id]).toBeUndefined();
      expect(store.getState().pages.page_remote?.title).toBe("Shared");
      expect(loadPageContent(local.id)).toBeNull();
      expect(loadPageContent("page_remote")).not.toBeNull();
      const refs = loadPageContent(board.id)?.data as { sourcePageId?: string };
      expect(refs.sourcePageId).toBe("page_remote");
      const merged = JSON.parse(new TextDecoder().decode(mem.get(SYNC_MANIFEST_PATH)!)) as { pages: Array<{ id: string; path: string }> };
      expect(merged.pages.filter(p => p.path === "Shared.md").map(p => p.id)).toEqual(["page_remote"]);
      const second = await synchronizeTarget({} as never, target, remote, result.state);
      expect(second.summary.errors).toEqual([]);
      expect(second.summary.uploaded).toBe(0);
      expect(second.summary.downloaded).toBe(0);
    } finally {
      store.setState({ pages: priorState.pages, rootOrder: priorState.rootOrder, openTabs: priorState.openTabs, activePageId: priorState.activePageId });
    }
  });

});
