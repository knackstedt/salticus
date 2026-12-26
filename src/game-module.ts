import { AppRenderer } from "@downdraft/engine";
import type { AppModule } from "@downdraft/engine/app/main";
import type { RendererModule } from "@downdraft/engine/module/renderer-module";
import { createHtmlUi } from "@downdraft/engine/modules/html-ui";
import { createWebUi, type WebUiContext } from "@downdraft/engine/modules/webui";
import { createLogger } from "@downdraft/engine/util/logger";
import { mountShell } from "./ui/shell";
import { setUiZoom, stepUiZoom, store } from "./app/store";
import { gameMcpTools } from "./mcp/tools";
import { installSalticusMcp } from "./mcp/server";
import { registerBuiltinPlugins } from "./plugins/builtin/index";
import { EditorSurface, darkTheme, lightTheme } from "./editor/surface";
import { KanbanSurface } from "./board/surface";
import { WhiteboardSurface } from "./wb/surface";
import { SheetSurface } from "./sheet/surface";
import { PaletteSurface } from "./ui/palette";
import { RunCache } from "./text/run-cache";
import { TextAtlas } from "./text/atlas";
import { loadFaces } from "./text/fonts";
import { initWorkspace, installAutosave, flushNow } from "./app/workspace";
import { installBuiltinDocTypes } from "./app/doctypes";
import { pluginHost } from "./plugins/core/host";
import { installPageController } from "./app/page-controller";
import { FrameGovernor } from "./app/frame-governor";
import { clipboardGetRich, clipboardSet } from "./app/clipboard";

const log = createLogger();

/** Live view surfaces — installed by the renderer module, read by MCP tools. */
export let editorSurface: EditorSurface | null = null;
export let kanbanSurface: KanbanSurface | null = null;
export let wbSurface: WhiteboardSurface | null = null;
export let sheetSurface: SheetSurface | null = null;
/** Browser-backed UI tier — null until the webui module registers, stays
 *  null when no backend (CEF/WPE) is staged. Whiteboard web embeds use it. */
export let webUiCtx: WebUiContext | null = null;
let pageCtl: (() => void) | null = null;
let governor: FrameGovernor | null = null;

// ============================================================================
// Salticus — renderer-only GameModule
//
// A notes app has no simulation worker: everything (document state, layout,
// animation) lives on the renderer thread. The renderer runs in 2D mode with
// zero viewports — the frame is painted by registered ScreenUiCompositors:
//   - our custom GPU surfaces (document editor, whiteboard) at order < 0
//   - html-ui panels (Blitz docs) at order 0
// ============================================================================

const BG = { r: 0x1b / 255, g: 0x1b / 255, b: 0x1b / 255, a: 1 };

