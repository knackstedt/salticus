// ============================================================================
// mcp/server.ts — salticus MCP dispatcher.
//
// Replaces the engine's static createMcpHarness wiring with a live registry:
//   - tools come from the standard automation set + app tools + semantic
//     document tools + every plugin's api.mcp registrations (namespaced
//     "<pluginId>__<tool>"), re-read per request so dynamic plugin
//     registration appears in tools/list without a restart
//   - resources/list + resources/read and prompts/list + prompts/get are
//     implemented for real (the engine harness advertised but never served)
//   - write-capable semantic tools are gated by the mcp.allowWrites setting
//
// No listChanged push — the host bridge proxy can't push notifications, so
// clients re-list. Same loopback+token transport as before.
// ============================================================================

import { createLogger } from "@downdraft/engine/util/logger";
import { createStandardAutomationTools } from "@downdraft/engine/app/main";
import type { McpToolRegistration, McpRequest, McpResponse } from "@downdraft/engine/app/main/mcp-harness";
import { downdraft } from "@downdraft/engine/app/main";
import type { AppContext } from "@downdraft/engine/app/main";
import type { AppRenderer } from "@downdraft/engine";
import { jsonResult } from "@downdraft/engine/app/main/mcp-harness";
import { registry } from "../plugins/core/registry";
import { store } from "../app/store";
import { loadPageContent } from "../app/workspace";
import {
  createPage, openPage, renamePage, deletePage,
} from "../app/actions";
import { serializeBlocks, parseMarkdownBlocks, itemToBlock } from "../editor/clipmd";
import { newBlockId, type Doc, type Block } from "../editor/model";

const log = createLogger();

const WRITE_TOOLS = new Set([
  "page_create", "page_rename", "page_delete", "doc_write", "doc_append",
]);

function writesAllowed(): boolean {
  const d = (globalThis as Record<string, unknown>).downdraft as {
    settings?: { get<T>(key: string, fallback?: T): T };
  } | undefined;
  return d?.settings?.get<boolean>("mcp.allowWrites", true) !== false;
}

// ── markdown helpers ────────────────────────────────────────────────────────

function mdToDoc(md: string): Doc {
  const blocks: Block[] = parseMarkdownBlocks(md.replace(/\r\n?/g, "\n")).map((it) => itemToBlock(it, {}));
  if (!blocks.length) blocks.push({ id: newBlockId(), kind: "paragraph", spans: [] });
  return { blocks };
}

function findPage(q: Record<string, unknown>): string | null {
  const s = store.getState();
  if (q.id && s.pages[q.id as string]) return q.id as string;
  if (q.title) {
    const t = String(q.title).trim().toLowerCase();
    const hit = Object.values(s.pages).find((p) => !p.deleted && (p.title || "").trim().toLowerCase() === t);
    if (hit) return hit.id;
  }
  return null;
}

