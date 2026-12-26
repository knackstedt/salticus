// ============================================================================
// music-library — first-party plugin.
//
// Browse Pixabay music or the YouTube Audio Library in an embedded browser,
// download tracks, and import them into a user-chosen collection with forced
// attribution: provenance sidecar always written (enforced by the library
// service), and metadata tags injected into the audio file itself when the
// format supports it (best-effort pure-TS tagging).
// ============================================================================

import type { PluginActivateFn, SalticusPluginAPI, PanelHandle, WebViewHandle } from "../../core/api/types";
import type { NavNode } from "../../core/registry";
import { musicDir } from "../../../app/user-dirs";
import { tagAudioFile } from "./tagging";

const COLLECTION = "music";
const SECTION = "library";

let browsePanel: PanelHandle | null = null;
let browseView: WebViewHandle | null = null;

const PIXABAY_SCRAPE = `(() => ({
  url: location.href,
  title: document.title.trim(),
  isPixabay: /pixabay\\.com/.test(location.host),
  isYoutube: /youtube\\.com/.test(location.host),
}))()`;

async function refreshTree(api: SalticusPluginAPI): Promise<void> {
  const items = await api.library.list(COLLECTION).catch(() => []);
  const nodes: NavNode[] = [
    {
      id: "actions", label: "Actions", icon: "plus", children: [
        { id: "pixabay", label: "Browse Pixabay music", icon: "music", action: "browse-pixabay" },
        { id: "youtube", label: "Browse YouTube audio library", icon: "play", action: "browse-youtube" },
        { id: "import-url", label: "Import from URL…", icon: "download", action: "import-url" },
        { id: "import-files", label: "Import files…", icon: "folder", action: "import-files" },
      ],
    },
    {
      id: "tracks", label: `Tracks (${items.length})`, icon: "music",
      children: items.slice(0, 200).map((it) => ({
        id: `item:${it.id}`, label: it.filename, icon: "music",
        badge: it.provenance.author || undefined, action: "open-item", data: { id: it.id },
      })),
    },
  ];
  api.ui.setNavTree(SECTION, nodes);
  api.ui.setNavStatus(SECTION, `${items.length}`);
}

async function openBrowse(api: SalticusPluginAPI, url: string): Promise<void> {
  if (browsePanel) { browsePanel.close(); browsePanel = null; browseView = null; return; }
  if (!api.browser.available) {
    api.ui.toast("Embedded browser unavailable — use manual import", "error");
    return;
  }
  try {
    const p = await api.ui.openPanel({ kind: "web", title: "Music source", url });
    browsePanel = p;
    browseView = (p as unknown as { webView?: WebViewHandle }).webView ?? null;
  } catch (e) {
    api.ui.toast(`Could not open browser: ${(e as Error).message}`, "error");
  }
}

async function importTracks(
  api: SalticusPluginAPI,
  files: string[],
  seed: { url: string; title: string; author: string; license: string } | null,
): Promise<void> {
  const answers = await api.ui.modal({
    title: files.length === 1 ? `Import ${files[0]!.split("/").pop()}` : `Import ${files.length} tracks`,
    fields: [
      { key: "url", label: "Source URL", kind: "text", value: seed?.url ?? "" },
      { key: "title", label: "Track title", kind: "text", value: seed?.title ?? "" },
      { key: "author", label: "Artist/author", kind: "text", value: seed?.author ?? "" },
      { key: "license", label: "License", kind: "text", value: seed?.license ?? "Pixabay Content License" },
      { key: "tags", label: "Tags (comma separated)", kind: "text", value: "" },
    ],
    okLabel: "Import",
  });
  if (!answers) return;
  if (!String(answers.url ?? "").trim()) {
    api.ui.toast("Source URL is required — attribution is mandatory", "error");
    return;
  }
  const meta = {
    sourceUrl: String(answers.url).trim(),
    sourceTitle: String(answers.title ?? ""),
    author: String(answers.author ?? ""),
    license: String(answers.license ?? ""),
  };
  const tags = String(answers.tags ?? "").split(",").map((t) => t.trim()).filter(Boolean);
  api.ui.toast("Importing…");
  let ok = 0, fail = 0;
  for (let i = 0; i < files.length; i++) {
    try {
      const item = await api.library.importFile(COLLECTION, files[i]!, {
        ...meta, accessedAt: new Date().toISOString(), retrievedVia: "manual-import",
      }, { tags });
      // Best-effort metadata injection into the audio file itself.
      try {
        const path = await api.library.itemPath(COLLECTION, item.id);
        if (path) await tagAudioFile(path, {
          title: meta.sourceTitle, artist: meta.author, comment: `${meta.sourceUrl} (accessed ${new Date().toISOString().slice(0, 10)}, license: ${meta.license})`,
        });
      } catch { /* tagging is best-effort */ }
      ok++;
    } catch { fail++; }
  }
  api.ui.toast(`Imported ${ok} track${ok === 1 ? "" : "s"}${fail ? ` (${fail} failed)` : ""}`, fail ? "error" : "info");
  await refreshTree(api);
}

