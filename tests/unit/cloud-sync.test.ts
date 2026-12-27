import { describe, expect, test } from "bun:test";
import type { BoardContent } from "../../src/board/model";
import { activeBoardView, cardMatchesFilter, createBoardView, insertCardAtVisibleIndex, normalizeBoardViews, removeBoardView, upsertBoardView, visibleCards } from "../../src/board/views";
import { columnForIssue, issueFingerprint, materializeIssues, pendingIssueWriteback, cardRemoteFingerprint, type ExternalIssue } from "../../src/plugins/builtin/cloud-sync/issues";
import type { IssueSource } from "../../src/plugins/builtin/cloud-sync/types";
import { contentToSyncText, parseSyncManifest, syncTextToContent } from "../../src/plugins/builtin/cloud-sync/workspace";
import { inferredManifestPagesForDownloads, planSynchronization, type PlanInputFile } from "../../src/plugins/builtin/cloud-sync/sync-engine";
import { markdownToConfluenceStorage } from "../../src/plugins/builtin/cloud-sync/providers/confluence";
import type { Doc } from "../../src/editor/model";

function board(): BoardContent {
  return {
    columns: [
      { id: "todo", title: "To Do", color: 0, cards: [
        { id: "local", title: "Local card", desc: "", tags: ["offline"] },
        { id: "gh", title: "GitHub issue", desc: "body", tags: ["bug"], external: { provider: "github", sourceId: "src", issueId: "1", key: "#1", url: "", state: "open", remoteHash: "" } },
      ] },
      { id: "done", title: "Done", color: 3, cards: [] },
    ],
    views: [],
    activeViewId: null,
  };
}

describe("kanban filtered views", () => {
  test("filters by source, tag, state, assignee, and query without duplicating cards", () => {
    const b = board();
    const gh = b.columns[0]!.cards[1]!;
    expect(cardMatchesFilter(gh, { sources: ["github"], tags: ["bug"], query: "issue" })).toBe(true);
    expect(cardMatchesFilter(gh, { sources: ["local"] })).toBe(false);
    expect(cardMatchesFilter(gh, { states: ["closed"] })).toBe(false);
    const view = createBoardView("Bugs", { tags: ["bug"] });
    upsertBoardView(b, view);
    b.activeViewId = view.id;
    normalizeBoardViews(b);
    expect(activeBoardView(b)?.id).toBe(view.id);
    expect(visibleCards(b.columns[0]!, activeBoardView(b)).map(c => c.id)).toEqual(["gh"]);
    expect(removeBoardView(b, view.id)).toBe(true);
    expect(b.activeViewId).toBeNull();
    expect(b.views).toEqual([]);
  });

  test("insertion indexes are interpreted in the filtered projection", () => {
    const b = board();
    const view = createBoardView("Bugs", { tags: ["bug"] });
    upsertBoardView(b, view);
    const inserted = { id: "new", title: "New", desc: "", tags: ["bug"] };
    insertCardAtVisibleIndex(b.columns[0]!, inserted, 0, view);
    expect(b.columns[0]!.cards.map(c => c.id)).toEqual(["local", "new", "gh"]);
  });
});

