import type { Api, RemoteFileEntry, RemoteFileStore, OAuthTokens } from "../types";
import { httpBytes, httpJson, qs } from "../http";
import { asArray, asRecord, joinRemote, normalizeRemotePath, numberProp, stringProp } from "../util";

function dropboxPath(path: string): string {
  const p = normalizeRemotePath(path);
  return p ? `/${p}` : "";
}

function isDropboxNotFound(e: unknown): boolean {
  const msg = String((e as Error)?.message ?? e);
  return /path\/not_found|not_found|notFound/.test(msg) || msg.includes("(409)");
}

export class DropboxStore implements RemoteFileStore {
  readonly kind = "dropbox" as const;
  readonly label = "Dropbox";
  constructor(private api: Api, private tokens: OAuthTokens, private root: string) {}

  private auth(): Record<string, string> {
    return { authorization: `Bearer ${this.tokens.accessToken}` };
  }

  private full(path: string): string {
    return dropboxPath(joinRemote(this.root, path));
  }

  async list(): Promise<RemoteFileEntry[]> {
    const out: RemoteFileEntry[] = [];
    const rootPath = dropboxPath(normalizeRemotePath(this.root));
    const scan = async (cursor?: string): Promise<void> => {
      const url = cursor ? "https://api.dropboxapi.com/2/files/list_folder/continue" : "https://api.dropboxapi.com/2/files/list_folder";
      const body = cursor ? { cursor } : { path: rootPath, recursive: true, include_deleted: false, limit: 2000 };
      const raw = asRecord(await httpJson(this.api, url, {
        method: "POST",
        headers: { ...this.auth(), "content-type": "application/json" },
        body: JSON.stringify(body),
      }));
      asArray(raw.entries).forEach(e => {
        const r = asRecord(e);
        const lower = stringProp(r, "path_lower");
        const display = stringProp(r, "path_display") || lower;
        const rootLower = rootPath.toLowerCase();
        // path_lower is only for prefix matching. Using it as the sync path
        // would erase filename case and make every mixed-case note look like
        // a delete+add pair on each pass.
        const rel = lower.startsWith(rootLower) ? display.slice(rootLower.length).replace(/^\//, "") : display.replace(/^\//, "");
        if (!rel) return;
        out.push({
          path: rel,
          id: stringProp(r, "id") || undefined,
          rev: stringProp(r, "rev") || undefined,
          hash: stringProp(r, "content_hash") || undefined,
          size: numberProp(r, "size", 0),
          modifiedAt: stringProp(r, "server_modified") ? Date.parse(stringProp(r, "server_modified")) : undefined,
          isDir: stringProp(r, ".tag") === "folder",
        });
      });
      if (raw.has_more === true) await scan(stringProp(raw, "cursor"));
    };
    try {
      await scan();
    } catch (e) {
      if (!isDropboxNotFound(e)) throw e;
    }
    return out.filter(e => !e.isDir);
  }

  async read(path: string): Promise<{ bytes: Uint8Array; entry?: RemoteFileEntry } | null> {
    try {
      const res = await httpBytes(this.api, "https://content.dropboxapi.com/2/files/download", {
        method: "POST",
        headers: { ...this.auth(), "dropbox-api-arg": JSON.stringify({ path: this.full(path) }) },
      });
      let entry: RemoteFileEntry | undefined;
      try {
        const meta = asRecord(JSON.parse(res.headers["dropbox-api-result"] ?? "{}"));
        entry = { path, rev: stringProp(meta, "rev") || undefined, hash: stringProp(meta, "content_hash") || undefined, size: numberProp(meta, "size", 0) };
      } catch { entry = undefined; }
      return { bytes: res.bytes, entry };
    } catch (e) {
      if (String((e as Error).message).includes("(409)")) return null;
      throw e;
    }
  }

  private async ensureFolders(relFilePath: string): Promise<void> {
    const relParts = normalizeRemotePath(joinRemote(this.root, relFilePath)).split("/").filter(Boolean).slice(0, -1);
    let cur = "";
    for (let i = 0; i < relParts.length; i++) {
      cur = joinRemote(cur, relParts[i]!);
      try {
        await httpJson(this.api, "https://api.dropboxapi.com/2/files/create_folder_v2", {
          method: "POST",
          headers: { ...this.auth(), "content-type": "application/json" },
          body: JSON.stringify({ path: dropboxPath(cur), autorename: false }),
        });
      } catch (e) {
        if (!/conflict|not_found/.test(String((e as Error).message))) throw e;
      }
    }
  }

  async write(path: string, bytes: Uint8Array): Promise<RemoteFileEntry> {
    await this.ensureFolders(path);
    const raw = asRecord(await httpJson(this.api, "https://content.dropboxapi.com/2/files/upload", {
      method: "POST",
      headers: {
        ...this.auth(),
        "content-type": "application/octet-stream",
        "dropbox-api-arg": JSON.stringify({ path: this.full(path), mode: "overwrite", autorename: false, mute: true }),
      },
      body: bytes,
    }));
    return { path, id: stringProp(raw, "id") || undefined, rev: stringProp(raw, "rev") || undefined, hash: stringProp(raw, "content_hash") || undefined, size: bytes.length };
  }

  async delete(path: string): Promise<void> {
    try {
      await httpJson(this.api, "https://api.dropboxapi.com/2/files/delete_v2", {
        method: "POST",
        headers: { ...this.auth(), "content-type": "application/json" },
        body: JSON.stringify({ path: this.full(path) }),
      });
    } catch (e) {
      if (!isDropboxNotFound(e)) throw e;
    }
  }
}

export class OneDriveStore implements RemoteFileStore {
  readonly kind = "onedrive" as const;
  readonly label = "OneDrive";
  constructor(private api: Api, private tokens: OAuthTokens, private root: string) {}

