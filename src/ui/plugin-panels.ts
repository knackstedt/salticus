// ============================================================================
// plugin-panels.ts — plugin panel host + UiHostBridge implementation.
//
// Panels are html-ui overlay docs inside the content region (markup kind)
// or webui browser views (web kind). Plugin markup actions are namespaced:
// data-action="x" in plugin markup is rewritten to the shared "ppanel" verb
// carrying the panel id + original action, dispatched back to the owning
// plugin through the registry's panel handlers.
// ============================================================================

import type { HtmlUiContext, UiPanelHandle } from "@downdraft/engine/modules/html-ui";
import { createLogger } from "@downdraft/engine/util/logger";
import { store } from "../app/store";
import { tokens, chromeCss } from "../app/theme";
import { setUiHostBridge, type UiHostBridge } from "../plugins/core/api/ui";
import type { PanelDef, PanelHandle, ModalField } from "../plugins/core/api/types";
import { panelRasterScale } from "./panel-scale";

const log = createLogger();

type ActionHandler = (action: string, data: Record<string, string>, ev: unknown) => void;

interface WebViewLike {
  destroy(): void;
  setRect(r: { x: number; y: number; w: number; h: number }): void;
  loadURL(url: string): Promise<void>;
  navigate?(op: "back" | "forward" | "reload" | "stop"): void;
  onNav?(cb: (nav: { url: string; canBack: boolean; canFwd: boolean; loading?: boolean }) => void): () => void;
}

interface LivePanel {
  id: string;
  pluginId: string;
  kind: string;
  ui?: UiPanelHandle;
  /** Companion markup titlebar for web panels. */
  bar?: UiPanelHandle;
  web?: WebViewLike;
  title?: string;
  url?: string;
  onAction?: ActionHandler;
  closed: boolean;
}

/** Titlebar height in logical px for web panels. */
const WEB_BAR_H = 34;

const panels = new Map<string, LivePanel>();
let seq = 0;
let uiCtx: HtmlUiContext | null = null;
let zBase = 30;

function contentRectLogical() {
  const s = store.getState();
  return { x: s.contentRect.x / s.dpr, y: s.contentRect.y / s.dpr, w: s.contentRect.w / s.dpr, h: s.contentRect.h / s.dpr, dpr: s.dpr };
}

/** Panel rects are in buffer px — the same space contentRect lives in. */
function contentRectBuffer() {
  const s = store.getState();
  return { x: s.contentRect.x, y: s.contentRect.y, w: s.contentRect.w, h: s.contentRect.h, dpr: s.dpr };
}

function chromeRasterScale(): number {
  return panelRasterScale(store.getState().displayDpr);
}

/** Web panels fill the content area: titlebar strip + browser below. */
function webPanelRects() {
  const b = contentRectBuffer();
  const barH = WEB_BAR_H * b.dpr;
  return {
    bar: { x: b.x, y: b.y, w: b.w, h: barH },
    web: { x: b.x, y: b.y + barH, w: b.w, h: Math.max(40, b.h - barH) },
  };
}

function markupPanelRect() {
  const b = contentRectBuffer();
  const mx = 24 * b.dpr, my = 16 * b.dpr;
  return { x: b.x + mx, y: b.y + my, w: b.w - mx * 2, h: b.h - my * 2, dpr: b.dpr };
}

/** Rewrite plugin markup actions into the namespaced ppanel verb. */
function namespaceMarkup(markup: string, panelId: string): string {
  return markup.replace(/data-action="([^"]+)"/g, (_m, act) =>
    `data-action="ppanel" data-ppanel="${panelId}" data-act="${act}"`);
}