describe("issue kanban mapping", () => {
  const source: IssueSource = {
    id: "src", provider: "github", label: "Repo", enabled: true,
    project: "o/r", boardPageId: "board", defaultColumn: "To Do", createdAt: 1,
  };
  const issue: ExternalIssue = {
    provider: "github", sourceId: "src", issueId: "12", key: "#12", title: "Crash",
    body: "Repro steps", url: "https://example.test/12", state: "open", labels: ["bug"], assignee: "octo",
  };

  test("materializes issues into mapped columns with external metadata", () => {
    const b: BoardContent = { columns: [], views: [], activeViewId: null };
    const out = materializeIssues(b, source, [issue]);
    expect(out.matched).toBe(1);
    expect(b.columns[0]!.title).toBe("To Do");
    const card = b.columns[0]!.cards[0]!;
    expect(card.title).toBe("Crash");
    expect(card.external?.key).toBe("#12");
    expect(card.external?.remoteHash).toBe(issueFingerprint(issue.title, issue.body, issue.state, issue.labels));
  });

  test("detects full two-way writeback for title/body edits and column moves", () => {
    const b: BoardContent = { columns: [], views: [], activeViewId: null };
    materializeIssues(b, source, [issue]);
    const card = b.columns[0]!.cards[0]!;
    expect(pendingIssueWriteback(source, card, "To Do")).toBeNull();
    card.title = "Crash fixed";
    const edit = pendingIssueWriteback(source, card, "To Do");
    expect(edit?.title).toBe("Crash fixed");
    expect(edit?.targetColumn).toBeUndefined();
    card.title = issue.title;
    card.external!.remoteHash = cardRemoteFingerprint(card);
    const move = pendingIssueWriteback(source, card, "Done");
    expect(move?.targetColumn).toBe("Done");
  });


  test("remote moves apply to clean cards while local moves remain pending writeback", () => {
    const b: BoardContent = { columns: [], views: [], activeViewId: null };
    materializeIssues(b, source, [issue]);
    const card = b.columns[0]!.cards[0]!;
    expect(materializeIssues(b, source, [{ ...issue, state: "closed" }]).changed).toBe(true);
    expect(b.columns.find(c => c.title === "Done")?.cards[0]?.id).toBe(card.id);

    const moved = { ...issue, state: "closed" };
    const doneCol = b.columns.find(c => c.title === "Done")!;
    doneCol.cards = [];
    b.columns[0]!.cards.push(card);
    const result = materializeIssues(b, source, [moved]);
    expect(result.changed).toBe(false);
    expect(b.columns[0]!.cards[0]?.id).toBe(card.id);
    expect(pendingIssueWriteback(source, card, "To Do")?.targetColumn).toBe("To Do");
  });

  test("unchanged refreshes do not dirty the board and vanished clean cards are removed", () => {
    const b: BoardContent = { columns: [], views: [], activeViewId: null };
    materializeIssues(b, source, [issue]);
    expect(materializeIssues(b, source, [issue]).changed).toBe(false);
    const gone = materializeIssues(b, source, []);
    expect(gone.changed).toBe(true);
    expect(gone.removed).toBe(1);
    expect(b.columns[0]!.cards.length).toBe(0);
  });


  test("git issue moves between open columns do not create repeated writebacks", () => {
    const b: BoardContent = { columns: [], views: [], activeViewId: null };
    materializeIssues(b, source, [issue]);
    const card = b.columns[0]!.cards[0]!;
    expect(pendingIssueWriteback(source, card, "In Progress")).toBeNull();
    expect(pendingIssueWriteback(source, card, "Done")?.targetColumn).toBe("Done");

    // Remote content edits still flow into the user's chosen open lane; the
    // lane itself is not reset merely because upstream only knows "open".
    const progress = { id: "progress", title: "In Progress", color: 1, cards: [card] };
    b.columns[0]!.cards = [];
    b.columns.push(progress);
    materializeIssues(b, source, [{ ...issue, title: "Crash updated" }]);
    expect(card.title).toBe("Crash updated");
    expect(progress.cards[0]?.id).toBe(card.id);
  });

  test("custom status mapping wins over defaults", () => {
    const custom = { ...source, statusColumns: { open: "Backlog", closed: "Released" } };
    expect(columnForIssue(custom, issue)).toBe("Backlog");
    expect(columnForIssue(custom, { ...issue, state: "closed" })).toBe("Released");
  });
});

describe("workspace sync document codec", () => {
  test("documents round-trip through markdown as the canonical sync text", () => {
    const doc = { blocks: [
      { id: "h", kind: "h2", spans: [{ text: "Title", style: {} }] },
      { id: "p", kind: "paragraph", spans: [{ text: "hello ", style: {} }, { text: "bold", style: { weight: 700 } }] },
    ] } as unknown as Doc;
    const text = contentToSyncText("doc", doc);
    expect(text).toContain("## Title");
    expect(text).toContain("**bold**");
    const back = syncTextToContent("doc", text) as Doc;
    expect(back.blocks.length).toBeGreaterThanOrEqual(2);
    expect(back.blocks[0]!.kind).toBe("h2");
  });

  test("non-documents round-trip as versioned JSON", () => {
    const payload = { columns: [{ id: "c", title: "A", color: 0, cards: [] }] };
    const text = contentToSyncText("board", payload);
    expect(syncTextToContent("board", text)).toEqual(payload);
  });

  test("manifest validation requires the salticus format", () => {
    expect(parseSyncManifest("{}")).toBeNull();
    expect(parseSyncManifest(JSON.stringify({ format: "salticus-workspace", version: 1, rootOrder: [], pages: [] }))).toBeTruthy();
  });
});

