// ============================================================================
// api/services.ts — app, settings, secrets, storage namespaces.
// ============================================================================

import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync, readdirSync, unlinkSync, rmSync } from "node:fs";
import { join, normalize } from "node:path";
import { initNativeSecrets } from "@downdraft/platform-native";
import { createLogger } from "@downdraft/engine/util/logger";
import { need, track, pluginLog, type ApiBuildContext } from "./context";
import { appPaths, pluginDataDir } from "./paths";
import type { AppApi, SettingsApi, SecretsApi, StorageApi } from "./types";

const log = createLogger();

// ── app-wide event bus (plugin↔plugin and lifecycle events) ────────────────

const busListeners = new Map<string, Set<(data: unknown) => void>>();

export function emitAppEvent(event: string, data?: unknown): void {
  busListeners.get(event)?.forEach((cb) => {
    try { cb(data); } catch (e) { log.warn("plugin-bus", `listener for "${event}" failed: ${e}`); }
  });
}

export function buildAppApi(ctx: ApiBuildContext): AppApi {
  const paths = appPaths();
  return {
    version: PLUGIN_HOST_VERSION,
    paths: { ...paths },
    log: pluginLog(ctx),
    onDispose(fn) { ctx.disposers.push(fn); },
    on(event, cb) {
      let set = busListeners.get(event);
      if (!set) { set = new Set(); busListeners.set(event, set); }
      const wrapped = (data: unknown) => { try { cb(data); } catch { /* isolate */ } };
      set.add(wrapped);
      return track(ctx, () => set!.delete(wrapped));
    },
    emit(event, data) { emitAppEvent(event, data); },
  };
}

export const PLUGIN_HOST_VERSION = "0.1.0";

// ── settings — namespaced over the host bridge's typed settings store ──────

interface BridgeSettings {
  get<T>(key: string, fallback?: T): T;
  set(key: string, value: unknown): void;
  watch(key: string, cb: (value: unknown) => void): () => void;
}

function bridgeSettings(): BridgeSettings | null {
  const b = (globalThis as Record<string, unknown>).downdraft as { settings?: BridgeSettings } | undefined;
  return b?.settings ?? null;
}

/** In-memory fallback for environments without the bridge (unit tests). */
const memSettings = new Map<string, unknown>();

export function buildSettingsApi(ctx: ApiBuildContext): SettingsApi {
  const prefix = `plugin.${ctx.pluginId}.`;
  return {
    get<T>(key: string, fallback?: T): T {
      const bs = bridgeSettings();
      if (bs) return bs.get(prefix + key, fallback as T);
      return (memSettings.has(prefix + key) ? memSettings.get(prefix + key) : fallback) as T;
    },
    set(key, value) {
      const bs = bridgeSettings();
      if (bs) bs.set(prefix + key, value);
      else {
        if (value === undefined) memSettings.delete(prefix + key);
        else memSettings.set(prefix + key, value);
      }
    },
    watch(key, cb) {
      const bs = bridgeSettings();
      if (bs) return track(ctx, bs.watch(prefix + key, cb));
      return () => { /* no-op without bridge */ };
    },
  };
}

/** Host-level (not per-plugin) settings access for the plugin manager
 *  itself — enablement, consent, trust flags. */
export function hostSettings(): BridgeSettings | null {
  return bridgeSettings();
}

// ── secrets — OS keychain, service-scoped per plugin ───────────────────────

export function buildSecretsApi(ctx: ApiBuildContext): SecretsApi {
  const service = `salticus.${ctx.pluginId}`;
  const store = () => initNativeSecrets();
  return {
    get available() { return store() !== null; },
    get(account) {
      need(ctx, "secrets");
      return store()?.get(service, account) ?? null;
    },
    set(account, secret) {
      need(ctx, "secrets");
      return store()?.set(service, account, secret) ?? false;
    },
    delete(account) {
      need(ctx, "secrets");
      return store()?.delete(service, account) ?? false;
    },
  };
}

// ── storage — per-plugin KV + scoped filesystem ────────────────────────────

function scopedPath(root: string, rel: string): string {
  const p = normalize(join(root, rel));
  if (!p.startsWith(root)) throw new Error(`path escapes plugin storage: ${rel}`);
  return p;
}

export function buildStorageApi(ctx: ApiBuildContext): StorageApi {
  const dir = pluginDataDir(ctx.pluginId);
  const kvPath = join(dir, "kv.json");
  let kvCache: Record<string, unknown> | null = null;
  let kvTimer: ReturnType<typeof setTimeout> | null = null;

  const loadKv = (): Record<string, unknown> => {
    if (kvCache) return kvCache;
    try {
      kvCache = existsSync(kvPath) ? JSON.parse(readFileSync(kvPath, "utf8")) : {};
    } catch {
      kvCache = {};
    }
    return kvCache!;
  };
  const flushKv = () => {
    if (!kvCache) return;
    try {
      mkdirSync(dir, { recursive: true });
      const tmp = `${kvPath}.tmp`;
      writeFileSync(tmp, JSON.stringify(kvCache));
      renameSync(tmp, kvPath);
    } catch (e) {
      log.warn("plugin-storage", `kv flush failed for ${ctx.pluginId}: ${e}`);
    }
  };
  const scheduleKv = () => {
    if (kvTimer) return;
    kvTimer = setTimeout(() => { kvTimer = null; flushKv(); }, 250);
    (kvTimer as unknown as { unref?: () => void }).unref?.();
  };
  // Flush pending writes when the plugin unloads.
  ctx.disposers.push(() => { if (kvTimer) { clearTimeout(kvTimer); kvTimer = null; } flushKv(); });

  return {
    kvGet<T>(key: string): T | undefined {
      need(ctx, "storage.local");
      return loadKv()[key] as T | undefined;
    },
    kvSet(key, value) {
      need(ctx, "storage.local");
      if (value === undefined) delete loadKv()[key];
      else loadKv()[key] = value;
      scheduleKv();
    },
    kvDelete(key) {
      need(ctx, "storage.local");
      delete loadKv()[key];
      scheduleKv();
    },
    kvKeys() {
      need(ctx, "storage.local");
      return Object.keys(loadKv());
    },
    dir,
    async writeFile(rel, data) {
      need(ctx, "storage.local");
      const p = scopedPath(dir, rel);
      mkdirSync(join(p, ".."), { recursive: true });
      writeFileSync(p, typeof data === "string" ? data : Buffer.from(data));
    },
    async readFile(rel) {
      need(ctx, "storage.local");
      return new Uint8Array(readFileSync(scopedPath(dir, rel)));
    },
    exists(rel) {
      need(ctx, "storage.local");
      return existsSync(scopedPath(dir, rel));
    },
    async readdir(rel = ".") {
      need(ctx, "storage.local");
      const p = scopedPath(dir, rel);
      return existsSync(p) ? readdirSync(p) : [];
    },
    async remove(rel) {
      need(ctx, "storage.local");
      const p = scopedPath(dir, rel);
      if (existsSync(p)) rmSync(p, { recursive: true });
    },
  };
}