/** Semantic document/page tools — the agent-facing knowledge API. */
function semanticTools(): McpToolRegistration[] {
  return [
    {
      def: {
        name: "pages_tree",
        description: "Full page tree: ids, titles, types, parent/child structure, trash state.",
        inputSchema: { type: "object", properties: {} },
      },
      handler: () => {
        const s = store.getState();
        return jsonResult({
          pages: Object.values(s.pages).map((p) => ({
            id: p.id, title: p.title, type: p.type, parentId: p.parentId,
            children: p.children, deleted: p.deleted, favorite: p.favorite,
            updatedAt: p.updatedAt,
          })),
          rootOrder: s.rootOrder,
        });
      },
    },
    {
      def: {
        name: "page_create",
        description: "Create a page. Params: title?, type? (doc|board|whiteboard|<plugin>:<type>), parentId?, open?",
        inputSchema: {
          type: "object",
          properties: {
            title: { type: "string" }, type: { type: "string" },
            parentId: { type: "string" }, open: { type: "boolean" },
          },
        },
      },
      handler: (p) => {
        if (!writesAllowed()) return jsonResult({ ok: false, error: "mcp writes disabled" });
        return jsonResult(createPage({
          title: p.title as string | undefined,
          type: p.type as string | undefined,
          parentId: (p.parentId as string | undefined) ?? null,
          open: p.open as boolean | undefined,
        }));
      },
    },
    {
      def: {
        name: "page_rename",
        description: "Rename a page. Params: id or title, newTitle",
        inputSchema: { type: "object", properties: { id: { type: "string" }, title: { type: "string" }, newTitle: { type: "string" } }, required: ["newTitle"] },
      },
      handler: (p) => {
        if (!writesAllowed()) return jsonResult({ ok: false, error: "mcp writes disabled" });
        const id = findPage(p);
        if (!id) return jsonResult({ ok: false, error: "page not found" });
        renamePage(id, String(p.newTitle));
        return jsonResult({ ok: true, id });
      },
    },
    {
      def: {
        name: "page_delete",
        description: "Trash a page (restorable). Params: id or title",
        inputSchema: { type: "object", properties: { id: { type: "string" }, title: { type: "string" } } },
      },
      handler: (p) => {
        if (!writesAllowed()) return jsonResult({ ok: false, error: "mcp writes disabled" });
        const id = findPage(p);
        if (!id) return jsonResult({ ok: false, error: "page not found" });
        deletePage(id);
        return jsonResult({ ok: true, id });
      },
    },
    {
      def: {
        name: "page_open",
        description: "Open a page in the UI. Params: id or title",
        inputSchema: { type: "object", properties: { id: { type: "string" }, title: { type: "string" } } },
      },
      handler: (p) => {
        const id = findPage(p);
        if (!id) return jsonResult({ ok: false, error: "page not found" });
        openPage(id);
        return jsonResult({ ok: true, id });
      },
    },
    {
      def: {
        name: "doc_read",
        description: "Read a doc page as markdown. Params: id or title",
        inputSchema: { type: "object", properties: { id: { type: "string" }, title: { type: "string" } } },
      },
      handler: (p) => {
        const id = findPage(p);
        if (!id) return jsonResult({ ok: false, error: "page not found" });
        const c = loadPageContent(id);
        if (!c || c.type !== "doc") return jsonResult({ ok: false, error: `page is a ${c?.type ?? "unknown"}, not a doc` });
        const doc = c.data as Doc | undefined;
        return jsonResult({ ok: true, id, markdown: doc?.blocks ? serializeBlocks(doc.blocks) : "" });
      },
    },
    {
      def: {
        name: "doc_write",
        description: "Replace a doc page's content with markdown. Params: id or title, markdown",
        inputSchema: { type: "object", properties: { id: { type: "string" }, title: { type: "string" }, markdown: { type: "string" } }, required: ["markdown"] },
      },
      handler: async (p) => {
        if (!writesAllowed()) return jsonResult({ ok: false, error: "mcp writes disabled" });
        const id = findPage(p);
        if (!id) return jsonResult({ ok: false, error: "page not found" });
        const c = loadPageContent(id);
        if (c?.type !== "doc") return jsonResult({ ok: false, error: `page is a ${c?.type ?? "unknown"}, not a doc` });
        const doc = mdToDoc(String(p.markdown ?? ""));
        const { savePageContent } = await import("../app/workspace");
        savePageContent(id, { v: 2, type: "doc", data: doc });
        refreshIfOpen(id, doc);
        return jsonResult({ ok: true, id, blocks: doc.blocks.length });
      },
    },
    {
      def: {
        name: "doc_append",
        description: "Append markdown to a doc page. Params: id or title, markdown",
        inputSchema: { type: "object", properties: { id: { type: "string" }, title: { type: "string" }, markdown: { type: "string" } }, required: ["markdown"] },
      },
      handler: async (p) => {
        if (!writesAllowed()) return jsonResult({ ok: false, error: "mcp writes disabled" });
        const id = findPage(p);
        if (!id) return jsonResult({ ok: false, error: "page not found" });
        const c = loadPageContent(id);
        if (c?.type !== "doc") return jsonResult({ ok: false, error: `page is a ${c?.type ?? "unknown"}, not a doc` });
        const cur = (c.data as Doc | undefined) ?? { blocks: [] };
        const doc = { blocks: [...cur.blocks, ...mdToDoc(String(p.markdown ?? "")).blocks] };
        const { savePageContent } = await import("../app/workspace");
        savePageContent(id, { v: 2, type: "doc", data: doc });
        refreshIfOpen(id, doc);
        return jsonResult({ ok: true, id, blocks: doc.blocks.length });
      },
    },
    {
      def: {
        name: "page_read",
        description: "Read any page's raw content envelope (JSON). Params: id or title",
        inputSchema: { type: "object", properties: { id: { type: "string" }, title: { type: "string" } } },
      },
      handler: (p) => {
        const id = findPage(p);
        if (!id) return jsonResult({ ok: false, error: "page not found" });
        const c = loadPageContent(id);
        return jsonResult({ ok: true, id, type: c?.type, data: c?.data ?? null });
      },
    },
    {
      def: {
        name: "pages_search",
        description: "Search pages by title + content text. Params: query",
        inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
      },
      handler: async (p) => {
        const { searchPages } = await import("../app/workspace");
        return jsonResult({ ok: true, hits: searchPages(String(p.query ?? "")) });
      },
    },
    {
      def: {
        name: "plugin_list",
        description: "List plugins: state, source, mode, permissions, errors.",
        inputSchema: { type: "object", properties: {} },
      },
      handler: async () => {
        const { pluginHost } = await import("../plugins/core/host");
        return jsonResult({ ok: true, plugins: pluginHost.list() });
      },
    },
    {
      def: {
        name: "ui_nav",
        description: "Drive plugin UI navigation: open a plugin sidebar section and/or trigger a nav-node action. Params: view? (e.g. 'plugin:<pluginId>:<sectionId>' or 'pages'), pluginId?, sectionId?, nodeId?, action?, data?",
        inputSchema: {
          type: "object",
          properties: {
            view: { type: "string" }, pluginId: { type: "string" }, sectionId: { type: "string" },
            nodeId: { type: "string" }, action: { type: "string" }, data: {},
          },
        },
      },
      handler: async (p) => {
        if (p.view) {
          const v = String(p.view);
          store.setState({ sidebarView: v === "trash" || v === "settings" || v.startsWith("plugin:") || v === "pages" ? v : "pages" });
        }
        if (p.pluginId && p.sectionId) {
          const { dispatchNavAction } = await import("../plugins/core/api/ui");
          dispatchNavAction(String(p.pluginId), String(p.sectionId), String(p.nodeId ?? ""), (p.action as string) ?? null, p.data ?? null);
        }
        return jsonResult({ ok: true });
      },
    },
    {
      def: {
        name: "plugin_reload",
        description: "Reload a plugin. Params: id",
        inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
      },
      handler: async (p) => {
        const { pluginHost } = await import("../plugins/core/host");
        const ok = await pluginHost.reload(String(p.id));
        return jsonResult({ ok });
      },
    },
  ];
}