const panelCss = `
.pp-wrap { display:flex; flex-direction:column; width:100%; height:100%; background:rgba(24,24,27,0.98); color:#d7dade; font-family:Inter,sans-serif; }
.pp-title { display:flex; align-items:center; gap:8px; padding:8px 12px; font-size:12.5px; font-weight:600; border-bottom:1px solid rgba(255,255,255,0.08); }
.pp-close { margin-left:auto; cursor:pointer; padding:2px 8px; border-radius:4px; font-size:12px; }
.pp-close:hover { background:rgba(255,255,255,0.1); }
.pp-body { flex:1; min-height:0; overflow-y:auto; padding:10px 12px; font-size:12.5px; }
.pp-body input[type=text], .pp-body input[type=password], .pp-body select { background:rgba(255,255,255,0.06); border:1px solid rgba(255,255,255,0.12); color:#d7dade; border-radius:4px; padding:4px 8px; font-size:12px; width:100%; box-sizing:border-box; }
.pp-row { display:flex; align-items:center; gap:8px; padding:4px 0; }
.pp-select, .pp-check { cursor:pointer; user-select:none; background:rgba(255,255,255,0.06); border:1px solid rgba(255,255,255,0.12); color:#d7dade; border-radius:4px; padding:4px 8px; font-size:12px; box-sizing:border-box; }
.pp-select { display:flex; justify-content:space-between; width:100%; }
.pp-options { display:flex; flex-wrap:wrap; gap:4px; width:100%; }
.pp-opt { cursor:pointer; user-select:none; background:rgba(255,255,255,0.05); border:1px solid rgba(255,255,255,0.1); color:#aab0b8; border-radius:4px; padding:4px 8px; font-size:11.5px; }
.pp-opt[data-active="true"] { background:rgba(94,230,168,0.16); border-color:rgba(94,230,168,0.45); color:#e5fff2; }
.pp-check { display:inline-flex; width:20px; height:20px; align-items:center; justify-content:center; padding:0; }
.pp-btn { cursor:pointer; padding:4px 12px; border-radius:4px; background:rgba(94,230,168,0.15); display:inline-block; }
.pp-btn:hover { background:rgba(94,230,168,0.3); }
`;

function mountMarkupPanel(id: string, pluginId: string, def: PanelDef): LivePanel | null {
  if (!uiCtx) return null;
  const s = store.getState();
  const html = `<style>${chromeCss(tokens(s.theme))}${panelCss}</style>
    <div class="pp-wrap">
      <div class="pp-title">${esc(def.title)}<span class="pp-close" data-action="ppclose" data-ppanel="${id}">✕</span></div>
      <div class="pp-body">${namespaceMarkup(def.markup ?? "", id)}</div>
    </div>`;
  const mr = markupPanelRect();
  const handle = uiCtx.mount(html, {
    id: `ppanel-${id}`,
    rect: { x: mr.x, y: mr.y, w: mr.w, h: mr.h },
    z: zBase++, scale: chromeRasterScale(), zoom: mr.dpr, smoothWheel: true,
  });
  return { id, pluginId, kind: def.kind, ui: handle, title: def.title, closed: false };
}

