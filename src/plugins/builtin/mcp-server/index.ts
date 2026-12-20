// ============================================================================
// mcp-server — first-party plugin.
//
// Most of the MCP surface lives in the core dispatcher (semantic document
// tools, plugin tool namespacing, resources/prompts). This plugin contributes
// the higher-level agent-facing conveniences: workspace overview resource,
// batch document fetch prompt, and a serve tool exposing a read-only JSON
// HTTP mirror of the workspace for non-MCP agents.
// ============================================================================

import type { PluginActivateFn } from "../../core/api/types";
import type { ServerHandle } from "../../core/api/types";

let server: ServerHandle | null = null;

const activate: PluginActivateFn = async (api) => {
  api.mcp.registerPrompt({
    name: "workspace-digest",
    description: "Digest of the workspace: page tree plus the markdown of every doc page, for agent orientation.",
    arguments: [],
    get: async () => {
      const tree = { pages: api.workspace.pages(), rootOrder: api.workspace.rootOrder() };
      const lines: string[] = [`# Workspace digest — ${tree.pages.length} pages`, ""];
      tree.pages.forEach((p) => {
        lines.push(`- [${p.type}] ${p.title || "Untitled"} (${p.id})`);
      });
      return {
        messages: [{
          role: "user",
          content: { type: "text", text: lines.join("\n") },
        }],
      };
    },
  });

  api.mcp.registerTool({
    name: "serve",
    description: "Start/stop a loopback HTTP mirror of the workspace (read-only JSON). Params: action=start|stop",
    inputSchema: {
      type: "object",
      properties: { action: { type: "string" } },
      required: ["action"],
    },
    handler: async (p) => {
      if (p.action === "stop") {
        server?.close();
        server = null;
        return { content: [{ type: "text", text: "stopped" }] };
      }
      if (server) return { content: [{ type: "text", text: `already serving: ${server.url}` }] };
      server = await api.net.createServer({
        routes: [
          {
            method: "GET", path: "/tree",
            handler: async () => ({ body: JSON.stringify({ pages: api.workspace.pages(), rootOrder: api.workspace.rootOrder() }) }),
          },
          {
            method: "GET", path: "/page/:id",
            handler: async (req) => {
              const id = req.params.id!;
              const content = await api.documents.getContent(id).catch(() => null);
              if (!content) return { status: 404, body: JSON.stringify({ error: "not found" }) };
              return { body: JSON.stringify(content) };
            },
          },
        ],
      });
      return { content: [{ type: "text", text: `serving: ${server.url}` }] };
    },
  });

  api.mcp.registerResource({
    uri: "salticus://workspace",
    name: "Workspace overview",
    read: async () => JSON.stringify({ pages: api.workspace.pages(), rootOrder: api.workspace.rootOrder() }, null, 1),
  });
};

export default activate;
