import type { Api, RemoteFileEntry, RemoteFileStore } from "../types";
import { httpBytes, httpJson, qs } from "../http";
import { htmlToMarkdown } from "../../../../editor/htmlmd";
import { asArray, asRecord, basicAuth, joinRemote, normalizeRemotePath, numberProp, stringProp } from "../util";

function escHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function inlineHtml(md: string): string {
  let s = escHtml(md);
  s = s.replace(/`([^`]+)`/g, "<code>$1</code>");
  s = s.replace(/\[([^\]]+)\]\((https?:[^\s)]+)\)/g, "<a href=\"$2\">$1</a>");
  s = s.replace(/\*\*\*([^*]+)\*\*\*/g, "<strong><em>$1</em></strong>");
  s = s.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  s = s.replace(/\*([^*]+)\*/g, "<em>$1</em>");
  s = s.replace(/~~([^~]+)~~/g, "<del>$1</del>");
  return s;
}

export function markdownToConfluenceStorage(md: string): string {
  const lines = md.replace(/\r\n?/g, "\n").split("\n");
  const out: string[] = [];
  let inCode = false;
  let codeLang = "";
  let list: "-" | "1." | null = null;
  const closeList = () => {
    if (list) out.push(list === "-" ? "</ul>" : "</ol>");
    list = null;
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const fence = line.match(/^```\s*([\w-]*)\s*$/);
    if (fence) {
      if (inCode) {
        out.push("</code></pre>");
        inCode = false;
      } else {
        closeList();
        codeLang = fence[1] ?? "";
        out.push(`<pre><code${codeLang ? ` data-language="${escHtml(codeLang)}"` : ""}>`);
        inCode = true;
      }
      continue;
    }
    if (inCode) {
      out.push(`${escHtml(line)}\n`);
      continue;
    }
    const h = line.match(/^(#{1,6})\s+(.*)$/);
    if (h) {
      closeList();
      const level = Math.min(6, h[1]!.length);
      out.push(`<h${level}>${inlineHtml(h[2]!)}</h${level}>`);
      continue;
    }
    const bullet = line.match(/^\s*[-*]\s+(.*)$/);
    const numbered = line.match(/^\s*\d+[.)]\s+(.*)$/);
    if (bullet || numbered) {
      const kind = bullet ? "-" : "1.";
      if (list !== kind) {
        closeList();
        out.push(kind === "-" ? "<ul>" : "<ol>");
        list = kind;
      }
      out.push(`<li>${inlineHtml((bullet?.[1] ?? numbered?.[1])!)}</li>`);
      continue;
    }
    closeList();
    if (!line.trim()) continue;
    const quote = line.match(/^>\s?(.*)$/);
    if (quote) out.push(`<blockquote><p>${inlineHtml(quote[1]!)}</p></blockquote>`);
    else out.push(`<p>${inlineHtml(line)}</p>`);
  }
  if (inCode) out.push("</code></pre>");
  closeList();
  return out.join("");
}

export interface ConfluenceAuth {
  email?: string;
  apiToken?: string;
  bearerToken?: string;
}

const ATT_PREFIX = "salticus-source--";
const PATH_SEP = " ∕ ";

function encodeTitlePart(part: string): string {
  return encodeURIComponent(part).replace(/%20/g, " ");
}

/** Human-readable deterministic page title for a virtual sync path. The
 *  canonical machine mapping is carried by the attachment filename, so the
 *  title can use a Confluence-safe unicode separator. */
export function confluenceTitleForPath(path: string): string {
  const clean = normalizeRemotePath(path);
  if (clean === ".salticus/workspace.json") return "Salticus workspace manifest";
  const manifestSuffix = "/.salticus/workspace.json";
  if (clean.endsWith(manifestSuffix)) {
    const root = clean.slice(0, -manifestSuffix.length).split("/").map(encodeTitlePart).join(PATH_SEP);
    return `${root}${PATH_SEP}Workspace manifest`.slice(0, 240);
  }
  const noExt = clean.replace(/\.md$/i, "").replace(/\.json$/i, "");
  return noExt.split("/").map(encodeTitlePart).join(PATH_SEP).slice(0, 240) || "Salticus page";
}

