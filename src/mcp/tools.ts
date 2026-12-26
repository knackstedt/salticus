// ============================================================================
// mcp/tools.ts — game-specific MCP automation tools layered on the standard
// set (capture_screenshot, dispatch_key, dispatch_click, wait_for_condition…).
// Registered via createGameMcp({ tools }).
// ============================================================================

import type { AppContext } from "@downdraft/engine/app/main";
import { jsonResult, type McpToolRegistration } from "@downdraft/engine/app/main/mcp-harness";
import { store } from "../app/store";
import { createPage, deletePage, destroyPage, openPage, renamePage } from "../app/actions";
import { editorSurface, kanbanSurface, sheetSurface, wbSurface } from "../game-module";
import { FALLBACK_FACES } from "../text/fonts";

export function gameMcpTools(_ctx: AppContext): McpToolRegistration[] {
  return [
    {
      def: {
        name: "type_text",
        description: "Insert text at the editor caret (bypasses OS text input — for automation).",
        inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
      },
      handler: (p) => {
        const surf = editorSurface;
        if (!surf) return jsonResult({ ok: false, error: "editor not ready" });
        surf.insertTextPublic(String(p.text ?? ""));
        return jsonResult({ ok: true, caret: surf.caret });
      },
    },
    {
      def: {
        name: "editor_state",
        description: "Dump editor surface state: caret, focus, doc stats.",
        inputSchema: { type: "object", properties: {} },
      },
      handler: () => {
        const surf = editorSurface;
        if (!surf) return jsonResult({ ok: false, error: "editor not ready" });
        return jsonResult({
          ok: true,
          ready: surf.ready,
          focused: surf.hasFocus,
          caret: surf.caret,
          anchor: surf.anchor,
          tableCaret: surf.debugTableCaret(),
          tableAnchor: surf.debugTableAnchor(),
          blocks: surf.document.blocks.length,
          doc: surf.document.blocks.map((b) => ({
            kind: b.kind,
            num: b.num,
            checked: b.checked,
            text: b.spans.map((s) => s.text).join(""),
            spans: b.spans.map((s) => ({ t: s.text, w: s.style.weight, i: s.style.italic, u: s.style.underline, s: s.style.strikethrough, c: s.style.code, color: s.style.color, highlight: s.style.highlight })),
            table: b.table ? {
              align: b.table.align,
              rows: b.table.rows.map(row => row.map(cell => cell.spans.map(sp => sp.text).join(""))),
              spans: b.table.rows.map(row => row.map(cell => cell.spans.map(sp => ({
                t: sp.text, w: sp.style.weight, i: sp.style.italic, u: sp.style.underline,
                s: sp.style.strikethrough, c: sp.style.code,
                color: sp.style.color, highlight: sp.style.highlight,
              })))),
            } : undefined,
          })),
          cache: surf.runCache.stats,
          segs: surf.layoutDebug().map(s => ({ line: s.line, x: Math.round(s.x), face: s.face, text: s.text })),
        });
      },
    },
    {
      def: {
        name: "app_state",
        description: "Dump app-level state: pages, tabs, active page, theme, content rect.",
        inputSchema: { type: "object", properties: {} },
      },
      handler: () => {
        const s = store.getState();
        return jsonResult({
          pages: s.pages,
          rootOrder: s.rootOrder,
          openTabs: s.openTabs,
          activePageId: s.activePageId,
          contentRect: s.contentRect,
          theme: s.theme,
          saveIndicator: s.saveIndicator,
          containerExpanded: s.containerExpanded,
          dpr: s.dpr,
          displayDpr: s.displayDpr,
          uiZoom: s.uiZoom,
          windowW: s.windowW,
          windowH: s.windowH,
        });
      },
    },
    {
      def: {
        name: "create_page",
        description: "Create a page. Params: title?, type? (doc|board|whiteboard|sheet|chart), parentId?, open?",
        inputSchema: {
          type: "object",
          properties: {
            title: { type: "string" },
            type: { type: "string", description: "doc|board|whiteboard|sheet|chart or a plugin type (<plugin>:<type>)" },
            parentId: { type: "string" },
            open: { type: "boolean" },
          },
        },
      },
      handler: (p) => {
        const page = createPage({
          title: p.title as string | undefined,
          type: p.type as string | undefined,
          parentId: (p.parentId as string | undefined) ?? null,
          open: p.open as boolean | undefined,
        });
        return jsonResult(page);
      },
    },
    {
      def: {
        name: "text_debug",
        description: "Probe the shared run cache for chunk+run metrics. Params: face, size, text",
        inputSchema: { type: "object", properties: { face: { type: "string" }, size: { type: "number" }, text: { type: "string" } }, required: ["face", "size", "text"] },
      },
      handler: (p) => {
        const surf = editorSurface;
        if (!surf) return jsonResult({ ok: false, error: "editor not ready" });
        const face = String(p.face), size = Number(p.size), text = String(p.text);
        const ch = surf.runCache.getChunk(face, size, text);
        const run = surf.runCache.getRun(face, size, text);
        const chain = FALLBACK_FACES.map(f => f.key).filter(k => surf.runCache.hasFace(k));
        return jsonResult({
          ok: true,
          chunk: ch ? { w: ch.w, h: ch.h, region: !!ch.region, pieces: ch.pieces.length, bib: ch.baselineInBitmap } : null,
          run: run ? { advance: run.advance, ascent: run.ascent, descent: run.descent } : null,
          faces: chain,
          pieces: surf.runCache.fallbackPieces(face, size, text, chain),
          missing: surf.runCache.missingRanges(face, size, text),
          offsets: run ? Array.from(run.clusterOffsets) : null,
        });
      },
    },
    {
      def: {
        name: "wb_state",
        description: "Dump whiteboard surface state: item count/kinds, camera, tool, selection, undo depth.",
        inputSchema: { type: "object", properties: {} },
      },
      handler: () => {
        const surf = wbSurface;
        if (!surf) return jsonResult({ ok: false, error: "whiteboard not ready" });
        return jsonResult({ ok: true, ...surf.debugState() });
      },
    },
    {
      def: {
        name: "wb_type_text",
        description: "Insert text into the active whiteboard text edit (bypasses OS text input — for automation).",
        inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
      },
      handler: (p) => {
        const surf = wbSurface;
        if (!surf) return jsonResult({ ok: false, error: "whiteboard not ready" });
        surf.insertEditTextPublic(String(p.text ?? ""));
        return jsonResult({ ok: true });
      },
    },
    {
      def: {
        name: "wb_insert_image",
        description: "Insert image file paths into the active whiteboard (automation/test hook).",
        inputSchema: { type: "object", properties: { paths: { type: "array", items: { type: "string" } } }, required: ["paths"] },
      },
      handler: (p) => {
        const surf = wbSurface;
        if (!surf) return jsonResult({ ok: false, error: "whiteboard not ready" });
        const paths = Array.isArray(p.paths) ? p.paths.map(String) : [];
        return jsonResult({ ok: true, inserted: surf.insertImageFilesPublic(paths) });
      },
    },
    {
      def: {
        name: "wb_insert_web",
        description: "Insert a web embed into the active whiteboard (automation/test hook). Params: x, y, url?, activate?",
        inputSchema: { type: "object", properties: {
          x: { type: "number" }, y: { type: "number" },
          url: { type: "string" }, activate: { type: "boolean" },
        }, required: ["x", "y"] },
      },
      handler: async (p) => {
        const surf = wbSurface;
        if (!surf) return jsonResult({ ok: false, error: "whiteboard not ready" });
        const it = surf.insertWebAt(Number(p.x) || 0, Number(p.y) || 0,
          typeof p.url === "string" ? p.url : undefined);
        if (p.activate) await surf.activateWeb(it);
        return jsonResult({ ok: true, id: it.id, capturing: surf.webCapturePending(it.id) });
      },
    },
    {
      def: {
        name: "wb_web_control",
        description: "Control whiteboard web embeds (automation/test hook). Params: action (activate|deactivate|refresh|state), id?",
        inputSchema: { type: "object", properties: {
          action: { type: "string" }, id: { type: "string" },
        }, required: ["action"] },
      },
      handler: async (p) => {
        const surf = wbSurface;
        if (!surf) return jsonResult({ ok: false, error: "whiteboard not ready" });
        const action = String(p.action);
        if (action === "state") return jsonResult({ ok: true, ...surf.webDebugState() });
        const it = surf.getContent().items.find((i) => i.id === p.id && i.kind === "web");
        if (!it) return jsonResult({ ok: false, error: "web item not found" });
        if (action === "activate") await surf.activateWeb(it);
        else if (action === "deactivate") await surf.deactivateWeb();
        else if (action === "refresh") surf.refreshWebSnapshot(it);
        else return jsonResult({ ok: false, error: `unknown action ${action}` });
        return jsonResult({ ok: true, ...surf.webDebugState() });
      },
    },
    {
      def: {
        name: "board_state",
        description: "Dump kanban board state: columns/cards, scroll, editing, drag, and geometry context.",
        inputSchema: { type: "object", properties: {} },
      },
      handler: () => {
        const surf = kanbanSurface;
        if (!surf) return jsonResult({ ok: false, error: "board not ready" });
        return jsonResult({ ok: true, ...surf.debugState() });
      },
    },
    {
      def: {
        name: "board_type_text",
        description: "Insert text into the active board edit (direct test insertion; use dispatch_type to test real input duplication).",
        inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
      },
      handler: (p) => {
        const surf = kanbanSurface;
        if (!surf) return jsonResult({ ok: false, error: "board not ready" });
        surf.insertEditTextPublic(String(p.text ?? ""));
        return jsonResult({ ok: true });
      },
    },
    {
      def: {
        name: "sheet_state",
        description: "Dump spreadsheet/chart surface state: caret, selection, cells, charts, freeze panes, undo depth.",
        inputSchema: { type: "object", properties: {} },
      },
      handler: () => {
        const surf = sheetSurface;
        if (!surf) return jsonResult({ ok: false, error: "sheet not ready" });
        return jsonResult({ ok: true, ...surf.debugState() });
      },
    },
    {
      def: {
        name: "sheet_type_text",
        description: "Insert text into the active spreadsheet cell edit (automation bypass for OS text input).",
        inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
      },
      handler: (p) => {
        const surf = sheetSurface;
        if (!surf) return jsonResult({ ok: false, error: "sheet not ready" });
        surf.insertEditTextPublic(String(p.text ?? ""));
        return jsonResult({ ok: true });
      },
    },
    {
      def: {
        name: "sheet_set_cell",
        description: "Set one spreadsheet cell in the active sheet (automation fixture hook). Params: row, col, text (zero-based row/col).",
        inputSchema: { type: "object", properties: { row: { type: "number" }, col: { type: "number" }, text: { type: "string" } }, required: ["row", "col", "text"] },
      },
      handler: (p) => {
        const surf = sheetSurface;
        if (!surf) return jsonResult({ ok: false, error: "sheet not ready" });
        surf.setCellPublic(Number(p.row) || 0, Number(p.col) || 0, String(p.text ?? ""));
        return jsonResult({ ok: true });
      },
    },
    {
      def: {
        name: "open_page",
        description: "Open a page by id (activates it + adds a tab).",
        inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
      },
      handler: (p) => {
        openPage(p.id as string);
        return jsonResult({ ok: true, activePageId: store.getState().activePageId });
      },
    },
    {
      def: {
        name: "rename_page",
        description: "Rename a page. Params: id, title",
        inputSchema: { type: "object", properties: { id: { type: "string" }, title: { type: "string" } }, required: ["id", "title"] },
      },
      handler: (p) => {
        renamePage(p.id as string, p.title as string);
        return jsonResult({ ok: true });
      },
    },
    {
      def: {
        name: "delete_page",
        description: "Delete a page. Params: id, hard? (true = destroy forever incl. descendants)",
        inputSchema: { type: "object", properties: { id: { type: "string" }, hard: { type: "boolean" } }, required: ["id"] },
      },
      handler: (p) => {
        if (p.hard) destroyPage(p.id as string);
        else deletePage(p.id as string);
        return jsonResult({ ok: true });
      },
    },
    {
      def: {
        name: "set_theme",
        description: "Switch theme. Params: theme (dark|light)",
        inputSchema: { type: "object", properties: { theme: { type: "string", enum: ["dark", "light"] } }, required: ["theme"] },
      },
      handler: (p) => {
        store.setState({ theme: p.theme === "light" ? "light" : "dark" });
        return jsonResult({ ok: true, theme: store.getState().theme });
      },
    },
    {
      def: {
        name: "set_editor_animations",
        description: "Toggle editor animations (flashes, pop-ins). Params: enabled",
        inputSchema: { type: "object", properties: { enabled: { type: "boolean" } }, required: ["enabled"] },
      },
      handler: (p) => {
        store.setState({ editorAnimations: !!p.enabled });
        return jsonResult({ ok: true, editorAnimations: store.getState().editorAnimations });
      },
    },
  ];
}