function esc(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/** Per-plugin panel action handlers — plugins register through openPanel's
 *  markup def (data-act dispatch) — stored per panel. */
export function setPanelActionHandler(panelId: string, fn: ActionHandler): void {
  const p = panels.get(panelId);
  if (p) p.onAction = fn;
}

const barCss = `
html,body { margin:0; width:100%; height:100%; background:#1c1c20; }
.wb-wrap { display:flex; align-items:center; gap:4px; width:100%; height:100%; background:#1c1c20; color:#d7dade; font-family:Inter,sans-serif; border-bottom:1px solid rgba(255,255,255,0.09); box-sizing:border-box; padding:0 8px; }
.wb-btn { cursor:pointer; padding:3px 7px; border-radius:4px; font-size:12px; color:#b9bec5; user-select:none; }
.wb-btn:hover { background:rgba(255,255,255,0.1); color:#fff; }
.wb-title { font-size:12px; font-weight:600; margin:0 8px; white-space:nowrap; overflow:hidden; }
.wb-spacer { flex:1; }
.wb-addr { flex:1; max-width:560px; background:rgba(255,255,255,0.07); border:1px solid rgba(255,255,255,0.12); color:#d7dade; border-radius:5px; padding:3px 9px; font-size:11.5px; outline:none; }
.wb-addr:focus { border-color:rgba(94,230,168,0.5); }
`;

function mountWebBar(lp: LivePanel): UiPanelHandle | undefined {
  if (!uiCtx) return undefined;
  const rects = webPanelRects();
  const s = store.getState();
  const html = `<style>${barCss}</style>
    <div class="wb-wrap">
      <span class="wb-btn" data-action="ppweb-nav" data-ppanel="${lp.id}" data-op="back" title="Back">&#x2190;</span>
      <span class="wb-btn" data-action="ppweb-nav" data-ppanel="${lp.id}" data-op="forward" title="Forward">&#x2192;</span>
      <span class="wb-btn" data-action="ppweb-nav" data-ppanel="${lp.id}" data-op="reload" title="Reload">&#x21bb;</span>
      <span class="wb-title">${esc(lp.title ?? "")}</span>
      <input class="wb-addr" data-action="ppweb-addr" data-ppanel="${lp.id}" value="${esc(lp.url ?? "")}" placeholder="Enter URL…"/>
      <span class="wb-spacer"></span>
      <span class="wb-btn" data-action="ppclose" data-ppanel="${lp.id}" title="Close">&#x2715;</span>
    </div>`;
  const bar = uiCtx.mount(html, {
    id: `ppbar-${lp.id}`,
    rect: rects.bar,
    z: zBase++, scale: chromeRasterScale(), zoom: s.dpr,
  });
  // Address bar: track keystrokes, navigate on Enter, and follow browser-
  // initiated navigations (links, redirects, history buttons). While the
  // field is focused the user's in-progress draft wins; blur resynchronizes
  // it to the committed page URL.
  let draft = lp.url ?? "";
  let editing = false;
  const syncAddress = (url: string) => {
    lp.url = url;
    draft = url;
    if (!editing) bar.setAttr(".wb-addr", "value", url);
  };
  lp.web?.onNav?.((nav) => {
    if (nav.url) syncAddress(nav.url);
  });
  bar.onEvent((ev) => {
    if (ev.t === "focus" && ev.g === "input") editing = true;
    if (ev.t === "blur" && ev.g === "input") {
      editing = false;
      if (lp.url) bar.setAttr(".wb-addr", "value", lp.url);
    }
    if (ev.t === "input" && ev.g === "input") draft = ev.v ?? "";
    if (ev.t === "keydown" && (ev.k === "Enter" || ev.k === "Return")) {
      let url = draft.trim();
      if (!url) return;
      if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(url)) url = `https://${url}`;
      lp.url = url;
      void lp.web?.loadURL(url);
    }
  });
  return bar;
}

