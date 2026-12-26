// ============================================================================
// api/types.ts — the SalticusPluginAPI contract (apiVersion 1).
//
// This is the ONLY surface plugin code may use. In-process plugins receive
// the live object tree; worker plugins receive a transparent RPC proxy with
// the same shape — which constrains the design: every method must be
// awaitable and every argument/return structured-cloneable. Functions are
// allowed as arguments (callbacks) — the RPC layer marshals them.
//
// Methods throw when the plugin lacks the required permission; worker
// plugins see the permission error across the wire.
// ============================================================================

import type { PageMeta } from "../../../app/store";
import type { PageContent } from "../../../app/workspace";
import type {
  NavNode, SearchResultRow, McpToolContribution,
} from "../registry";

export type Unsub = () => void;
export type Disposer = () => void;

// ── app ─────────────────────────────────────────────────────────────────────

export interface PluginLogger {
  info(msg: string): void;
  warn(msg: string): void;
  error(msg: string): void;
  debug(msg: string): void;
}

export interface AppApi {
  readonly version: string;
  readonly paths: { configDir: string; dataDir: string; cacheDir: string };
  readonly log: PluginLogger;
  onDispose(fn: () => void): void;
  /** Subscribe to app-wide lifecycle events ("shutdown", "workspace-ready"). */
  on(event: string, cb: (data: unknown) => void): Unsub;
  /** Publish an app-wide event other plugins may subscribe to. */
  emit(event: string, data?: unknown): void;
}

// ── settings / secrets / storage ────────────────────────────────────────────

export interface SettingsApi {
  get<T = unknown>(key: string, fallback?: T): T;
  set(key: string, value: unknown): void;
  watch(key: string, cb: (value: unknown) => void): Unsub;
}

export interface SecretsApi {
  get(account: string): string | null;
  set(account: string, secret: string): boolean;
  delete(account: string): boolean;
  /** False when no OS keychain backend is available — fall back to
   *  prompting the user per session. */
  readonly available: boolean;
}

export interface StorageApi {
  kvGet<T = unknown>(key: string): T | undefined;
  kvSet(key: string, value: unknown): void;
  kvDelete(key: string): void;
  kvKeys(): string[];
  /** Absolute path of the plugin's private data directory. */
  readonly dir: string;
  writeFile(rel: string, data: Uint8Array | string): Promise<void>;
  readFile(rel: string): Promise<Uint8Array>;
  exists(rel: string): boolean;
  readdir(rel?: string): Promise<string[]>;
  remove(rel: string): Promise<void>;
}

// ── workspace / documents ───────────────────────────────────────────────────

export interface WorkspaceApi {
  pages(): PageMeta[];
  rootOrder(): string[];
  onDidChange(cb: () => void): Unsub;
  openPage(id: string): void;
  activatePage(id: string): void;
  createPage(opts: { title?: string; type?: string; parentId?: string | null; open?: boolean }): PageMeta;
  renamePage(id: string, title: string): void;
  deletePage(id: string): void;
  restorePage(id: string): void;
  duplicatePage(id: string): PageMeta | null;
  reorderPage(id: string, targetId: string, position: "before" | "after" | "inside"): boolean;
}

export interface DocTypeRegistration {
  type: string;
  displayName: string;
  icon: string;
  createEmpty(): unknown;
  extractText(data: unknown): string;
  /** Declarative panel definition for sandboxed editing — markup built by
   *  the plugin, actions dispatched back. Trusted plugins use custom
   *  surfaces instead. */
  panel?: {
    markup(data: unknown, ctx: { theme: string }): string;
    onAction(action: string, data: unknown, pageId: string): void;
  };
}

export interface DocumentsApi {
  registerType(def: DocTypeRegistration): Disposer;
  getContent(id: string): Promise<PageContent | null>;
  setContent(id: string, data: unknown): Promise<void>;
  /** Markdown round-trip for doc-type pages — null for other types. */
  getMarkdown(id: string): Promise<string | null>;
  setMarkdown(id: string, markdown: string): Promise<void>;
  appendMarkdown(id: string, markdown: string): Promise<void>;
  /** Fires after any page content is persisted. */
  onDidSave(cb: (pageId: string) => void): Unsub;
  /** Debounced change notifications per page. */
  onDidChange(cb: (pageId: string) => void, debounceMs?: number): Unsub;
  /** Register an extraction hook over saved content (data extraction
   *  processing pipeline). */
  registerExtractor(hook: (pageId: string, type: string, data: unknown) => void): Disposer;
}

