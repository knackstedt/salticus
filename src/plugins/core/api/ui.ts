// ============================================================================
// api/ui.ts — ui namespace: nav sections, commands, menus, panels, modals.
//
// Visual integration (sidebar strip, palette, panel host) is wired by the
// shell through the UiHostBridge — the registry holds the contribution data
// either way, so plugins can register before the shell is ready.
// ============================================================================

import { registry, type NavNode } from "../registry";
import { need, track, type ApiBuildContext } from "./context";
import type { UiApi, PanelDef, PanelHandle, ModalField } from "./types";

/** Implemented by the shell/panel host (Phase 2) — the api layer calls
 *  into it for anything that needs real pixels. */
export interface UiHostBridge {
  openPanel(pluginId: string, def: PanelDef): Promise<PanelHandle>;
  modal(pluginId: string, opts: { title: string; fields: ModalField[]; okLabel?: string }): Promise<Record<string, string | boolean> | null>;
  toast(message: string, kind?: "info" | "error"): void;
  pickFolder(title?: string): Promise<string | null>;
}

let bridge: UiHostBridge | null = null;

export function setUiHostBridge(b: UiHostBridge | null): void {
  bridge = b;
}

// ── nav action dispatch ─────────────────────────────────────────────────────

const navListeners = new Set<(pluginId: string, sectionId: string, nodeId: string, action: string | null, data: unknown) => void>();

/** Called by the shell when a nav node is activated. */
export function dispatchNavAction(pluginId: string, sectionId: string, nodeId: string, action: string | null, data: unknown): void {
  navListeners.forEach((cb) => {
    try { cb(pluginId, sectionId, nodeId, action, data); } catch { /* isolate */ }
  });
}

export function buildUiApi(ctx: ApiBuildContext): UiApi {
  return {
    registerNavSection(def) {
      need(ctx, "ui.nav");
      return track(ctx, registry.addNavSection({
        pluginId: ctx.pluginId,
        id: def.id,
        label: def.label,
        icon: def.icon,
        order: def.order,
      }));
    },

    setNavTree(sectionId, nodes: NavNode[]) {
      need(ctx, "ui.nav");
      registry.setNavTree(ctx.pluginId, sectionId, nodes);
    },

    setNavStatus(sectionId, status) {
      need(ctx, "ui.nav");
      registry.setNavStatus(ctx.pluginId, sectionId, status);
    },

    onNavAction(cb) {
      need(ctx, "ui.nav");
      const wrapped = (pluginId: string, sectionId: string, nodeId: string, action: string | null, data: unknown) => {
        if (pluginId !== ctx.pluginId) return;
        try { cb(sectionId, nodeId, action, data); } catch { /* isolate */ }
      };
      navListeners.add(wrapped);
      return track(ctx, () => navListeners.delete(wrapped));
    },

    registerCommand(def) {
      need(ctx, "ui.commands");
      return track(ctx, registry.addCommand({
        pluginId: ctx.pluginId,
        id: `${ctx.pluginId}:${def.id}`,
        title: def.title,
        keywords: def.keywords,
        icon: def.icon,
        run: () => { try { def.run(); } catch { /* isolate */ } },
      }));
    },

    registerMenuItem(target, def) {
      need(ctx, "ui.menus");
      return track(ctx, registry.addMenuItem({
        pluginId: ctx.pluginId,
        target,
        id: def.id,
        label: def.label,
        icon: def.icon,
        danger: def.danger,
        run: (pageId) => { try { def.run(pageId); } catch { /* isolate */ } },
      }));
    },

    async openPanel(def) {
      need(ctx, "ui.panels");
      if (!bridge) throw new Error("ui host not ready — panels unavailable");
      return bridge.openPanel(ctx.pluginId, def);
    },

    closePanels() {
      // Panels close themselves on plugin unload via the host bridge; this
      // is the explicit-close escape hatch, wired in Phase 2.
    },

    async modal(opts) {
      if (!bridge) return null;
      return bridge.modal(ctx.pluginId, opts);
    },

    toast(message, kind) {
      bridge?.toast(message, kind);
    },

    async pickFolder(title) {
      const d = (globalThis as Record<string, unknown>).downdraft as {
        pickFolder?: (opts?: { title?: string }) => Promise<string[] | null>;
      } | undefined;
      if (!d?.pickFolder) return null;
      const out = await d.pickFolder({ title });
      return out?.[0] ?? null;
    },
  };
}
