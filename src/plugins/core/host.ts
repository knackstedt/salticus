// ============================================================================
// host.ts — SalticusPluginHost: discovery, consent, lifecycle, diagnostics.
//
// Sources:
//   builtin — statically imported first-party plugins (packaged-binary safe)
//   user    — <configDir>/plugins/<id>/salticus.plugin.json
//   dev     — ./plugins/<id>/ in the repo, dev sessions only
//
// Lifecycle: discovered → (needs-consent) → active | error | disabled.
// Unloading cascades: registry contributions, doc types, worker, disposers.
// ============================================================================

import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createLogger } from "@downdraft/engine/util/logger";
import {
  validateManifest, permissionHash, type PluginManifest, type PluginPermission,
} from "./manifest";
import { buildPluginAPI } from "./api";
import { hostSettings } from "./api/services";
import { userPluginsDir } from "./api/paths";
import { loadWorkerPlugin, type WorkerLoadResult } from "./loader-worker";
import { loadInprocPlugin } from "./loader-inproc";
import { registry } from "./registry";
import { unregisterPluginDocTypes } from "../../app/doctypes";
import type { SalticusPluginAPI, PluginActivateFn } from "./api/types";

const log = createLogger();

export type PluginState = "discovered" | "needs-consent" | "disabled" | "active" | "error";
export type PluginSource = "builtin" | "user" | "dev";

export interface PluginRecord {
  manifest: PluginManifest;
  source: PluginSource;
  /** Filesystem dir for user/dev plugins; null for builtins. */
  dir: string | null;
  state: PluginState;
  mode: "inproc" | "worker";
  error?: string;
  activatedAt?: number;
}

export interface PluginDiagnostics {
  id: string;
  name: string;
  version: string;
  source: PluginSource;
  state: PluginState;
  mode: "inproc" | "worker";
  error?: string;
  permissions: PluginPermission[];
  dir: string | null;
}

interface BuiltinRegistration {
  manifest: PluginManifest;
  activate: PluginActivateFn;
}

interface LivePlugin {
  record: PluginRecord;
  disposers: ((() => void) | (() => Promise<void>))[];
  worker?: WorkerLoadResult;
}

// In-memory fallback when the host bridge settings store is absent (tests).
const memHostSettings = new Map<string, unknown>();

function hostGet<T>(key: string, fallback: T): T {
  const s = hostSettings();
  if (s) return s.get(key, fallback);
  return (memHostSettings.has(key) ? memHostSettings.get(key) : fallback) as T;
}

function hostSet(key: string, value: unknown): void {
  const s = hostSettings();
  if (s) s.set(key, value);
  else memHostSettings.set(key, value);
}

class SalticusPluginHostImpl {
  private builtins = new Map<string, BuiltinRegistration>();
  private records = new Map<string, PluginRecord>();
  private live = new Map<string, LivePlugin>();
  private listeners = new Set<() => void>();
  private isDev = false;
  private started = false;

  onChanged(cb: () => void): () => void {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }

  private emit(): void {
    this.listeners.forEach((cb) => { try { cb(); } catch { /* isolate */ } });
  }

  /** First-party plugins register through static imports at startup. */
  registerBuiltin(reg: BuiltinRegistration): void {
    this.builtins.set(reg.manifest.id, reg);
  }

  list(): PluginDiagnostics[] {
    return [...this.records.values()].map((r) => ({
      id: r.manifest.id,
      name: r.manifest.name,
      version: r.manifest.version,
      source: r.source,
      state: r.state,
      mode: r.mode,
      error: r.error,
      permissions: [...r.manifest.permissions],
      dir: r.dir,
    }));
  }

  get(id: string): PluginDiagnostics | undefined {
    return this.list().find((p) => p.id === id);
  }

  /** Discover all sources and activate everything consented + enabled. */
  async start(opts: { dev?: boolean } = {}): Promise<void> {
    this.isDev = opts.dev ?? false;
    this.records.clear();

    // Builtins first.
    for (const [id, reg] of this.builtins) {
      this.records.set(id, {
        manifest: reg.manifest,
        source: "builtin",
        dir: null,
        state: "discovered",
        mode: "inproc",
      });
    }

    // User plugins.
    this.scanDir(userPluginsDir(), "user");

    // Dev plugins.
    if (this.isDev) {
      try {
        const devDir = resolve("plugins");
        if (existsSync(devDir)) this.scanDir(devDir, "dev");
      } catch { /* no dev dir */ }
    }

    this.started = true;
    this.emit();

    // Activate everything permitted, sequentially — plugin activation order
    // should be deterministic for diagnostics.
    for (const id of this.records.keys()) {
      await this.activate(id);
    }
  }

  private scanDir(root: string, source: PluginSource): void {
    let entries: string[] = [];
    try {
      entries = existsSync(root) ? readdirSync(root) : [];
    } catch { return; }
    for (const entry of entries) {
      const dir = join(root, entry);
      const manifestPath = join(dir, "salticus.plugin.json");
      if (!existsSync(manifestPath)) continue;
      try {
        const raw = JSON.parse(readFileSync(manifestPath, "utf8"));
        const v = validateManifest(raw, manifestPath);
        if (!v.ok || !v.manifest) {
          log.warn("plugin-host", `invalid manifest at ${manifestPath}: ${v.errors.join("; ")}`);
          continue;
        }
        if (this.records.has(v.manifest.id)) {
          log.warn("plugin-host", `duplicate plugin id "${v.manifest.id}" at ${dir} — first source wins`);
          continue;
        }
        const trusted = v.manifest.requestTrust === "inproc"
          && hostGet<boolean>(`plugins.${v.manifest.id}.trusted`, false) === true;
        this.records.set(v.manifest.id, {
          manifest: v.manifest,
          source,
          dir,
          state: "discovered",
          mode: trusted ? "inproc" : "worker",
        });
      } catch (e) {
        log.warn("plugin-host", `manifest read failed at ${manifestPath}: ${e}`);
      }
    }
  }