function encodePathForAttachment(path: string): string {
  // Confluence attachment names are limited, so avoid expand-everything
  // percent encoding. Only escape characters that are structurally unsafe or
  // impossible in common filesystems/URLs. decodeURIComponent remains the
  // inverse and also understands legacy names written with full encoding.
  return Array.from(path).map(ch => {
    const cp = ch.codePointAt(0) ?? 0;
    if (ch === "%" || ch === "/" || ch === "\\" || ch === '"' || ch === ":" || ch === "?" || ch === "*" || ch === "<" || ch === ">" || ch === "|" || cp < 0x20) {
      return Array.from(new TextEncoder().encode(ch)).map(b => `%${b.toString(16).toUpperCase().padStart(2, "0")}`).join("");
    }
    return ch;
  }).join("");
}

export function confluenceAttachmentName(path: string, pageVersion?: number): string {
  const version = pageVersion ? `${pageVersion}--` : "";
  const name = `${ATT_PREFIX}${version}${encodePathForAttachment(normalizeRemotePath(path))}`;
  // Never truncate a percent-encoded filename: a cut escape sequence makes
  // the canonical source path undecodable and silently desynchronizes it.
  if (new TextEncoder().encode(name).length > 245) {
    throw new Error(`Confluence attachment path is too long after encoding: ${normalizeRemotePath(path)}`);
  }
  return name;
}

export function confluenceAttachmentInfo(name: string): { path: string; pageVersion?: number } | null {
  if (!name.startsWith(ATT_PREFIX)) return null;
  try {
    const rest = name.slice(ATT_PREFIX.length);
    const versioned = rest.match(/^(\d+)--(.+)$/);
    const encoded = versioned ? versioned[2]! : rest;
    return {
      path: normalizeRemotePath(decodeURIComponent(encoded)),
      pageVersion: versioned ? Number(versioned[1]) : undefined,
    };
  } catch { return null; }
}

function multipartAttachment(filename: string, bytes: Uint8Array): { body: Uint8Array; contentType: string } {
  const boundary = `salticus-${Date.now().toString(16)}-${Math.floor(Math.random() * 1e9).toString(16)}`;
  const head = `--${boundary}\r\ncontent-disposition: form-data; name="file"; filename="${filename.replace(/"/g, "_")}"\r\ncontent-type: application/octet-stream\r\n\r\n`;
  const tail = `\r\n--${boundary}\r\ncontent-disposition: form-data; name="minorEdit"\r\n\r\ntrue\r\n--${boundary}--\r\n`;
  return {
    body: new Uint8Array(Buffer.concat([Buffer.from(head, "utf8"), Buffer.from(bytes), Buffer.from(tail, "utf8")])),
    contentType: `multipart/form-data; boundary=${boundary}`,
  };
}

export class ConfluenceStore implements RemoteFileStore {
  readonly kind = "confluence" as const;
  readonly label = "Confluence";

  constructor(private api: Api, private baseUrl: string, private spaceKey: string, private authn: ConfluenceAuth, private parentPageId?: string, private root = "") {}

  private scoped(path: string): string {
    return joinRemote(this.root, path);
  }

  private unscoped(path: string): string | null {
    const clean = normalizeRemotePath(path);
    const root = normalizeRemotePath(this.root);
    if (!root) return clean;
    if (clean === root) return "";
    if (!clean.startsWith(`${root}/`)) return null;
    return clean.slice(root.length + 1);
  }

  private base(): string {
    return this.baseUrl.replace(/\/+$/, "");
  }

  private headers(): Record<string, string> {
    if (this.authn.bearerToken) return { authorization: `Bearer ${this.authn.bearerToken}` };
    if (this.authn.email && this.authn.apiToken) return { authorization: basicAuth(this.authn.email, this.authn.apiToken) };
    throw new Error("Confluence credentials are not configured");
  }

  private attachmentResults(page: Record<string, unknown>): Record<string, unknown>[] {
    const children = asRecord(page.children);
    const attachment = asRecord(children.attachment);
    return asArray(attachment.results).map(asRecord);
  }

  private async attachments(pageId: string): Promise<Record<string, unknown>[]> {
    const raw = asRecord(await this.request(`/wiki/rest/api/content/${encodeURIComponent(pageId)}/child/attachment${qs({ limit: 200 })}`));
    return asArray(raw.results).map(asRecord);
  }

