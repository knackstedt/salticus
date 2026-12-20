// ============================================================================
// api/paths.ts — centralized app/plugin path resolution.
// ============================================================================

import { join } from "node:path";
import { resolveNativeUserDataDir } from "@downdraft/platform-native";

export interface AppPathsShape {
  configDir: string;
  dataDir: string;
  cacheDir: string;
}

let cached: AppPathsShape | null = null;

/** App paths — prefers the host bridge's split config/data/cache dirs,
 *  falling back to the legacy userData dir for all three. */
export function appPaths(): AppPathsShape {
  if (cached) return cached;
  const bridge = (globalThis as Record<string, unknown>).downdraft as { paths?: AppPathsShape } | undefined;
  if (bridge?.paths?.configDir) {
    cached = { configDir: bridge.paths.configDir, dataDir: bridge.paths.dataDir, cacheDir: bridge.paths.cacheDir };
  } else {
    const legacy = resolveNativeUserDataDir("downdraft-salticus");
    cached = { configDir: legacy, dataDir: legacy, cacheDir: join(legacy, "cache") };
  }
  return cached;
}

/** Directory user plugins are discovered from. */
export function userPluginsDir(): string {
  return join(appPaths().configDir, "plugins");
}

/** Per-plugin private data dir. */
export function pluginDataDir(pluginId: string): string {
  return join(appPaths().dataDir, "plugin-data", pluginId);
}
