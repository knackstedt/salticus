import { describe, expect, test } from "bun:test";
import { loadWorkerPlugin } from "../../src/plugins/core/loader-worker";
import { buildPluginAPI } from "../../src/plugins/core/api";
import { registry } from "../../src/plugins/core/registry";
import { pathToFileURL } from "node:url";
import { join } from "node:path";
import type { PluginManifest, PluginPermission } from "../../src/plugins/core/manifest";

describe("worker plugin loader", () => {
  test("fixture activates in a worker and uses the api across RPC", async () => {
    const manifest: PluginManifest = {
      id: "worker-fixture",
      name: "Fixture",
      version: "0.1.0",
      apiVersion: 1,
      main: "./entry.ts",
      permissions: ["workspace.read", "ui.commands", "mcp.tools", "storage.local"],
    };
    const disposers: (() => void)[] = [];
    const granted = new Set(manifest.permissions as PluginPermission[]);
    const api = buildPluginAPI({ pluginId: manifest.id, granted, mode: "worker", disposers });

    const entryUrl = pathToFileURL(join(import.meta.dir, "../fixtures/worker-plugin/entry.ts")).href;
    const result = await loadWorkerPlugin(manifest, entryUrl, api, granted);

    // Command registered across the wire.
    const deadline = Date.now() + 3000;
    while (!registry.commands.has("worker-fixture:hello") && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(registry.commands.has("worker-fixture:hello")).toBe(true);

    await result.dispose();
    registry.removePlugin("worker-fixture");
  }, 15000);
});