  private syncAttachment(rows: Record<string, unknown>[], path?: string): Record<string, unknown> | null {
    let decoded: Array<{ row: Record<string, unknown>; path: string; pageVersion: number }> = [];
    rows.forEach(row => {
      const info = confluenceAttachmentInfo(stringProp(row, "filename") || stringProp(row, "title"));
      if (info) decoded.push({ row, path: info.path, pageVersion: info.pageVersion ?? 0 });
    });
    if (path) {
      const hits = decoded.filter(d => d.path === normalizeRemotePath(path)).sort((a, b) => b.pageVersion - a.pageVersion);
      return hits[0]?.row ?? null;
    }
    decoded = decoded.sort((a, b) => a.path.localeCompare(b.path) || b.pageVersion - a.pageVersion);
    return decoded[0]?.row ?? null;
  }

  private async downloadAttachment(pageId: string, attId: string): Promise<Uint8Array> {
    const res = await httpBytes(this.api, `${this.base()}/wiki/rest/api/content/${encodeURIComponent(pageId)}/child/attachment/${encodeURIComponent(attId)}/download`, { headers: this.headers() });
    return res.bytes;
  }

  private async uploadAttachment(pageId: string, path: string, bytes: Uint8Array, pageVersion: number): Promise<void> {
    const filename = confluenceAttachmentName(path, pageVersion);
    const mp = multipartAttachment(filename, bytes);
    const raw = asRecord(await httpJson(this.api, `${this.base()}/wiki/rest/api/content/${encodeURIComponent(pageId)}/child/attachment`, {
      method: "PUT",
      headers: { ...this.headers(), "x-atlassian-token": "nocheck", "content-type": mp.contentType },
      body: mp.body,
    }));
    let newId = stringProp(raw, "id");
    if (!newId) newId = stringProp(asRecord(asArray(raw.results)[0]), "id");
    // Versioned filenames make remote-edit detection possible, but they would
    // otherwise accumulate one stale snapshot per save. Remove older snapshots
    // for the same virtual path once the replacement exists.
    const rows = await this.attachments(pageId).catch(() => []);
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i]!;
      const info = confluenceAttachmentInfo(stringProp(row, "filename") || stringProp(row, "title"));
      const id = stringProp(row, "id");
      if (!info || info.path !== normalizeRemotePath(path) || !id || id === newId) continue;
      await this.request(`/wiki/rest/api/content/${encodeURIComponent(pageId)}/child/attachment/${encodeURIComponent(id)}`, { method: "DELETE" }).catch(() => null);
    }
  }

  private async request(path: string, opts: { method?: string; body?: unknown } = {}): Promise<unknown> {
    return httpJson(this.api, `${this.base()}${path}`, {
      method: opts.method ?? "GET",
      headers: { ...this.headers(), "content-type": "application/json" },
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
    });
  }

  private async pages(start = 0): Promise<Record<string, unknown>[]> {
    const raw = asRecord(await this.request(`/wiki/rest/api/content${qs({
      spaceKey: this.spaceKey,
      type: "page",
      status: "current",
      start,
      limit: 200,
      expand: "version,body.storage,children.attachment",
    })}`));
    const results = asArray(raw.results).map(asRecord);
    const size = numberProp(raw, "size", results.length);
    const limit = numberProp(raw, "limit", 200);
    return size >= limit && results.length ? results.concat(await this.pages(start + limit)) : results;
  }

  async list(): Promise<RemoteFileEntry[]> {
    const rows = await this.pages();
    const out: RemoteFileEntry[] = [];
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i]!;
      let attachments = this.attachmentResults(r);
      const pageId = stringProp(r, "id");
      if (!attachments.length && pageId) attachments = await this.attachments(pageId).catch(() => []);
      const best = new Map<string, { version: number; att: Record<string, unknown> }>();
      attachments.forEach(att => {
        const info = confluenceAttachmentInfo(stringProp(att, "filename") || stringProp(att, "title"));
        if (!info) return;
        const version = info.pageVersion ?? 0;
        const cur = best.get(info.path);
        if (!cur || version >= cur.version) best.set(info.path, { version, att });
      });
      best.forEach(({ att }, path) => {
        const rel = this.unscoped(path);
        if (rel === null || !rel) return;
        out.push({
          path: rel,
          id: pageId,
          rev: String(numberProp(asRecord(r.version), "number", 1)),
          size: numberProp(att, "size", 0) || undefined,
          modifiedAt: stringProp(asRecord(r.version), "when") ? Date.parse(stringProp(asRecord(r.version), "when")) : undefined,
        });
      });
    }
    return out;
  }

  private async findByTitle(path: string): Promise<Record<string, unknown> | null> {
    const raw = asRecord(await this.request(`/wiki/rest/api/content${qs({
      spaceKey: this.spaceKey,
      type: "page",
      title: confluenceTitleForPath(path),
      status: "current",
      expand: "version,body.storage,children.attachment",
      limit: 1,
    })}`));
    return asRecord(asArray(raw.results)[0]) ?? null;
  }

  async read(path: string): Promise<{ bytes: Uint8Array; entry?: RemoteFileEntry } | null> {
    path = this.scoped(path);
    const page = await this.findByTitle(path);
    if (!page || !stringProp(page, "id")) return null;
    const pageId = stringProp(page, "id");
    let rows = this.attachmentResults(page);
    if (!rows.length) rows = await this.attachments(pageId).catch(() => []);
    const att = this.syncAttachment(rows, path);
    const pageVersion = numberProp(asRecord(page.version), "number", 1);
    const attName = stringProp(att, "filename") || stringProp(att, "title");
    const attVersion = confluenceAttachmentInfo(attName)?.pageVersion;
    // The attachment is authoritative only while the page version still
    // matches the version for which it was uploaded. A later Confluence edit
    // bumps the page version and means the rendered body is newer than the
    // exact-source snapshot.
    if (att && stringProp(att, "id") && (!attVersion || attVersion === pageVersion)) {
      const bytes = await this.downloadAttachment(pageId, stringProp(att, "id"));
      return {
        bytes,
        entry: { path: this.unscoped(path) ?? path, id: pageId, rev: String(pageVersion), size: bytes.length },
      };
    }
    // Legacy/manual pages — or pages edited in Confluence after the exact
    // snapshot was written — are imported best-effort from rendered storage
    // HTML. Structured JSON/manifest data cannot be reconstructed faithfully.
    if (!/\.md$/i.test(normalizeRemotePath(path))) return null;
    const html = stringProp(asRecord(page.body ? asRecord(page.body).storage : null), "value");
    const md = htmlToMarkdown(html) ?? "";
    return {
      bytes: new TextEncoder().encode(md),
      entry: { path: this.unscoped(path) ?? path, id: pageId, rev: String(numberProp(asRecord(page.version), "number", 1)) },
    };
  }

  async write(path: string, bytes: Uint8Array): Promise<RemoteFileEntry> {
    const unscopedPath = normalizeRemotePath(path);
    path = this.scoped(path);
    const title = confluenceTitleForPath(path);
    const md = new TextDecoder().decode(bytes);
    const isMarkdown = /\.md$/i.test(normalizeRemotePath(path));
    const existing = await this.findByTitle(path);
    const nextVersion = existing && stringProp(existing, "id") ? numberProp(asRecord(existing.version), "number", 1) + 1 : 1;
    const canonicalAttachment = confluenceAttachmentName(path, nextVersion);
    const storage = isMarkdown
      ? markdownToConfluenceStorage(md)
      : `<p><em>Salticus structured workspace data. The canonical machine-readable content is attached as <code>${escHtml(canonicalAttachment)}</code>.</em></p>`;
    if (existing && stringProp(existing, "id")) {
      const id = stringProp(existing, "id");
      const version = nextVersion;
      await this.request(`/wiki/rest/api/content/${encodeURIComponent(id)}`, {
        method: "PUT",
        body: {
          id, type: "page", title, version: { number: version },
          body: { storage: { value: storage, representation: "storage" } },
        },
      });
      await this.uploadAttachment(id, path, bytes, version);
      return { path: unscopedPath, id, rev: String(version), size: bytes.length };
    }
    const body: Record<string, unknown> = {
      type: "page",
      title,
      space: { key: this.spaceKey },
      body: { storage: { value: storage, representation: "storage" } },
    };
    if (this.parentPageId) body.ancestors = [{ id: this.parentPageId }];
    const raw = asRecord(await this.request("/wiki/rest/api/content", { method: "POST", body }));
    const id = stringProp(raw, "id");
    if (!id) throw new Error("Confluence page creation did not return an id");
    await this.uploadAttachment(id, path, bytes, 1);
    return { path: unscopedPath, id, rev: "1", size: bytes.length };
  }

  async delete(path: string): Promise<void> {
    const existing = await this.findByTitle(this.scoped(path));
    const id = stringProp(existing, "id");
    if (id) await this.request(`/wiki/rest/api/content/${encodeURIComponent(id)}`, { method: "DELETE" });
  }
}
