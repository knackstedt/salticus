// ============================================================================
// shell-markup.ts — markup templates for the sidebar + topbar docs.
// String templates (not JSX) — the docs re-render wholesale on chrome-relevant
// store changes; this is cheap since panels are small.
// ============================================================================

import { LOCAL_CONTAINER_ID, type AppState, type PageMeta } from "../app/store";
import { creatableDocTypes, getDocType } from "../app/doctypes";
import { registry, type NavNode } from "../plugins/core/registry";
import { pluginHost } from "../plugins/core/host";
import { PERMISSION_LABELS } from "../plugins/core/manifest";
import { FtRasterizer } from "../text/ft";
import { icon } from "./icons";
import { systemBarInsets } from "./system-insets";

let titleFontPath: string | null = null;
let fitter: FtRasterizer | null = null;
let fitterHandle = 0n;
let fitterFailed = false;
const fitCache = new Map<string, string>();

export function configureTitleFit(fontPath: string): void {
  if (titleFontPath === fontPath) return;
  titleFontPath = fontPath;
  fitterHandle = 0n;
  fitterFailed = false;
  fitCache.clear();
}

export function disposeTitleFit(): void {
  fitter?.dispose();
  fitter = null;
  fitterHandle = 0n;
  fitterFailed = false;
  fitCache.clear();
}