// ── ui ──────────────────────────────────────────────────────────────────────

export interface NavSectionDef {
  id: string;
  label: string;
  icon: string;
  order?: number;
}

export interface PanelDef {
  /** Panel kind: declarative html-ui markup, a browser view, or (trusted
   *  only) a custom GPU surface. */
  kind: "markup" | "web" | "surface";
  title: string;
  /** markup kind: html-ui markup string. */
  markup?: string;
  /** web kind: initial URL. */
  url?: string;
}

export interface PanelHandle {
  close(): void;
  update(patch: Partial<PanelDef>): void;
}

export interface ModalField {
  key: string;
  label: string;
  kind: "text" | "password" | "checkbox" | "select" | "info";
  value?: string | boolean;
  options?: string[];
}

export interface UiApi {
  registerNavSection(def: NavSectionDef): Disposer;
  setNavTree(sectionId: string, nodes: NavNode[]): void;
  setNavStatus(sectionId: string, status: string | undefined): void;
  /** Dispatched when the user activates a nav node — the plugin filters by
   *  sectionId/node action. */
  onNavAction(cb: (sectionId: string, nodeId: string, action: string | null, data: unknown) => void): Unsub;
  registerCommand(def: { id: string; title: string; keywords?: string; icon?: string; run: () => void }): Disposer;
  registerMenuItem(target: "page-tree" | "tab", def: { id: string; label: string; icon?: string; danger?: boolean; run: (pageId: string) => void }): Disposer;
  openPanel(def: PanelDef): Promise<PanelHandle>;
  closePanels(): void;
  /** Host-rendered modal dialog; resolves field values or null on cancel. */
  modal(opts: { title: string; fields: ModalField[]; okLabel?: string }): Promise<Record<string, string | boolean> | null>;
  toast(message: string, kind?: "info" | "error"): void;
  /** Pick a directory (for library roots). Null on cancel. */
  pickFolder(title?: string): Promise<string | null>;
}

// ── search ──────────────────────────────────────────────────────────────────

export interface SearchApi {
  registerProvider(def: {
    id: string;
    label: string;
    priority?: number;
    search(query: string, limit: number): SearchResultRow[] | Promise<SearchResultRow[]>;
    activate(row: SearchResultRow): void;
  }): Disposer;
  registerIndexer(def: {
    id: string;
    scan(pageId: string, type: string, data: unknown): void | Promise<void>;
    delete(pageId: string): void;
  }): Disposer;
}

// ── mcp ─────────────────────────────────────────────────────────────────────

export interface McpApi {
  registerTool(def: Omit<McpToolContribution, "pluginId">): Disposer;
  registerResource(def: { uri: string; name: string; description?: string; mimeType?: string; read: (uri: string) => unknown }): Disposer;
  registerPrompt(def: { name: string; description?: string; arguments?: { name: string; description?: string; required?: boolean }[]; get: (args: Record<string, string>) => unknown }): Disposer;
}

// ── net ─────────────────────────────────────────────────────────────────────

export interface NetResponse {
  status: number;
  ok: boolean;
  headers: Record<string, string>;
  bytes(): Promise<Uint8Array>;
  text(): Promise<string>;
  json(): Promise<unknown>;
}

export interface ServerRoute {
  method: string;
  path: string;
  handler: (req: { params: Record<string, string>; query: Record<string, string>; body: Uint8Array | null }) =>
    { status?: number; headers?: Record<string, string>; body?: string | Uint8Array } | Promise<{ status?: number; headers?: Record<string, string>; body?: string | Uint8Array }>;
}

export interface ServerHandle {
  readonly port: number;
  readonly url: string;
  close(): void;
}

export interface NetApi {
  fetch(url: string, opts?: { method?: string; headers?: Record<string, string>; body?: Uint8Array | string; timeoutMs?: number }): Promise<NetResponse>;
  /** Loopback-only by default. `lan: true` binds 0.0.0.0 — consent text
   *  should make the exposure obvious. */
  createServer(opts: { port?: number; lan?: boolean; routes: ServerRoute[] }): Promise<ServerHandle>;
}

// ── browser ─────────────────────────────────────────────────────────────────

export interface WebViewHandle {
  eval(js: string): Promise<unknown>;
  loadURL(url: string): void;
  postMessage(msg: unknown): void;
  setRect(rect: { x: number; y: number; w: number; h: number }): void;
  destroy(): void;
}

