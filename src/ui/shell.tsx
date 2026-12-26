/** @jsxImportSource @downdraft/engine/modules/html-ui */
// ============================================================================
// shell.tsx — top-level html-ui chrome: sidebar + topbar panels.
//
// The content region between them is left uncovered so the custom GPU
// surface (editor / board / whiteboard) receives pointer input directly.
// Panel rects are buffer-px; on resize we recompute and setRect.
// ============================================================================

import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { HtmlUiContext, OsrDomEvent, UiPanelHandle } from "@downdraft/engine/modules/html-ui";
import type { AppContext } from "@downdraft/engine/app/main";
import { createLogger } from "@downdraft/engine/util/logger";
import { effectivePixelScale, store, type AppState, type PageType } from "../app/store";
import { activatePage, canReorderPage, closeAllTabs, closeOtherTabs, closeTab, createPage, deletePage, destroyPage, duplicatePage, openPage, renamePage, reorderPage, restorePage, toggleExpanded, toggleFavorite, undoPageReorder } from "../app/actions";
import { clipboardSet } from "../app/clipboard";
import { chromeCss, tokens, type ThemeTokens } from "../app/theme";
import { iconBytes } from "./icons";
import { configureTitleFit, ctxMenuMarkup, disposeTitleFit, sidebarMarkup, topbarMarkup, visibleTreePageIds, breadcrumbText, saveIndicatorText, tabStripWindow, type CtxMenuKind } from "./shell-markup";
import { panelRasterScale } from "./panel-scale";
import { systemBarInsets } from "./system-insets";
import { installPluginUiWiring } from "../plugins/core/uiwiring";
import { dispatchNavAction } from "../plugins/core/api/ui";
import { pluginHost } from "../plugins/core/host";
import { installPluginPanelHost } from "./plugin-panels";

const log = createLogger();

export interface ShellHandles {
  sidebar: UiPanelHandle;
  topbar: UiPanelHandle;
  rerender: () => void;
  layout: () => void;
}

const FONTS: Array<[string, string]> = [
  ["Inter", "ui://fonts/Inter-Regular.ttf"],
  ["Inter Medium", "ui://fonts/Inter-Medium.ttf"],
  ["Inter SemiBold", "ui://fonts/Inter-SemiBold.ttf"],
  ["Inter Bold", "ui://fonts/Inter-Bold.ttf"],
  ["JetBrains Mono", "ui://fonts/JetBrainsMono-Regular.ttf"],
  ["JetBrains Mono Medium", "ui://fonts/JetBrainsMono-Medium.ttf"],
];

function fontDir(): string {
  // Game cwd when launched via `draft dev`/`draft release`.
  const local = join(process.cwd(), "assets", "fonts");
  if (existsSync(local)) return local;
  // fileURLToPath, not .pathname — the latter yields "/C:/..." on Windows.
  return fileURLToPath(new URL("../../assets/fonts", import.meta.url));
}

async function loadUiFonts(ui: HtmlUiContext): Promise<string> {
  const dir = fontDir();
  let faces = "";
  for (const [family, url] of FONTS) {
    const file = url.replace("ui://fonts/", "");
    try {
      const bytes = readFileSync(join(dir, file));
      await ui.loadResource(url, bytes);
      faces += ui.fontFaceCss(family, url);
    } catch (e) {
      log.warn("ui", `font ${file} failed to load: ${e}`);
    }
  }
  for (const [url, bytes] of iconBytes()) {
    try {
      await ui.loadResource(url, bytes);
    } catch (e) {
      log.warn("ui", `icon ${url} failed to load: ${e}`);
    }
  }
  return faces;
}

function pageCss(t: ThemeTokens, fontFaces: string): string {
  return `<style>${fontFaces}${chromeCss(t)}</style>`;
}

function pageType(v: string | undefined): PageType {
  // Page types are open strings — the registry owns validation; unknown
  // types fall back to "doc" at seed time (emptyContentForType null-safe).
  return v || "doc";
}

/** Compare the page metadata that chrome actually renders. Content saves bump
 *  only `updatedAt`; treating that as a chrome change rebuilds both Blitz docs
 *  on every autosave, which is a major mobile input-latency source. */