function fallbackWidth(text: string, sizePx: number): number {
  let w = 0;
  const chars = Array.from(text);
  for (let i = 0; i < chars.length; i++) {
    const cp = chars[i]!.codePointAt(0)!;
    w += cp < 0x80 ? (cp === 0x20 ? 0.28 : /^[iltfj.,'`]$/i.test(chars[i]!) ? 0.32 : 0.54)
      : cp > 0xffff ? 1.0 : 0.72;
  }
  return w * sizePx;
}

function titleWidth(text: string, sizePx: number): number {
  if (!text) return 0;
  if (!fitterFailed && titleFontPath) {
    let w = -1;
    try {
      if (!fitter) fitter = new FtRasterizer();
      if (fitter.available) {
        if (!fitterHandle) fitterHandle = fitter.face(titleFontPath);
        if (fitterHandle) w = fitter.measure(fitterHandle, text, sizePx);
      }
    } catch {
      w = -1;
    }
    if (w >= 0) return w;
    fitterFailed = true;
  }
  return fallbackWidth(text, sizePx);
}

export function fitTextToWidth(text: string, maxWidth: number, measure: (text: string) => number): string {
  if (!text || maxWidth <= 0) return "";
  if (measure(text) <= maxWidth) return text;
  const ellipsis = "…";
  if (measure(ellipsis) > maxWidth) return "";
  const budget = maxWidth - measure(ellipsis);
  const parts = Array.from(new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(text), (s) => s.segment);
  let candidate = "";
  let best = "";
  for (let i = 0; i < parts.length; i++) {
    candidate += parts[i]!;
    if (measure(candidate) > budget) break;
    best = candidate;
  }
  best = best.replace(/\s+$/u, "");
  return (best || "") + ellipsis;
}

function fitTitle(title: string, maxWidth: number): string {
  const width = Math.max(0, Math.floor(maxWidth));
  const key = `${width}\x00${title}`;
  const hit = fitCache.get(key);
  if (hit !== undefined) return hit;
  const out = fitTextToWidth(title, width, (t) => titleWidth(t, 13));
  if (fitCache.size > 512) fitCache.clear();
  fitCache.set(key, out);
  return out;
}

function esc(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function typeIcon(p: PageMeta): string {
  const name = getDocType(p.type)?.icon
    ?? (p.type === "doc" ? "doc" : p.type === "board" ? "board" : p.type === "whiteboard" ? "canvas" : "puzzle");
  return icon(name, 14);
}

// ── Plugin nav sections (strip below the Search row) ────────────────────────

function pluginNavStrip(s: AppState): string {
  const sections = [...registry.navSections.values()].sort((a, b) => a.order - b.order);
  // Home row — the way back to the page tree whenever the user is anywhere
  // else (plugin view, trash, settings).
  const away = s.sidebarView !== "pages";
  const homeRow = away
    ? `<div class="sc-item" data-action="sidebar-view" data-view="pages"><span class="ic">${icon("home", 14)}</span><span class="lb">Home</span></div>`
    : "";
  if (!sections.length) return homeRow ? `<div style="padding:0 8px 4px">${homeRow}</div>` : "";
  return `<div style="padding:0 8px 4px">` + homeRow + sections.map((sec) => {
    const view = `plugin:${sec.pluginId}:${sec.id}`;
    const active = s.sidebarView === view ? ` data-active="true"` : "";
    const status = sec.status ? `<span class="sc-faint" style="font-size:10.5px;margin-left:auto">${esc(sec.status)}</span>` : "";
    return `<div class="sc-item"${active} data-action="plugin-section" data-view="${esc(view)}"><span class="ic">${icon(sec.icon, 14)}</span><span class="lb">${esc(sec.label)}</span>${status}</div>`;
  }).join("") + `</div>`;
}

function navNodeRows(pluginId: string, sectionId: string, nodes: NavNode[], depth: number): string {
  let out = "";
  for (const n of nodes) {
    const pad = 8 + depth * 13;
    const badge = n.badge ? `<span class="sc-faint" style="font-size:10.5px;margin-left:auto">${esc(n.badge)}</span>` : "";
    const ic = n.icon ? `<span class="ic">${icon(n.icon, 13)}</span>` : `<span class="ic"></span>`;
    out += `<div class="sc-item" data-action="plugin-nav-node" data-plugin="${esc(pluginId)}" data-section="${esc(sectionId)}" data-node="${esc(n.id)}" data-act="${esc(n.action ?? "")}" data-nodedata="${esc(encodeURIComponent(JSON.stringify(n.data ?? null)))}" style="padding-left:${pad}px">${ic}<span class="lb" title="${esc(n.label)}">${esc(fitTitle(n.label, 170 - depth * 13))}</span>${badge}</div>`;
    if (n.children?.length) out += navNodeRows(pluginId, sectionId, n.children, depth + 1);
  }
  return out;
}

function pluginView(s: AppState): string {
  const parts = s.sidebarView.split(":");
  const pluginId = parts[1] ?? "";
  const sectionId = parts.slice(2).join(":");
  const sec = registry.navSections.get(`${pluginId}:${sectionId}`);
  if (!sec) {
    return `<div class="sc-section sc-row">
      <span class="sc-btn" data-action="sidebar-view" data-view="pages" style="padding:1px 4px">${icon("chevron", 12)}</span>
      <span class="sc-grow">PLUGIN UNLOADED</span></div>
      <div class="sc-faint" style="padding:8px 14px;font-size:12px">This section's plugin is no longer active.</div>`;
  }
  const rows = sec.tree.length
    ? navNodeRows(pluginId, sectionId, sec.tree, 0)
    : `<div class="sc-faint" style="padding:8px 14px;font-size:12px">Empty</div>`;
  return `
    <div class="sc-section sc-row">
      <span class="sc-btn" data-action="sidebar-view" data-view="pages" style="padding:1px 4px">${icon("chevron", 12)}</span>
      <span class="sc-grow">${esc(sec.label.toUpperCase())}</span>
    </div>
    <div class="sc-col" data-nav-scroll="1" style="gap:1px;padding:0 6px;flex:1;min-height:0;overflow-y:auto">${rows}</div>`;
}

function treeItems(s: AppState, parentId: string | null, depth: number): string {
  const ids = parentId === null
    ? s.rootOrder
    : (s.pages[parentId]?.children ?? []);
  let out = "";
  for (const id of ids) {
    const p = s.pages[id];
    if (!p || p.deleted) continue;
    out += pageItem(s, p, depth, true);
    if (p.children.length > 0 && p.expanded) out += treeItems(s, id, depth + 1);
  }
  return out;
}

export function visibleTreePageIds(s: AppState): string[] {
  const out: string[] = [];
  if ((s.containerExpanded ?? {})[LOCAL_CONTAINER_ID] === false) return out;
  const walk = (parentId: string | null) => {
    const ids = parentId === null ? s.rootOrder : (s.pages[parentId]?.children ?? []);
    for (let i = 0; i < ids.length; i++) {
      const p = s.pages[ids[i]!];
      if (!p || p.deleted) continue;
      out.push(p.id);
      if (p.children.length > 0 && p.expanded) walk(p.id);
    }
  };
  walk(null);
  return out;
}

function pageItem(s: AppState, p: PageMeta, depth: number, inTree = false): string {
  const active = s.activePageId === p.id ? ` data-active="true"` : "";
  const pad = 4 + depth * 14;
  const hasKids = p.children.some((c) => s.pages[c] && !s.pages[c]!.deleted);
  const twist = hasKids
    ? `<span class="tw" data-action="toggle-expand" data-id="${esc(p.id)}">${icon(p.expanded ? "chevronDown" : "chevron", 11)}</span>`
    : `<span class="tw"></span>`;
  const renaming = inTree && s.renamingId === p.id;
  const add = renaming ? "" : `<span class="fav add" data-action="new-subpage" data-id="${esc(p.id)}" title="New sub-page">${icon("plus", 11)}</span>`;
  const fav = renaming ? "" : `<span class="fav${p.favorite ? " on" : ""}" data-action="fav-page" data-id="${esc(p.id)}">${icon("star", 11)}</span>`;
  const rawTitle = p.title || "Untitled";
  const labelWidth = s.sidebarWidth - 114 - depth * 14;
  const label = renaming
    ? `<input class="sc-input" data-rename-input="1" value="${esc(s.renamingDraft)}" style="flex:1;min-width:0;padding:2px 6px;font-size:12.5px"/>`
    : `<span class="lb" title="${esc(rawTitle)}">${esc(fitTitle(rawTitle, labelWidth))}</span>`;
  const nav = inTree ? ` data-nav-id="${esc(p.id)}"` : ` data-fav-id="${esc(p.id)}"`;
  const dropLine = inTree ? `<span class="drop-line"></span>` : "";
  return `
    <div class="sc-item"${active}${nav} data-action="open-page" data-id="${esc(p.id)}" data-menu="page" style="padding-left:${pad}px">
      ${dropLine}
      ${twist}
      <span class="ic">${typeIcon(p)}</span>
      ${label}
      ${add}${fav}
    </div>`;
}

function trashView(s: AppState): string {
  const trashed = Object.values(s.pages).filter((p) => p.deleted);
  const rows = trashed.length > 0
    ? trashed.map((p) => `
      <div class="sc-item" data-menu="trash" data-id="${esc(p.id)}" style="padding-left:10px">
        <span class="ic">${typeIcon(p)}</span>
        <span class="lb" title="${esc(p.title) || "Untitled"}">${esc(fitTitle(p.title || "Untitled", s.sidebarWidth - 105))}</span>
        <span class="fav" data-action="restore-page" data-id="${esc(p.id)}" title="Restore">${icon("undo", 11)}</span>
        <span class="fav" data-action="destroy-page" data-id="${esc(p.id)}" title="Delete forever">${icon("close", 10)}</span>
      </div>`).join("")
    : `<div class="sc-faint" style="padding:8px 14px;font-size:12px">No deleted pages</div>`;
  return `
    <div class="sc-section sc-row">
      <span class="sc-btn" data-action="sidebar-view" data-view="pages" style="padding:1px 4px">${icon("chevron", 12)}</span>
      <span class="sc-grow">TRASH</span>
    </div>
    <div class="sc-col" style="gap:1px;padding:0 6px;flex:1;min-height:0;overflow-y:auto">${rows}</div>`;
}


function pluginsSettingsRows(): string {
  const list = pluginHost.list();
  if (!list.length) return `<div class="sc-faint" style="font-size:11px">No plugins discovered</div>`;
  return list.map((pl) => {
    const enabled = pluginHost.isEnabled(pl.id);
    const stateColor = pl.state === "active" ? "#5ee6a8" : pl.state === "error" ? "#e67e7e" : "#9aa0a8";
    const rows: string[] = [];
    rows.push(`<div class="sc-row" style="gap:6px;padding-top:6px">
      <div class="sc-dim" style="font-size:12px;flex:1" title="${esc(pl.dir ?? pl.source)}">${esc(pl.name)} <span class="sc-faint" style="font-size:10px">v${esc(pl.version)} · ${esc(pl.source)}</span></div>
      <span style="font-size:10px;color:${stateColor}">${esc(pl.state)}</span>
      <div class="sc-btn" data-action="plugin-toggle" data-id="${esc(pl.id)}" data-on="${enabled}">${enabled ? "On" : "Off"}</div>
    </div>`);
    if (pl.state === "needs-consent") {
      rows.push(`<div class="sc-row" style="gap:6px;padding-top:2px">
        <div class="sc-faint" style="font-size:10.5px;flex:1">Needs consent: ${pl.permissions.map((pp) => esc(PERMISSION_LABELS[pp] ?? pp)).join("; ")}</div>
        <div class="sc-btn" data-action="plugin-consent" data-id="${esc(pl.id)}">Allow</div>
      </div>`);
    }
    if (pl.error) {
      rows.push(`<div class="sc-row" style="gap:6px;padding-top:2px">
        <div class="sc-faint" style="font-size:10.5px;flex:1;color:#e67e7e" title="${esc(pl.error)}">${esc(fitTitle(pl.error, 220))}</div>
        <div class="sc-btn" data-action="plugin-reload" data-id="${esc(pl.id)}">Retry</div>
      </div>`);
    } else if (pl.state === "active" && pl.source !== "builtin") {
      rows.push(`<div class="sc-row" style="gap:6px;padding-top:2px">
        <div class="sc-faint" style="font-size:10.5px;flex:1">${esc(pl.mode)}</div>
        <div class="sc-btn" data-action="plugin-reload" data-id="${esc(pl.id)}">Reload</div>
      </div>`);
    }
    return rows.join("");
  }).join("");
}

function settingsView(s: AppState): string {
  const themeBtn = (name: "dark" | "light", label: string) =>
    `<div class="sc-btn" data-action="set-theme" data-theme="${name}" data-active="${s.theme === name}" style="text-align:center;flex:1">${label}</div>`;
  return `
    <div class="sc-section sc-row">
      <span class="sc-btn" data-action="sidebar-view" data-view="pages" style="padding:1px 4px">${icon("chevron", 12)}</span>
      <span class="sc-grow">SETTINGS</span>
    </div>
    <div style="padding:4px 14px">
      <div class="sc-faint" style="font-size:11px;padding-bottom:6px">Theme</div>
      <div class="sc-row" style="gap:6px">${themeBtn("dark", "Dark")}${themeBtn("light", "Light")}</div>
      <div class="sc-faint" style="font-size:11px;padding:14px 0 6px">Editor</div>
      <div class="sc-row" style="gap:6px">
        <div class="sc-dim" style="font-size:12px;flex:1">Animations</div>
        <div class="sc-btn" data-action="toggle-animations" data-active="${s.editorAnimations}">${s.editorAnimations ? "On" : "Off"}</div>
      </div>
      <div class="sc-row" style="gap:6px;padding-top:6px">
        <div class="sc-dim" style="font-size:12px;flex:1">Open links on Ctrl+click</div>
        <div class="sc-btn" data-action="toggle-link-ctrl" data-active="${s.linkCtrlClick}">${s.linkCtrlClick ? "On" : "Off"}</div>
      </div>
      <div class="sc-faint" style="font-size:11px;padding:14px 0 6px">Topbar</div>
      <div class="sc-row" style="gap:6px">
        <div class="sc-dim" style="font-size:12px;flex:1">Breadcrumb</div>
        <div class="sc-btn" data-action="toggle-breadcrumb" data-active="${s.showBreadcrumb}">${s.showBreadcrumb ? "On" : "Off"}</div>
      </div>
      <div class="sc-faint" style="font-size:11px;padding:14px 0 6px">Plugins</div>
      ${pluginsSettingsRows()}
      <div class="sc-faint" style="font-size:11px;padding:14px 0 6px">Workspace</div>
      <div class="sc-dim" style="font-size:11px">JSON workspace · autosave on</div>
      <div class="sc-faint" style="font-size:11px;padding-top:14px">Salticus — built on the DownDraft WebGPU engine.</div>
    </div>
    <div class="sc-grow"></div>`;
}

export function sidebarMarkup(s: AppState): string {
  const undoHtml = s.reorderUndo
    ? `<div style="padding:0 8px 6px"><div class="sc-undo" data-action="undo-reorder" title="Undo navigation reorder">${icon("undo", 12)}<span>Undo reorder</span></div></div>`
    : "";
  const favs = Object.values(s.pages).filter((p) => p.favorite && !p.deleted);
  const favHtml = favs.length > 0
    ? `<div class="sc-section">FAVORITES</div>` + favs.map((p) => pageItem(s, p, 0)).join("")
    : "";
  const localExpanded = (s.containerExpanded ?? {})[LOCAL_CONTAINER_ID] !== false;
  const tree = localExpanded ? treeItems(s, null, 1) : "";
  const pagesHtml = !localExpanded ? ""
    : tree.length > 0 ? tree
    : `<div class="sc-item" data-action="new-page-menu" style="padding-left:18px"><span class="tw"></span><span class="ic">${icon("plus", 14)}</span><span class="lb sc-faint">New page</span></div>`;
  const body = s.sidebarView === "trash" ? trashView(s)
    : s.sidebarView === "settings" ? settingsView(s)
    : s.sidebarView.startsWith("plugin:") ? pluginView(s)
    : `${favHtml}
      <div class="sc-section sc-row"><span class="sc-grow">PAGES</span></div>
      <div class="sc-item sc-container" data-action="toggle-container" data-container="${LOCAL_CONTAINER_ID}" title="Pages stored on this device" style="margin:0 6px">
        <span class="tw">${icon(localExpanded ? "chevronDown" : "chevron", 11)}</span>
        <span class="ic">${icon("folder", 14)}</span>
        <span class="lb">Local</span>
        <span class="sc-btn sc-container-add" data-action="new-page-menu" title="New page" style="padding:1px 4px">${icon("plus", 11)}</span>
      </div>
      <div class="sc-col" data-nav-scroll="1" style="gap:1px;padding:0 6px;flex:1;min-height:0;overflow-y:auto">
        ${pagesHtml}
      </div>`;
  const insets = systemBarInsets(s.displayDpr);
  const sidebarCssH = Math.max(1, Math.round((s.windowH - insets.top - insets.bottom) / s.dpr));
  return `
    <div class="sc-col" style="height:${sidebarCssH}px;overflow:hidden">
      <div class="sc-row" style="padding:12px 10px 6px;gap:8px">
        <svg width="20" height="20" viewBox="0 0 64 64" style="flex:none"><defs><linearGradient id="slp" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#7DF2C1"/><stop offset="1" stop-color="#3ED598"/></linearGradient></defs><g transform="translate(29.9 28) rotate(45)"><rect x="-4" y="-20" width="8" height="6" rx="2" fill="#2AAE7E"/><rect x="-4" y="-14" width="8" height="22" fill="url(#slp)"/><path d="M-4 8 L0 18 L4 8 Z" fill="url(#slp)"/><path d="M-1.5 13.5 L0 18 L1.5 13.5 Z" fill="#181818"/></g><rect x="14" y="48" width="36" height="5" rx="2.5" fill="#5EE6A8" opacity="0.45"/></svg>
        <div class="sc-grow" style="font-weight:600;font-size:13px">Salticus</div>
        <div class="sc-btn" data-action="toggle-theme" style="padding:3px 5px">${icon(s.theme === "dark" ? "moon" : "sun", 13)}</div>
        <div class="sc-btn" data-action="toggle-sidebar" title="Collapse sidebar" style="padding:3px 5px">${icon("chevronLeft", 13)}</div>
      </div>
      <div style="padding:4px 8px">
        <div class="sc-item" data-action="toggle-palette"><span class="ic">${icon("search", 14)}</span><span class="lb">Search</span></div>
      </div>
      ${pluginNavStrip(s)}
      ${body}
      ${undoHtml}
      <div class="sc-divider"></div>
      <div style="padding:0 8px 10px">
        <div class="sc-item"${s.sidebarView === "trash" ? ' data-active="true"' : ""} data-action="sidebar-view" data-view="trash"><span class="ic">${icon("trash", 14)}</span><span class="lb">Trash</span></div>
        <div class="sc-item"${s.sidebarView === "settings" ? ' data-active="true"' : ""} data-action="sidebar-view" data-view="settings"><span class="ic">${icon("gear", 14)}</span><span class="lb">Settings</span></div>
      </div>
    </div>`;
}

export function breadcrumbText(s: AppState): string {
  const active = s.activePageId ? s.pages[s.activePageId] : null;
  if (!active || !s.showBreadcrumb) return "";
  // Ancestor chain as a breadcrumb — e.g. "Second Note / Sub Note A".
  const chain: string[] = [];
  let cur: PageMeta | undefined = active;
  for (let guard = 0; cur && guard < 16; guard++) {
    chain.unshift(cur.title || "Untitled");
    cur = cur.parentId ? s.pages[cur.parentId] : undefined;
  }
  return chain.join(" / ");
}

export function saveIndicatorText(indicator: AppState["saveIndicator"]): string {
  return indicator === "saving" ? "Saving…" : indicator === "error" ? "Save error" : "Saved";
}

export interface TabStripWindow {
  tabs: PageMeta[];
  start: number;
  maxVisible: number;
  before: number;
  after: number;
  activeIndex: number;
  /** Whether the active tab was already inside the requested window before
   *  the active-centering adjustment. */
  activeInRequested: boolean;
}

/** Bounded, active-centered window into the tab strip. Rendering every pinned
 *  tab makes the strip shrink into unhittable slivers and turns each chrome
 *  refresh into an O(tabs) relayout/raster; a small window keeps touch targets
 *  wide and the topbar cost constant. */
export function tabStripWindow(s: AppState, requestedStart = 0, recenterActive = true): TabStripWindow {
  const tabs = s.openTabs
    .map((id) => s.pages[id])
    .filter((p): p is PageMeta => !!p);
  const dpr = Math.max(1, s.dpr || 1);
  const sidebarCss = s.sidebarCollapsed ? 0 : s.sidebarWidth;
  const topbarCssW = Math.max(320, (s.windowW - sidebarCss * dpr) / dpr);
  const reserved = (s.showBreadcrumb ? 170 : 18) + 92;
  const maxVisible = Math.max(3, Math.min(10, Math.floor((topbarCssW - reserved) / 110)));
  const maxStart = Math.max(0, tabs.length - maxVisible);
  const activeIndex = s.activePageId ? tabs.findIndex((p) => p.id === s.activePageId) : -1;
  let start = Math.max(0, Math.min(maxStart, Math.floor(requestedStart)));
  const activeInRequested = activeIndex >= 0 && activeIndex >= start && activeIndex < start + maxVisible;
  if (recenterActive && activeIndex >= 0 && !activeInRequested) {
    start = Math.max(0, Math.min(maxStart, activeIndex - Math.floor(maxVisible / 2)));
  }
  return {
    tabs,
    start,
    maxVisible,
    before: start,
    after: Math.max(0, tabs.length - start - Math.min(maxVisible, tabs.length)),
    activeIndex,
    activeInRequested,
  };
}

export function topbarMarkup(s: AppState, tabStripStart = 0): string {
  const win = tabStripWindow(s, tabStripStart, false);
  const tabs = win.tabs.slice(win.start, win.start + win.maxVisible)
    .map((p) => {
      const active = s.activePageId === p.id ? ` data-active="true"` : "";
      return `
        <div class="sc-tab"${active} data-tab-id="${esc(p.id)}" data-action="open-page" data-id="${esc(p.id)}" data-menu="tab">
          ${typeIcon(p)}
          <span style="overflow:hidden;white-space:nowrap;flex:0 1 auto">${esc(p.title) || "Untitled"}</span>
          <span class="x" data-action="close-tab" data-id="${esc(p.id)}" style="flex:none">${icon("close", 9)}</span>
        </div>`;
    })
    .join("");
  const overflowButton = (action: string, iconName: "chevronLeft" | "chevron", count: number, title: string) => `
    <div class="sc-btn" data-action="${action}" title="${title}" style="display:flex;align-items:center;gap:1px;padding:4px 4px;flex:none;font-size:10.5px">${icon(iconName, 10)}<span>${count}</span></div>`;
  const left = win.before > 0 ? overflowButton("tab-strip-left", "chevronLeft", win.before, `${win.before} earlier tab${win.before === 1 ? "" : "s"}`) : "";
  const right = win.after > 0 ? overflowButton("tab-strip-right", "chevron", win.after, `${win.after} later tab${win.after === 1 ? "" : "s"}`) : "";
  const crumb = esc(breadcrumbText(s));
  const save = saveIndicatorText(s.saveIndicator);
  const expand = s.sidebarCollapsed
    ? `<div class="sc-btn" data-action="toggle-sidebar" title="Expand sidebar" style="padding:3px 5px;flex:none">${icon("chevron", 13)}</div>`
    : "";
  return `
    <div class="sc-row" style="height:100%;padding:0 8px;gap:4px;border-bottom:1px solid var(--dd-line, #2d2d2d)">
      ${expand}
      <div class="sc-faint" data-breadcrumb="1" style="font-size:12px;padding-right:6px;flex:none;max-width:180px;overflow:hidden;white-space:nowrap">${crumb}</div>
      <div class="sc-row sc-grow" style="gap:2px;overflow:hidden;flex-wrap:nowrap">${left}${tabs}${right}</div>
      <div class="sc-faint" data-save-indicator="1" style="font-size:11px;padding:0 6px;flex:none">${save}</div>
    </div>`;
}

// ── Page/tab context menu ────────────────────────────────────────────────────

export type CtxMenuKind = "page" | "tab" | "trash" | "subpage" | "new-page";

const CTX_W = 218;
const CTX_ROW = 27;
const CTX_SEP = 9;

/** Context/creation menu for sidebar page rows, topbar tabs, trash rows, and
 *  data-container page creation. Rendered inside a full-window backdrop panel —
 *  clicks anywhere off the menu fall through to the backdrop's ctx-dismiss
 *  action. (x, y) are screen-space px. */
export function ctxMenuMarkup(s: AppState, pageId: string | null, kind: CtxMenuKind, x: number, y: number): string {
  const p = pageId ? s.pages[pageId] : null;
  if (kind !== "new-page" && !p) return "";
  const idAttr = pageId ? ` data-id="${esc(pageId)}"` : "";
  const mi = (action: string, label: string, opts: { danger?: boolean; icon?: string; type?: string } = {}) =>
    `<div class="mi"${opts.danger ? ' data-kind="danger"' : ""} data-action="${action}"${idAttr}` +
    `${opts.type ? ` data-type="${esc(opts.type)}"` : ""}>` +
    `${opts.icon ? `<span style="display:flex">${icon(opts.icon, 12)}</span>` : ""}` +
    `<span class="sc-grow">${esc(label)}</span></div>`;
  const sep = `<div class="sc-divider" style="margin:3px 2px"></div>`;
  let items = "";
  let h = 10;
  const add = (html: string, hh: number) => { items += html; h += hh; };
  if (kind === "new-page") {
    creatableDocTypes().forEach((t) => {
      add(mi("ctx-new-page", t.displayName, { icon: t.icon, type: t.type }), CTX_ROW);
    });
  } else if (kind === "subpage") {
    creatableDocTypes().forEach((t) => {
      add(mi("ctx-new-sub", t.displayName, { icon: t.icon, type: t.type }), CTX_ROW);
    });
  } else if (kind === "trash") {
    add(mi("ctx-restore", "Restore", { icon: "undo" }), CTX_ROW);
    add(sep, CTX_SEP);
    add(mi("ctx-destroy", "Delete forever", { icon: "close", danger: true }), CTX_ROW);
  } else {
    const page = p!;
    add(mi("ctx-open", "Open", { icon: typeIconName(page) }), CTX_ROW);
    if (kind === "tab") {
      add(mi("ctx-close", "Close tab"), CTX_ROW);
      add(mi("ctx-close-others", "Close other tabs"), CTX_ROW);
      add(mi("ctx-close-all", "Close all tabs"), CTX_ROW);
    }
    add(sep, CTX_SEP);
    add(mi("ctx-rename", "Rename", { icon: "edit" }), CTX_ROW);
    add(mi("ctx-fav", page.favorite ? "Remove from favorites" : "Add to favorites", { icon: "star" }), CTX_ROW);
    add(mi("ctx-copy-link", "Copy link", { icon: "link" }), CTX_ROW);
    creatableDocTypes().forEach((t) => {
      add(mi("ctx-new-sub", `New ${t.displayName} sub-page`, { icon: t.icon, type: t.type }), CTX_ROW);
    });
    add(mi("ctx-dup", "Duplicate", { icon: "doc" }), CTX_ROW);
    add(sep, CTX_SEP);
    add(mi("ctx-trash", "Move to trash", { icon: "trash", danger: true }), CTX_ROW);
  }
  const mx = Math.min(Math.max(4, x), Math.max(4, s.windowW / s.dpr - CTX_W - 4));
  const my = Math.min(Math.max(4, y), Math.max(4, s.windowH / s.dpr - h - 4));
  return `
    <div style="position:relative;width:100%;height:100%" data-action="ctx-dismiss">
      <div class="sc-menu" style="position:absolute;left:${mx}px;top:${my}px;width:${CTX_W}px">${items}</div>
    </div>`;
}

function typeIconName(p: PageMeta): string {
  return getDocType(p.type)?.icon
    ?? (p.type === "doc" ? "doc" : p.type === "board" ? "board" : p.type === "whiteboard" ? "canvas" : "puzzle");
}