  /** Consent state: builtins auto-consent; external plugins need a stored
   *  permission-hash match. */
  private hasConsent(rec: PluginRecord): boolean {
    if (rec.source === "builtin") return true;
    const stored = hostGet(`plugins.${rec.manifest.id}.consent`, null);
    return stored === permissionHash(rec.manifest.permissions);
  }

  /** User-approved consent — called by the settings/consent UI after the
   *  dialog. Persists the permission hash so a permission-set change
   *  re-requests consent. */
  grantConsent(id: string): void {
    const rec = this.records.get(id);
    if (!rec) return;
    hostSet(`plugins.${id}.consent`, permissionHash(rec.manifest.permissions));
    if (rec.state === "needs-consent") this.setState(rec, "discovered");
  }

  revokeConsent(id: string): void {
    hostSet(`plugins.${id}.consent`, null);
  }

  setEnabled(id: string, enabled: boolean): void {
    hostSet(`plugins.${id}.enabled`, enabled);
    const rec = this.records.get(id);
    if (!rec) return;
    if (!enabled && rec.state === "active") void this.deactivate(id);
    if (enabled && rec.state === "disabled") {
      this.setState(rec, "discovered");
      void this.activate(id);
    }
  }

  isEnabled(id: string): boolean {
    return hostGet<boolean>(`plugins.${id}.enabled`, true) !== false;
  }

  setTrusted(id: string, trusted: boolean): void {
    hostSet(`plugins.${id}.trusted`, trusted);
  }

  private setState(rec: PluginRecord, state: PluginState, error?: string): void {
    rec.state = state;
    rec.error = error;
    this.emit();
  }

  async activate(id: string): Promise<boolean> {
    const rec = this.records.get(id);
    if (!rec || rec.state === "active" || this.live.has(id)) return false;
    if (!this.isEnabled(id)) {
      this.setState(rec, "disabled");
      return false;
    }
    if (!this.hasConsent(rec)) {
      this.setState(rec, "needs-consent");
      return false;
    }

    const disposers: ((() => void) | (() => Promise<void>))[] = [];
    const live: LivePlugin = { record: rec, disposers };
    this.live.set(id, live);
    try {
      const granted = new Set(rec.manifest.permissions);
      const api: SalticusPluginAPI = buildPluginAPI({
        pluginId: id,
        granted,
        mode: rec.mode,
        disposers,
      });

      if (rec.source === "builtin") {
        const reg = this.builtins.get(id)!;
        await reg.activate(api);
      } else {
        const entryPath = join(rec.dir!, rec.manifest.main);
        const entryUrl = pathToFileURL(entryPath).href;
        if (rec.mode === "worker") {
          const worker = await loadWorkerPlugin(rec.manifest, entryUrl, api, granted);
          live.worker = worker;
          worker.onDeath((reason) => {
            log.warn("plugin-host", `plugin "${id}" died: ${reason}`);
            void this.unload(id, `worker died: ${reason}`);
          });
        } else {
          await loadInprocPlugin(rec.manifest, entryUrl, api);
        }
      }
      rec.activatedAt = Date.now();
      this.setState(rec, "active");
      log.info("plugin-host", `"${id}" active (${rec.mode}, ${rec.source})`);
      return true;
    } catch (e) {
      await this.unload(id);
      this.setState(rec, "error", (e as Error).message ?? String(e));
      log.warn("plugin-host", `"${id}" activation failed: ${e}`);
      return false;
    }
  }

  /** Full unload cascade — contributions, doc types, worker, disposers. */
  private async unload(id: string, reason?: string): Promise<void> {
    const live = this.live.get(id);
    if (!live) return;
    this.live.delete(id);
    registry.removePlugin(id);
    unregisterPluginDocTypes(id);
    if (live.worker) {
      try { await live.worker.dispose(); } catch { /* ignore */ }
    }
    for (const fn of [...live.disposers].reverse()) {
      try { await fn(); } catch (e) { log.warn("plugin-host", `disposer for "${id}" failed: ${e}`); }
    }
    if (reason) log.info("plugin-host", `"${id}" unloaded: ${reason}`);
  }

  async deactivate(id: string): Promise<void> {
    const rec = this.records.get(id);
    await this.unload(id);
    if (rec && rec.state === "active") this.setState(rec, "discovered");
    if (rec) this.emit();
  }

  /** Deactivate + reactivate (settings UI reload action). */
  async reload(id: string): Promise<boolean> {
    await this.deactivate(id);
    const rec = this.records.get(id);
    if (rec && rec.state === "error") this.setState(rec, "discovered");
    return this.activate(id);
  }

  async shutdown(): Promise<void> {
    for (const id of [...this.live.keys()]) {
      await this.unload(id, "host shutdown");
    }
  }
}

export const pluginHost = new SalticusPluginHostImpl();
