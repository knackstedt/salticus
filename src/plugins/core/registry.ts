// ============================================================================
// registry.ts — the extension registry spine.
//
// Every plugin contribution (nav sections, commands, panels, search
// providers, MCP tools, document types, AI/cloud providers, …) flows
// through here. The registry tracks the owning plugin for each entry so
// unloading a plugin cascade-disposes everything it registered, and emits
// change events the shell/palette/MCP dispatcher subscribe to.
//
// Entries are plain data + callbacks; the UI surfaces that consume them
// live elsewhere (shell markup, palette, panel host, MCP dispatcher).
// ============================================================================

import { createLogger } from "@downdraft/engine/util/logger";

const log = createLogger();

// ── Contribution shapes ─────────────────────────────────────────────────────

export interface NavNode {
  id: string;
  label: string;
  icon?: string;
  children?: NavNode[];
  /** Action verb dispatched back to the owning plugin when activated. */
  action?: string;
  /** Free-form payload passed to the action handler. */
  data?: unknown;
  badge?: string;
}

export interface NavSection {
  pluginId: string;
  id: string;
  label: string;
  icon: string;
  order: number;
  /** Current tree — replaced wholesale via setNavTree. */
  tree: NavNode[];
  /** Badge/progress text rendered on the row. */
  status?: string;
}

export interface CommandContribution {
  pluginId: string | null; // null = builtin app command
  id: string;
  title: string;
  keywords?: string;
  icon?: string;
  run: () => void;
}

export interface SearchResultRow {
  label: string;
  sub: string | null;
  icon?: string;
  /** Opaque payload handed back to the provider on activation. */
  payload?: unknown;
}

export interface SearchProvider {
  pluginId: string;
  id: string;
  label: string;
  /** Lower sorts earlier in the palette. Default 100. */
  priority: number;
  search(query: string, limit: number): SearchResultRow[] | Promise<SearchResultRow[]>;
  activate(row: SearchResultRow): void;
}

export interface SearchIndexer {
  pluginId: string;
  id: string;
  /** Re-index one page; content is the v2 envelope data payload. */
  scan(pageId: string, type: string, data: unknown): void | Promise<void>;
  delete(pageId: string): void;
}

export interface MenuItemContribution {
  pluginId: string;
  target: "page-tree" | "tab";
  id: string;
  label: string;
  icon?: string;
  danger?: boolean;
  run: (pageId: string) => void;
}

export interface McpToolContribution {
  pluginId: string;
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  handler: (params: Record<string, unknown>) => Promise<unknown> | unknown;
}

export interface McpResourceContribution {
  pluginId: string;
  /** URI or URI prefix this resource answers, e.g. "salticus://assets/". */
  uri: string;
  name: string;
  description?: string;
  mimeType?: string;
  read: (uri: string) => Promise<unknown> | unknown;
}

export interface McpPromptContribution {
  pluginId: string;
  name: string;
  description?: string;
  arguments?: { name: string; description?: string; required?: boolean }[];
  get: (args: Record<string, string>) => Promise<unknown> | unknown;
}

export interface AiProvider {
  pluginId: string;
  id: string;
  label: string;
  complete(req: { prompt: string; system?: string; maxTokens?: number }): Promise<{ text: string }>;
}

export interface CloudProvider {
  pluginId: string;
  id: string;
  label: string;
  get(path: string): Promise<Uint8Array | null>;
  put(path: string, bytes: Uint8Array): Promise<void>;
  delete(path: string): Promise<void>;
  list(prefix: string): Promise<string[]>;
}

export interface MentionResolver {
  pluginId: string;
  id: string;
  resolve(query: string): { label: string; detail?: string; ref: string }[] | Promise<{ label: string; detail?: string; ref: string }[]>;
}

export interface RenderPipeline {
  pluginId: string;
  id: string;
  label: string;
  render(pageIds: string[], outDir: string): Promise<{ files: string[] }>;
}

// ── Registry ────────────────────────────────────────────────────────────────

type RegistryEvent =
  | "navSections" | "commands" | "searchProviders" | "indexers"
  | "menuItems" | "mcpTools" | "mcpResources" | "mcpPrompts"
  | "aiProviders" | "cloudProviders" | "mentionResolvers" | "renderPipelines"
  | "docTypes";

class ExtensionRegistryImpl {
  readonly navSections = new Map<string, NavSection>();      // key: pluginId:sectionId
  readonly commands = new Map<string, CommandContribution>();
  readonly searchProviders = new Map<string, SearchProvider>();
  readonly indexers = new Map<string, SearchIndexer>();
  readonly menuItems = new Map<string, MenuItemContribution>();
  readonly mcpTools = new Map<string, McpToolContribution>();
  readonly mcpResources = new Map<string, McpResourceContribution>();
  readonly mcpPrompts = new Map<string, McpPromptContribution>();
  readonly aiProviders = new Map<string, AiProvider>();
  readonly cloudProviders = new Map<string, CloudProvider>();
  readonly mentionResolvers = new Map<string, MentionResolver>();
  readonly renderPipelines = new Map<string, RenderPipeline>();

