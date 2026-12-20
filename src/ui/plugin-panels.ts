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

const log = createLogger();

type ActionHandler = (action: string, data: Record<string, string>, ev: unknown) => void;

interface LivePanel {
  id: string;
  pluginId: string;
  kind: string;
  ui?: UiPanelHandle;
  web?: { destroy(): void; setRect(r: { x: number; y: number; w: number; h: number }): void };
  onAction?: ActionHandler;
  closed: boolean;
}

const panels = new Map<string, LivePanel>();
let seq = 0;
let uiCtx: HtmlUiContext | null = null;
let zBase = 30;

function contentRectLogical() {
  const s = store.getState();
  return { x: s.contentRect.x / s.dpr, y: s.contentRect.y / s.dpr, w: s.contentRect.w / s.dpr, h: s.contentRect.h / s.dpr, dpr: s.dpr };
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
.pp-body input[type=text], .pp-body input[type=password] { background:rgba(255,255,255,0.06); border:1px solid rgba(255,255,255,0.12); color:#d7dade; border-radius:4px; padding:4px 8px; font-size:12px; width:100%; box-sizing:border-box; }
.pp-row { display:flex; align-items:center; gap:8px; padding:4px 0; }
.pp-btn { cursor:pointer; padding:4px 12px; border-radius:4px; background:rgba(94,230,168,0.15); display:inline-block; }
.pp-btn:hover { background:rgba(94,230,168,0.3); }
`;

function mountMarkupPanel(id: string, pluginId: string, def: PanelDef): LivePanel | null {
  if (!uiCtx) return null;
  const r = contentRectLogical();
  const s = store.getState();
  const html = `<style>${chromeCss(tokens(s.theme))}${panelCss}</style>
    <div class="pp-wrap">
      <div class="pp-title">${esc(def.title)}<span class="pp-close" data-action="ppclose" data-ppanel="${id}">✕</span></div>
      <div class="pp-body">${namespaceMarkup(def.markup ?? "", id)}</div>
    </div>`;
  const handle = uiCtx.mount(html, {
    id: `ppanel-${id}`,
    rect: { x: r.x * r.dpr + 24, y: r.y * r.dpr + 16, w: r.w * r.dpr - 48, h: r.h * r.dpr - 32 },
    z: zBase++, scale: 2, zoom: r.dpr, smoothWheel: true,
  });
  return { id, pluginId, kind: def.kind, ui: handle, closed: false };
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

export function installPluginPanelHost(ui: HtmlUiContext): void {
  uiCtx = ui;

  // Global action wiring for panel chrome + namespaced plugin actions.
  ui.onAction("ppclose", (d) => {
    if (d.ppanel) closePanel(d.ppanel);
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
        const r = contentRectLogical();
        const mod = await import("../game-module");
        const ctx = mod.webUiCtx;
        if (!ctx) throw new Error("webui unavailable");
        const view = await ctx.mount({
          rect: { x: r.x + 24, y: r.y + 16, w: r.w - 48, h: r.h - 32 },
          url: def.url ?? "about:blank",
          interactive: true,
        });
        if (!view) throw new Error("webui mount failed");
        const lp: LivePanel = { id, pluginId, kind: "web", web: view, closed: false };
        panels.set(id, lp);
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
      const d = (globalThis as Record<string, unknown>).downdraft as {
        pickFolder?: (opts?: { title?: string }) => Promise<string[] | null>;
      } | undefined;
      const out = await d?.pickFolder?.({ title });
      return out?.[0] ?? null;
    },
  };
  setUiHostBridge(bridge);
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
  try { p.web?.destroy(); } catch { /* ignore */ }
  panels.delete(id);
}

/** Unload cascade — close every panel a plugin owns. */
export function closePluginPanels(pluginId: string): void {
  for (const [id, p] of [...panels]) {
    if (p.pluginId === pluginId) closePanel(id);
  }
}

// ── modal ──────────────────────────────────────────────────────────────────

async function modalImpl(pluginId: string, opts: { title: string; fields: ModalField[]; okLabel?: string }): Promise<Record<string, string | boolean> | null> {
  if (!uiCtx) return null;
  const id = `modal-${++seq}`;
  const values: Record<string, string | boolean> = {};
  opts.fields.forEach((f) => { values[f.key] = f.value ?? (f.kind === "checkbox" ? false : ""); });

  const fieldHtml = opts.fields.map((f) => {
    if (f.kind === "info") return `<div class="pp-row" style="font-size:11.5px;opacity:0.8">${esc(f.label)}</div>`;
    if (f.kind === "checkbox") {
      return `<div class="pp-row"><input type="checkbox" data-mfield="${esc(f.key)}"${f.value ? " checked" : ""}/><span style="font-size:12px">${esc(f.label)}</span></div>`;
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
      <div class="pp-body">${fieldHtml}
        <div class="pp-row" style="padding-top:10px;justify-content:flex-end">
          <span class="pp-btn" data-action="ppmodal-cancel" data-ppanel="${id}">Cancel</span>
          <span class="pp-btn" data-action="ppmodal-ok" data-ppanel="${id}">${esc(opts.okLabel ?? "OK")}</span>
        </div>
      </div>
    </div>`;
  const x = r.x * r.dpr + (r.w * r.dpr - w * r.dpr) / 2;
  const y = r.y * r.dpr + 40;
  const handle = uiCtx.mount(html, {
    id, rect: { x, y, w: w * r.dpr, h: h * r.dpr }, z: 90, scale: 2, zoom: r.dpr,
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
    const offEvents = handle.onEvent((ev) => {
      const mf = ev.d?.["mfield"];
      if (mf && ev.t === "input") values[mf] = ev.v ?? "";
      if (mf && ev.t === "change") values[mf] = ev.v === "true" || ev.v === "on";
    });
    const cleanup = () => { offOk(); offCancel(); };
    void offEvents;
  });
}

// ── toasts ─────────────────────────────────────────────────────────────────

let toastSeq = 0;
function showToast(message: string, kind: "info" | "error" = "info"): void {
  if (!uiCtx) return;
  const s = store.getState();
  const id = `toast-${++toastSeq}`;
  const r = contentRectLogical();
  const color = kind === "error" ? "rgba(230,126,126,0.95)" : "rgba(94,230,168,0.95)";
  const html = `<style>${panelCss}</style>
    <div style="background:rgba(30,30,34,0.97);border-left:3px solid ${color};color:#d7dade;font-family:Inter,sans-serif;font-size:12px;padding:10px 14px;border-radius:6px;width:100%;height:100%;box-sizing:border-box">${esc(message)}</div>`;
  const w = 300, h = 42;
  const handle = uiCtx.mount(html, {
    id,
    rect: { x: (r.x + r.w - w - 16) * r.dpr, y: (r.y + r.h - h - 16) * r.dpr, w: w * r.dpr, h: h * r.dpr },
    z: 95, scale: 2, zoom: r.dpr,
  });
  const t = setTimeout(() => { try { (handle as unknown as { dispose?: () => void }).dispose?.(); } catch { /* ignore */ } }, 4200);
  (t as unknown as { unref?: () => void }).unref?.();
}
