import { createStore } from "zustand/vanilla";

// ============================================================================
// Central app store (zustand vanilla — `zustand` entry imports react, which
// is not installed; vanilla is the engine-endorsed path).
// ============================================================================

/** Page type ids are open strings since the document-type registry:
 *  built-ins are "doc"|"board"|"whiteboard", plugin types are namespaced
 *  ("<pluginId>:<type>"). The alias documents intent, not a closed union. */
export type PageType = string;

/** Built-in sidebar views. Plugin nav sections use "plugin:<pluginId>:<sectionId>". */
export type SidebarView = string;

/** Built-in on-device data container id. Cloud containers use their workspace ids. */
export const LOCAL_CONTAINER_ID = "local";

export interface PageMeta {
  id: string;
  title: string;
  type: PageType;
  parentId: string | null;
  /** Ordered child page ids. */
  children: string[];
  icon: string | null;
  favorite: boolean;
  deleted: boolean;
  /** Set when this page was trashed as part of an ancestor cascade — the
   *  ancestor's id. Cleared on restore. */
  deletedWith?: string | null;
  /** Tree node expanded in the sidebar (pages with children). */
  expanded: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface ContentRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export type SaveIndicator = "saved" | "saving" | "error";
export type ThemeName = "dark" | "light";

export interface ReorderUndoState {
  token: number;
  pageId: string;
  parentId: string | null;
  index: number;
}

export interface AppState {
  running: boolean;
  /** All pages by id, including soft-deleted (deleted=true → trash). */
  pages: Record<string, PageMeta>;
  /** Ordered ids of root-level pages. */
  rootOrder: string[];
  openTabs: string[];
  activePageId: string | null;
  /** Buffer-px rect the active view surface occupies (below topbar, right of sidebar). */
  contentRect: ContentRect;
  sidebarWidth: number;
  sidebarCollapsed: boolean;
  topbarHeight: number;
  windowW: number;
  windowH: number;
  /** Physical display density (buffer px per unzoomed CSS px). */
  displayDpr: number;
  /** Browser-style app zoom multiplier — 1 is 100%. */
  uiZoom: number;
  /** Effective pixel scale used by chrome and view surfaces: displayDpr × uiZoom. */
  dpr: number;
  theme: ThemeName;
  /** Cosmetic editor animations (typewriter pop, flashes, pop-ins). */
  editorAnimations: boolean;
  /** Require Ctrl/Cmd+click to open links — off = a plain click opens them. */
  linkCtrlClick: boolean;
  /** Show the active page's ancestor breadcrumb in the topbar. */
  showBreadcrumb: boolean;
  saveIndicator: SaveIndicator;
  /** Monotonic counters to nudge compositors/UI to redraw. */
  docVersion: number;
  boardVersion: number;
  wbVersion: number;
  paletteOpen: boolean;
  searchOpen: boolean;
  /** Bumped when a page thumbnail file is (re)captured — nudges chrome to
   *  re-render so `<img>` picks up fresh bytes. */
  thumbVersion: number;
  /** Bumped when plugin registry contributions change (nav sections,
   *  commands, menu items) — nudges chrome/palette re-render. */
  pluginUiVersion: number;
  /** Which pane the sidebar shows: the page tree, trash, settings, or a
   *  plugin nav section ("plugin:<pluginId>:<sectionId>"). */
  sidebarView: SidebarView;
  /** Sidebar data-container expansion keyed by container id. "local" is the
   *  on-device container; cloud workspace ids join this map when sync lands. */
  containerExpanded: Record<string, boolean>;
  /** Page being renamed inline in the sidebar (context-menu "Rename"). */
  renamingId: string | null;
  /** Live draft of the sidebar rename input — kept out of the chrome
   *  re-render key so typing doesn't rebuild the input mid-edit. */
  renamingDraft: string;
  reorderUndo: ReorderUndoState | null;
  /** Per-view runtime handles, installed by view modules. */
  worldState?: () => unknown;
  /** Drop editor focus — chrome panels call this on mousedown so the caret
   *  stops blinking when the user interacts outside the document. */
  blurEditor?: () => void;
  uiState?: () => unknown;
  setTestState?: (params: Record<string, unknown>) => void | Promise<void>;
  onReady?: (ctx: unknown) => void;
  onDispose?: () => void;
}

export const store = createStore<AppState>(() => ({
  running: true,
  pages: {},
  rootOrder: [],
  openTabs: [],
  activePageId: null,
  contentRect: { x: 260, y: 46, w: 1020, h: 674 },
  sidebarWidth: 260,
  sidebarCollapsed: false,
  topbarHeight: 46,
  windowW: 1280,
  windowH: 720,
  displayDpr: 1,
  uiZoom: 1,
  dpr: 1,
  theme: "dark",
  editorAnimations: true,
  linkCtrlClick: false,
  showBreadcrumb: true,
  saveIndicator: "saved",
  docVersion: 0,
  boardVersion: 0,
  wbVersion: 0,
  paletteOpen: false,
  searchOpen: false,
  thumbVersion: 0,
  pluginUiVersion: 0,
  sidebarView: "pages",
  containerExpanded: { [LOCAL_CONTAINER_ID]: true },
  renamingId: null,
  renamingDraft: "",
  reorderUndo: null,
}));

export const UI_ZOOM_STEP = 0.05;
export const UI_ZOOM_MIN = 0.25;
export const UI_ZOOM_MAX = 4;

export function clampUiZoom(z: number): number {
  return Math.min(UI_ZOOM_MAX, Math.max(UI_ZOOM_MIN, z));
}

export function effectivePixelScale(displayDpr: number, uiZoom: number): number {
  return Math.max(0.1, displayDpr * clampUiZoom(uiZoom));
}

export function setUiZoom(z: number): void {
  const s = store.getState();
  const uiZoom = clampUiZoom(z);
  if (uiZoom === s.uiZoom) return;
  store.setState({ uiZoom, dpr: effectivePixelScale(s.displayDpr, uiZoom) });
}

/** Zoom in additive percentage-point steps (100% → 105% → 110%). */
export function stepUiZoom(direction: 1 | -1): void {
  const z = store.getState().uiZoom;
  setUiZoom(Math.round((z + direction * UI_ZOOM_STEP) * 100) / 100);
}

export function pageIcon(type: PageType): string {
  return type === "doc" ? "📄" : type === "board" ? "📋" : type === "whiteboard" ? "🎨" : "🧩";
}

export function bumpDoc() {
  store.setState((s) => ({ docVersion: s.docVersion + 1 }));
}
export function bumpBoard() {
  store.setState((s) => ({ boardVersion: s.boardVersion + 1 }));
}
export function bumpWb() {
  store.setState((s) => ({ wbVersion: s.wbVersion + 1 }));
}
export function bumpThumb() {
  store.setState((s) => ({ thumbVersion: s.thumbVersion + 1 }));
}

let idCounter = 0;
export function newId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}_${(idCounter++).toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;
}
