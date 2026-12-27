// ============================================================================
// builtin/index.ts — static registration of first-party plugins.
// Statically imported so packaged binaries carry them without filesystem
// discovery. Registered before pluginHost.start().
// ============================================================================

import { pluginHost } from "../core/host";
import type { PluginManifest } from "../core/manifest";
import assetLibrary from "./asset-library/index";
import musicLibrary from "./music-library/index";
import mcpServer from "./mcp-server/index";
import cloudSync from "./cloud-sync/index";

const assetManifest: PluginManifest = {
  id: "asset-library",
  name: "Asset Library",
  version: "0.1.0",
  apiVersion: 1,
  main: "./index.js",
  description: "Browse itch.io asset packs and manage a local asset library with mandatory license attribution.",
  permissions: [
    "ui.nav", "ui.panels", "ui.commands",
    "library.read", "library.write",
    "browser.webui", "net.http",
    "mcp.tools", "search.provider", "storage.local",
  ],
  navSections: [{ id: "library", label: "Asset Library", icon: "box", order: 20 }],
};

const musicManifest: PluginManifest = {
  id: "music-library",
  name: "Music Library",
  version: "0.1.0",
  apiVersion: 1,
  main: "./index.js",
  description: "Browse Pixabay/YouTube music and manage a local music library with mandatory attribution metadata.",
  permissions: [
    "ui.nav", "ui.panels", "ui.commands",
    "library.read", "library.write",
    "browser.webui", "net.http",
    "mcp.tools", "search.provider", "storage.local",
  ],
  navSections: [{ id: "library", label: "Music Library", icon: "music", order: 21 }],
};


const cloudSyncManifest: PluginManifest = {
  id: "cloud-sync",
  name: "Cloud Sync",
  version: "0.1.0",
  apiVersion: 1,
  main: "./index.js",
  description: "Two-way markdown workspace sync through git and cloud storage, plus GitHub/GitLab/Jira kanban projections.",
  permissions: [
    "workspace.read", "workspace.write", "documents.read", "documents.write",
    "ui.nav", "ui.commands", "mcp.tools",
    "net.http", "net.server", "secrets", "storage.local", "cloud.provider",
  ],
  navSections: [{ id: "cloud", label: "Cloud Sync", icon: "server", order: 10 }],
};

const mcpManifest: PluginManifest = {
  id: "mcp-server",
  name: "MCP Server",
  version: "0.1.0",
  apiVersion: 1,
  main: "./index.js",
  description: "Agent-facing MCP conveniences: workspace digest prompt and a loopback JSON mirror server.",
  permissions: ["mcp.tools", "net.server", "workspace.read", "documents.read"],
};

let registered = false;

export function registerBuiltinPlugins(): void {
  if (registered) return;
  registered = true;
  pluginHost.registerBuiltin({ manifest: assetManifest, activate: assetLibrary });
  pluginHost.registerBuiltin({ manifest: musicManifest, activate: musicLibrary });
  pluginHost.registerBuiltin({ manifest: mcpManifest, activate: mcpServer });
  pluginHost.registerBuiltin({ manifest: cloudSyncManifest, activate: cloudSync });
}
