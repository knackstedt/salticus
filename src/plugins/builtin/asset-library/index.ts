// ============================================================================
// asset-library — first-party plugin.
//
// Browse itch.io asset packs in an embedded browser panel, or import files
// manually; every import carries mandatory provenance (source URL, author,
// license, access date) and a license-page snapshot PDF composed from an
// offscreen capture of the source page. Imported items live in a user-chosen
// collection folder with sidecar provenance enforced by the library service.
// ============================================================================

import type { PluginActivateFn, SalticusPluginAPI, PanelHandle, WebViewHandle } from "../../core/api/types";
import type { NavNode } from "../../core/registry";
import { assetsDir } from "../../../app/user-dirs";

const COLLECTION = "assets";
const SECTION = "library";

interface PendingImport {
  sourceUrl: string;
  sourceTitle: string;
  author: string;
  license: string;
}

let browsePanel: PanelHandle | null = null;
let browseView: WebViewHandle | null = null;

/** Extraction adapter: pull pack metadata out of the itch.io page DOM. */
const ITCH_SCRAPE_JS = `(() => {
  const meta = (sel) => document.querySelector(sel)?.textContent?.trim() ?? "";
  const author = meta(".game_author_line a") || meta("[itemprop=author]") || "";
  const title = document.title.replace(/\\s*[-–]\\s*itch\\.io\\s*$/i, "").trim();
  const licenseEl = [...document.querySelectorAll(".metadata_list .attribute, .game_info_panel_widget td, tr")]
    .map((el) => el.textContent?.trim() ?? "").find((t) => /license|copyright/i.test(t));
  const tableRows = {};
  document.querySelectorAll(".game_info_panel_widget tr").forEach((tr) => {
    const tds = tr.querySelectorAll("td");
    if (tds.length >= 2) tableRows[tds[0].textContent.trim().toLowerCase()] = tds[1].textContent.trim();
  });
  return {
    title,
    author,
    url: location.href,
    license: tableRows["license"] ?? licenseEl ?? "",
    isPack: /\\/(assets|pack)|asset-pack|game-assets/i.test(location.href) || !!document.querySelector(".game_download_link, .upload"),
  };
})()`;

async function currentPageMeta(api: SalticusPluginAPI): Promise<PendingImport | null> {
  if (!browseView) return null;
  try {
    const m = await browseView.eval(ITCH_SCRAPE_JS) as {
      title?: string; author?: string; url?: string; license?: string;
    } | null;
    if (!m?.url || !/itch\.io/.test(m.url)) return null;
    return {
      sourceUrl: m.url,
      sourceTitle: m.title ?? "",
      author: m.author ?? "",
      license: m.license ?? "",
    };
  } catch {
    return null;
  }
}

async function snapshotLicensePdf(api: SalticusPluginAPI, meta: PendingImport): Promise<Uint8Array | null> {
  const png = await api.browser.captureOffscreen(meta.sourceUrl, { width: 900, height: 1200, waitMs: 2500 }).catch(() => null);
  try {
    const { composePageshotPdf } = await import("../../../app/pageshot-pdf");
    return await composePageshotPdf({
      url: meta.sourceUrl,
      accessedAt: new Date().toISOString(),
      title: meta.sourceTitle,
      author: meta.author,
      license: meta.license,
      source: "itch.io",
    }, png ? [png] : []);
  } catch {
    return null;
  }
}

async function refreshTree(api: SalticusPluginAPI): Promise<void> {
  const items = await api.library.list(COLLECTION).catch(() => []);
  const byTag = new Map<string, number>();
  items.forEach((it) => it.tags.forEach((t) => byTag.set(t, (byTag.get(t) ?? 0) + 1)));
  const nodes: NavNode[] = [
    {
      id: "actions", label: "Actions", icon: "plus", children: [
        { id: "browse", label: "Browse itch.io", icon: "external", action: "browse" },
        { id: "import-page", label: "Import current page…", icon: "download", action: "import-page" },
        { id: "import-files", label: "Import files…", icon: "box", action: "import-files" },
        { id: "set-root", label: "Choose library folder…", icon: "folder", action: "set-root" },
      ],
    },
    {
      id: "items", label: `Items (${items.length})`, icon: "box",
      children: items.slice(0, 200).map((it) => ({
        id: `item:${it.id}`, label: it.filename, icon: "box",
        badge: it.tags[0], action: "open-item", data: { id: it.id },
      })),
    },
  ];
  if (byTag.size) {
    nodes.splice(1, 0, {
      id: "tags", label: "Tags", icon: "grid",
      children: [...byTag.entries()].sort().map(([t, n]) => ({
        id: `tag:${t}`, label: t, badge: String(n),
      })),
    });
  }
  api.ui.setNavTree(SECTION, nodes);
  api.ui.setNavStatus(SECTION, `${items.length}`);
}