export const gameModule: AppModule = {
  renderer: (surface) =>
    new AppRenderer(surface, {
      mode: "2d",
      clearColor: BG,
      enableTelemetry: true,
      // Damage-driven frames: the rAF chain parks once no compositor reports
      // dirty output — keepalive ticks frame hooks (our surfaces' tick()) at
      // 4Hz so blink/animation producers can re-mark. Wakes come from the
      // engine's input/resize marks plus FrameGovernor's store/textinput
      // bridge and surfaces' own ctx.requestFrame() calls.
      damageOnly: true,
      damageIdleFps: 4,
    }),

  ui: (ctx) => {
    const renderer = ctx.renderer as AppRenderer;
    renderer.setViewportCount(0);

    // Document-type registry must exist before workspace load (search-text
    // extraction) and shell markup (the new-page menu).
    installBuiltinDocTypes();
    // Workspace metadata must be loaded before the shell builds its lists.
    try {
      initWorkspace();
    } catch (e) {
      log.warn("game", `workspace init failed: ${e}`);
    }
    const unsubAutosave = installAutosave();

    // Plugin host — discovery + activation is async but plugins self-integrate
    // through the registry, so boot doesn't block on it. Failures quarantine
    // per-plugin rather than breaking startup.
    registerBuiltinPlugins();
    void pluginHost.start({ dev: ctx.isDev }).catch((e) => log.warn("game", `plugin host start failed: ${e}`));

    const mod = createHtmlUi({
      name: "salticus-ui",
      nav: false,
      build(ui) {
        mountShell(ui, ctx);
      },
    });
    renderer.useRendererModule(mod);

    // Heavyweight browser tier (CEF/WPE) — powers the whiteboard's live web
    // embeds. Registers its own compositor + input routing; a no-op when no
    // backend is staged. Must register before the surfaces module so the
    // context is capturable at WhiteboardSurface construction.
    const webuiMod = createWebUi({
      name: "salticus-webui",
      colorScheme: store.getState().theme,
      build(ui) { webUiCtx = ui; },
    });
    // Engine ≤0.13.4 registered the webui compositor without takeDirty();
    // AppRenderer treats a missing damage signal as always-dirty, which keeps
    // the whole app rendering at display rate even when no browser panel is
    // mounted. Newer engines report granular damage themselves — only fill
    // the missing signal, never replace it.
    const registerWebUi = webuiMod.register.bind(webuiMod);
    webuiMod.register = (mctx) => {
      const registerCompositor = mctx.registerUiCompositor;
      registerWebUi({
        ...mctx,
        registerUiCompositor: registerCompositor
          ? (c) => {
            if (!c.takeDirty) c.takeDirty = () => c.hasContent();
            return registerCompositor(c);
          }
          : undefined,
      });
    };
    renderer.useRendererModule(webuiMod);

    // Custom GPU surfaces — drawn beneath the chrome panels. All views share
    // one glyph atlas/run cache so shaped text is reused across surfaces.
    const surfacesModule: RendererModule = {
      name: "salticus-surfaces",
      version: "0.1.0",
      register(mctx) {
        // Browser-style app zoom — app-level rather than surface-specific, so
        // it wins over focused html-ui inputs and custom editor key handlers.
        const unsubZoomKeys = mctx.getInputBus().onKeyDown((e, ctrl) => {
          if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
          const k = e.key, c = e.code;
          if (!e.shiftKey && (k === "0" || c === "Digit0" || c === "Numpad0")) {
            setUiZoom(1);
            return;
          }
          if (k === "=" || k === "+" || c === "Equal" || c === "NumpadAdd") stepUiZoom(1);
          else if (k === "-" || k === "_" || c === "Minus" || c === "NumpadSubtract") stepUiZoom(-1);
          else return;
          ctrl.stopPropagation();
        }, -40);

        const atlas = new TextAtlas(mctx.getDevice(), 2048);
        const cache = new RunCache(atlas);
        const surf = new EditorSurface(mctx, cache);
        const board = new KanbanSurface(mctx, cache);
        const wb = new WhiteboardSurface(mctx, cache, webUiCtx);
        const sheet = new SheetSurface(mctx, cache);
        const palette = new PaletteSurface(mctx, cache);
        editorSurface = surf;
        kanbanSurface = board;
        wbSurface = wb;
        sheetSurface = sheet;
        // Chrome panels (html-ui) can't reach the editor's input bus — they
        // drop its focus through this hook so the caret stops blinking.
        store.setState({ blurEditor: () => surf.blur() });
        const s0 = store.getState();
        surf.setRect(s0.contentRect, s0.dpr);
        board.setRect(s0.contentRect, s0.dpr);
        wb.setRect(s0.contentRect, s0.dpr);
        sheet.setRect(s0.contentRect, s0.dpr);
        palette.setRect(s0.contentRect, s0.dpr);
        mctx.registerUiCompositor?.(surf);
        mctx.registerUiCompositor?.(board);
        mctx.registerUiCompositor?.(wb);
        mctx.registerUiCompositor?.(sheet);
        mctx.registerUiCompositor?.(palette);
        // Wake bridge for the damageOnly gate: store changes + textinput +
        // async loads mark frames the engine can't see itself.
        governor = new FrameGovernor(mctx, renderer);
        mctx.onFrame("afterFrame", (dt) => {
          surf.tick(dt); board.update(dt); wb.update(dt); sheet.update(dt); palette.update(dt);
        });
        surf.setAnimationsEnabled(store.getState().editorAnimations);
        let lastTheme = store.getState().theme;
        const unsub = store.subscribe((s) => {
          // Chrome layout can nested-set contentRect while answering a zoom or
          // resize mutation. Read the live store rather than this listener's
          // immutable snapshot so a later stale notification can't reapply the
          // pre-layout rect.
          const cur = store.getState();
          surf.setRect(cur.contentRect, cur.dpr);
          board.setRect(cur.contentRect, cur.dpr);
          wb.setRect(cur.contentRect, cur.dpr);
          sheet.setRect(cur.contentRect, cur.dpr);
          palette.setRect(cur.contentRect, cur.dpr);
          surf.setAnimationsEnabled(s.editorAnimations);
          if (s.theme !== lastTheme) {
            lastTheme = s.theme;
            webUiCtx?.setColorScheme(s.theme);
            surf.setTheme(s.theme === "dark" ? darkTheme() : lightTheme());
          }
        });
        void surf.init().then(async () => {
          const defs = await loadFaces();
          for (const def of defs) cache.registerFace(def);
          // Faces landing may postdate the idle sleep — repaint with them.
          governor?.wake();
          pageCtl = installPageController({ editor: surf, kanban: board, whiteboard: wb, sheet });
          surf.enableTextInput();
          sheet.enableTextInput();
        }).catch((e) => log.warn("game", `editor init failed: ${e}`));
        mctx.onDispose(() => {
          pageCtl?.();
          pageCtl = null;
          governor?.dispose();
          governor = null;
          unsub();
          unsubZoomKeys();
          unsubAutosave();
          store.setState({ blurEditor: undefined });
          flushNow();
          surf.dispose();
          board.dispose();
          wb.dispose();
          sheet.dispose();
          palette.dispose();
          cache.dispose();
          atlas.destroy();
          if (editorSurface === surf) editorSurface = null;
          if (kanbanSurface === board) kanbanSurface = null;
          if (wbSurface === wb) wbSurface = null;
          if (sheetSurface === sheet) sheetSurface = null;
        });
      },
    };
    renderer.useRendererModule(surfacesModule);

    return {
      start() {
        log.info("game", "ui started");
      },
      dispose() {
        store.setState({ running: false });
        void pluginHost.shutdown();
      },
    };
  },

  mcp: (ctx) => {
    const renderer = ctx.renderer as AppRenderer;
    installSalticusMcp({
      ctx,
      renderer,
      automationOpts: {
        surface: ctx.surface,
        isRunning: () => renderer.isRunning?.() ?? true,
        renderOnce: () => renderer.renderOnce?.(),
        pauseRendering: () => governor ? governor.suspend() : renderer.stop(),
        resumeRendering: () => governor ? governor.resume() : renderer.start(),
        getWorldState: () => store.getState().worldState?.() ?? null,
        getUiState: () => store.getState().uiState?.() ?? null,
        setTestState: (params) => store.getState().setTestState?.(params),
        conditionVars: {
          app: () => store.getState(),
        },
        clipboard: {
          read: () => clipboardGetRich(),
          write: (text) => clipboardSet(text),
        },
      },
      appTools: gameMcpTools(ctx),
    });
  },

  onReady: (ctx) => {
    log.info("game", "ready");
    store.getState().onReady?.(ctx);
  },

  onDispose: () => {
    store.getState().onDispose?.();
  },
};
