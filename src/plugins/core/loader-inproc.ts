// ============================================================================
// loader-inproc.ts — trusted in-process plugin loading.
//
// The plugin module is imported directly into the app module graph and
// receives the live api object — zero serialization, and access to the
// trusted-only surface extras. Reserved for first-party plugins and
// explicitly user-trusted ones.
// ============================================================================

import { createLogger } from "@downdraft/engine/util/logger";
import type { PluginManifest } from "./manifest";
import type { SalticusPluginAPI } from "./api/types";

const log = createLogger();

export interface InprocLoadResult {
  dispose(): Promise<void>;
}

export async function loadInprocPlugin(
  manifest: PluginManifest,
  entryUrl: string,
  api: SalticusPluginAPI,
): Promise<InprocLoadResult> {
  const mod = await import(/* @vite-ignore */ entryUrl);
  const activate = mod.default ?? mod.activate;
  if (typeof activate !== "function") {
    throw new Error(`plugin "${manifest.id}" entry has no default-exported activate(api)`);
  }
  await activate(api);
  log.info("plugin-loader", `"${manifest.id}" active in-process`);
  return {
    async dispose() { /* disposers tracked on the api context run in host.unload */ },
  };
}