function chromePagesEqual(a: AppState["pages"], b: AppState["pages"]): boolean {
  if (a === b) return true;
  const ak = Object.keys(a);
  const bk = Object.keys(b);
  if (ak.length !== bk.length) return false;
  for (let i = 0; i < ak.length; i++) {
    const id = ak[i]!;
    const x = a[id];
    const y = b[id];
    if (x === y) continue;
    if (!x || !y) return false;
    if (x.title !== y.title || x.type !== y.type || x.parentId !== y.parentId
      || x.children !== y.children || x.icon !== y.icon || x.favorite !== y.favorite
      || x.deleted !== y.deleted || x.deletedWith !== y.deletedWith || x.expanded !== y.expanded) return false;
  }
  return true;
}

function chromeSnapshot(s: AppState) {
  return {
    pages: s.pages,
    rootOrder: s.rootOrder,
    openTabs: s.openTabs,
    theme: s.theme,
    sidebarView: s.sidebarView,
    containerExpanded: s.containerExpanded,
    editorAnimations: s.editorAnimations,
    renamingId: s.renamingId,
    showBreadcrumb: s.showBreadcrumb,
    linkCtrlClick: s.linkCtrlClick,
    reorderUndo: s.reorderUndo,
    sidebarCollapsed: s.sidebarCollapsed,
    sidebarWidth: s.sidebarWidth,
    pluginUiVersion: s.pluginUiVersion,
    windowW: s.windowW,
    windowH: s.windowH,
    dpr: s.dpr,
    activePageId: s.activePageId,
    saveIndicator: s.saveIndicator,
  };
}

function chromeStructuralEqual(a: ReturnType<typeof chromeSnapshot>, b: ReturnType<typeof chromeSnapshot>): boolean {
  return chromePagesEqual(a.pages, b.pages)
    && a.rootOrder === b.rootOrder
    && a.openTabs === b.openTabs
    && a.theme === b.theme
    && a.sidebarView === b.sidebarView
    && a.containerExpanded === b.containerExpanded
    && a.editorAnimations === b.editorAnimations
    && a.renamingId === b.renamingId
    && a.showBreadcrumb === b.showBreadcrumb
    && a.linkCtrlClick === b.linkCtrlClick
    && a.reorderUndo === b.reorderUndo
    && a.sidebarCollapsed === b.sidebarCollapsed
    && a.sidebarWidth === b.sidebarWidth
    && a.pluginUiVersion === b.pluginUiVersion
    && a.windowW === b.windowW
    && a.windowH === b.windowH
    && a.dpr === b.dpr;
}