export interface BrowserApi {
  readonly available: boolean;
  mount(rect: { x: number; y: number; w: number; h: number }, url: string, opts?: { interactive?: boolean }): Promise<WebViewHandle | null>;
  /** Capture a URL offscreen as a PNG (uses the whiteboard webshot path). */
  captureOffscreen(url: string, opts?: { width?: number; height?: number; waitMs?: number }): Promise<Uint8Array | null>;
}

// ── library ─────────────────────────────────────────────────────────────────

export interface Provenance {
  sourceUrl: string;
  sourceTitle?: string;
  author?: string;
  license?: string;
  accessedAt: string; // ISO date
  retrievedVia?: string;
  /** Path (relative to the item) of the license/page snapshot PDF. */
  snapshotPdf?: string;
  extra?: Record<string, unknown>;
}

export interface LibItem {
  id: string;
  filename: string;
  relPath: string;
  sha256: string;
  size: number;
  importedAt: number;
  provenance: Provenance;
  tags: string[];
}

export interface CollectionHandle {
  readonly id: string;
  readonly root: string;
}

export interface LibraryApi {
  /** Open/create a collection rooted at its configured or default folder. */
  openCollection(def: { id: string; label: string; defaultRoot?: string }): Promise<CollectionHandle | null>;
  collectionRoot(id: string): string | null;
  importFile(col: string, srcPath: string, provenance: Provenance, opts?: { move?: boolean; tags?: string[] }): Promise<LibItem>;
  importBytes(col: string, bytes: Uint8Array, filename: string, provenance: Provenance, opts?: { tags?: string[] }): Promise<LibItem>;
  list(col: string, filter?: { tag?: string; query?: string }): Promise<LibItem[]>;
  get(col: string, itemId: string): Promise<LibItem | null>;
  attachProvenance(col: string, itemId: string, prov: Partial<Provenance>): Promise<void>;
  setTags(col: string, itemId: string, tags: string[]): Promise<void>;
  itemPath(col: string, itemId: string): Promise<string | null>;
  remove(col: string, itemId: string): Promise<void>;
}

// ── ai / cloud / users / render — registry surfaces ─────────────────────────

export interface AiApi {
  registerProvider(def: {
    id: string; label: string;
    complete(req: { prompt: string; system?: string; maxTokens?: number }): Promise<{ text: string }>;
  }): Disposer;
  listProviders(): { id: string; label: string; pluginId: string }[];
  complete(providerId: string, req: { prompt: string; system?: string; maxTokens?: number }): Promise<{ text: string }>;
}

export interface CloudApi {
  registerProvider(def: {
    id: string; label: string;
    get(path: string): Promise<Uint8Array | null>;
    put(path: string, bytes: Uint8Array): Promise<void>;
    delete(path: string): Promise<void>;
    list(prefix: string): Promise<string[]>;
  }): Disposer;
  listProviders(): { id: string; label: string; pluginId: string }[];
}

export interface UsersApi {
  registerMentionResolver(def: {
    id: string;
    resolve(query: string): { label: string; detail?: string; ref: string }[] | Promise<{ label: string; detail?: string; ref: string }[]>;
  }): Disposer;
  resolveMention(query: string): Promise<{ label: string; detail?: string; ref: string }[]>;
  formatEmailRef(addr: string, display?: string): string;
}

export interface RenderApi {
  registerPipeline(def: {
    id: string; label: string;
    render(pageIds: string[], outDir: string): Promise<{ files: string[] }>;
  }): Disposer;
  listPipelines(): { id: string; label: string; pluginId: string }[];
  run(pipelineId: string, pageIds: string[], outDir: string): Promise<{ files: string[] }>;
}

// ── the root api ────────────────────────────────────────────────────────────

export interface SalticusPluginAPI {
  readonly id: string;
  readonly apiVersion: number;
  readonly mode: "inproc" | "worker";
  app: AppApi;
  settings: SettingsApi;
  secrets: SecretsApi;
  storage: StorageApi;
  workspace: WorkspaceApi;
  documents: DocumentsApi;
  ui: UiApi;
  search: SearchApi;
  mcp: McpApi;
  net: NetApi;
  browser: BrowserApi;
  library: LibraryApi;
  ai: AiApi;
  cloud: CloudApi;
  users: UsersApi;
  render: RenderApi;
}

/** Plugin entry signature: default-exported activation function. */
export type PluginActivateFn = (api: SalticusPluginAPI) => void | Promise<void>;
