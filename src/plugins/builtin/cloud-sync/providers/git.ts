import { execFile } from "node:child_process";
import { mkdir, readdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { promisify } from "node:util";
import type { RemoteFileEntry, RemoteFileStore } from "../types";
import { normalizeRemotePath, sha256Bytes } from "../util";

const execFileAsync = promisify(execFile);

interface RunResult { code: number; stdout: string; stderr: string }

async function run(cmd: string, args: string[], cwd?: string): Promise<RunResult> {
  try {
    const out = await execFileAsync(cmd, args, { cwd, encoding: "utf8", maxBuffer: 32 * 1024 * 1024 });
    return { code: 0, stdout: String(out.stdout), stderr: String(out.stderr) };
  } catch (e) {
    const x = e as { code?: number; stdout?: string; stderr?: string; message?: string };
    if (typeof x.code === "number") return { code: x.code, stdout: String(x.stdout ?? ""), stderr: String(x.stderr ?? "") };
    throw new Error(x.message ?? String(e));
  }
}

async function ensureRepo(path: string, remoteUrl?: string): Promise<void> {
  await mkdir(path, { recursive: true });
  const inside = await run("git", ["-C", path, "rev-parse", "--is-inside-work-tree"]);
  if (inside.code === 0) {
    // Git commands accept any subdirectory inside a worktree, but pathspecs
    // are then relative to the real repository root rather than this path.
    // Requiring the worktree root keeps the sync scope explicit and prevents
    // accidentally committing sibling files outside the configured folder.
    const top = await run("git", ["-C", path, "rev-parse", "--show-toplevel"]);
    const configured = await realpath(path).catch(() => path);
    const actual = await realpath(top.stdout.trim()).catch(() => top.stdout.trim());
    if (top.code !== 0 || actual !== configured) {
      throw new Error(`${path} is inside a git worktree but is not its root; configure the repository root and use remotePath for a subdirectory`);
    }
    return;
  }
  const entries = await readdir(path).catch(() => []);
  if (entries.length && !remoteUrl) throw new Error(`${path} is not a git repository`);
  if (!entries.length && remoteUrl) {
    const parent = dirname(path);
    const base = path.split(/[\\/]/).pop() ?? "repo";
    await mkdir(parent, { recursive: true });
    await rm(path, { recursive: true, force: true });
    const clone = await run("git", ["clone", remoteUrl, join(parent, base)]);
    if (clone.code !== 0) throw new Error(`git clone failed: ${clone.stderr || clone.stdout}`);
    return;
  }
  const init = await run("git", ["-C", path, "init"]);
  if (init.code !== 0) throw new Error(`git init failed: ${init.stderr}`);
  if (remoteUrl) {
    const rem = await run("git", ["-C", path, "remote", "add", "origin", remoteUrl]);
    if (rem.code !== 0 && !/already exists/i.test(rem.stderr)) throw new Error(`git remote add failed: ${rem.stderr}`);
  }
}

async function hasOrigin(path: string): Promise<boolean> {
  const r = await run("git", ["-C", path, "remote", "get-url", "origin"]);
  return r.code === 0 && !!r.stdout.trim();
}

export class GitStore implements RemoteFileStore {
  readonly kind = "git" as const;
  readonly label = "Git repository";

  constructor(private repoPath: string, private remoteUrl?: string, private subdir = "") {}

  private touched = new Set<string>();
  private stageable = new Set<string>();

  private gitPath(path: string): string {
    return normalizeRemotePath(joinRemoteSafe(this.subdir, path)) || ".";
  }

  private full(path: string): string {
    return join(this.repoPath, ...normalizeRemotePath(joinRemoteSafe(this.subdir, path)).split("/"));
  }

  private scopePathspec(): string {
    return normalizeRemotePath(this.subdir) || ".";
  }

  private stripScope(repoRel: string): string | null {
    const clean = normalizeRemotePath(repoRel);
    const scope = normalizeRemotePath(this.subdir);
    if (!scope) return clean;
    if (!clean.startsWith(`${scope}/`)) return null;
    return clean.slice(scope.length + 1);
  }

  private isSyncPath(rel: string): boolean {
    return rel.endsWith(".md") || rel === ".salticus/workspace.json" || /^\.salticus\/assets\/[a-f0-9]{24}\.png$/.test(rel) || /\.[A-Za-z0-9_-]+\.json$/.test(rel);
  }

  private async changedPaths(): Promise<string[]> {
    const scope = this.scopePathspec();
    const worktree = await run("git", ["-C", this.repoPath, "ls-files", "-z", "--deleted", "--modified", "--others", "--exclude-standard", "--", scope]);
    if (worktree.code !== 0) throw new Error(`git status scan failed: ${worktree.stderr || worktree.stdout}`);
    const staged = await run("git", ["-C", this.repoPath, "diff", "--cached", "--name-only", "-z", "--", scope]);
    if (staged.code !== 0) throw new Error(`git staged scan failed: ${staged.stderr || staged.stdout}`);
    return [...worktree.stdout.split("\0"), ...staged.stdout.split("\0")]
      .filter(Boolean)
      .map(p => this.stripScope(p))
      .filter((p): p is string => !!p && this.isSyncPath(p));
  }

  private async pushOrigin(): Promise<void> {
    if (!await hasOrigin(this.repoPath)) return;
    const push = await run("git", ["-C", this.repoPath, "push"]);
    if (push.code !== 0 && !/no upstream|set-upstream/i.test(push.stderr + push.stdout)) {
      throw new Error(`git push failed: ${push.stderr || push.stdout}`);
    }
    if (push.code !== 0) {
      const branch = await run("git", ["-C", this.repoPath, "branch", "--show-current"]);
      const name = branch.stdout.trim() || "main";
      const up = await run("git", ["-C", this.repoPath, "push", "-u", "origin", name]);
      if (up.code !== 0) throw new Error(`git push failed: ${up.stderr || up.stdout}`);
    }
  }

  async prepare(): Promise<void> {
    await ensureRepo(this.repoPath, this.remoteUrl);
    if (await hasOrigin(this.repoPath)) {
      const pull = await run("git", ["-C", this.repoPath, "pull", "--no-rebase", "--no-edit"]);
      if (pull.code !== 0 && !/no tracking information|couldn't find remote ref|no such ref/i.test(pull.stderr + pull.stdout)) {
        throw new Error(`git pull failed: ${pull.stderr || pull.stdout}`);
      }
    }
  }

  async finalize(message: string): Promise<void> {
    const discovered = await this.changedPaths();
    const candidates = [...new Set([...this.touched, ...this.stageable, ...discovered])].map(p => this.gitPath(p)).filter(Boolean);
    const touched: string[] = [];
    const addPaths: string[] = [];
    for (let i = 0; i < candidates.length; i++) {
      const p = candidates[i]!;
      const fsPath = join(this.repoPath, ...p.split("/").filter(seg => seg !== "."));
      const tracked = await run("git", ["-C", this.repoPath, "ls-files", "--error-unmatch", "--", p]);
      const inHead = await run("git", ["-C", this.repoPath, "ls-tree", "--name-only", "HEAD", "--", p]);
      // A delete can concern a file that was never tracked (for example a
      // scratch/uncommitted file in the working tree). It is already gone and
      // must not make the whole commit fail with "pathspec did not match".
      if (existsSync(fsPath) || tracked.code === 0 || !!inHead.stdout.trim()) touched.push(p);
      if (existsSync(fsPath) || tracked.code === 0) addPaths.push(p);
    }
    if (touched.length) {
      if (addPaths.length) {
        const add = await run("git", ["-C", this.repoPath, "add", "-A", "--", ...addPaths]);
        if (add.code !== 0) throw new Error(`git add failed: ${add.stderr}`);
      }
      const diff = await run("git", ["-C", this.repoPath, "diff", "--cached", "--quiet", "--", ...touched]);
      if (diff.code !== 0) {
        // --only restricts the commit to the exact files this sync wrote or
        // deleted. Plain `git commit` would also include unrelated user changes
        // that happened to be staged before synchronization started.
        const commit = await run("git", ["-C", this.repoPath, "commit", "-m", message, "--only", "--", ...touched]);
        if (commit.code !== 0 && !/nothing to commit/i.test(commit.stderr + commit.stdout)) {
          throw new Error(`git commit failed: ${commit.stderr || commit.stdout}`);
        }
      }
    }
    await this.pushOrigin();
    this.touched.clear();
    this.stageable.clear();
  }

  async list(): Promise<RemoteFileEntry[]> {
    const root = this.full("");
    const out: RemoteFileEntry[] = [];
    const scan = async (dir: string): Promise<void> => {
      const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
      for (let i = 0; i < entries.length; i++) {
        const e = entries[i]!;
        if (e.name === ".git") continue;
        const p = join(dir, e.name);
        if (e.isDirectory()) {
          await scan(p);
        } else if (e.isFile()) {
          const st = await stat(p);
          const rel = relative(root, p).replace(/\\/g, "/");
          if (this.isSyncPath(rel)) this.stageable.add(rel);
          out.push({ path: rel, size: st.size, modifiedAt: st.mtimeMs });
        }
      }
    };
    if (existsSync(root)) await scan(root);
    return out;
  }

  async read(path: string): Promise<{ bytes: Uint8Array; entry?: RemoteFileEntry } | null> {
    try {
      const bytes = new Uint8Array(await readFile(this.full(path)));
      return { bytes, entry: { path, size: bytes.length, hash: sha256Bytes(bytes) } };
    } catch (e) {
      if ((e as { code?: string }).code === "ENOENT") return null;
      throw e;
    }
  }

  async write(path: string, bytes: Uint8Array): Promise<RemoteFileEntry> {
    const p = this.full(path);
    await mkdir(dirname(p), { recursive: true });
    await writeFile(p, bytes);
    this.touched.add(normalizeRemotePath(path));
    return { path, size: bytes.length, hash: sha256Bytes(bytes) };
  }

  async delete(path: string): Promise<void> {
    await rm(this.full(path), { force: true });
    this.touched.add(normalizeRemotePath(path));
  }
}

function joinRemoteSafe(a: string, b: string): string {
  return [a, b].map(normalizeRemotePath).filter(Boolean).join("/");
}
