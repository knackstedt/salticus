// ============================================================================
// cloud-sync-smoke.ts — end-to-end MCP regression for the built-in cloud-sync
// plugin. Requires a running app instance with MCP writes enabled; use the
// same scratch XDG profile pattern as scripts/smoke.ts.
//
//   SALTICUS_PID=<pid> bun run scripts/cloud-sync-smoke.ts
// ============================================================================

import { $ } from "bun";
import { mkdtempSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";

const DRAFT = `${process.env.HOME}/.bun/bin/bun`;
const cwd = `${import.meta.dir}/..`;
const PID_ARGS = process.env.SALTICUS_PID ? ["--pid", process.env.SALTICUS_PID] : [];
let failures = 0;
function assert(cond: unknown, msg: string): void {
  if (!cond) throw new Error(msg);
}
async function mcp(tool: string, args: Record<string, unknown> = {}): Promise<any> {
  const r = await $`${DRAFT} run draft mcp call ${tool} ${JSON.stringify(args)} ${{ raw: PID_ARGS.join(" ") }}`.cwd(cwd).quiet().nothrow();
  const out = r.stdout.toString().trim();
  if (r.exitCode !== 0) throw new Error(`${tool} failed: ${r.stderr.toString() || out}`);
  try { return JSON.parse(out); } catch { return out; }
}
async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
  try { await fn(); console.log(`ok ${name}`); }
  catch (e) { failures++; console.error(`FAIL ${name}: ${e}`); }
}

const repo = mkdtempSync(join(tmpdir(), "salticus-cloud-git-"));
execFileSync("git", ["-C", repo, "init", "-q"]);
execFileSync("git", ["-C", repo, "config", "user.email", "smoke@example.com"]);
execFileSync("git", ["-C", repo, "config", "user.name", "Smoke"]);
let targetId = "";
let docId = "";
let boardId = "";
let viewId = "";
let issueId = "";

await check("configure git target through MCP", async () => {
  const t = await mcp("cloud-sync__upsert_target", { kind: "git", label: "Smoke Git", remotePath: "Salticus", repoPath: repo, interval: 0 });
  targetId = t.id;
  assert(targetId, `target id missing ${JSON.stringify(t)}`);
});

await check("two-way git sync uploads, downloads external edits, and commits", async () => {
  const p = await mcp("page_create", { title: "Cloud Smoke Doc", type: "doc", open: true });
  docId = p.id;
  await mcp("doc_write", { id: docId, markdown: "# Local hello\n\nlocal body" });
  const first = await mcp("cloud-sync__sync_target", { id: targetId });
  assert(String(first).includes("↑"), `unexpected first sync ${JSON.stringify(first)}`);
  const file = join(repo, "Salticus", "Cloud Smoke Doc.md");
  assert(existsSync(file), `synced markdown missing at ${file}`);
  assert(readFileSync(file, "utf8").includes("Local hello"), "uploaded markdown content mismatch");
  assert(existsSync(join(repo, "Salticus", ".salticus", "workspace.json")), "workspace manifest missing");
  const commits = execFileSync("git", ["-C", repo, "rev-list", "--count", "HEAD"], { encoding: "utf8" }).trim();
  assert(Number(commits) >= 1, "sync did not create a git commit");

  writeFileSync(file, "# External edit\n\nexternal body\n");
  await mcp("cloud-sync__sync_target", { id: targetId });
  const doc = await mcp("doc_read", { id: docId });
  const text = typeof doc === "string" ? doc : (doc.markdown ?? JSON.stringify(doc));
  assert(text.includes("External edit") && text.includes("external body"), `external markdown did not download: ${text}`);
});

await check("renames propagate as git file moves", async () => {
  await mcp("page_rename", { id: docId, newTitle: "Cloud Smoke Renamed" });
  await mcp("cloud-sync__sync_target", { id: targetId });
  assert(existsSync(join(repo, "Salticus", "Cloud Smoke Renamed.md")), "renamed markdown missing");
  assert(!existsSync(join(repo, "Salticus", "Cloud Smoke Doc.md")), "old markdown path still exists");
});

await check("filtered kanban views can be created, activated, inspected, and deleted through MCP", async () => {
  const p = await mcp("page_create", { title: "Cloud Smoke Board", type: "board", open: true });
  boardId = p.id;
  await Bun.sleep(300);
  const v = await mcp("cloud-sync__create_board_view", { boardPageId: boardId, title: "Local only", sources: "local", query: "" });
  viewId = v.id;
  assert(viewId, `view id missing ${JSON.stringify(v)}`);
  await mcp("open_page", { id: boardId });
  await Bun.sleep(300);
  const st = await mcp("board_state");
  assert(st.activeViewId === viewId, `view not active in live board ${JSON.stringify(st)}`);
  assert((st.views as any[])?.some(x => x.id === viewId && x.filter.sources?.includes("local")), `view missing in live board ${JSON.stringify(st.views)}`);
  const del = await mcp("cloud-sync__delete_board_view", { boardPageId: boardId, viewId });
  assert(String(del).includes("removed"), `delete view failed ${JSON.stringify(del)}`);
});

await check("issue source configuration lifecycle works without contacting upstream when disabled", async () => {
  const src = await mcp("cloud-sync__upsert_issue_source", {
    provider: "github", project: "owner/repo", label: "Smoke Issues", boardPageId: boardId,
    enabled: false, token: "dummy-not-used",
  });
  issueId = src.id;
  assert(issueId, `issue source id missing ${JSON.stringify(src)}`);
  const status = await mcp("cloud-sync__status");
  assert((status.issueSources as any[]).some(s => s.id === issueId), "issue source absent from status");
  const removed = await mcp("cloud-sync__remove_issue_source", { id: issueId, keepCards: true });
  assert(String(removed).includes("removed"), `remove issue source failed ${JSON.stringify(removed)}`);
});

await check("target removal keeps remote data intact", async () => {
  const removed = await mcp("cloud-sync__remove_target", { id: targetId });
  assert(String(removed).includes("removed"), `remove target failed ${JSON.stringify(removed)}`);
  assert(existsSync(join(repo, "Salticus", "Cloud Smoke Renamed.md")), "remote data removed with target");
});

await check("cleanup removes only the pages created by this harness", async () => {
  const ids = [docId, boardId].filter(Boolean);
  for (let i = 0; i < ids.length; i++) {
    await mcp("delete_page", { id: ids[i], hard: true });
  }
});

console.log(`cloud-smoke repo: ${repo}`);
if (failures) {
  console.error(`${failures} cloud smoke check(s) failed`);
  process.exit(1);
}
console.log("cloud smoke: all checks passed");