describe("confluence markdown conversion", () => {
  test("headings, lists, code, and inline marks become storage html", () => {
    const html = markdownToConfluenceStorage("# Hello\n\n- **bold**\n- `code`\n\n```ts\nconst x = 1;\n```");
    expect(html).toContain("<h1>Hello</h1>");
    expect(html).toContain("<strong>bold</strong>");
    expect(html).toContain("<code>code</code>");
    expect(html).toContain("const x = 1;");
  });
});

describe("workspace sync planner", () => {
  const file = (path: string, text: string, pageId = "p1"): PlanInputFile => ({ path, text, hash: `h:${text}`, pageId });
  const map = (...files: PlanInputFile[]) => new Map(files.map(f => [f.path, f]));

  test("first sync uploads local-only files and downloads remote-only files", () => {
    const plan = planSynchronization(
      map(file("a.md", "local")),
      map(file("b.md", "remote")),
      undefined,
      100,
    );
    expect(plan.uploads.map(f => f.path)).toEqual(["a.md"]);
    expect(plan.downloads.map(f => f.path)).toEqual(["b.md"]);
    expect(plan.conflictCopies.length).toBe(0);
  });

  test("three-way baseline sends local changes up and remote changes down", () => {
    const prior = { files: {
      "up.md": { pageId: "p1", localHash: "h:old", remoteHash: "h:old" },
      "down.md": { pageId: "p2", localHash: "h:old", remoteHash: "h:old" },
    } };
    const plan = planSynchronization(
      map(file("up.md", "new-local"), file("down.md", "old", "p2")),
      map(file("up.md", "old"), file("down.md", "new-remote", "p2")),
      prior,
      100,
    );
    expect(plan.uploads.map(f => f.path)).toEqual(["up.md"]);
    expect(plan.downloads.map(f => f.path)).toEqual(["down.md"]);
  });

  test("both-sided changes preserve local text as a conflict copy and choose remote", () => {
    const prior = { files: { "x.md": { pageId: "p1", localHash: "h:base", remoteHash: "h:base" } } };
    const plan = planSynchronization(
      map(file("x.md", "local-edit")),
      map(file("x.md", "remote-edit")),
      prior,
      100,
    );
    expect(plan.conflictCopies.length).toBe(1);
    expect(plan.conflictCopies[0]!.text).toBe("local-edit");
    expect(plan.conflictCopies[0]!.conflictPath).toContain(".salticus/conflicts/");
    expect(plan.downloads[0]!.text).toBe("remote-edit");
  });

  test("unchanged deleted files propagate deletions in both directions", () => {
    const prior = { files: {
      "gone-remote.md": { pageId: "p1", localHash: "h:same", remoteHash: "h:same" },
      "gone-local.md": { pageId: "p2", localHash: "h:same", remoteHash: "h:same" },
    } };
    const plan = planSynchronization(
      map(file("gone-remote.md", "same")),
      map(file("gone-local.md", "same")),
      prior,
      100,
    );
    expect(plan.deleteLocalPaths).toEqual(["gone-remote.md"]);
    expect(plan.remoteDeletes).toEqual(["gone-local.md"]);
  });


  test("markdown folder index files become their synthetic directory page", () => {
    const pages = inferredManifestPagesForDownloads([
      { path: "Manual.md" },
      { path: "Manual/Sub.md" },
      { path: "Manual/Sub/Nested.md" },
    ], new Set(), 123);
    const manual = pages.filter(p => p.title === "Manual");
    const sub = pages.filter(p => p.title === "Sub");
    const nested = pages.find(p => p.title === "Nested")!;
    expect(manual).toHaveLength(1);
    expect(sub).toHaveLength(1);
    expect(manual[0]!.id.startsWith("page_sync_dir_")).toBe(true);
    expect(manual[0]!.path).toBe("Manual.md");
    expect(sub[0]!.parentId).toBe(manual[0]!.id);
    expect(nested.parentId).toBe(sub[0]!.id);
  });

  test("unmanifested downloaded markdown gets a deterministic inferred page id", () => {
    const pages = inferredManifestPagesForDownloads([{ path: "Notes/External Note.md" }, { path: "package.json" }], new Set(), 123);
    expect(pages.length).toBe(2);
    const note = pages.find(p => p.title === "External Note")!;
    const dir = pages.find(p => p.title === "Notes")!;
    expect(note.type).toBe("doc");
    expect(note.parentId).toBe(dir.id);
    expect(dir.children).toEqual([note.id]);
    expect(note.id.startsWith("page_sync_")).toBe(true);
    const again = inferredManifestPagesForDownloads([{ path: "Notes/External Note.md" }], new Set(), 456);
    expect(again.find(p => p.title === "External Note")!.id).toBe(note.id);
  });
});
