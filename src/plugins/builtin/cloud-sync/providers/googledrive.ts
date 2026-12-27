import type { Api, OAuthTokens, RemoteFileEntry, RemoteFileStore } from "../types";
import { httpBytes, httpJson, qs } from "../http";
import { asArray, asRecord, joinRemote, normalizeRemotePath, numberProp, stringProp } from "../util";

const FOLDER_MIME = "application/vnd.google-apps.folder";
const ROOT_ALIAS = /^root$|^my drive$/i;

interface DriveFile {
  id: string;
  name: string;
  mimeType: string;
  md5?: string;
  size?: number;
  modifiedAt?: number;
  parents: string[];
}

export class GoogleDriveStore implements RemoteFileStore {
  readonly kind = "googledrive" as const;
  readonly label = "Google Drive";
  private idByPath = new Map<string, string>();
  private rootId = "root";

  constructor(private api: Api, private tokens: OAuthTokens, private root: string) {}

  private auth(): Record<string, string> {
    return { authorization: `Bearer ${this.tokens.accessToken}` };
  }

  private async driveList(query: string): Promise<DriveFile[]> {
    const scan = async (pageToken?: string): Promise<DriveFile[]> => {
      const raw = asRecord(await httpJson(this.api, `https://www.googleapis.com/drive/v3/files${qs({
        q: query,
        fields: "nextPageToken,files(id,name,mimeType,md5Checksum,size,modifiedTime,parents,trashed)",
        pageSize: 1000,
        pageToken,
        spaces: "drive",
      })}`, { headers: this.auth() }));
      const files: DriveFile[] = asArray(raw.files).map(f => {
        const r = asRecord(f);
        return {
          id: stringProp(r, "id"),
          name: stringProp(r, "name"),
          mimeType: stringProp(r, "mimeType"),
          md5: stringProp(r, "md5Checksum") || undefined,
          size: numberProp(r, "size", Number(stringProp(r, "size", "0")) || 0),
          modifiedAt: stringProp(r, "modifiedTime") ? Date.parse(stringProp(r, "modifiedTime")) : undefined,
          parents: asArray(r.parents).map(String),
        };
      }).filter(f => f.id);
      const next = stringProp(raw, "nextPageToken");
      return next ? files.concat(await scan(next)) : files;
    };
    return scan();
  }

  private async fileMeta(id: string): Promise<Record<string, unknown>> {
    return asRecord(await httpJson(this.api, `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(id)}${qs({ fields: "id,name,mimeType,parents" })}`, { headers: this.auth() }));
  }

  private async resolveRootId(): Promise<string> {
    const root = normalizeRemotePath(this.root);
    if (!root) return "root";
    if (/^[A-Za-z0-9_-]{20,}$/.test(root)) return root;
    if (ROOT_ALIAS.test(root)) return "root";
    return this.ensureFolderPath(root);
  }

  private async findChild(parentId: string, name: string, mime?: string): Promise<DriveFile | null> {
    const q = `'${parentId}' in parents and name='${name.replace(/'/g, "\\'")}' and trashed=false${mime ? ` and mimeType='${mime}'` : ""}`;
    const hits = await this.driveList(q);
    return hits[0] ?? null;
  }

  private async createFolder(parentId: string, name: string): Promise<string> {
    const raw = asRecord(await httpJson(this.api, `https://www.googleapis.com/drive/v3/files${qs({ fields: "id" })}`, {
      method: "POST",
      headers: { ...this.auth(), "content-type": "application/json" },
      body: JSON.stringify({ name, mimeType: FOLDER_MIME, parents: [parentId] }),
    }));
    return stringProp(raw, "id");
  }

  private async ensureFolderPath(path: string): Promise<string> {
    const parts = normalizeRemotePath(path).split("/").filter(Boolean);
    let parent = "root";
    let cur = "";
    for (let i = 0; i < parts.length; i++) {
      cur = joinRemote(cur, parts[i]!);
      const cached = this.idByPath.get(cur);
      if (cached) { parent = cached; continue; }
      let child = await this.findChild(parent, parts[i]!, FOLDER_MIME);
      if (!child) {
        const id = await this.createFolder(parent, parts[i]!);
        child = { id, name: parts[i]!, mimeType: FOLDER_MIME, parents: [parent] };
      }
      this.idByPath.set(cur, child.id);
      parent = child.id;
    }
    return parent;
  }

