import { describe, expect, test } from "bun:test";
import { validateManifest, permissionHash, PLUGIN_PERMISSIONS } from "../../src/plugins/core/manifest";
import { RpcEndpoint } from "../../src/plugins/core/rpc";
import { registry } from "../../src/plugins/core/registry";
import { resetLibraryForTests } from "../../src/plugins/core/api/library";
import { assetsDir, musicDir } from "../../src/app/user-dirs";
import { buildPluginAPI } from "../../src/plugins/core/api";
import { mkdirSync, rmSync, writeFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const validManifest = {
  id: "test-plugin",
  name: "Test",
  version: "0.1.0",
  apiVersion: 1,
  main: "./index.js",
  permissions: ["workspace.read", "net.http"],
};

describe("manifest validation", () => {
  test("valid manifest passes", () => {
    const v = validateManifest(validManifest);
    expect(v.ok).toBe(true);
    expect(v.errors).toEqual([]);
  });

  test("bad id / missing fields / unknown permissions fail with all errors", () => {
    const v = validateManifest({ id: "Bad ID!", permissions: ["workspace.read", "fly"], apiVersion: 1, main: "./x.js" });
    expect(v.ok).toBe(false);
    expect(v.errors.some((e) => e.includes("id"))).toBe(true);
    expect(v.errors.some((e) => e.includes("name"))).toBe(true);
    expect(v.errors.some((e) => e.includes("fly"))).toBe(true);
  });

  test("path escape in main rejected", () => {
    const v = validateManifest({ ...validManifest, main: "../evil.js" });
    expect(v.ok).toBe(false);
  });

  test("wrong apiVersion rejected", () => {
    expect(validateManifest({ ...validManifest, apiVersion: 99 }).ok).toBe(false);
  });

  test("permission hash is order-independent and set-sensitive", () => {
    expect(permissionHash(["a", "b"])).toBe(permissionHash(["b", "a"]));
    expect(permissionHash(["a", "b"])).not.toBe(permissionHash(["a"]));
  });

  test("every permission has a consent label", async () => {
    const { PERMISSION_LABELS } = await import("../../src/plugins/core/manifest");
    PLUGIN_PERMISSIONS.forEach((p) => expect(PERMISSION_LABELS[p]).toBeTruthy());
  });
});

describe("rpc", () => {
  function linkedPair(): [RpcEndpoint, RpcEndpoint] {
    let a2b: (msg: unknown) => void = () => {};
    let b2a: (msg: unknown) => void = () => {};
    const a = new RpcEndpoint({ post: (m) => queueMicrotask(() => a2b(m)), onMessage: (cb) => { b2a = cb; } }, "a");
    const b = new RpcEndpoint({ post: (m) => queueMicrotask(() => b2a(m)), onMessage: (cb) => { a2b = cb; } }, "b");
    return [a, b];
  }

  test("method call round-trips args and results", async () => {
    const [a, b] = linkedPair();
    b.serve({ math: { add: (x: number, y: number) => x + y } });
    const proxy = a.proxy() as { math: { add: (x: number, y: number) => Promise<number> } };
    expect(await proxy.math.add(2, 3)).toBe(5);
  });

  test("errors propagate with message", async () => {
    const [a, b] = linkedPair();
    b.serve({ x: { boom: () => { throw new Error("kablam"); } } });
    const proxy = a.proxy() as { x: { boom: () => Promise<void> } };
    await expect(proxy.x.boom()).rejects.toThrow("kablam");
  });

  test("callbacks cross the wire WITH return values", async () => {
    const [a, b] = linkedPair();
    b.serve({
      svc: {
        async useCb(cb: (q: string) => Promise<string>) {
          return "got:" + await cb("ping");
        },
      },
    });
    const proxy = a.proxy() as { svc: { useCb: (cb: (q: string) => Promise<string>) => Promise<string> } };
    const out = await proxy.svc.useCb(async (q) => q + "-pong");
    expect(out).toBe("got:ping-pong");
  });

  test("binary payloads pass through", async () => {
    const [a, b] = linkedPair();
    b.serve({ io: { len: (buf: Uint8Array) => buf.length } });
    const proxy = a.proxy() as { io: { len: (b: Uint8Array) => Promise<number> } };
    expect(await proxy.io.len(new Uint8Array(42))).toBe(42);
  });
});

describe("extension registry", () => {
  test("contributions register and cascade-remove by plugin", () => {
    const dispose = registry.addCommand({ pluginId: "px", id: "px:c1", title: "C1", run: () => {} });
    registry.addMcpTool({ pluginId: "px", name: "t", description: "", inputSchema: {}, handler: () => ({}) });
    registry.addNavSection({ pluginId: "px", id: "s", label: "S", icon: "i" });
    expect(registry.commands.has("px:c1")).toBe(true);
    expect(registry.mcpTools.has("px__t")).toBe(true);
    registry.removePlugin("px");
    expect(registry.commands.has("px:c1")).toBe(false);
    expect(registry.mcpTools.has("px__t")).toBe(false);
    expect(registry.navSections.has("px:s")).toBe(false);
    dispose(); // harmless after cascade
  });
});

describe("plugin api surface", () => {
  test("permission enforcement throws naming the missing permission", () => {
    const disposers: (() => void)[] = [];
    const api = buildPluginAPI({ pluginId: "zz", granted: new Set(), mode: "inproc", disposers });
    expect(() => api.workspace.pages()).toThrow('lacks permission "workspace.read"');
    expect(() => api.secrets.get("x")).toThrow('lacks permission "secrets"');
  });

  test("granted permissions pass", () => {
    const disposers: (() => void)[] = [];
    const api = buildPluginAPI({ pluginId: "zz", granted: new Set(["workspace.read"]), mode: "inproc", disposers });
    expect(Array.isArray(api.workspace.pages())).toBe(true);
  });

  test("net server fixture serves routes over loopback", async () => {
    const disposers: (() => void)[] = [];
    const api = buildPluginAPI({ pluginId: "srv", granted: new Set(["net.server"]), mode: "inproc", disposers });
    const server = await api.net.createServer({
      routes: [{
        method: "GET", path: "/items/:id",
        handler: (req) => ({ body: JSON.stringify({ id: req.params.id, q: req.query.x }) }),
      }],
    });
    expect(server.port).toBeGreaterThan(0);
    const res = await fetch(`${server.url}/items/42?x=yes`);
    const body = await res.json() as { id: string; q: string };
    expect(body).toEqual({ id: "42", q: "yes" });
    server.close();
  });

  test("ai/cloud/render registry surfaces round-trip through fixtures", async () => {
    const disposers: (() => void)[] = [];
    const api = buildPluginAPI({
      pluginId: "fx",
      granted: new Set(["ai.provider", "cloud.provider", "render.export"]),
      mode: "inproc",
      disposers,
    });
    api.ai.registerProvider({ id: "mock", label: "Mock", complete: async (req) => ({ text: "echo:" + req.prompt }) });
    const out = await api.ai.complete("mock", { prompt: "hi" });
    expect(out.text).toBe("echo:hi");
    expect(api.ai.listProviders().length).toBeGreaterThan(0);

    const mem = new Map<string, Uint8Array>();
    api.cloud.registerProvider({
      id: "mem", label: "Mem",
      get: async (p) => mem.get(p) ?? null,
      put: async (p, b) => void mem.set(p, b),
      delete: async (p) => void mem.delete(p),
      list: async () => [...mem.keys()],
    });
    expect(api.cloud.listProviders().some((p) => p.id === "mem")).toBe(true);

    api.render.registerPipeline({ id: "concat", label: "Concat", render: async (ids) => ({ files: ids.map((i) => `${i}.md`) }) });
    const r = await api.render.run("concat", ["a", "b"], "/var/tmp/out");
    expect(r.files).toEqual(["a.md", "b.md"]);

    registry.removePlugin("fx");
  });
});

describe("library service", () => {
  const root = join("/var/tmp", `salticus-lib-test-${process.pid}`);

  test("provenance enforcement + dedupe + sidecar", async () => {
    resetLibraryForTests();
    rmSync(root, { recursive: true, force: true });
    mkdirSync(root, { recursive: true });

    const disposers: (() => void)[] = [];
    const api = buildPluginAPI({
      pluginId: "lib",
      granted: new Set(["library.write", "library.read", "storage.local"]),
      mode: "inproc",
      disposers,
    });
    // Point the collection root setting at our scratch dir (no bridge in tests — mem fallback).
    api.settings.set("library.assets.root", root);
    const col = await api.library.openCollection({ id: "assets", label: "Assets" });
    expect(col).toBeTruthy();
    expect(col!.root).toBe(root);

    // Missing provenance is refused.
    await expect(api.library.importBytes("assets", new Uint8Array([1, 2]), "a.bin", {} as never))
      .rejects.toThrow("sourceUrl");

    const prov = { sourceUrl: "https://example.com/pack", accessedAt: new Date().toISOString(), license: "CC0" };
    const bytes = new Uint8Array([1, 2, 3, 4]);
    const item = await api.library.importBytes("assets", bytes, "pack.zip", prov);
    expect(item.id).toBeTruthy();
    // Dedupe: same bytes → same id.
    const item2 = await api.library.importBytes("assets", bytes, "pack-again.zip", prov);
    expect(item2.id).toBe(item.id);

    // Sidecar exists next to the file.
    const path = await api.library.itemPath("assets", item.id);
    expect(path).toBeTruthy();
    expect(existsSync(`${path}.attribution.json`)).toBe(true);
    const sidecar = JSON.parse(readFileSync(`${path}.attribution.json`, "utf8"));
    expect(sidecar.license).toBe("CC0");

    const list = await api.library.list("assets", { query: "pack" });
    expect(list.length).toBe(1);

    rmSync(root, { recursive: true, force: true });
  });

  test("default collection root avoids the folder picker", async () => {
    resetLibraryForTests();
    const defaultRoot = join("/var/tmp", `salticus-lib-default-test-${process.pid}`);
    rmSync(defaultRoot, { recursive: true, force: true });

    const disposers: (() => void)[] = [];
    const api = buildPluginAPI({
      pluginId: "lib-default",
      granted: new Set(["library.write", "library.read"]),
      mode: "inproc",
      disposers,
    });
    let picked = false;
    const g = globalThis as Record<string, unknown>;
    const prior = g.downdraft;
    g.downdraft = {
      pickFolder: async () => {
        picked = true;
        return null;
      },
    };
    try {
      const col = await api.library.openCollection({ id: "defaults", label: "Defaults", defaultRoot });
      expect(col?.root).toBe(defaultRoot);
      expect(api.settings.get<string>("library.defaults.root")).toBe(defaultRoot);
      expect(picked).toBe(false);
    } finally {
      if (prior === undefined) delete g.downdraft;
      else g.downdraft = prior;
      rmSync(defaultRoot, { recursive: true, force: true });
    }
  });

  test("library directory defaults use home assets plus XDG music", () => {
    const home = join("/var/tmp", `salticus-xdg-home-test-${process.pid}`);
    const configHome = join(home, ".config");
    mkdirSync(configHome, { recursive: true });
    writeFileSync(join(configHome, "user-dirs.dirs"), 'XDG_MUSIC_DIR="$HOME/Audio"\n');
    expect(assetsDir(home)).toBe(join(home, "Assets"));
    expect(musicDir(home, { configHome, useCommand: false })).toBe(join(home, "Audio"));
    writeFileSync(join(configHome, "user-dirs.dirs"), 'XDG_DESKTOP_DIR="$HOME/Desktop"\n');
    expect(musicDir(home, { configHome, useCommand: false })).toBe(join(home, "Music"));
    rmSync(home, { recursive: true, force: true });
  });

});