async function openBrowse(api: SalticusPluginAPI): Promise<void> {
  if (browsePanel) { browsePanel.close(); browsePanel = null; browseView = null; return; }
  if (!api.browser.available) {
    api.ui.toast("Embedded browser unavailable on this backend — use manual import", "error");
    return;
  }
  try {
    const p = await api.ui.openPanel({ kind: "web", title: "itch.io — asset packs", url: "https://itch.io/game-assets/free" });
    browsePanel = p;
    browseView = (p as unknown as { webView?: WebViewHandle }).webView ?? null;
    if (!browseView) {
      api.ui.toast("Browser view unavailable", "error");
      browsePanel = null;
    }
  } catch (e) {
    api.ui.toast(`Could not open browser: ${(e as Error).message}`, "error");
  }
}

async function importWithMetadata(
  api: SalticusPluginAPI,
  files: string[],
  seed: PendingImport | null,
): Promise<void> {
  if (!files.length) return;
  const answers = await api.ui.modal({
    title: files.length === 1 ? `Import ${files[0]!.split("/").pop()}` : `Import ${files.length} files`,
    fields: [
      { key: "url", label: "Source URL", kind: "text", value: seed?.sourceUrl ?? "" },
      { key: "title", label: "Pack title", kind: "text", value: seed?.sourceTitle ?? "" },
      { key: "author", label: "Author", kind: "text", value: seed?.author ?? "" },
      { key: "license", label: "License (e.g. CC0, CC-BY-4.0, OGA-BY)", kind: "text", value: seed?.license ?? "" },
      { key: "tags", label: "Tags (comma separated)", kind: "text", value: "" },
      { key: "snapshot", label: "Capture license-page snapshot PDF", kind: "checkbox", value: true },
    ],
    okLabel: "Import",
  });
  if (!answers) return;
  if (!String(answers.url ?? "").trim()) {
    api.ui.toast("Source URL is required — attribution is mandatory", "error");
    return;
  }
  const meta: PendingImport = {
    sourceUrl: String(answers.url).trim(),
    sourceTitle: String(answers.title ?? ""),
    author: String(answers.author ?? ""),
    license: String(answers.license ?? ""),
  };
  const tags = String(answers.tags ?? "").split(",").map((t) => t.trim()).filter(Boolean);
  api.ui.toast("Importing…");
  let snapshotRel: string | undefined;
  if (answers.snapshot) {
    const pdf = await snapshotLicensePdf(api, meta);
    if (pdf) {
      const item = await api.library.importBytes(COLLECTION, pdf, "license-snapshot.pdf", {
        sourceUrl: meta.sourceUrl, sourceTitle: meta.sourceTitle, author: meta.author,
        license: meta.license, accessedAt: new Date().toISOString(), retrievedVia: "snapshot",
      }, { tags: ["license-snapshot"] }).catch(() => null);
      if (item) snapshotRel = item.relPath;
    }
  }
  let ok = 0, fail = 0;
  for (let i = 0; i < files.length; i++) {
    try {
      await api.library.importFile(COLLECTION, files[i]!, {
        sourceUrl: meta.sourceUrl, sourceTitle: meta.sourceTitle, author: meta.author,
        license: meta.license, accessedAt: new Date().toISOString(),
        retrievedVia: "manual-import", snapshotPdf: snapshotRel,
      }, { tags });
      ok++;
    } catch { fail++; }
  }
  api.ui.toast(`Imported ${ok} file${ok === 1 ? "" : "s"}${fail ? ` (${fail} failed)` : ""}`, fail ? "error" : "info");
  await refreshTree(api);
}

async function importFromPage(api: SalticusPluginAPI): Promise<void> {
  const meta = await currentPageMeta(api);
  if (!meta) {
    api.ui.toast("Not on an itch.io page (or browser closed)", "error");
    return;
  }
  // Extract downloadable upload URLs from the page; itch.io download links
  // need an in-page click so we surface instructions via the browser.
  const files = await api.ui.modal({
    title: `Import from ${meta.sourceTitle || "itch.io page"}`,
    fields: [
      { key: "info", label: "Download the pack's files in the browser first, then enter their paths below (one per line is not supported — import one file at a time or use Import files…)", kind: "info", value: "" },
      { key: "path", label: "Downloaded file path", kind: "text", value: "" },
    ],
    okLabel: "Continue",
  });
  if (!files?.path) return;
  await importWithMetadata(api, [String(files.path)], meta);
}