export function installPluginPanelHost(ui: HtmlUiContext): void {
  uiCtx = ui;

  // Global action wiring for panel chrome + namespaced plugin actions.
  ui.onAction("ppclose", (d) => {
    if (d.ppanel) closePanel(d.ppanel);
  });
  ui.onAction("ppweb-nav", (d) => {
    const p = d.ppanel ? panels.get(d.ppanel) : null;
    const op = d.op as "back" | "forward" | "reload" | undefined;
    if (p?.web && op) p.web.navigate?.(op);
  });
  ui.onAction("ppanel", (d, ev) => {
    const p = d.ppanel ? panels.get(d.ppanel) : null;
    if (p?.onAction) {
      try { p.onAction(d.act ?? "", d as Record<string, string>, ev); } catch (e) { log.warn("ppanel", `action failed: ${e}`); }
    }
  });

  const bridge: UiHostBridge = {
    async openPanel(pluginId, def) {
      const id = `p${++seq}`;
      if (def.kind === "markup") {
        const lp = mountMarkupPanel(id, pluginId, def);
        if (!lp) throw new Error("panel host not ready");
        panels.set(id, lp);
        return handleFor(lp);
      }
      if (def.kind === "web") {
        const mod = await import("../game-module");
        const ctx = mod.webUiCtx;
        if (!ctx) throw new Error("webui unavailable");
        const rects = webPanelRects();
        const view = await ctx.mount({
          rect: rects.web,
          url: def.url ?? "about:blank",
          interactive: true,
        });
        if (!view) throw new Error("webui mount failed");
        const lp: LivePanel = { id, pluginId, kind: "web", web: view as unknown as WebViewLike, title: def.title, url: def.url, closed: false };
        lp.bar = mountWebBar(lp);
        panels.set(id, lp);
        // The browser backend initializes asynchronously — the mount-time
        // rect can land before the raster pipeline is ready, leaving the
        // viewport short. Re-apply over the first seconds; cheap no-ops
        // once converged.
        [350, 1200, 3000].forEach((ms) => {
          const t = setTimeout(() => {
            if (!lp.closed) {
              try { lp.web?.setRect(webPanelRects().web); } catch { /* ignore */ }
            }
          }, ms);
          (t as unknown as { unref?: () => void }).unref?.();
        });
        const h = handleFor(lp);
        (h as unknown as { webView: typeof view }).webView = view;
        return h;
      }
      throw new Error(`panel kind "${def.kind}" unsupported in v1`);
    },

    async modal(pluginId, opts) {
      return modalImpl(pluginId, opts);
    },

    toast(message, kind) {
      showToast(message, kind);
    },

    async pickFolder(title) {
      const { downdraft } = await import("@downdraft/engine/app/main");
      const out = await downdraft?.pickFolder?.({ title } as { title?: string });
      return out?.[0] ?? null;
    },
  };
  setUiHostBridge(bridge);

  // Keep panels stretched over the content area across window/sidebar
  // resizes — contentRect is immutable-updated, so a reference compare is
  // enough.
  let lastRect = store.getState().contentRect;
  let lastDpr = store.getState().dpr;
  store.subscribe((st) => {
    if (st.contentRect === lastRect && st.dpr === lastDpr) return;
    lastRect = st.contentRect;
    lastDpr = st.dpr;
    repositionPanels();
  });
}

/** Re-lay every live panel over the current content rect. */
function repositionPanels(): void {
  const rects = webPanelRects();
  const mr = markupPanelRect();
  const dpr = mr.dpr;
  for (const [, p] of panels) {
    if (p.closed) continue;
    try {
      if (p.kind === "web") {
        p.web?.setRect(rects.web);
        (p.bar as unknown as { setRect?: (r: { x: number; y: number; w: number; h: number }, zoom?: number) => void })?.setRect?.(rects.bar, dpr);
      } else if (p.kind === "markup") {
        (p.ui as unknown as { setRect?: (r: { x: number; y: number; w: number; h: number }, zoom?: number) => void })?.setRect?.({ x: mr.x, y: mr.y, w: mr.w, h: mr.h }, dpr);
      }
    } catch { /* ignore */ }
  }
}

function handleFor(lp: LivePanel): PanelHandle {
  return {
    close() { closePanel(lp.id); },
    update(patch) {
      if (lp.closed) return;
      if (lp.kind === "markup" && lp.ui && (patch.markup !== undefined || patch.title !== undefined)) {
        const s = store.getState();
        lp.ui.setHtml(`<style>${chromeCss(tokens(s.theme))}${panelCss}</style>
          <div class="pp-wrap">
            <div class="pp-title">${esc(patch.title ?? "")}<span class="pp-close" data-action="ppclose" data-ppanel="${lp.id}">✕</span></div>
            <div class="pp-body">${namespaceMarkup(patch.markup ?? "", lp.id)}</div>
          </div>`);
      }
    },
  };
}