  private listeners = new Map<RegistryEvent, Set<() => void>>();

  on(event: RegistryEvent, cb: () => void): () => void {
    let set = this.listeners.get(event);
    if (!set) { set = new Set(); this.listeners.set(event, set); }
    set.add(cb);
    return () => set!.delete(cb);
  }

  private emit(event: RegistryEvent): void {
    this.listeners.get(event)?.forEach((cb) => {
      try { cb(); } catch (e) { log.warn("registry", `listener for ${event} failed: ${e}`); }
    });
  }

  private put<T extends { pluginId: string | null }>(
    map: Map<string, T>, key: string, entry: T, event: RegistryEvent,
  ): () => void {
    map.set(key, entry);
    this.emit(event);
    return () => {
      if (map.get(key) === entry) {
        map.delete(key);
        this.emit(event);
      }
    };
  }

  addNavSection(s: Omit<NavSection, "tree" | "order"> & { order?: number }): () => void {
    return this.put(this.navSections, `${s.pluginId}:${s.id}`,
      { ...s, order: s.order ?? 100, tree: [] }, "navSections");
  }

  setNavTree(pluginId: string, sectionId: string, tree: NavNode[]): void {
    const key = `${pluginId}:${sectionId}`;
    const s = this.navSections.get(key);
    if (!s) return;
    this.navSections.set(key, { ...s, tree });
    this.emit("navSections");
  }

  setNavStatus(pluginId: string, sectionId: string, status: string | undefined): void {
    const key = `${pluginId}:${sectionId}`;
    const s = this.navSections.get(key);
    if (!s) return;
    this.navSections.set(key, { ...s, status });
    this.emit("navSections");
  }

  addCommand(c: CommandContribution): () => void {
    return this.put(this.commands, c.id, c, "commands");
  }

  addSearchProvider(p: SearchProvider): () => void {
    return this.put(this.searchProviders, `${p.pluginId}:${p.id}`, p, "searchProviders");
  }

  addIndexer(i: SearchIndexer): () => void {
    return this.put(this.indexers, `${i.pluginId}:${i.id}`, i, "indexers");
  }

  addMenuItem(m: MenuItemContribution): () => void {
    return this.put(this.menuItems, `${m.pluginId}:${m.target}:${m.id}`, m, "menuItems");
  }

  addMcpTool(t: McpToolContribution): () => void {
    return this.put(this.mcpTools, `${t.pluginId}__${t.name}`, t, "mcpTools");
  }

  addMcpResource(r: McpResourceContribution): () => void {
    return this.put(this.mcpResources, `${r.pluginId}:${r.uri}`, r, "mcpResources");
  }

  addMcpPrompt(p: McpPromptContribution): () => void {
    return this.put(this.mcpPrompts, `${p.pluginId}:${p.name}`, p, "mcpPrompts");
  }

  addAiProvider(p: AiProvider): () => void {
    return this.put(this.aiProviders, `${p.pluginId}:${p.id}`, p, "aiProviders");
  }

  addCloudProvider(p: CloudProvider): () => void {
    return this.put(this.cloudProviders, `${p.pluginId}:${p.id}`, p, "cloudProviders");
  }

  addMentionResolver(r: MentionResolver): () => void {
    return this.put(this.mentionResolvers, `${r.pluginId}:${r.id}`, r, "mentionResolvers");
  }

  addRenderPipeline(p: RenderPipeline): () => void {
    return this.put(this.renderPipelines, `${p.pluginId}:${p.id}`, p, "renderPipelines");
  }

  /** Dispose every contribution owned by a plugin — the unload cascade. */
  removePlugin(pluginId: string): void {
    const sweep = <T extends { pluginId: string | null }>(map: Map<string, T>, event: RegistryEvent) => {
      let changed = false;
      for (const [key, entry] of [...map]) {
        if (entry.pluginId === pluginId) { map.delete(key); changed = true; }
      }
      if (changed) this.emit(event);
    };
    sweep(this.navSections, "navSections");
    sweep(this.commands, "commands");
    sweep(this.searchProviders, "searchProviders");
    sweep(this.indexers, "indexers");
    sweep(this.menuItems, "menuItems");
    sweep(this.mcpTools, "mcpTools");
    sweep(this.mcpResources, "mcpResources");
    sweep(this.mcpPrompts, "mcpPrompts");
    sweep(this.aiProviders, "aiProviders");
    sweep(this.cloudProviders, "cloudProviders");
    sweep(this.mentionResolvers, "mentionResolvers");
    sweep(this.renderPipelines, "renderPipelines");
  }
}

export const registry = new ExtensionRegistryImpl();
export type ExtensionRegistry = typeof registry;