  async prepare(): Promise<void> {
    this.rootId = await this.resolveRootId();
  }

  async list(): Promise<RemoteFileEntry[]> {
    await this.prepare();
    const out: RemoteFileEntry[] = [];
    const scan = async (folderId: string, prefix: string): Promise<void> => {
      const files = await this.driveList(`'${folderId}' in parents and trashed=false`);
      for (let i = 0; i < files.length; i++) {
        const f = files[i]!;
        const rel = joinRemote(prefix, f.name);
        if (f.mimeType === FOLDER_MIME) {
          this.idByPath.set(rel, f.id);
          await scan(f.id, rel);
        } else {
          this.idByPath.set(rel, f.id);
          out.push({ path: rel, id: f.id, hash: f.md5, size: f.size, modifiedAt: f.modifiedAt });
        }
      }
    };
    await scan(this.rootId, "");
    return out;
  }

  private async ensureParent(filePath: string): Promise<{ parentId: string; name: string }> {
    const parts = normalizeRemotePath(filePath).split("/").filter(Boolean);
    const name = parts.pop() ?? "file";
    if (!parts.length) return { parentId: this.rootId, name };
    const folderPath = parts.join("/");
    const parentId = await this.ensureFolderPath(folderPath);
    return { parentId, name };
  }

  private async existingId(path: string): Promise<string | null> {
    const hit = this.idByPath.get(normalizeRemotePath(path));
    if (hit) return hit;
    await this.list().catch(() => []);
    return this.idByPath.get(normalizeRemotePath(path)) ?? null;
  }

  async read(path: string): Promise<{ bytes: Uint8Array; entry?: RemoteFileEntry } | null> {
    await this.prepare();
    const id = await this.existingId(path);
    if (!id) return null;
    try {
      const res = await httpBytes(this.api, `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(id)}?alt=media`, { headers: this.auth() });
      return { bytes: res.bytes, entry: { path, id, size: res.bytes.length } };
    } catch (e) {
      if (String((e as Error).message).includes("(404)")) return null;
      throw e;
    }
  }

  async write(path: string, bytes: Uint8Array): Promise<RemoteFileEntry> {
    await this.prepare();
    const clean = normalizeRemotePath(path);
    const existing = await this.existingId(clean);
    const { parentId, name } = await this.ensureParent(clean);
    const boundary = `salticus-${Date.now().toString(16)}-${Math.floor(Math.random() * 1e9).toString(16)}`;
    const meta: Record<string, unknown> = { name };
    if (!existing) meta.parents = [parentId];
    const head = `--${boundary}\r\ncontent-type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(meta)}\r\n--${boundary}\r\ncontent-type: application/octet-stream\r\n\r\n`;
    const tail = `\r\n--${boundary}--`;
    const body = Buffer.concat([Buffer.from(head, "utf8"), Buffer.from(bytes), Buffer.from(tail, "utf8")]);
    const url = existing
      ? `https://www.googleapis.com/upload/drive/v3/files/${encodeURIComponent(existing)}?uploadType=multipart&fields=id,md5Checksum,size,modifiedTime`
      : "https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,md5Checksum,size,modifiedTime";
    const raw = asRecord(await httpJson(this.api, url, {
      method: existing ? "PATCH" : "POST",
      headers: { ...this.auth(), "content-type": `multipart/related; boundary=${boundary}` },
      body: new Uint8Array(body),
    }));
    const id = stringProp(raw, "id") || existing || "";
    this.idByPath.set(clean, id);
    return { path: clean, id, hash: stringProp(raw, "md5Checksum") || undefined, size: numberProp(raw, "size", bytes.length), modifiedAt: stringProp(raw, "modifiedTime") ? Date.parse(stringProp(raw, "modifiedTime")) : undefined };
  }

  async delete(path: string): Promise<void> {
    await this.prepare();
    const id = await this.existingId(path);
    if (!id) return;
    await httpJson(this.api, `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(id)}`, { method: "DELETE", headers: this.auth() });
    this.idByPath.delete(normalizeRemotePath(path));
  }
}
