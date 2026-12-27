import { describe, expect, test } from "bun:test";
import { newColumn, type BoardContent } from "../../src/board/model";
import { columnForIssue, markCardSynchronized, materializeIssues, pendingIssueWriteback, type ExternalIssue } from "../../src/plugins/builtin/cloud-sync/issues";
import type { IssueSource } from "../../src/plugins/builtin/cloud-sync/types";

function source(provider: IssueSource["provider"] = "github"): IssueSource {
  return {
    id: "src1", provider, label: provider, project: provider === "jira" ? "project=ABC" : "owner/repo",
    enabled: true, createdAt: 1, defaultColumn: "To Do",
  };
}

function board(): BoardContent {
  return { columns: [newColumn("To Do", 0), newColumn("In Progress", 1), newColumn("Done", 3)], views: [], activeViewId: null };
}

function issue(overrides: Partial<ExternalIssue> = {}): ExternalIssue {
  return {
    provider: "github", sourceId: "src1", issueId: "42", key: "#42",
    title: "Upstream title", body: "upstream body", url: "https://example.test/42",
    state: "open", labels: ["bug"], assignee: "octo", updatedAt: "2026-01-01T00:00:00Z",
    ...overrides,
  };
}

function materializeCleanCard(b: BoardContent, src = source(), i = issue()) {
  materializeIssues(b, src, [i]);
  const card = b.columns.flatMap(c => c.cards).find(c => c.external?.issueId === i.issueId)!;
  return card;
}

describe("issue kanban materialization", () => {
  test("imports upstream issues once and refreshes clean cards", () => {
    const b = board();
    const src = source();
    const first = materializeIssues(b, src, [issue()]);
    expect(first.changed).toBe(true);
    expect(b.columns[0]!.cards).toHaveLength(1);
    const card = b.columns[0]!.cards[0]!;
    expect(card.external?.key).toBe("#42");
    const second = materializeIssues(b, src, [issue()]);
    expect(second.changed).toBe(false);
    expect(b.columns.flatMap(c => c.cards)).toHaveLength(1);

    materializeIssues(b, src, [issue({ title: "Renamed upstream", body: "new body" })]);
    expect(card.title).toBe("Renamed upstream");
    expect(card.desc).toBe("new body");
  });

  test("a clean github card follows an upstream close into Done", () => {
    const b = board();
    const src = source();
    const card = materializeCleanCard(b, src);
    materializeIssues(b, src, [issue({ state: "closed" })]);
    expect(b.columns[2]!.cards.map(c => c.id)).toContain(card.id);
    expect(card.external?.state).toBe("closed");
    expect(pendingIssueWriteback(src, card, "Done")).toBeNull();
  });

  test("moving a github card between two open lanes is local organization, not a writeback", () => {
    const b = board();
    const src = source();
    const card = materializeCleanCard(b, src);
    b.columns[0]!.cards = [];
    b.columns[1]!.cards.push(card);
    expect(pendingIssueWriteback(src, card, "In Progress")).toBeNull();
    const result = materializeIssues(b, src, [issue()]);
    expect(result.changed).toBe(false);
    expect(b.columns[1]!.cards.map(c => c.id)).toContain(card.id);
  });

  test("moving a github card to Done produces exactly one close writeback", () => {
    const b = board();
    const src = source();
    const card = materializeCleanCard(b, src);
    b.columns[0]!.cards = [];
    b.columns[2]!.cards.push(card);
    const pending = pendingIssueWriteback(src, card, "Done");
    expect(pending).toMatchObject({ issueId: "42", targetColumn: "Done" });
    expect(pending?.title).toBeUndefined();

    // Simulate a successful upstream close, then verify the projection is clean.
    card.external!.state = "closed";
    markCardSynchronized(card);
    expect(pendingIssueWriteback(src, card, "Done")).toBeNull();
    materializeIssues(b, src, [issue({ state: "closed" })]);
    expect(b.columns[2]!.cards.map(c => c.id)).toContain(card.id);
  });

  test("local content edits are preserved over remote refreshes until writeback", () => {
    const b = board();
    const src = source();
    const card = materializeCleanCard(b, src);
    card.title = "Local edit";
    card.tags = ["local"];
    const result = materializeIssues(b, src, [issue({ title: "Remote changed", body: "remote changed" })]);
    expect(result.changed).toBe(false);
    expect(card.title).toBe("Local edit");
    const pending = pendingIssueWriteback(src, card, columnForIssue(src, issue()));
    expect(pending).toMatchObject({ title: "Local edit", labels: ["local"] });
    // Per-field hashes avoid pushing an unchanged Jira/Git body back upstream
    // when the user only edited the title or labels.
    expect(pending?.body).toBeUndefined();
  });


  test("adopts a cloud-synced projection when the same upstream issue has a different local source id", () => {
    const b = board();
    const firstSource = source();
    const card = materializeCleanCard(b, firstSource);
    const secondSource = { ...source(), id: "src-other-device" };
    const result = materializeIssues(b, secondSource, [{ ...issue(), sourceId: "src-other-device" }]);
    expect(result.matched).toBe(1);
    expect(b.columns.flatMap(c => c.cards)).toHaveLength(1);
    expect(card.external?.sourceId).toBe("src-other-device");
  });

  test("vanished issues remove clean projections but preserve dirty ones", () => {
    const b = board();
    const src = source();
    materializeIssues(b, src, [issue(), issue({ issueId: "43", key: "#43", title: "Dirty" })]);
    const cards = b.columns.flatMap(c => c.cards);
    const clean = cards.find(c => c.external?.issueId === "42")!;
    const dirty = cards.find(c => c.external?.issueId === "43")!;
    dirty.title = "Dirty local edit";
    const result = materializeIssues(b, src, []);
    expect(result.removed).toBe(1);
    expect(b.columns.flatMap(c => c.cards).some(c => c.id === clean.id)).toBe(false);
    expect(b.columns.flatMap(c => c.cards).some(c => c.id === dirty.id)).toBe(true);
  });

  test("jira columns are status projections and lane moves are writebacks", () => {
    const b = board();
    const src = source("jira");
    const ji = issue({ provider: "jira", issueId: "10001", key: "ABC-1", state: "To Do", url: "https://jira.example/browse/ABC-1" });
    const card = materializeCleanCard(b, src, ji);
    b.columns[0]!.cards = [];
    b.columns[1]!.cards.push(card);
    expect(pendingIssueWriteback(src, card, "In Progress")).toMatchObject({ targetColumn: "In Progress" });

    // Even without local movement, a remote status change moves the card.
    b.columns[1]!.cards = [];
    b.columns[0]!.cards.push(card);
    materializeIssues(b, src, [{ ...ji, state: "In Progress" }]);
    expect(b.columns[1]!.cards.map(c => c.id)).toContain(card.id);
  });
});