export function mountShell(ui: HtmlUiContext, ctx: AppContext): ShellHandles {
  configureTitleFit(join(fontDir(), "Inter-Regular.ttf"));
  const s0 = store.getState();
  const W = ctx.surface.width;
  const H = ctx.surface.height;
  // Panel rects are buffer px. `displayDpr` is the physical density; the
  // store's `dpr` is the effective pixel scale after browser-style app zoom.
  const dpr0 = ctx.surface.clientWidth > 0 ? ctx.surface.width / ctx.surface.clientWidth : 1;
  const scale0 = effectivePixelScale(dpr0, s0.uiZoom);
  const insets0 = systemBarInsets(dpr0);
  const sw = s0.sidebarCollapsed ? 0 : s0.sidebarWidth;
  const th = s0.topbarHeight;
  store.setState({
    windowW: W,
    windowH: H,
    displayDpr: dpr0,
    dpr: scale0,
    contentRect: {
      x: sw * scale0,
      y: insets0.top + th * scale0,
      w: W - sw * scale0,
      h: H - insets0.top - insets0.bottom - th * scale0,
    },
  });

  let fontFaces = "";
  const fontP = loadUiFonts(ui).then((f) => {
    fontFaces = f;
    rerender();
  });
  void fontP;

  const unsubPluginWiring = installPluginUiWiring();
  ui.onDispose(unsubPluginWiring);
  installPluginPanelHost(ui);

  const st = store.getState();
  const t = tokens(st.theme);
  const rasterScale = panelRasterScale(dpr0);
  let tabStripStart = tabStripWindow(st, 0, true).start;

  const sidebar = ui.mount(
    wrap(pageCss(t, fontFaces) + sidebarMarkup(st), "sidebar"),
    { id: "sidebar", rect: { x: 0, y: insets0.top, w: sw * scale0, h: H - insets0.top - insets0.bottom }, z: 10, scale: rasterScale, zoom: scale0, smoothWheel: true },
  );
  const topbar = ui.mount(
    wrap(pageCss(t, fontFaces) + topbarMarkup(st, tabStripStart), "topbar"),
    { id: "topbar", rect: { x: sw * scale0, y: insets0.top, w: W - sw * scale0, h: th * scale0 }, z: 10, scale: rasterScale, zoom: scale0 },
  );

  function layout() {
    const s = store.getState();
    const w = s.windowW, h = s.windowH, d = s.dpr;
    const insets = systemBarInsets(s.displayDpr);
    // Panel rects are buffer px — sidebarWidth/topbarHeight are logical px.
    const sw = s.sidebarCollapsed ? 0 : s.sidebarWidth;
    sidebar.setRect({ x: 0, y: insets.top, w: sw * d, h: h - insets.top - insets.bottom }, d);
    topbar.setRect({ x: sw * d, y: insets.top, w: w - sw * d, h: s.topbarHeight * d }, d);
    const contentRect = {
      x: sw * d, y: insets.top + s.topbarHeight * d,
      w: w - sw * d, h: h - insets.top - insets.bottom - s.topbarHeight * d,
    };
    const cr = s.contentRect;
    if (cr.x !== contentRect.x || cr.y !== contentRect.y || cr.w !== contentRect.w || cr.h !== contentRect.h) {
      store.setState({ contentRect });
    }
    refreshNavRects(false);
  }

  // ── Page/tab context menu + inline rename ─────────────────────────────
  //
  // The Blitz backend emits a "contextmenu" DOM event on right-click; its
  // merged data-* attrs carry the data-menu marker set on page rows/tabs in
  // shell-markup. The menu itself is a transient full-window transparent
  // panel — clicks off the menu land on its backdrop (ctx-dismiss).
  // The menu is a persistent panel kept mounted at zero size — mounting a
  // fresh Blitz document on every right-click stalled visibly (doc + CSS +
  // font-face setup). Opening it just resizes and swaps inner HTML.
  let menuOpen = false;
  const CTX_ROOT = `<div id="ctxroot" style="width:100%;height:100%"></div>`;
  const menu = ui.mount(
    `<div class="sc-col" style="width:100%;height:100%">${pageCss(t, fontFaces)}${CTX_ROOT}</div>`,
    { id: "ctxmenu", rect: { x: 0, y: 0, w: 0, h: 0 }, z: 60, scale: rasterScale, zoom: scale0 },
  );
  menu.onEvent((ev) => {
    if (ev.t === "contextmenu" || (ev.t === "keydown" && ev.k === "Escape")) closeCtxMenu();
  });
  /** Stylesheet last pushed into the menu doc — kept in step with the
   *  chrome css (theme flips, async font arrival), not rebuilt per open. */
  let menuCss = pageCss(t, fontFaces);

  store.setState({
    uiState: () => {
      const s = store.getState();
      return {
        renamingId: s.renamingId,
        renamingDraft: s.renamingDraft,
        ctxMenuOpen: menuOpen,
        navRows: navRectOrder.map((id) => ({ id, rect: navRects.get(id) ?? null })),
        navScrollRect,
        navUndoRect,
        navDrag: navDrag ? { id: navDrag.id, active: navDrag.active, drop: navDrag.drop } : null,
        reorderUndo: s.reorderUndo,
      };
    },
  });

  const closeCtxMenu = () => {
    if (!menuOpen) return;
    menuOpen = false;
    menu.setRect({ x: 0, y: 0, w: 0, h: 0 });
  };

  const openCtxMenu = (pageId: string | null, kind: CtxMenuKind, sx: number, sy: number) => {
    closeCtxMenu();
    const s = store.getState();
    const css = pageCss(tokens(s.theme), fontFaces);
    if (css !== menuCss) {
      menuCss = css;
      menu.setHtml(`<div class="sc-col" style="width:100%;height:100%">${css}${CTX_ROOT}</div>`);
    }
    // No .sc-panel here — the menu is a transparent full-window overlay, so
    // only the .sc-menu card itself paints (its backdrop is event-only).
    menu.setInnerHtml("#ctxroot", ctxMenuMarkup(s, pageId, kind, sx, sy));
    menu.setRect({ x: 0, y: 0, w: s.windowW, h: s.windowH }, s.dpr);
    menuOpen = true;
  };

  const commitRename = () => {
    const s = store.getState();
    if (!s.renamingId) return;
    const { renamingId, renamingDraft } = s;
    store.setState({ renamingId: null });
    renamePage(renamingId, renamingDraft.trim());
  };

  type NavDrop = { targetId: string; position: "before" | "after" | "inside" };
  type NavRect = { x: number; y: number; w: number; h: number };
  interface NavDrag {
    id: string;
    startX: number;
    startY: number;
    active: boolean;
    drop: NavDrop | null;
    rowRect: NavRect | null;
    grabDX: number;
    grabDY: number;
    lastX: number;
    lastY: number;
  }

  let navDrag: NavDrag | null = null;
  let suppressNavClick = false;
  const navRects = new Map<string, NavRect>();
  let navRectOrder: string[] = [];
  let navScrollRect: NavRect | null = null;
  let navUndoRect: NavRect | null = null;
  let navScrollTop = 0;
  let navRectsToken = 0;
  let navAutoScrollTimer: ReturnType<typeof setInterval> | null = null;
  let navAutoScrollSpeed = 0;
  let navRerenderPending = false;

  const navRowSelector = (id: string) => `[data-nav-id="${id}"]`;

  function refreshNavRects(resetScroll = true): void {
    const token = ++navRectsToken;
    const expected = visibleTreePageIds(store.getState());
    void (async () => {
      const nodes = await sidebar.queryAll("[data-nav-id]");
      const [rects, scrollRect, undoRect] = await Promise.all([
        sidebar.getRects(nodes),
        sidebar.getRect("[data-nav-scroll]"),
        sidebar.getRect(".sc-undo"),
      ]);
      if (token !== navRectsToken) return;
      navRects.clear();
      navScrollRect = scrollRect;
      navUndoRect = undoRect;
      if (resetScroll) navScrollTop = 0;
      navRectOrder = nodes.length === expected.length ? expected : [];
      if (nodes.length === expected.length) {
        for (let i = 0; i < nodes.length; i++) {
          const r = rects[i];
          if (r) navRects.set(expected[i]!, r);
        }
      }
    })().catch(() => {});
  }

  function navDropAt(x: number, y: number, dragId: string): NavDrop | null {
    if (navScrollRect) {
      const r = navScrollRect;
      if (x < r.x - 2 || x > r.x + r.w + 2 || y < r.y - 2 || y > r.y + r.h + 2) return null;
    }
    const rows = navRows();
    if (!rows.length) return null;
    let hit: NavDrop | null = null;
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i]!;
      if (y >= row.r.y - 1 && y <= row.r.y + row.r.h + 1) {
        const edge = Math.max(4, Math.floor(row.r.h * 0.25));
        const position = y < row.r.y + edge ? "before" : y > row.r.y + row.r.h - edge ? "after" : "inside";
        hit = { targetId: row.id, position };
        break;
      }
    }
    if (!hit) {
      const first = rows[0]!;
      const last = rows[rows.length - 1]!;
      if (y < first.r.y && first.r.y - y < 24) hit = { targetId: first.id, position: "before" };
      else if (y > last.r.y + last.r.h && y - (last.r.y + last.r.h) < 48) hit = { targetId: last.id, position: "after" };
    }
    if (!hit || hit.targetId === dragId || !canReorderPage(dragId, hit.targetId)) return null;
    return hit;
  }

  function navRows(): Array<{ id: string; r: NavRect }> {
    return navRectOrder
      .map((id) => ({ id, r: navRects.get(id) }))
      .filter((row): row is { id: string; r: NavRect } => !!row.r);
  }

  function stopNavAutoScroll(): void {
    navAutoScrollSpeed = 0;
    if (navAutoScrollTimer) {
      clearInterval(navAutoScrollTimer);
      navAutoScrollTimer = null;
    }
  }

  function navAutoScrollStep(): void {
    if (!navDrag?.active || navAutoScrollSpeed === 0 || !navScrollRect) {
      stopNavAutoScroll();
      return;
    }
    const rows = navRows();
    if (!rows.length) {
      stopNavAutoScroll();
      return;
    }
    const first = rows[0]!.r;
    const last = rows[rows.length - 1]!.r;
    const contentH = last.y + last.h - first.y;
    const maxScroll = Math.max(0, contentH - navScrollRect.h);
    const next = Math.max(0, Math.min(maxScroll, navScrollTop + navAutoScrollSpeed));
    const dy = next - navScrollTop;
    if (dy === 0) return;
    sidebar.scrollTo("[data-nav-scroll]", 0, next, false);
    navScrollTop = next;
    navRects.forEach((r) => { r.y -= dy; });
    setNavDrop(navDropAt(navDrag.lastX, navDrag.lastY, navDrag.id));
  }

  function updateNavAutoScroll(x: number, y: number): void {
    navAutoScrollSpeed = 0;
    if (navScrollRect && navDrag?.active) {
      const r = navScrollRect;
      const zone = 28;
      if (x >= r.x && x <= r.x + r.w) {
        if (y >= r.y && y < r.y + zone) navAutoScrollSpeed = -Math.max(4, Math.ceil(((r.y + zone - y) / zone) * 10));
        else if (y <= r.y + r.h && y > r.y + r.h - zone) navAutoScrollSpeed = Math.max(4, Math.ceil(((y - (r.y + r.h - zone)) / zone) * 10));
      }
    }
    if (navAutoScrollSpeed !== 0 && !navAutoScrollTimer) {
      navAutoScrollTimer = setInterval(navAutoScrollStep, 32);
      (navAutoScrollTimer as unknown as { unref?: () => void }).unref?.();
    } else if (navAutoScrollSpeed === 0 && navAutoScrollTimer) {
      stopNavAutoScroll();
    }
  }

  function setNavDrop(drop: NavDrop | null): void {
    if (!navDrag) return;
    const prev = navDrag.drop;
    if (prev?.targetId === drop?.targetId && prev?.position === drop?.position) return;
    if (prev) sidebar.removeAttr(navRowSelector(prev.targetId), "data-drop");
    navDrag.drop = drop;
    if (drop) sidebar.setAttr(navRowSelector(drop.targetId), "data-drop", drop.position);
  }

  function updateNavSprite(x: number, y: number): void {
    if (!navDrag?.active || !navDrag.rowRect) return;
    sidebar.setSprite({
      src: { ...navDrag.rowRect },
      at: { x: x - navDrag.grabDX, y: y - navDrag.grabDY },
      modulate: [1, 1, 1, 0.88],
    });
  }

  function activateNavDrag(x: number, y: number): void {
    const d = navDrag;
    if (!d || d.active) return;
    d.active = true;
    sidebar.setAttr(navRowSelector(d.id), "data-dragging", "true");
    void sidebar.getRect(navRowSelector(d.id)).then((rect) => {
      if (!navDrag || navDrag.id !== d.id || !navDrag.active || !rect) return;
      navDrag.rowRect = rect;
      navDrag.grabDX = d.startX - rect.x;
      navDrag.grabDY = d.startY - rect.y;
      updateNavSprite(x, y);
    }).catch(() => {});
  }

  function clearNavDragVisuals(): void {
    stopNavAutoScroll();
    if (!navDrag) return;
    if (navDrag.drop) sidebar.removeAttr(navRowSelector(navDrag.drop.targetId), "data-drop");
    if (navDrag.active) sidebar.removeAttr(navRowSelector(navDrag.id), "data-dragging");
    sidebar.setSprite(null);
  }

  function flushNavRerender(): void {
    if (!navRerenderPending) return;
    navRerenderPending = false;
    rerender();
  }

  function cancelNavDrag(): void {
    clearNavDragVisuals();
    navDrag = null;
    flushNavRerender();
  }

  function finishNavDrag(x: number, y: number): void {
    if (!navDrag) return;
    const drag = navDrag;
    const drop = drag.active ? (navDropAt(x, y, drag.id) ?? drag.drop) : null;
    clearNavDragVisuals();
    navDrag = null;
    if (!drag.active) return;
    suppressNavClick = true;
    if (drop) reorderPage(drag.id, drop.targetId, drop.position);
    flushNavRerender();
  }

  function handleNavEvent(ev: OsrDomEvent): boolean {
    const s = store.getState();
    if (ev.t === "scroll" && ev.d?.["nav-scroll"] && typeof ev.st === "number") {
      const dy = ev.st - navScrollTop;
      if (dy !== 0) {
        navRects.forEach((r) => { r.y -= dy; });
        navScrollTop = ev.st;
      }
      return false;
    }
    if (ev.t === "mousedown" && ev.b === 0) {
      suppressNavClick = false;
      const id = ev.d?.["nav-id"];
      if (!s.renamingId && s.sidebarView === "pages" && id && ev.d?.action === "open-page" && ev.x !== undefined && ev.y !== undefined) {
        navDrag = { id, startX: ev.x, startY: ev.y, active: false, drop: null, rowRect: null, grabDX: 0, grabDY: 0, lastX: ev.x, lastY: ev.y };
      } else if (navDrag) {
        cancelNavDrag();
      }
      return false;
    }
    if (!navDrag) return false;
    if (ev.t === "pointermove" && ev.x !== undefined && ev.y !== undefined) {
      navDrag.lastX = ev.x;
      navDrag.lastY = ev.y;
      if (!navDrag.active) {
        const dx = ev.x - navDrag.startX;
        const dy = ev.y - navDrag.startY;
        if (dx * dx + dy * dy >= 25) activateNavDrag(ev.x, ev.y);
      }
      if (navDrag.active) {
        updateNavSprite(ev.x, ev.y);
        setNavDrop(navDropAt(ev.x, ev.y, navDrag.id));
        updateNavAutoScroll(ev.x, ev.y);
      }
      return true;
    }
    if (ev.t === "mouseup") {
      finishNavDrag(ev.x ?? navDrag.startX, ev.y ?? navDrag.startY);
      return true;
    }
    if (ev.t === "keydown" && ev.k === "Escape") {
      cancelNavDrag();
      return true;
    }
    return false;
  }

  const panelEvents = (panel: UiPanelHandle) => (ev: OsrDomEvent) => {
    const s = store.getState();
    if (ev.t === "contextmenu") {
      const kind = ev.d?.menu as CtxMenuKind | undefined;
      if (kind && ev.d?.id && s.pages[ev.d.id]) {
        // ev.x/y are doc-space (logical px); panel.rect is buffer px — the
        // menu doc is logical px too, so convert the origin, not the event.
        openCtxMenu(ev.d.id, kind, panel.rect.x / s.dpr + (ev.x ?? 0), panel.rect.y / s.dpr + (ev.y ?? 0));
      }
      return;
    }
    if (panel === sidebar && handleNavEvent(ev)) return;
    // Pointer activity on chrome drops editor focus — the caret stops
    // blinking while the user interacts with the sidebar/topbar.
    if (ev.t === "mousedown") s.blurEditor?.();
    // Double-click pins a page into the tab strip (single click previews).
    if (ev.t === "dblclick" && ev.d?.action === "open-page" && ev.d.id) {
      openPage(ev.d.id);
      return;
    }
    if (panel === sidebar && s.renamingId) {
      // Live draft into the store — deliberately NOT part of the chrome
      // re-render key, so the input isn't rebuilt under the user's cursor.
      // Only events carrying data-rename-input belong to the rename input —
      // the "blur" of the previously-focused node arrives alongside focus().
      if (ev.t === "input" && ev.d?.["rename-input"]) { store.setState({ renamingDraft: ev.v ?? "" }); return; }
      if (ev.t === "blur" && ev.d?.["rename-input"]) { commitRename(); return; }
      if (ev.t === "keydown") {
        if (ev.k === "Enter") commitRename();
        else if (ev.k === "Escape") store.setState({ renamingId: null });
        return;
      }
    }
    if (ev.t === "keydown" && ev.k === "Escape") closeCtxMenu();
  };
  sidebar.onEvent(panelEvents(sidebar));
  topbar.onEvent(panelEvents(topbar));

  function rerender(recenterActiveTab = false) {
    if (navDrag) {
      navRerenderPending = true;
      return;
    }
    const s = store.getState();
    tabStripStart = tabStripWindow(s, tabStripStart, recenterActiveTab).start;
    const css = pageCss(tokens(s.theme), fontFaces);
    sidebar.setHtml(wrap(css + sidebarMarkup(s), "sidebar"));
    topbar.setHtml(wrap(css + topbarMarkup(s, tabStripStart), "topbar"));
    if (s.renamingId) sidebar.focus("[data-rename-input]");
    refreshNavRects();
  }

  // Selective chrome updates. Structural changes still rebuild the small
  // markup docs, but caret-like state (active page, save label) mutates the
  // existing DOM instead. This keeps tab activation off the O(pages+tabs)
  // relayout/raster path — important on Android, where full chrome frames are
  // tens of milliseconds in the Blitz worker.
  const setActiveAttr = (panel: UiPanelHandle, selector: string, active: boolean) => {
    if (active) panel.setAttr(selector, "data-active", "true");
    else panel.removeAttr(selector, "data-active");
  };
  const updateActivePageChrome = (prevId: string | null, nextId: string | null) => {
    const changed = new Set([prevId, nextId].filter((id): id is string => !!id));
    changed.forEach((id) => {
      const active = id === nextId;
      setActiveAttr(sidebar, `[data-nav-id="${id}"]`, active);
      setActiveAttr(sidebar, `[data-fav-id="${id}"]`, active);
      setActiveAttr(topbar, `[data-tab-id="${id}"]`, active);
    });
  };

  let prevChrome = chromeSnapshot(store.getState());
  const unsub = store.subscribe((s) => {
    const cur = chromeSnapshot(s);
    const structuralSame = chromeStructuralEqual(prevChrome, cur);
    const collapsedChanged = s.sidebarCollapsed !== prevChrome.sidebarCollapsed;
    const scaleChanged = cur.dpr !== prevChrome.dpr;
    const activeChanged = cur.activePageId !== prevChrome.activePageId;
    if (!structuralSame) {
      const win = tabStripWindow(s, tabStripStart, false);
      const pinnedActiveOffscreen = cur.openTabs !== prevChrome.openTabs
        && win.activeIndex >= 0 && !win.activeInRequested;
      prevChrome = cur;
      if (collapsedChanged || scaleChanged) layout();
      rerender(activeChanged || pinnedActiveOffscreen);
      return;
    }

    const saveChanged = cur.saveIndicator !== prevChrome.saveIndicator;
    if (!activeChanged && !saveChanged) return;

    // Activating a pinned tab outside the bounded window must re-window the
    // strip; otherwise active/save changes are tiny DOM mutations.
    const win = tabStripWindow(s, tabStripStart, false);
    const needsTabWindow = activeChanged && win.activeIndex >= 0 && !win.activeInRequested;
    if (needsTabWindow) {
      prevChrome = cur;
      rerender(true);
      return;
    }

    if (activeChanged) {
      updateActivePageChrome(prevChrome.activePageId, cur.activePageId);
      topbar.setText("[data-breadcrumb]", breadcrumbText(s));
    }
    if (saveChanged) topbar.setText("[data-save-indicator]", saveIndicatorText(cur.saveIndicator));
    prevChrome = cur;
  });
  ui.onDispose(unsub);
  ui.onDispose(disposeTitleFit);

  ui.onResize((w, h, dpr) => {
    // onResize reports CSS px — panel rects/contentRect are buffer px.
    const bw = Math.round(w * dpr), bh = Math.round(h * dpr);
    store.setState({
      windowW: bw,
      windowH: bh,
      displayDpr: dpr,
      dpr: effectivePixelScale(dpr, store.getState().uiZoom),
    });
    closeCtxMenu();
    layout();
  });

  // ── Actions ──────────────────────────────────────────────────────────
  ui.onAction("new-page", (d) => {
    createPage({ type: pageType(d.type) });
  });
  ui.onAction("new-page-menu", (_d, ev) => {
    const s = store.getState();
    openCtxMenu(
      null,
      "new-page",
      sidebar.rect.x / s.dpr + (ev.x ?? 0),
      sidebar.rect.y / s.dpr + (ev.y ?? 0),
    );
  });
  ui.onAction("toggle-container", (d) => {
    const id = d.container;
    if (!id) return;
    store.setState((s) => ({
      containerExpanded: {
        ...s.containerExpanded,
        [id]: !(s.containerExpanded[id] ?? true),
      },
    }));
  });
  ui.onAction("tab-strip-left", () => {
    const win = tabStripWindow(store.getState(), tabStripStart, false);
    tabStripStart = Math.max(0, tabStripStart - Math.max(1, win.maxVisible - 1));
    rerender();
  });
  ui.onAction("tab-strip-right", () => {
    const win = tabStripWindow(store.getState(), tabStripStart, false);
    tabStripStart = Math.min(
      Math.max(0, win.tabs.length - win.maxVisible),
      tabStripStart + Math.max(1, win.maxVisible - 1),
    );
    rerender();
  });
  ui.onAction("new-subpage", (d, ev) => {
    if (!d.id) return;
    const s = store.getState();
    openCtxMenu(
      d.id,
      "subpage",
      sidebar.rect.x / s.dpr + (ev.x ?? 0),
      sidebar.rect.y / s.dpr + (ev.y ?? 0),
    );
  });
  ui.onAction("toggle-expand", (d) => {
    if (d.id) toggleExpanded(d.id);
  });
  ui.onAction("open-page", (d) => {
    if (suppressNavClick) {
      suppressNavClick = false;
      return;
    }
    // Single click previews — no tab. Double-click (panelEvents) pins.
    if (d.id) activatePage(d.id);
  });
  ui.onAction("close-tab", (d) => {
    if (d.id) closeTab(d.id);
  });
  ui.onAction("delete-page", (d) => {
    if (d.id) deletePage(d.id);
  });
  ui.onAction("fav-page", (d) => {
    if (d.id) toggleFavorite(d.id);
  });
  ui.onAction("undo-reorder", () => undoPageReorder());
  ui.onAction("restore-page", (d) => {
    if (d.id) restorePage(d.id);
  });
  ui.onAction("destroy-page", (d) => {
    if (d.id) destroyPage(d.id);
  });
  ui.onAction("sidebar-view", (d) => {
    const v = d.view ?? "pages";
    store.setState({ sidebarView: v === "trash" || v === "settings" || v.startsWith("plugin:") ? v : "pages" });
  });
  ui.onAction("plugin-section", (d) => {
    if (!d.view) return;
    // Toggle: clicking the active section returns to the page tree.
    const cur = store.getState().sidebarView;
    store.setState({ sidebarView: cur === d.view ? "pages" : d.view });
  });
  ui.onAction("plugin-nav-node", (d) => {
    if (!d.plugin || !d.section || !d.node) return;
    let data: unknown = null;
    try { data = JSON.parse(decodeURIComponent(d.nodedata ?? "null")); } catch { /* ignore */ }
    dispatchNavAction(d.plugin, d.section, d.node, d.act || null, data);
  });

  // ── Plugin management actions (Settings → Plugins) ──
  ui.onAction("plugin-toggle", (d) => {
    if (!d.id) return;
    pluginHost.setEnabled(d.id, d.on !== "true");
  });
  ui.onAction("plugin-reload", (d) => {
    if (d.id) void pluginHost.reload(d.id);
  });
  ui.onAction("plugin-consent", (d) => {
    if (!d.id) return;
    pluginHost.grantConsent(d.id);
    void pluginHost.activate(d.id);
  });
  ui.onAction("plugin-trust", (d) => {
    if (!d.id) return;
    pluginHost.setTrusted(d.id, d.on === "true");
  });
  ui.onAction("set-theme", (d) => {
    store.setState({ theme: d.theme === "light" ? "light" : "dark" });
  });
  ui.onAction("toggle-palette", () => store.setState((s) => ({ paletteOpen: !s.paletteOpen })));
  ui.onAction("toggle-theme", () => store.setState((s) => ({ theme: s.theme === "dark" ? "light" : "dark" })));
  ui.onAction("toggle-sidebar", () => store.setState((s) => ({ sidebarCollapsed: !s.sidebarCollapsed })));
  ui.onAction("toggle-animations", () => store.setState((s) => ({ editorAnimations: !s.editorAnimations })));
  ui.onAction("toggle-breadcrumb", () => store.setState((s) => ({ showBreadcrumb: !s.showBreadcrumb })));
  ui.onAction("toggle-link-ctrl", () => store.setState((s) => ({ linkCtrlClick: !s.linkCtrlClick })));

  // ── Context-menu item actions (ctx-*) — every one dismisses the menu. ──
  ui.onAction("ctx-dismiss", () => closeCtxMenu());
  ui.onAction("ctx-open", (d) => { closeCtxMenu(); if (d.id) openPage(d.id); });
  ui.onAction("ctx-rename", (d) => {
    closeCtxMenu();
    if (d.id && store.getState().pages[d.id]) {
      store.setState({ renamingId: d.id, renamingDraft: store.getState().pages[d.id]!.title, sidebarView: "pages" });
    }
  });
  ui.onAction("ctx-fav", (d) => { closeCtxMenu(); if (d.id) toggleFavorite(d.id); });
  ui.onAction("ctx-copy-link", (d) => {
    closeCtxMenu();
    const p = d.id ? store.getState().pages[d.id] : null;
    if (p) clipboardSet(`[[${p.title || "Untitled"}]]`);
  });
  ui.onAction("ctx-new-page", (d) => { closeCtxMenu(); createPage({ type: pageType(d.type) }); });
  ui.onAction("ctx-new-sub", (d) => { closeCtxMenu(); if (d.id) createPage({ type: pageType(d.type), parentId: d.id }); });
  ui.onAction("ctx-dup", (d) => { closeCtxMenu(); if (d.id) duplicatePage(d.id); });
  ui.onAction("ctx-trash", (d) => { closeCtxMenu(); if (d.id) deletePage(d.id); });
  ui.onAction("ctx-restore", (d) => { closeCtxMenu(); if (d.id) restorePage(d.id); });
  ui.onAction("ctx-destroy", (d) => { closeCtxMenu(); if (d.id) destroyPage(d.id); });
  ui.onAction("ctx-close", (d) => { closeCtxMenu(); if (d.id) closeTab(d.id); });
  ui.onAction("ctx-close-others", (d) => { closeCtxMenu(); if (d.id) closeOtherTabs(d.id); });
  ui.onAction("ctx-close-all", () => { closeCtxMenu(); closeAllTabs(); });

  layout();
  refreshNavRects();
  return { sidebar, topbar, rerender, layout };
}

function wrap(inner: string, _id: string): string {
  return `<div class="sc-panel sc-col" style="width:100%;height:100%">${inner}</div>`;
}
