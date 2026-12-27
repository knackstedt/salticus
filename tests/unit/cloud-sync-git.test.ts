import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { GitStore } from "../../src/plugins/builtin/cloud-sync/providers/git";

const temps: string[] = [];

function repo(): string {
  const dir = mkdtempSync(join(tmpdir(), "salticus-gitstore-test-"));
  temps.push(dir);
  execFileSync("git", ["-C", dir, "init", "-q"]);
  execFileSync("git", ["-C", dir, "config", "user.email", "test@example.com"]);
  execFileSync("git", ["-C", dir, "config", "user.name", "Test"]);
  return dir;
}

afterEach(() => {
  while (temps.length) rmSync(temps.pop()!, { recursive: true, force: true });
});

describe("git remote store", () => {
  test("reads, writes, lists, and commits only the configured subdirectory", async () => {
    const dir = repo();
    const store = new GitStore(dir, undefined, "Salticus");
    await store.prepare();
    await store.write("docs/a.md", new TextEncoder().encode("hello"));
    await store.write(".salticus/assets/0123456789abcdef01234567.png", new Uint8Array([1, 2, 3]));
    expect(new TextDecoder().decode((await store.read("docs/a.md"))!.bytes)).toBe("hello");
    expect((await store.list()).map(e => e.path)).toEqual([".salticus/assets/0123456789abcdef01234567.png", "docs/a.md"]);
    // A pre-staged unrelated user change must remain staged, not be folded
    // into the sync commit.
    execFileSync("sh", ["-c", `printf base > ${JSON.stringify(join(dir, "user.txt"))}`]);
    execFileSync("git", ["-C", dir, "add", "user.txt"]);
    execFileSync("git", ["-C", dir, "commit", "-qm", "user base"]);
    execFileSync("sh", ["-c", `printf edited > ${JSON.stringify(join(dir, "user.txt"))}`]);
    execFileSync("git", ["-C", dir, "add", "user.txt"]);
    await store.finalize("test sync");
    const committed = execFileSync("git", ["-C", dir, "show", "--name-only", "--format=", "HEAD"], { encoding: "utf8" }).trim().split(/\n/).filter(Boolean);
    expect(committed).toEqual(["Salticus/.salticus/assets/0123456789abcdef01234567.png", "Salticus/docs/a.md"]);
    const stillStaged = execFileSync("git", ["-C", dir, "diff", "--cached", "--name-only"], { encoding: "utf8" }).trim().split(/\n/).filter(Boolean);
    expect(stillStaged).toEqual(["user.txt"]);
    await store.delete("docs/a.md");
    expect(await store.read("docs/a.md")).toBeNull();
    await store.finalize("test delete");
    expect(execFileSync("git", ["-C", dir, "ls-files", "Salticus/docs/a.md"], { encoding: "utf8" }).trim()).toBe("");
  });

  test("finalizes externally edited or already-staged sync files left by an interrupted pass", async () => {
    const dir = repo();
    const store = new GitStore(dir, undefined, "Salticus");
    await store.prepare();
    await store.write("docs/a.md", new TextEncoder().encode("hello"));
    await store.finalize("initial");
    execFileSync("sh", ["-c", `printf external > ${JSON.stringify(join(dir, "Salticus/docs/external.md"))}`]);
    await store.finalize("retry external");
    let committed = execFileSync("git", ["-C", dir, "show", "--name-only", "--format=", "HEAD"], { encoding: "utf8" }).trim().split(/\n/).filter(Boolean);
    expect(committed).toEqual(["Salticus/docs/external.md"]);
    execFileSync("git", ["-C", dir, "rm", "-q", "Salticus/docs/external.md"]);
    await store.finalize("retry delete");
    committed = execFileSync("git", ["-C", dir, "show", "--name-only", "--format=", "HEAD"], { encoding: "utf8" }).trim().split(/\n/).filter(Boolean);
    expect(committed).toEqual(["Salticus/docs/external.md"]);
    expect(execFileSync("git", ["-C", dir, "status", "--porcelain", "--", "Salticus"], { encoding: "utf8" }).trim()).toBe("");
  });
});