export function closePanel(id: string): void {
  const p = panels.get(id);
  if (!p || p.closed) return;
  p.closed = true;
  try { (p.ui as unknown as { dispose?: () => void })?.dispose?.(); } catch { /* ignore */ }
  try { (p.bar as unknown as { dispose?: () => void })?.dispose?.(); } catch { /* ignore */ }
  try { p.web?.destroy(); } catch { /* ignore */ }
  panels.delete(id);
}

/** Unload cascade — close every panel a plugin owns. */
export function closePluginPanels(pluginId: string): void {
  for (const [id, p] of [...panels]) {
    if (p.pluginId === pluginId) closePanel(id);
  }
}

function cssString(s: string): string {
  return s.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

function boolish(v: unknown): boolean {
  return v === true || v === "true" || v === "on" || v === "1";
}

// ── modal ──────────────────────────────────────────────────────────────────

async function modalImpl(pluginId: string, opts: { title: string; fields: ModalField[]; okLabel?: string }): Promise<Record<string, string | boolean> | null> {
  if (!uiCtx) return null;
  const id = `modal-${++seq}`;
  const values: Record<string, string | boolean> = {};
  const kindByKey = new Map<string, ModalField["kind"]>();
  opts.fields.forEach((f) => {
    kindByKey.set(f.key, f.kind);
    values[f.key] = f.value ?? (f.kind === "checkbox" ? false : "");
  });

  const fieldHtml = opts.fields.map((f) => {
    if (f.kind === "info") return `<div class="pp-row" style="font-size:11.5px;opacity:0.8">${esc(f.label)}</div>`;
    if (f.kind === "checkbox") {
      // Blitz form controls do not have reliable native checkbox/select
      // chrome. These small markup controls are real html-ui actions and
      // mutate the modal value model explicitly instead.
      return `<div class="pp-row"><span class="pp-check" data-action="ppmodal-check" data-ppanel="${id}" data-mfield="${esc(f.key)}" data-mcheck-display="${esc(f.key)}">${f.value ? "☑" : "☐"}</span><span style="font-size:12px">${esc(f.label)}</span></div>`;
    }
    if (f.kind === "select") {
      const cur = String(f.value ?? f.options?.[0] ?? "");
      const options = (f.options ?? []).map(o => `<span class="pp-opt" data-action="ppmodal-select" data-ppanel="${id}" data-mfield="${esc(f.key)}" data-mvalue="${esc(o)}" data-moptsel="${esc(f.key)}"${o === cur ? ' data-active="true"' : ""}>${esc(o)}</span>`).join("");
      return `<div style="padding:3px 0"><div style="font-size:11px;opacity:0.7;padding-bottom:2px">${esc(f.label)}</div><div class="pp-options">${options}</div></div>`;
    }
    const type = f.kind === "password" ? "password" : "text";
    return `<div style="padding:3px 0"><div style="font-size:11px;opacity:0.7;padding-bottom:2px">${esc(f.label)}</div><input type="${type}" data-mfield="${esc(f.key)}" value="${esc(String(f.value ?? ""))}"/></div>`;
  }).join("");

  const s = store.getState();
  const r = contentRectLogical();
  const w = 380, h = Math.min(r.h - 40, 120 + opts.fields.length * 46);
  const html = `<style>${chromeCss(tokens(s.theme))}${panelCss}</style>
    <div class="pp-wrap" style="border:1px solid rgba(255,255,255,0.14);border-radius:8px">
      <div class="pp-title">${esc(opts.title)}</div>
      <div class="pp-body">${fieldHtml}</div>
      <div class="pp-row" style="padding:9px 12px;border-top:1px solid rgba(255,255,255,0.08);justify-content:flex-end">
        <span class="pp-btn" data-action="ppmodal-cancel" data-ppanel="${id}">Cancel</span>
        <span class="pp-btn" data-action="ppmodal-ok" data-ppanel="${id}">${esc(opts.okLabel ?? "OK")}</span>
      </div>
    </div>`;
  const x = r.x * r.dpr + (r.w * r.dpr - w * r.dpr) / 2;
  const y = r.y * r.dpr + 40;
  const handle = uiCtx.mount(html, {
    id, rect: { x, y, w: w * r.dpr, h: h * r.dpr }, z: 90, scale: chromeRasterScale(), zoom: r.dpr,
  });

  return new Promise((resolve) => {
    const done = (out: Record<string, string | boolean> | null) => {
      try { (handle as unknown as { dispose?: () => void }).dispose?.(); } catch { /* ignore */ }
      resolve(out);
    };
    const offOk = uiCtx!.onAction("ppmodal-ok", (d) => {
      if (d.ppanel !== id) return;
      // Pull current input values — html-ui input events update values live.
      cleanup(); done({ ...values });
    });
    const offCancel = uiCtx!.onAction("ppmodal-cancel", (d) => {
      if (d.ppanel !== id) return;
      cleanup(); done(null);
    });
    const checkText = (key: string) => `[data-mcheck-display="${cssString(key)}"]`;
    const offSelect = uiCtx!.onAction("ppmodal-select", (d) => {
      if (d.ppanel !== id || !d.mfield) return;
      const field = opts.fields.find(f => f.key === d.mfield && f.kind === "select");
      const options = field?.options ?? [];
      if (!field || !options.length) return;
      const next = d.mvalue ?? options[0]!;
      values[field.key] = next;
      handle.removeAttr(`[data-moptsel="${cssString(field.key)}"]`, "data-active");
      handle.setAttr(`[data-moptsel="${cssString(field.key)}"][data-mvalue="${cssString(next)}"]`, "data-active", "true");
    });
    const offCheck = uiCtx!.onAction("ppmodal-check", (d) => {
      if (d.ppanel !== id || !d.mfield) return;
      const field = opts.fields.find(f => f.key === d.mfield && f.kind === "checkbox");
      if (!field) return;
      const next = !boolish(values[field.key]);
      values[field.key] = next;
      handle.setText(checkText(field.key), next ? "☑" : "☐");
    });
    const offEvents = handle.onEvent((ev) => {
      const mf = ev.d?.["mfield"];
      if (mf && ev.t === "input") values[mf] = ev.v ?? "";
      if (mf && ev.t === "change") {
        values[mf] = kindByKey.get(mf) === "checkbox" ? (ev.v === "true" || ev.v === "on") : (ev.v ?? values[mf] ?? "");
      }
    });
    const cleanup = () => { offOk(); offCancel(); offSelect(); offCheck(); offEvents?.(); };
  });
}

// ── toasts ─────────────────────────────────────────────────────────────────

let toastSeq = 0;
function showToast(message: string, kind: "info" | "error" = "info"): void {
  if (!uiCtx) return;
  const id = `toast-${++toastSeq}`;
  const r = contentRectLogical();
  const color = kind === "error" ? "rgba(230,126,126,0.95)" : "rgba(94,230,168,0.95)";
  const html = `<style>${panelCss}</style>
    <div style="background:rgba(30,30,34,0.97);border-left:3px solid ${color};color:#d7dade;font-family:Inter,sans-serif;font-size:12px;padding:10px 14px;border-radius:6px;width:100%;height:100%;box-sizing:border-box">${esc(message)}</div>`;
  const w = 300, h = 42;
  const handle = uiCtx.mount(html, {
    id,
    rect: { x: (r.x + r.w - w - 16) * r.dpr, y: (r.y + r.h - h - 16) * r.dpr, w: w * r.dpr, h: h * r.dpr },
    z: 95, scale: chromeRasterScale(), zoom: r.dpr,
  });
  const t = setTimeout(() => { try { (handle as unknown as { dispose?: () => void }).dispose?.(); } catch { /* ignore */ } }, 4200);
  (t as unknown as { unref?: () => void }).unref?.();
}