const activate: PluginActivateFn = async (api) => {
  // Collection — default to ~/Assets unless the user configured another root.
  const root = await api.library.openCollection({ id: COLLECTION, label: "Asset Library", defaultRoot: assetsDir() });

  api.ui.registerNavSection({
    id: SECTION,
    label: "Asset Library",
    icon: "box",
    order: 20,
  });

  const unNav = api.ui.onNavAction((sectionId, nodeId, action, data) => {
    if (sectionId !== SECTION) return;
    if (action === "browse") void openBrowse(api);
    if (action === "import-files") {
      void api.ui.modal({
        title: "Import files",
        fields: [
          { key: "info", label: "Enter absolute file paths (comma separated)", kind: "info", value: "" },
          { key: "paths", label: "Paths", kind: "text", value: "" },
        ],
      }).then((a) => {
        if (!a?.paths) return;
        const files = String(a.paths).split(",").map((t) => t.trim()).filter(Boolean);
        void importWithMetadata(api, files, null);
      });
    }
    if (action === "import-page") void importFromPage(api);
    if (action === "set-root") {
      void api.library.openCollection({ id: COLLECTION, label: "Asset Library" }).then(() => refreshTree(api));
    }
    if (action === "open-item" && data && typeof data === "object") {
      const id = (data as { id?: string }).id;
      if (id) void api.library.itemPath(COLLECTION, id).then((p) => {
        if (p) {
          api.ui.toast(p);
        }
      });
    }
  });

  api.ui.registerCommand({ id: "asset-browse", title: "Asset Library: Browse itch.io", run: () => void openBrowse(api) });
  api.ui.registerCommand({ id: "asset-refresh", title: "Asset Library: Refresh", run: () => void refreshTree(api) });

  // Agent-facing tools.
  api.mcp.registerTool({
    name: "list",
    description: "List asset-library items (optionally filter by tag/query). Params: tag?, query?",
    inputSchema: { type: "object", properties: { tag: { type: "string" }, query: { type: "string" } } },
    handler: async (p) => ({
      content: [{ type: "text", text: JSON.stringify(await api.library.list(COLLECTION, p as { tag?: string; query?: string })) }],
    }),
  });
  api.mcp.registerTool({
    name: "import",
    description: "Import a file into the asset library with mandatory attribution. Params: path, sourceUrl, title?, author?, license?, tags?",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string" }, sourceUrl: { type: "string" }, title: { type: "string" },
        author: { type: "string" }, license: { type: "string" }, tags: { type: "string" },
      },
      required: ["path", "sourceUrl"],
    },
    handler: async (p) => {
      const item = await api.library.importFile(COLLECTION, String(p.path), {
        sourceUrl: String(p.sourceUrl), sourceTitle: String(p.title ?? ""), author: String(p.author ?? ""),
        license: String(p.license ?? ""), accessedAt: new Date().toISOString(), retrievedVia: "mcp",
      }, { tags: String(p.tags ?? "").split(",").map((t) => t.trim()).filter(Boolean) });
      void refreshTree(api);
      return { content: [{ type: "text", text: JSON.stringify(item) }] };
    },
  });
  api.mcp.registerTool({
    name: "configure",
    description: "Set the library root folder (default: ~/Assets). Params: root",
    inputSchema: { type: "object", properties: { root: { type: "string" } }, required: ["root"] },
    handler: async (p) => {
      api.settings.set("library.assets.root", String(p.root));
      await api.library.openCollection({ id: COLLECTION, label: "library" });
      void refreshTree(api);
      return { content: [{ type: "text", text: "root set: " + String(p.root) }] };
    },
  });

  api.mcp.registerResource({
    uri: "salticus://assets",
    name: "Asset library items",
    read: async () => JSON.stringify(await api.library.list(COLLECTION)),
  });

  // Search federation.
  api.search.registerProvider({
    id: "assets",
    label: "Assets",
    priority: 20,
    search: async (query, limit) => {
      if (!query.trim()) return [];
      const items = await api.library.list(COLLECTION, { query });
      return items.slice(0, limit).map((it) => ({
        id: `asset:${it.id}`, label: it.filename, sub: it.provenance.author || it.provenance.sourceUrl,
        payload: { id: it.id },
      }));
    },
    activate: (row) => {
      const id = (row.payload as { id?: string })?.id;
      if (id) void api.library.itemPath(COLLECTION, id).then((p) => { if (p) api.ui.toast(p); });
    },
  });

  api.settings.watch("library.root", () => void refreshTree(api));
  await refreshTree(api);
  if (!root) api.ui.setNavStatus(SECTION, "no folder");
};

export default activate;
