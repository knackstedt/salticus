// Fixture worker plugin — exercises the RPC bridge end-to-end.
export default async function activate(api: any) {
  // Scalars materialized from meta.
  if (!api.id) throw new Error("api.id missing");
  if (typeof api.storage.dir !== "string") throw new Error("storage.dir not materialized");

  // Command registration (registry mutation across the wire).
  api.ui.registerCommand({
    id: "hello", title: "Hello from worker",
    run: () => { /* invoked host-side */ },
  });

  // Callback round-trip test hook: the plugin exposes nothing itself, but
  // subscribes to workspace changes — the test counts invocations via a
  // shared MCP tool registration.
  api.workspace.onDidChange(() => {
    api.mcp.registerTool({
      name: "workspace-changed-seen",
      description: "ping",
      inputSchema: {},
      handler: () => ({ ok: true }),
    });
  });

  // Verify a simple call works at activation time.
  const pages = await api.workspace.pages();
  if (!Array.isArray(pages)) throw new Error("workspace.pages did not return an array");

  // Stash a marker where the test can observe it.
  api.settings.set("worker-fixture-active", true);
}
