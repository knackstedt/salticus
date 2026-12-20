// ============================================================================
// api/browser.ts — embedded browser (webui) namespace.
//
// Mounts are plugin-scoped: every view a plugin opens is tracked and
// destroyed when it unloads. Rects are logical px in the content area —
// the webui module's screen-space compositor handles dpr/positioning.
// ============================================================================

import { need, type ApiBuildContext } from "./context";
import type { BrowserApi, WebViewHandle } from "./types";

interface WebUiMountHandle {
  eval(js: string): Promise<unknown>;
  loadURL(url: string): void;
  postMessage(msg: unknown): void;
  setRect(rect: { x: number; y: number; w: number; h: number }): void;
  destroy(): void;
}

interface WebUiLike {
  mount(opts: { rect: { x: number; y: number; w: number; h: number }; url: string; interactive?: boolean }): Promise<WebUiMountHandle | null> | WebUiMountHandle | null;
}

/** Lazy access to the live webui context exported by game-module — avoids
 *  a load-time cycle (game-module imports the plugin host). */
async function webui(): Promise<WebUiLike | null> {
  try {
    const mod = await import("../../../game-module");
    return (mod.webUiCtx as unknown as WebUiLike | null) ?? null;
  } catch {
    return null;
  }
}

export function buildBrowserApi(ctx: ApiBuildContext): BrowserApi {
  const handles = new Set<WebViewHandle>();
  ctx.disposers.push(() => {
    handles.forEach((h) => { try { h.destroy(); } catch { /* ignore */ } });
    handles.clear();
  });

  return {
    get available() { return true; }, // refined at mount time — null return means unavailable

    async mount(rect, url, opts = {}) {
      need(ctx, "browser.webui");
      const ui = await webui();
      if (!ui) return null;
      const h = await ui.mount({ rect, url, interactive: opts.interactive ?? true });
      if (!h) return null;
      const handle: WebViewHandle = {
        eval: (js) => h.eval(js),
        loadURL: (u) => h.loadURL(u),
        postMessage: (m) => h.postMessage(m),
        setRect: (r) => h.setRect(r),
        destroy: () => { handles.delete(handle); h.destroy(); },
      };
      handles.add(handle);
      return handle;
    },

    async captureOffscreen(url, opts = {}) {
      need(ctx, "browser.webui");
      try {
        const mod = await import("../../../wb/webshot");
        const shot = await mod.captureWebshot(url, opts.width ?? 1280, opts.height ?? 1600);
        return shot?.png ?? null;
      } catch {
        return null;
      }
    },
  };
}