const activate: PluginActivateFn = async (api) => {
  await api.library.openCollection({ id: COLLECTION, label: "Music Library", defaultRoot: musicDir() });

  api.ui.registerNavSection({ id: SECTION, label: "Music Library", icon: "music", order: 21 });

  api.ui.onNavAction((sectionId, nodeId, action, data) => {
    if (sectionId !== SECTION) return;
    if (action === "browse-pixabay") void openBrowse(api, "https://pixabay.com/music/");
    if (action === "browse-youtube") void openBrowse(api, "https://studio.youtube.com/channel/UC/music");
    if (action === "import-url") {
      void api.ui.modal({
        title: "Import track from URL",
        fields: [
          { key: "dl", label: "Direct audio file URL", kind: "text", value: "" },
          { key: "src", label: "Source page URL (for attribution)", kind: "text", value: "" },
          { key: "title", label: "Track title", kind: "text", value: "" },
          { key: "author", label: "Artist/author", kind: "text", value: "" },
          { key: "license", label: "License", kind: "text", value: "" },
        ],
        okLabel: "Download & import",
      }).then(async (a) => {
        if (!a?.dl || !a.src) return;
        api.ui.toast("Downloading…");
        try {
          const res = await api.net.fetch(String(a.dl), { timeoutMs: 60000 });
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          const bytes = await res.bytes();
          const name = String(a.dl).split("/").pop()?.split("?")[0] || "track.bin";
          const item = await api.library.importBytes(COLLECTION, bytes, name, {
            sourceUrl: String(a.src), sourceTitle: String(a.title ?? ""), author: String(a.author ?? ""),
            license: String(a.license ?? ""), accessedAt: new Date().toISOString(), retrievedVia: "url-download",
          });
          try {
            const path = await api.library.itemPath(COLLECTION, item.id);
            if (path) await tagAudioFile(path, {
              title: String(a.title ?? ""), artist: String(a.author ?? ""),
              comment: `${a.src} (license: ${a.license})`,
            });
          } catch { /* best-effort */ }
          api.ui.toast(`Imported ${name}`);
          void refreshTree(api);
        } catch (e) {
          api.ui.toast(`Download failed: ${(e as Error).message}`, "error");
        }
      });
    }
    if (action === "import-files") {
      void api.ui.modal({
        title: "Import music files",
        fields: [
          { key: "info", label: "Enter absolute file paths (comma separated)", kind: "info", value: "" },
          { key: "paths", label: "Paths", kind: "text", value: "" },
        ],
      }).then((a) => {
        if (!a?.paths) return;
        void importTracks(api, String(a.paths).split(",").map((t) => t.trim()).filter(Boolean), null);
      });
    }
    if (action === "open-item" && data && typeof data === "object") {
      const id = (data as { id?: string }).id;
      if (id) void api.library.itemPath(COLLECTION, id).then((p) => { if (p) api.ui.toast(p); });
    }
  });

  api.ui.registerCommand({ id: "music-refresh", title: "Music Library: Refresh", run: () => void refreshTree(api) });

  api.mcp.registerTool({
    name: "list",
    description: "List music-library tracks. Params: tag?, query?",
    inputSchema: { type: "object", properties: { tag: { type: "string" }, query: { type: "string" } } },
    handler: async (p) => ({
      content: [{ type: "text", text: JSON.stringify(await api.library.list(COLLECTION, p as { tag?: string; query?: string })) }],
    }),
  });
  api.mcp.registerTool({
    name: "import",
    description: "Import an audio file with mandatory attribution. Params: path, sourceUrl, title?, author?, license?, tags?",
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
      try {
        const path = await api.library.itemPath(COLLECTION, item.id);
        if (path) await tagAudioFile(path, {
          title: String(p.title ?? ""), artist: String(p.author ?? ""),
          comment: `${p.sourceUrl} (license: ${p.license ?? ""})`,
        });
      } catch { /* best-effort */ }
      void refreshTree(api);
      return { content: [{ type: "text", text: JSON.stringify(item) }] };
    },
  });
  api.mcp.registerTool({
    name: "configure",
    description: "Set the library root folder (default: XDG Music or ~/Music). Params: root",
    inputSchema: { type: "object", properties: { root: { type: "string" } }, required: ["root"] },
    handler: async (p) => {
      api.settings.set("library.music.root", String(p.root));
      await api.library.openCollection({ id: COLLECTION, label: "library" });
      void refreshTree(api);
      return { content: [{ type: "text", text: "root set: " + String(p.root) }] };
    },
  });

  api.mcp.registerResource({
    uri: "salticus://music",
    name: "Music library tracks",
    read: async () => JSON.stringify(await api.library.list(COLLECTION)),
  });

  api.search.registerProvider({
    id: "music",
    label: "Music",
    priority: 21,
    search: async (query, limit) => {
      if (!query.trim()) return [];
      const items = await api.library.list(COLLECTION, { query });
      return items.slice(0, limit).map((it) => ({
        id: `music:${it.id}`, label: it.filename, sub: it.provenance.author || it.provenance.sourceUrl,
        payload: { id: it.id },
      }));
    },
    activate: (row) => {
      const id = (row.payload as { id?: string })?.id;
      if (id) void api.library.itemPath(COLLECTION, id).then((p) => { if (p) api.ui.toast(p); });
    },
  });

  await refreshTree(api);
};

export default activate;