function refreshIfOpen(id: string, doc: Doc): void {
  if (store.getState().activePageId !== id) return;
  void import("../game-module").then((mod) => {
    mod.editorSurface?.setDoc(doc);
  }).catch(() => { /* not ready */ });
}

// ── resources + prompts ─────────────────────────────────────────────────────

function builtinResources() {
  return [
    {
      uri: "salticus://pages",
      name: "Page tree",
      mimeType: "application/json",
      read: () => {
        const s = store.getState();
        return JSON.stringify({
          pages: Object.values(s.pages).map((p) => ({ id: p.id, title: p.title, type: p.type, parentId: p.parentId, children: p.children })),
          rootOrder: s.rootOrder,
        }, null, 1);
      },
    },
  ];
}

// ── the dispatcher ──────────────────────────────────────────────────────────

export interface SalticusMcpOptions {
  ctx: AppContext;
  renderer: AppRenderer;
  automationOpts: Parameters<typeof createStandardAutomationTools>[0];
  appTools: McpToolRegistration[];
}

export function installSalticusMcp(opts: SalticusMcpOptions): void {
  const standard = createStandardAutomationTools(opts.automationOpts);
  const semantic = semanticTools();

  const allTools = (): McpToolRegistration[] => {
    const pluginTools: McpToolRegistration[] = [...registry.mcpTools.values()].map((t) => ({
      def: { name: `${t.pluginId}__${t.name}`, description: t.description, inputSchema: t.inputSchema },
      handler: (params) => t.handler(params),
    }));
    return [...standard, ...opts.appTools, ...semantic, ...pluginTools];
  };

  const allResources = () => [
    ...builtinResources(),
    ...[...registry.mcpResources.values()].map((r) => ({
      uri: r.uri, name: r.name, mimeType: r.mimeType ?? "application/json", read: r.read,
    })),
  ];

  const handleRequest = async (req: McpRequest): Promise<McpResponse> => {
    const { id, method, params = {} } = req;
    try {
      if (method === "initialize") {
        return {
          id,
          result: {
            protocolVersion: "2024-11-05",
            capabilities: { tools: {}, resources: {}, prompts: {} },
            serverInfo: { name: "salticus", version: "0.2.0" },
          },
        };
      }
      if (method === "tools/list") {
        return {
          id,
          result: {
            tools: allTools().map((t) => ({
              name: t.def.name, description: t.def.description, inputSchema: t.def.inputSchema,
            })),
          },
        };
      }
      if (method === "tools/call") {
        const name = params.name as string;
        const args = (params.arguments as Record<string, unknown>) ?? {};
        const tool = allTools().find((t) => t.def.name === name);
        if (!tool) return { id, error: { code: -32602, message: `Unknown tool: ${name}` } };
        return { id, result: (await tool.handler(args)) as unknown };
      }
      if (method === "resources/list") {
        return {
          id,
          result: {
            resources: allResources().map((r) => ({ uri: r.uri, name: r.name, mimeType: r.mimeType })),
          },
        };
      }
      if (method === "resources/read") {
        const uri = params.uri as string;
        const exact = allResources().find((r) => r.uri === uri);
        const prefix = exact ?? allResources().find((r) => uri.startsWith(r.uri));
        if (!prefix) return { id, error: { code: -32602, message: `Unknown resource: ${uri}` } };
        const content = await prefix.read(uri);
        return {
          id,
          result: { contents: [{ uri, mimeType: prefix.mimeType, text: typeof content === "string" ? content : JSON.stringify(content) }] },
        };
      }
      if (method === "prompts/list") {
        return {
          id,
          result: {
            prompts: [...registry.mcpPrompts.values()].map((p) => ({
              name: `${p.pluginId}__${p.name}`, description: p.description, arguments: p.arguments ?? [],
            })),
          },
        };
      }
      if (method === "prompts/get") {
        const name = params.name as string;
        const prompt = [...registry.mcpPrompts.values()].find((p) => `${p.pluginId}__${p.name}` === name);
        if (!prompt) return { id, error: { code: -32602, message: `Unknown prompt: ${name}` } };
        const out = await prompt.get((params.arguments as Record<string, string>) ?? {});
        return { id, result: out as unknown };
      }
      if (method === "shutdown") return { id, result: {} };
      if (method === "notifications/initialized" || method === "ping") return { id, result: {} };
      return { id, error: { code: -32601, message: `Method not found: ${method}` } };
    } catch (e) {
      return { id, error: { code: -32603, message: (e as Error).message } };
    }
  };

  if (!downdraft?.isAvailable || typeof downdraft.onMcpRequest !== "function") {
    log.warn("mcp", "host bridge unavailable — MCP disabled");
    return;
  }
  downdraft.onMcpRequest(async (request) => handleRequest(request as McpRequest));
  log.info("mcp", "salticus MCP dispatcher installed");
}
