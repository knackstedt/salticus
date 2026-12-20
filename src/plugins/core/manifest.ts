// ============================================================================
// manifest.ts — salticus.plugin.json schema + validation.
//
// A plugin is a directory with a manifest and a compiled ESM entry. The
// manifest declares identity, the plugin-API version it was built against,
// the permissions it needs, and optional static contribution metadata (nav
// sections render in consent dialogs before activation).
// ============================================================================

/** Permission vocabulary — enforced host-side at each API method. */
export const PLUGIN_PERMISSIONS = [
  "workspace.read", "workspace.write",
  "documents.read", "documents.write",
  "ui.nav", "ui.panels", "ui.commands", "ui.menus",
  "search.provider", "search.index",
  "mcp.tools",
  "net.http", "net.server",
  "browser.webui",
  "library.read", "library.write",
  "storage.local", "secrets",
  "ai.provider", "cloud.provider",
  "users.read", "users.write",
  "render.export",
] as const;

export type PluginPermission = typeof PLUGIN_PERMISSIONS[number];

export interface PluginNavSectionDecl {
  id: string;
  label: string;
  /** Icon key or inline SVG string. */
  icon: string;
  /** Sort order — lower comes first. Default 100. */
  order?: number;
}

export interface PluginManifest {
  /** Unique id — lowercase letters, digits, dashes (e.g. "music-library"). */
  id: string;
  name: string;
  version: string;
  /** Plugin API version the plugin was built against. Current: 1. */
  apiVersion: number;
  /** ESM entry path relative to the plugin dir (e.g. "./dist/index.js"). */
  main: string;
  /** Human-readable description for the consent dialog / settings UI. */
  description?: string;
  author?: string;
  /** Request in-process execution. Never granted on the manifest alone —
   *  builtin plugins or an explicit user settings opt-in decide. */
  requestTrust?: "inproc" | "worker";
  permissions: PluginPermission[];
  /** Static nav-section metadata — used by consent UI and pre-activation
   *  rendering; the live sections are registered by the plugin at runtime. */
  navSections?: PluginNavSectionDecl[];
}

export const PLUGIN_API_VERSION = 1;

const ID_RE = /^[a-z0-9][a-z0-9-]*[a-z0-9]$/;

export interface ManifestValidation {
  ok: boolean;
  errors: string[];
  manifest?: PluginManifest;
}

/** Validate a parsed manifest object. Returns all problems found, not just
 *  the first — the settings UI displays the full list. */
export function validateManifest(raw: unknown, source = "manifest"): ManifestValidation {
  const errors: string[] = [];
  const m = raw as Partial<PluginManifest> | null;
  if (!m || typeof m !== "object") return { ok: false, errors: [`${source}: not an object`] };

  if (typeof m.id !== "string" || !ID_RE.test(m.id)) {
    errors.push(`${source}: id must be lowercase letters/digits/dashes (got ${JSON.stringify(m.id)})`);
  }
  if (typeof m.name !== "string" || !m.name.trim()) errors.push(`${source}: name is required`);
  if (typeof m.version !== "string" || !m.version.trim()) errors.push(`${source}: version is required`);
  if (typeof m.apiVersion !== "number") {
    errors.push(`${source}: apiVersion must be a number`);
  } else if (m.apiVersion !== PLUGIN_API_VERSION) {
    errors.push(`${source}: apiVersion ${m.apiVersion} unsupported (host speaks ${PLUGIN_API_VERSION})`);
  }
  if (typeof m.main !== "string" || !m.main) {
    errors.push(`${source}: main entry is required`);
  } else if (m.main.includes("..")) {
    errors.push(`${source}: main must not escape the plugin directory`);
  }
  if (!Array.isArray(m.permissions)) {
    errors.push(`${source}: permissions must be an array`);
  } else {
    for (const p of m.permissions) {
      if (!(PLUGIN_PERMISSIONS as readonly string[]).includes(p as string)) {
        errors.push(`${source}: unknown permission ${JSON.stringify(p)}`);
      }
    }
    const dupes = m.permissions.filter((p, i) => m.permissions!.indexOf(p) !== i);
    if (dupes.length) errors.push(`${source}: duplicate permissions: ${[...new Set(dupes)].join(", ")}`);
  }
  if (m.requestTrust !== undefined && m.requestTrust !== "inproc" && m.requestTrust !== "worker") {
    errors.push(`${source}: requestTrust must be "inproc" or "worker"`);
  }
  if (m.navSections !== undefined) {
    if (!Array.isArray(m.navSections)) {
      errors.push(`${source}: navSections must be an array`);
    } else {
      for (const ns of m.navSections) {
        if (!ns || typeof ns.id !== "string" || !ns.id) errors.push(`${source}: navSection missing id`);
        if (!ns || typeof ns.label !== "string" || !ns.label) errors.push(`${source}: navSection missing label`);
        if (!ns || typeof ns.icon !== "string" || !ns.icon) errors.push(`${source}: navSection missing icon`);
      }
    }
  }
  return { ok: errors.length === 0, errors, manifest: errors.length === 0 ? (m as PluginManifest) : undefined };
}

/** Stable hash of the permission set — consent is re-requested when the
 *  set changes across plugin updates. */
export function permissionHash(perms: readonly string[]): string {
  const sorted = [...perms].sort().join(",");
  // FNV-1a, compact and dependency-free.
  let h = 0x811c9dc5;
  for (let i = 0; i < sorted.length; i++) {
    h ^= sorted.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(36);
}

/** Plain-language permission labels for the consent dialog. */
export const PERMISSION_LABELS: Record<PluginPermission, string> = {
  "workspace.read": "See your pages and workspace tree",
  "workspace.write": "Create, rename, move, and delete pages",
  "documents.read": "Read page contents",
  "documents.write": "Modify page contents",
  "ui.nav": "Add sections to the sidebar",
  "ui.panels": "Open panels in the main area",
  "ui.commands": "Add commands to the command palette",
  "ui.menus": "Add items to context menus",
  "search.provider": "Contribute results to search",
  "search.index": "Index page contents in the background",
  "mcp.tools": "Expose tools to MCP agents",
  "net.http": "Make network requests",
  "net.server": "Run a local network server",
  "browser.webui": "Open embedded browser views",
  "library.read": "Browse library collections",
  "library.write": "Download and manage files in library folders",
  "storage.local": "Persist plugin data on disk",
  "secrets": "Store and read credentials in the OS keychain",
  "ai.provider": "Provide or use AI completion services",
  "cloud.provider": "Provide or use cloud storage sync",
  "users.read": "Read user/contact references",
  "users.write": "Create user/contact references",
  "render.export": "Render documents to external formats",
};
