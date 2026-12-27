import { spawn } from "node:child_process";
import type { RemoteFileEntry, RemoteFileStore } from "../types";
import { asArray, asRecord, joinRemote, normalizeRemotePath, numberProp, stringProp } from "../util";

async function rclone(args: string[], input?: Uint8Array): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    const child = spawn("rclone", args, { stdio: [input ? "pipe" : "ignore", "pipe", "pipe"] });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout!.on("data", d => out.push(Buffer.from(d)));
    child.stderr!.on("data", d => err.push(Buffer.from(d)));
    child.on("error", (e) => {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") reject(new Error("rclone is not installed or is not on PATH — install rclone and configure a Proton Drive remote first"));
      else reject(e);
    });
    child.on("close", code => {
      if (code === 0) resolve(new Uint8Array(Buffer.concat(out)));
      else reject(new Error(`rclone ${args[0] ?? ""} failed: ${Buffer.concat(err).toString("utf8").trim()}`));
    });
    if (input) child.stdin!.end(Buffer.from(input));
  });
}

export class RcloneStore implements RemoteFileStore {
  readonly kind = "protondrive" as const;
  readonly label: string;
  constructor(private remote: string, private root: string) {
    this.label = `Proton Drive (rclone:${remote})`;
  }

  private full(path = ""): string {
    const p = joinRemote(this.root, path);
    return `${this.remote}:${p}`;
  }

  async list(): Promise<RemoteFileEntry[]> {
    let bytes: Uint8Array;
    try {
      bytes = await rclone(["lsjson", "-R", "--files-only", this.full("")]);
    } catch (e) {
      if (/directory not found|not found/i.test((e as Error).message)) return [];
      throw e;
    }
    const rows = asArray(JSON.parse(new TextDecoder().decode(bytes)));
    return rows.map(row => {
      const r = asRecord(row);
      return {
        path: normalizeRemotePath(stringProp(r, "Path")),
        hash: stringProp(asRecord(r.Hashes), "SHA-256") || undefined,
        size: numberProp(r, "Size", 0),
        modifiedAt: stringProp(r, "ModTime") ? Date.parse(stringProp(r, "ModTime")) : undefined,
      };
    }).filter(e => e.path);
  }

  async read(path: string): Promise<{ bytes: Uint8Array; entry?: RemoteFileEntry } | null> {
    try {
      const bytes = await rclone(["cat", this.full(path)]);
      return { bytes, entry: { path, size: bytes.length } };
    } catch (e) {
      if (/not found|doesn't exist/i.test((e as Error).message)) return null;
      throw e;
    }
  }

  async write(path: string, bytes: Uint8Array): Promise<RemoteFileEntry> {
    const dir = normalizeRemotePath(path).split("/").slice(0, -1).join("/");
    if (dir) await rclone(["mkdir", this.full(dir)]).catch(() => new Uint8Array());
    await rclone(["rcat", this.full(path)], bytes);
    return { path, size: bytes.length };
  }

  async delete(path: string): Promise<void> {
    try {
      await rclone(["deletefile", this.full(path)]);
    } catch (e) {
      if (!/not found|doesn't exist/i.test((e as Error).message)) throw e;
    }
  }
}
