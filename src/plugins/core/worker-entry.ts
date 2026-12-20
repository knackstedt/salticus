// ============================================================================
// worker-entry.ts — bootstrap running INSIDE each plugin worker.
//
// Protocol (plain messages alongside the RPC wire):
//   host → {t:"init", entryUrl, pluginId, meta, granted}
//   worker → {t:"ready"} | {t:"error", error}
//   host → {t:"dispose"}  (worker runs dispose hooks then exits)
//   worker → {t:"hb"}     every 5s (supervision heartbeat)
//
// The worker dynamically imports the plugin entry and calls its default
// export with an RPC proxy of the host-side api. Readonly scalars arrive in
// `meta` and are materialized into the proxy tree as concrete values.
// ============================================================================

import { RpcEndpoint, workerWire } from "./rpc";

interface InitMsg {
  t: "init";
  entryUrl: string;
  pluginId: string;
  granted: string[];
  meta: Record<string, unknown>;
}

const NS = [
  "app", "settings", "secrets", "storage", "workspace", "documents",
  "ui", "search", "mcp", "net", "browser", "library", "ai", "cloud",
  "users", "render",
];

const g = globalThis as unknown as {
  postMessage(msg: unknown): void;
  addEventListener(type: "message", cb: (ev: MessageEvent) => void): void;
  close?: () => void;
};

let endpoint: RpcEndpoint | null = null;
const disposers: (() => void)[] = [];
let hbTimer: ReturnType<typeof setInterval> | null = null;

async function boot(init: InitMsg): Promise<void> {
  endpoint = new RpcEndpoint(workerWire(g), `worker:${init.pluginId}`);

  // Concrete scalar values materialize at their dotted paths; everything
  // else is a callable proxy back to the host.
  const concrete: Record<string, unknown> = {
    id: init.pluginId,
    ...init.meta,
  };
  const root = endpoint.proxy(concrete) as Record<string, unknown>;
  const api: Record<string, unknown> = {
    id: init.pluginId,
    apiVersion: init.meta["apiVersion"],
    mode: "worker",
  };
  for (const ns of NS) {
    api[ns] = root[ns];
  }

  const mod = await import(init.entryUrl);
  const activate = mod.default ?? mod.activate;
  if (typeof activate !== "function") {
    throw new Error(`plugin "${init.pluginId}" entry has no default-exported activate(api)`);
  }
  await activate(api);

  hbTimer = setInterval(() => {
    try { g.postMessage({ t: "hb" }); } catch { /* host gone */ }
  }, 5000);
  (hbTimer as unknown as { unref?: () => void }).unref?.();

  g.postMessage({ t: "ready" });
}

g.addEventListener("message", (ev) => {
  const msg = ev.data as { t?: string };
  if (!msg || typeof msg !== "object") return;
  if (msg.t === "init") {
    boot(msg as InitMsg).catch((e) => {
      g.postMessage({ t: "error", error: (e as Error).message ?? String(e) });
    });
    return;
  }
  if (msg.t === "dispose") {
    if (hbTimer) clearInterval(hbTimer);
    disposers.forEach((fn) => { try { fn(); } catch { /* ignore */ } });
    endpoint?.dispose();
    g.postMessage({ t: "disposed" });
    // The host terminates the worker after a grace period regardless.
  }
});
