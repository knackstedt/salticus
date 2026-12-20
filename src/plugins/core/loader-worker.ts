// ============================================================================
// loader-worker.ts — spawn and supervise a sandboxed plugin worker.
//
// HONEST SECURITY NOTE: this is stability isolation, not a hard sandbox.
// The worker runs the full JS runtime — determined malicious code can reach
// node:fs/network through imports. What it cannot do is touch app internals
// directly, and every sanctioned capability crosses the permission-checked
// RPC boundary. Crash/runaway containment + API shaping, not a security
// boundary.
// ============================================================================

import { createLogger } from "@downdraft/engine/util/logger";
import { RpcEndpoint, workerWire } from "./rpc";
import type { PluginManifest, PluginPermission } from "./manifest";
import type { SalticusPluginAPI } from "./api/types";
import { PLUGIN_HOST_VERSION } from "./api/services";
import { appPaths } from "./api/paths";

const log = createLogger();
const READY_TIMEOUT_MS = 15_000;
const HB_SILENCE_MS = 18_000;

export interface WorkerLoadResult {
  dispose(): Promise<void>;
  /** Fires when the worker dies unexpectedly (error or heartbeat silence). */
  onDeath(cb: (reason: string) => void): void;
}

export async function loadWorkerPlugin(
  manifest: PluginManifest,
  entryUrl: string,
  api: SalticusPluginAPI,
  granted: Set<PluginPermission>,
): Promise<WorkerLoadResult> {
  const worker = new Worker(new URL("./worker-entry.ts", import.meta.url), { type: "module" });
  const endpoint = new RpcEndpoint(workerWire(worker), `host:${manifest.id}`);
  endpoint.serve(api);

  let lastHb = Date.now();
  let dead = false;
  const deathCbs: ((reason: string) => void)[] = [];
  const die = (reason: string) => {
    if (dead) return;
    dead = true;
    deathCbs.forEach((cb) => { try { cb(reason); } catch { /* ignore */ } });
  };

  worker.addEventListener("message", (ev: MessageEvent) => {
    const msg = ev.data as { t?: string };
    if (msg?.t === "hb") lastHb = Date.now();
  });
  worker.onerror = (e) => {
    die(`worker error: ${e.message}`);
  };

  // Meta snapshot — readonly scalars materialized worker-side.
  const meta: Record<string, unknown> = {
    "apiVersion": api.apiVersion,
    "app.version": PLUGIN_HOST_VERSION,
    "app.paths": appPaths(),
    "secrets.available": api.secrets.available,
    "storage.dir": api.storage.dir,
    "browser.available": api.browser.available,
  };

  const ready = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`plugin "${manifest.id}" activation timed out (${READY_TIMEOUT_MS}ms)`));
    }, READY_TIMEOUT_MS);
    const onMsg = (ev: MessageEvent) => {
      const msg = ev.data as { t?: string; error?: string };
      if (msg?.t === "ready") { cleanup(); resolve(); }
      else if (msg?.t === "error") { cleanup(); reject(new Error(msg.error ?? "activation failed")); }
    };
    const cleanup = () => {
      clearTimeout(timer);
      worker.removeEventListener("message", onMsg);
    };
    worker.addEventListener("message", onMsg);
  });

  worker.postMessage({
    t: "init",
    entryUrl,
    pluginId: manifest.id,
    granted: [...granted],
    meta,
  });

  await ready;

  // Heartbeat supervision — silence means a wedged event loop.
  const hbTimer = setInterval(() => {
    if (!dead && Date.now() - lastHb > HB_SILENCE_MS) {
      die(`heartbeat silence (${HB_SILENCE_MS}ms)`);
    }
  }, 4000);
  (hbTimer as unknown as { unref?: () => void }).unref?.();

  log.info("plugin-loader", `"${manifest.id}" active in worker`);

  return {
    onDeath(cb) { deathCbs.push(cb); },
    async dispose() {
      clearInterval(hbTimer);
      try { worker.postMessage({ t: "dispose" }); } catch { /* ignore */ }
      endpoint.dispose();
      // Give the worker a moment to run its dispose hooks, then terminate.
      await new Promise((r) => setTimeout(r, 120));
      try { worker.terminate(); } catch { /* ignore */ }
    },
  };
}