  private auth(): Record<string, string> {
    return { authorization: `Bearer ${this.tokens.accessToken}` };
  }

  private absoluteItemUrl(fullPath = "", suffix = ""): string {
    const p = normalizeRemotePath(fullPath);
    const encoded = p.split("/").map(encodeURIComponent).join("/");
    return `https://graph.microsoft.com/v1.0/me/drive/root${p ? `:/${encoded}:` : ""}${suffix}`;
  }

  private itemUrl(path = "", suffix = ""): string {
    return this.absoluteItemUrl(joinRemote(this.root, path), suffix);
  }

  private relFromApiPath(parentPath: string): string {
    const marker = "/drive/root:";
    const i = parentPath.indexOf(marker);
    const full = i >= 0 ? decodeURIComponent(parentPath.slice(i + marker.length)) : parentPath;
    const root = normalizeRemotePath(this.root).toLowerCase();
    let rel = full.replace(/^\//, "");
    if (root && rel.toLowerCase().startsWith(root)) rel = rel.slice(root.length).replace(/^\//, "");
    return normalizeRemotePath(rel);
  }

  async list(): Promise<RemoteFileEntry[]> {
    const out: RemoteFileEntry[] = [];
    const scan = async (path: string): Promise<void> => {
      let url: string | undefined = `${this.itemUrl(path, "/children")}${qs({ $select: "id,name,size,file,folder,lastModifiedDateTime,parentReference" })}`;
      while (url) {
        const raw = asRecord(await httpJson(this.api, url, { headers: this.auth() }));
        const values = asArray(raw.value);
        for (let i = 0; i < values.length; i++) {
          const r = asRecord(values[i]);
          const parent = stringProp(asRecord(r.parentReference), "path");
          const base = this.relFromApiPath(parent);
          const name = stringProp(r, "name");
          const rel = joinRemote(base, name);
          const folder = asRecord(r.folder);
          if (Object.keys(folder).length) {
            await scan(rel);
          } else {
            const file = asRecord(r.file);
            const hashes = asRecord(file.hashes);
            out.push({
              path: rel,
              id: stringProp(r, "id") || undefined,
              hash: stringProp(hashes, "quickXorHash") || stringProp(hashes, "sha256Hash") || undefined,
              size: numberProp(r, "size", 0),
              modifiedAt: stringProp(r, "lastModifiedDateTime") ? Date.parse(stringProp(r, "lastModifiedDateTime")) : undefined,
            });
          }
        }
        url = stringProp(raw, "@odata.nextLink") || undefined;
      }
    };
    try {
      await scan("");
    } catch (e) {
      if (!String((e as Error).message).includes("(404)")) throw e;
    }
    return out;
  }

  async read(path: string): Promise<{ bytes: Uint8Array; entry?: RemoteFileEntry } | null> {
    try {
      const res = await httpBytes(this.api, this.itemUrl(path, "/content"), { headers: this.auth() });
      return { bytes: res.bytes, entry: { path, size: res.bytes.length } };
    } catch (e) {
      if (String((e as Error).message).includes("(404)")) return null;
      throw e;
    }
  }

  private async ensureFolders(relFilePath: string): Promise<void> {
    const parts = normalizeRemotePath(joinRemote(this.root, relFilePath)).split("/").filter(Boolean).slice(0, -1);
    let cur = "";
    for (let i = 0; i < parts.length; i++) {
      const name = parts[i]!;
      const parent = cur;
      cur = joinRemote(cur, name);
      try {
        await httpJson(this.api, this.absoluteItemUrl(parent, "/children"), {
          method: "POST",
          headers: { ...this.auth(), "content-type": "application/json" },
          body: JSON.stringify({ name, folder: {}, "@microsoft.graph.conflictBehavior": "fail" }),
        });
      } catch (e) {
        const msg = String((e as Error).message);
        if (!/409|nameAlreadyExists|resourceAlreadyExists/i.test(msg)) throw e;
      }
    }
  }

  async write(path: string, bytes: Uint8Array): Promise<RemoteFileEntry> {
    await this.ensureFolders(path);
    if (bytes.length <= 4 * 1024 * 1024) {
      const raw = asRecord(await httpJson(this.api, this.itemUrl(path, "/content"), {
        method: "PUT",
        headers: { ...this.auth(), "content-type": "application/octet-stream" },
        body: bytes,
      }));
      return { path, id: stringProp(raw, "id") || undefined, size: bytes.length, hash: stringProp(asRecord(asRecord(raw.file).hashes), "quickXorHash") || undefined };
    }
    const session = asRecord(await httpJson(this.api, this.itemUrl(path, "/createUploadSession"), {
      method: "POST",
      headers: { ...this.auth(), "content-type": "application/json" },
      body: JSON.stringify({ item: { "@microsoft.graph.conflictBehavior": "replace" } }),
    }));
    const uploadUrl = stringProp(session, "uploadUrl");
    if (!uploadUrl) throw new Error("OneDrive did not return an upload session URL");
    const chunkSize = 320 * 1024 * 16;
    let last: Record<string, unknown> = {};
    for (let start = 0; start < bytes.length; start += chunkSize) {
      const end = Math.min(bytes.length, start + chunkSize);
      const part = bytes.slice(start, end);
      last = asRecord(await httpJson(this.api, uploadUrl, {
        method: "PUT",
        headers: {
          "content-type": "application/octet-stream",
          "content-length": String(part.length),
          "content-range": `bytes ${start}-${end - 1}/${bytes.length}`,
        },
        body: part,
      }));
    }
    return { path, id: stringProp(last, "id") || undefined, size: bytes.length, hash: stringProp(asRecord(asRecord(last.file).hashes), "quickXorHash") || undefined };
  }

  async delete(path: string): Promise<void> {
    try {
      await httpJson(this.api, this.itemUrl(path), { method: "DELETE", headers: this.auth() });
    } catch (e) {
      if (!String((e as Error).message).includes("(404)")) throw e;
    }
  }
}
