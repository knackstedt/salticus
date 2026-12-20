// ============================================================================
// api/index.ts — compose the host-side SalticusPluginAPI tree.
// ============================================================================

import { PLUGIN_API_VERSION, type PluginPermission } from "../manifest";
import type { ApiBuildContext } from "./context";
import { buildAppApi } from "./services";
import { buildSettingsApi, buildSecretsApi, buildStorageApi } from "./services";
import { buildWorkspaceApi, buildDocumentsApi, buildSearchApi, buildMcpApi } from "./data";
import { buildUiApi } from "./ui";
import { buildNetApi } from "./net";
import { buildBrowserApi } from "./browser";
import { buildLibraryApi } from "./library";
import { buildAiApi, buildCloudApi, buildUsersApi, buildRenderApi } from "./registries";
import type { SalticusPluginAPI } from "./types";

export type { ApiBuildContext } from "./context";
export * from "./types";

export function buildPluginAPI(opts: {
  pluginId: string;
  granted: Set<PluginPermission>;
  mode: "inproc" | "worker";
  disposers: ((() => void) | (() => Promise<void>))[];
}): SalticusPluginAPI {
  const ctx: ApiBuildContext = {
    pluginId: opts.pluginId,
    granted: opts.granted,
    mode: opts.mode,
    disposers: opts.disposers,
  };
  return {
    id: opts.pluginId,
    apiVersion: PLUGIN_API_VERSION,
    mode: opts.mode,
    app: buildAppApi(ctx),
    settings: buildSettingsApi(ctx),
    secrets: buildSecretsApi(ctx),
    storage: buildStorageApi(ctx),
    workspace: buildWorkspaceApi(ctx),
    documents: buildDocumentsApi(ctx),
    ui: buildUiApi(ctx),
    search: buildSearchApi(ctx),
    mcp: buildMcpApi(ctx),
    net: buildNetApi(ctx),
    browser: buildBrowserApi(ctx),
    library: buildLibraryApi(ctx),
    ai: buildAiApi(ctx),
    cloud: buildCloudApi(ctx),
    users: buildUsersApi(ctx),
    render: buildRenderApi(ctx),
  };
}
