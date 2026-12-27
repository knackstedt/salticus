import type { Api, IssueProviderKind, IssueSource } from "./types";
import type { BoardCard, BoardColumn, BoardContent } from "../../../board/model";
import { newCard, newColumn } from "../../../board/model";
import { normalizeBoardViews } from "../../../board/views";
import { httpJson, qs } from "./http";
import { asArray, asRecord, basicAuth, sha256Text, stringProp } from "./util";

export interface ExternalIssue {
  provider: IssueProviderKind;
  sourceId: string;
  issueId: string;
  key: string;
  title: string;
  body: string;
  url: string;
  state: string;
  labels: string[];
  assignee?: string;
  updatedAt?: string;
}

export interface IssueUpdate {
  title?: string;
  body?: string;
  labels?: string[];
  targetColumn?: string;
}

export interface IssueClient {
  list(): Promise<ExternalIssue[]>;
  create(card: { title: string; desc: string; tags: string[] }): Promise<ExternalIssue>;
  update(issue: ExternalIssue, update: IssueUpdate): Promise<void>;
}

const norm = (s: string): string => s.trim().toLowerCase();

function authHeaders(kind: IssueProviderKind, token: string): Record<string, string> {
  if (kind === "github") return { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28" };
  if (kind === "gitlab") return { "private-token": token };
  return { authorization: `Bearer ${token}` };
}

function parseGitHubIssue(r: Record<string, unknown>, source: IssueSource): ExternalIssue {
  const assignee = asRecord(r.assignee);
  return {
    provider: "github",
    sourceId: source.id,
    issueId: String(r.number ?? ""),
    key: `#${r.number}`,
    title: stringProp(r, "title"),
    body: stringProp(r, "body"),
    url: stringProp(r, "html_url"),
    state: stringProp(r, "state"),
    labels: asArray(r.labels).map(l => typeof l === "string" ? l : stringProp(asRecord(l), "name")).filter(Boolean),
    assignee: stringProp(assignee, "login") || undefined,
    updatedAt: stringProp(r, "updated_at") || undefined,
  };
}

class GitHubClient implements IssueClient {
  constructor(private api: Api, private source: IssueSource, private token: string) {}
  async list(): Promise<ExternalIssue[]> {
    const scan = async (page: number): Promise<ExternalIssue[]> => {
      const raw = asArray(await httpJson(this.api, `https://api.github.com/repos/${encodeURIComponent(this.source.project).replace("%2F", "/")}/issues${qs({ state: "all", per_page: 100, page })}`, {
        headers: authHeaders("github", this.token),
      }));
      const rows: ExternalIssue[] = raw.map(x => asRecord(x)).filter(r => !r.pull_request).map(r => parseGitHubIssue(r, this.source)).filter(i => i.issueId);
      return raw.length >= 100 ? rows.concat(await scan(page + 1)) : rows;
    };
    return scan(1);
  }
  async create(card: { title: string; desc: string; tags: string[] }): Promise<ExternalIssue> {
    const raw = asRecord(await httpJson(this.api, `https://api.github.com/repos/${encodeURIComponent(this.source.project).replace("%2F", "/")}/issues`, {
      method: "POST",
      headers: { ...authHeaders("github", this.token), "content-type": "application/json" },
      body: JSON.stringify({ title: card.title, body: card.desc, labels: card.tags }),
    }));
    const issue = parseGitHubIssue(raw, this.source);
    if (!issue.issueId) throw new Error("GitHub issue creation did not return an issue number");
    return issue;
  }

  async update(issue: ExternalIssue, update: IssueUpdate): Promise<void> {
    const body: Record<string, unknown> = {};
    if (update.title !== undefined) body.title = update.title;
    if (update.body !== undefined) body.body = update.body;
    if (update.labels !== undefined) body.labels = update.labels;
    if (update.targetColumn) body.state = inferGitState(update.targetColumn) === "closed" ? "closed" : "open";
    await httpJson(this.api, `https://api.github.com/repos/${encodeURIComponent(this.source.project).replace("%2F", "/")}/issues/${encodeURIComponent(issue.issueId)}`, {
      method: "PATCH",
      headers: { ...authHeaders("github", this.token), "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  }
}

function parseGitLabIssue(r: Record<string, unknown>, source: IssueSource): ExternalIssue {
  const assignee = asRecord(r.assignee);
  return {
    provider: "gitlab",
    sourceId: source.id,
    issueId: String(r.iid ?? ""),
    key: `#${r.iid}`,
    title: stringProp(r, "title"),
    body: stringProp(r, "description"),
    url: stringProp(r, "web_url"),
    state: stringProp(r, "state"),
    labels: asArray(r.labels).map(l => typeof l === "string" ? l : stringProp(asRecord(l), "name")).filter(Boolean),
    assignee: stringProp(assignee, "username") || undefined,
    updatedAt: stringProp(r, "updated_at") || undefined,
  };
}

class GitLabClient implements IssueClient {
  constructor(private api: Api, private source: IssueSource, private token: string) {}
  private base(): string {
    return (this.source.baseUrl || "https://gitlab.com").replace(/\/+$/, "");
  }
  async list(): Promise<ExternalIssue[]> {
    const project = encodeURIComponent(this.source.project);
    const scan = async (page: number): Promise<ExternalIssue[]> => {
      const raw = asArray(await httpJson(this.api, `${this.base()}/api/v4/projects/${project}/issues${qs({ state: "all", per_page: 100, page, with_labels_details: true })}`, {
        headers: authHeaders("gitlab", this.token),
      }));
      const rows: ExternalIssue[] = raw.map(x => asRecord(x)).map(r => parseGitLabIssue(r, this.source)).filter(i => i.issueId);
      return rows.length >= 100 ? rows.concat(await scan(page + 1)) : rows;
    };
    return scan(1);
  }
  async create(card: { title: string; desc: string; tags: string[] }): Promise<ExternalIssue> {
    const project = encodeURIComponent(this.source.project);
    const raw = asRecord(await httpJson(this.api, `${this.base()}/api/v4/projects/${project}/issues`, {
      method: "POST",
      headers: { ...authHeaders("gitlab", this.token), "content-type": "application/json" },
      body: JSON.stringify({ title: card.title, description: card.desc, labels: card.tags.join(",") }),
    }));
    const issue = parseGitLabIssue(raw, this.source);
    if (!issue.issueId) throw new Error("GitLab issue creation did not return an issue iid");
    return issue;
  }

  async update(issue: ExternalIssue, update: IssueUpdate): Promise<void> {
    const project = encodeURIComponent(this.source.project);
    const body: Record<string, unknown> = {};
    if (update.title !== undefined) body.title = update.title;
    if (update.body !== undefined) body.description = update.body;
    if (update.labels !== undefined) body.labels = update.labels.join(",");
    if (update.targetColumn) body.state_event = inferGitState(update.targetColumn) === "closed" ? "close" : "reopen";
    await httpJson(this.api, `${this.base()}/api/v4/projects/${project}/issues/${encodeURIComponent(issue.issueId)}`, {
      method: "PUT",
      headers: { ...authHeaders("gitlab", this.token), "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  }
}

function adfText(node: unknown): string {
  if (typeof node === "string") return node;
  const r = asRecord(node);
  let out = typeof r.text === "string" ? r.text : "";
  asArray(r.content).forEach(k => { out += adfText(k); });
  if ((r.type === "paragraph" || r.type === "heading" || r.type === "codeBlock") && out) out += "\n";
  return out;
}

function markdownToAdf(text: string): Record<string, unknown> {
  const paras = text.replace(/\r\n?/g, "\n").split(/\n{2,}/).map(p => p.trim()).filter(Boolean);
  return {
    version: 1,
    type: "doc",
    content: (paras.length ? paras : [""]).map(p => ({
      type: "paragraph",
      content: p ? [{ type: "text", text: p.replace(/\n/g, " ") }] : [],
    })),
  };
}

function parseJiraIssue(r: Record<string, unknown>, source: IssueSource, base: string): ExternalIssue {
  const f = asRecord(r.fields);
  const status = asRecord(f.status);
  const assignee = asRecord(f.assignee);
  const key = stringProp(r, "key");
  return {
    provider: "jira",
    sourceId: source.id,
    issueId: stringProp(r, "id") || key,
    key,
    title: stringProp(f, "summary"),
    body: typeof f.description === "string" ? f.description : adfText(f.description).trim(),
    url: `${base}/browse/${encodeURIComponent(key)}`,
    state: stringProp(status, "name"),
    labels: asArray(f.labels).map(String).filter(Boolean),
    assignee: stringProp(assignee, "displayName") || stringProp(assignee, "emailAddress") || undefined,
    updatedAt: stringProp(f, "updated") || undefined,
  };
}

class JiraClient implements IssueClient {
  constructor(private api: Api, private source: IssueSource, private token: string) {}
  private base(): string {
    return (this.source.baseUrl ?? "").replace(/\/+$/, "");
  }
  private headers(): Record<string, string> {
    if (this.source.email) return { authorization: basicAuth(this.source.email, this.token), accept: "application/json" };
    return { authorization: `Bearer ${this.token}`, accept: "application/json" };
  }
  async list(): Promise<ExternalIssue[]> {
    const fieldList = ["summary", "description", "status", "labels", "assignee", "updated"];
    const fields = fieldList.join(",");
    const jql = this.source.project;
    const parseRows = (raw: unknown) => asArray(asRecord(raw).issues).map(x => parseJiraIssue(asRecord(x), this.source, this.base())).filter(i => i.key);
    try {
      // Jira Cloud's enhanced JQL endpoint pages forward with nextPageToken;
      // startAt is not accepted there.
      const seenTokens = new Set<string>();
      const scan = async (nextPageToken?: string): Promise<ExternalIssue[]> => {
        const raw = asRecord(await httpJson(this.api, `${this.base()}/rest/api/3/search/jql`, {
          method: "POST",
          headers: { ...this.headers(), "content-type": "application/json" },
          body: JSON.stringify({ jql, maxResults: 100, fields: fieldList, ...(nextPageToken ? { nextPageToken } : {}) }),
        }));
        const rows = parseRows(raw);
        const next = stringProp(raw, "nextPageToken");
        // Several Jira versions/instances have shipped broken token echoes.
        // Never loop forever on a repeated token; return the rows gathered so
        // far and let the next explicit refresh retry.
        if (!next || raw.isLast === true || seenTokens.has(next)) return rows;
        seenTokens.add(next);
        return rows.concat(await scan(next));
      };
      return await scan();
    } catch (enhancedError) {
      // Older self-hosted Jira versions still expose the legacy startAt search.
      try {
        const scanLegacy = async (startAt: number): Promise<ExternalIssue[]> => {
          const raw = asRecord(await httpJson(this.api, `${this.base()}/rest/api/3/search${qs({ jql, startAt, maxResults: 100, fields })}`, { headers: this.headers() }));
          const rows = parseRows(raw);
          const total = typeof raw.total === "number" ? raw.total : rows.length;
          return startAt + rows.length < total && rows.length ? rows.concat(await scanLegacy(startAt + rows.length)) : rows;
        };
        return await scanLegacy(0);
      } catch {
        throw enhancedError;
      }
    }
  }
  async create(card: { title: string; desc: string; tags: string[] }): Promise<ExternalIssue> {
    const m = this.source.project.match(/(?:^|\s)project\s*=\s*([A-Za-z0-9_-]+)/i);
    if (!m) throw new Error("creating Jira issues requires the JQL to contain project=<KEY>");
    const raw = asRecord(await httpJson(this.api, `${this.base()}/rest/api/3/issue`, {
      method: "POST",
      headers: { ...this.headers(), "content-type": "application/json" },
      body: JSON.stringify({
        fields: {
          project: { key: m[1] },
          summary: card.title,
          description: markdownToAdf(card.desc),
          labels: card.tags,
          issuetype: { name: "Task" },
        },
      }),
    }));
    const key = stringProp(raw, "key");
    if (!key) throw new Error("Jira issue creation did not return an issue key");
    const fields = "summary,description,status,labels,assignee,updated";
    const created = asRecord(await httpJson(this.api, `${this.base()}/rest/api/3/issue/${encodeURIComponent(key)}${qs({ fields })}`, { headers: this.headers() }));
    const parsed = parseJiraIssue(created, this.source, this.base());
    if (!parsed.key) throw new Error("Jira issue creation did not return readable issue data");
    return parsed;
  }

  async update(issue: ExternalIssue, update: IssueUpdate): Promise<void> {
    const fields: Record<string, unknown> = {};
    if (update.title !== undefined) fields.summary = update.title;
    if (update.body !== undefined) fields.description = markdownToAdf(update.body);
    if (update.labels !== undefined) fields.labels = update.labels;
    if (Object.keys(fields).length) {
      await httpJson(this.api, `${this.base()}/rest/api/3/issue/${encodeURIComponent(issue.key)}`, {
        method: "PUT",
        headers: { ...this.headers(), "content-type": "application/json" },
        body: JSON.stringify({ fields }),
      });
    }
    if (update.targetColumn) {
      const wanted = desiredJiraStatus(this.source, update.targetColumn);
      const raw = asRecord(await httpJson(this.api, `${this.base()}/rest/api/3/issue/${encodeURIComponent(issue.key)}/transitions`, { headers: this.headers() }));
      const transitions = asArray(raw.transitions).map(asRecord);
      const hit = transitions.find(t => norm(stringProp(t, "name")) === norm(wanted))
        ?? transitions.find(t => norm(stringProp(t, "name")).includes(norm(wanted)))
        ?? transitions.find(t => norm(stringProp(asRecord(t.to), "name")) === norm(wanted));
      if (!hit) throw new Error(`no Jira transition available toward "${wanted}"`);
      await httpJson(this.api, `${this.base()}/rest/api/3/issue/${encodeURIComponent(issue.key)}/transitions`, {
        method: "POST",
        headers: { ...this.headers(), "content-type": "application/json" },
        body: JSON.stringify({ transition: { id: stringProp(hit, "id") } }),
      });
    }
  }
}

export function makeIssueClient(api: Api, source: IssueSource, token: string): IssueClient {
  if (source.provider === "github") return new GitHubClient(api, source, token);
  if (source.provider === "gitlab") return new GitLabClient(api, source, token);
  return new JiraClient(api, source, token);
}

export function inferGitState(column: string): "open" | "closed" {
  return /done|complete|closed|finished|resolved|shipped/i.test(column) ? "closed" : "open";
}

export function desiredJiraStatus(source: IssueSource, column: string): string {
  const entries = Object.entries(source.statusColumns ?? {});
  const hit = entries.find(([, col]) => norm(col) === norm(column));
  if (hit) return hit[0]!;
  if (/in progress|doing|active|review/i.test(column)) return "In Progress";
  if (/done|complete|closed|finished|resolved/i.test(column)) return "Done";
  return "To Do";
}

export function columnForIssue(source: IssueSource, issue: ExternalIssue): string {
  const state = norm(issue.state);
  const custom = source.statusColumns ?? {};
  const hit = Object.keys(custom).find(k => norm(k) === state || state.includes(norm(k)));
  if (hit) return custom[hit]!;
  if (/closed|done|resolved|complete|finished/i.test(issue.state)) return "Done";
  if (/progress|review|doing|active/i.test(issue.state)) return "In Progress";
  return source.defaultColumn || "To Do";
}

function normalizedLabelList(labels: string[]): string[] {
  return labels.map(norm).filter(Boolean).sort();
}

export function issueFingerprintParts(title: string, body: string, state: string, labels: string[] = []): { title: string; body: string; state: string; labels: string } {
  return {
    title: sha256Text(title),
    body: sha256Text(body),
    state: sha256Text(norm(state)),
    labels: sha256Text(JSON.stringify(normalizedLabelList(labels))),
  };
}

export function issueFingerprint(title: string, body: string, state: string, labels: string[] = []): string {
  return sha256Text(JSON.stringify([title, body, norm(state), normalizedLabelList(labels)]));
}

export function cardRemoteParts(card: BoardCard): { title: string; body: string; state: string; labels: string } {
  return issueFingerprintParts(card.title, card.desc, card.external?.state ?? "", card.tags);
}

export function cardRemoteFingerprint(card: BoardCard): string {
  return issueFingerprint(card.title, card.desc, card.external?.state ?? "", card.tags);
}

export function markCardSynchronized(card: BoardCard): void {
  if (!card.external) return;
  card.external.remoteHash = cardRemoteFingerprint(card);
  card.external.remoteParts = cardRemoteParts(card);
}

export interface PendingIssueWriteback {
  issueId: string;
  key: string;
  title?: string;
  body?: string;
  labels?: string[];
  targetColumn?: string;
}

export function pendingIssueWriteback(source: IssueSource, card: BoardCard, columnTitle: string): PendingIssueWriteback | null {
  const ext = card.external;
  if (!ext || ext.provider !== source.provider || ext.sourceId !== source.id) return null;
  const pseudo: ExternalIssue = {
    provider: ext.provider,
    sourceId: ext.sourceId,
    issueId: ext.issueId,
    key: ext.key,
    title: card.title,
    body: card.desc,
    url: ext.url,
    state: ext.state,
    labels: card.tags,
    assignee: ext.assignee,
    updatedAt: ext.updatedAt,
  };
  const remoteColumn = columnForIssue(source, pseudo);
  let titleDirty = false;
  let bodyDirty = false;
  let labelsDirty = false;
  if (ext.remoteParts) {
    const cur = cardRemoteParts(card);
    titleDirty = cur.title !== ext.remoteParts.title;
    bodyDirty = cur.body !== ext.remoteParts.body;
    labelsDirty = cur.labels !== ext.remoteParts.labels;
  } else {
    // Migration fallback for cards written before per-field hashes existed.
    titleDirty = bodyDirty = labelsDirty = cardRemoteFingerprint(card) !== ext.remoteHash;
  }
  const contentDirty = titleDirty || bodyDirty || labelsDirty;
  // GitHub/GitLab expose only open/closed issue state. Moving between two
  // non-closed kanban columns is a local organization decision, not an
  // upstream state transition; treating it as one would reopen the same
  // writeback forever because the next remote state is still merely "open".
  const moved = source.provider === "jira"
    ? norm(columnTitle) !== norm(remoteColumn)
    : inferGitState(columnTitle) !== inferGitState(remoteColumn);
  if (!contentDirty && !moved) return null;
  return {
    issueId: ext.issueId,
    key: ext.key,
    title: titleDirty ? card.title : undefined,
    body: bodyDirty ? card.desc : undefined,
    labels: labelsDirty ? card.tags : undefined,
    targetColumn: moved ? columnTitle : undefined,
  };
}

function ensureColumn(board: BoardContent, title: string): BoardColumn {
  const hit = board.columns.find(c => norm(c.title) === norm(title));
  if (hit) return hit;
  const col = newColumn(title, board.columns.length % 4);
  board.columns.push(col);
  return col;
}

function findCard(board: BoardContent, issue: ExternalIssue): { card: BoardCard; column: BoardColumn } | null {
  for (let ci = 0; ci < board.columns.length; ci++) {
    const col = board.columns[ci]!;
    for (let i = 0; i < col.cards.length; i++) {
      const c = col.cards[i]!;
      const ext = c.external;
      if (!ext || ext.provider !== issue.provider || ext.issueId !== issue.issueId) continue;
      if (ext.sourceId === issue.sourceId) return { card: c, column: col };
      // Workspace files can travel to another device through cloud sync while
      // plugin source configuration remains local. A freshly configured source
      // therefore has a different random id even when it points at the same
      // upstream project. Adopt the projection when the canonical upstream URL
      // proves it is the same issue instead of importing a duplicate card.
      if (ext.url && issue.url && ext.url === issue.url) return { card: c, column: col };
    }
  }
  return null;
}

function removeCard(board: BoardContent, cardId: string): void {
  board.columns.forEach(col => {
    col.cards = col.cards.filter(c => c.id !== cardId);
  });
}

function upstreamMoveDirty(source: IssueSource, columnTitle: string, expectedRemoteColumn: string): boolean {
  if (source.provider === "jira") return norm(columnTitle) !== norm(expectedRemoteColumn);
  return inferGitState(columnTitle) !== inferGitState(expectedRemoteColumn);
}

export function materializeIssues(board: BoardContent, source: IssueSource, issues: ExternalIssue[]): { changed: boolean; matched: number; removed: number } {
  normalizeBoardViews(board);
  let changed = false;
  let removed = 0;
  const seen = new Set<string>();
  const externalFor = (issue: ExternalIssue, fingerprint: string) => ({
    provider: issue.provider,
    sourceId: issue.sourceId,
    issueId: issue.issueId,
    key: issue.key,
    url: issue.url,
    state: issue.state,
    assignee: issue.assignee,
    updatedAt: issue.updatedAt,
    syncedAt: Date.now(),
    remoteHash: fingerprint,
    remoteParts: issueFingerprintParts(issue.title, issue.body, issue.state, issue.labels),
  });

  issues.forEach(issue => {
    seen.add(`${issue.provider}:${issue.sourceId}:${issue.issueId}`);
    const desiredCol = ensureColumn(board, columnForIssue(source, issue));
    const existing = findCard(board, issue);
    const fingerprint = issueFingerprint(issue.title, issue.body, issue.state, issue.labels);
    if (!existing) {
      const card = newCard(issue.title);
      card.desc = issue.body;
      card.tags = [...issue.labels];
      card.external = externalFor(issue, fingerprint);
      desiredCol.cards.push(card);
      changed = true;
      return;
    }

    const c = existing.card;
    const ext = c.external;
    if (!ext) return;
    if (ext.sourceId !== issue.sourceId) {
      ext.sourceId = issue.sourceId;
      changed = true;
    }
    // A card is locally dirty when its content differs from the last remote
    // fingerprint OR when it currently sits outside the column implied by the
    // last synchronized remote state. The latter is what makes drag-to-Done a
    // writeback instead of letting the next pull silently move it back.
    const oldStateIssue: ExternalIssue = { ...issue, title: c.title, body: c.desc, labels: c.tags, state: ext.state };
    const expectedBefore = columnForIssue(source, oldStateIssue);
    const locallyMoved = upstreamMoveDirty(source, existing.column.title, expectedBefore);
    const contentDirty = !ext.remoteHash || cardRemoteFingerprint(c) !== ext.remoteHash;
    const locallyDirty = contentDirty || locallyMoved;

    if (!locallyDirty) {
      const remoteChanged = fingerprint !== ext.remoteHash;
      const remoteStateChanged = norm(issue.state) !== norm(ext.state);
      const columnChanged = existing.column.id !== desiredCol.id;
      // Open→open git moves are local lane organization. They neither block
      // content refresh nor get forcibly moved back unless the upstream state
      // itself changed. Jira columns are status projections and always move.
      const shouldMove = columnChanged && (source.provider === "jira" || remoteStateChanged);
      const metaChanged = ext.url !== issue.url || ext.assignee !== issue.assignee || ext.updatedAt !== issue.updatedAt;
      if (remoteChanged || shouldMove || metaChanged) {
        if (remoteChanged) {
          c.title = issue.title;
          c.desc = issue.body;
          c.tags = [...issue.labels];
        }
        if (shouldMove) {
          removeCard(board, c.id);
          desiredCol.cards.push(c);
        }
        c.external = externalFor(issue, fingerprint);
        changed = true;
      }
      return;
    }

    // Preserve the user's unresolved local edit/move, but keep non-content
    // metadata fresh so the card still links to the right upstream issue.
    if (ext.url !== issue.url || ext.assignee !== issue.assignee || ext.updatedAt !== issue.updatedAt) {
      ext.url = issue.url;
      ext.assignee = issue.assignee;
      ext.updatedAt = issue.updatedAt;
      changed = true;
    }
  });

  // Issues can disappear because they were deleted upstream or no longer
  // match the source JQL/filter. Remove only clean projection cards; dirty
  // cards are user work-in-progress and stay local until the user resolves them.
  board.columns.forEach(col => {
    const keep: BoardCard[] = [];
    col.cards.forEach(card => {
      const ext = card.external;
      if (!ext || ext.provider !== source.provider || ext.sourceId !== source.id) {
        keep.push(card);
        return;
      }
      const key = `${ext.provider}:${ext.sourceId}:${ext.issueId}`;
      if (seen.has(key)) {
        keep.push(card);
        return;
      }
      const pseudo: ExternalIssue = {
        provider: ext.provider,
        sourceId: ext.sourceId,
        issueId: ext.issueId,
        key: ext.key,
        title: card.title,
        body: card.desc,
        url: ext.url,
        state: ext.state,
        labels: card.tags,
        assignee: ext.assignee,
        updatedAt: ext.updatedAt,
      };
      const locallyMoved = upstreamMoveDirty(source, col.title, columnForIssue(source, pseudo));
      const clean = !!ext.remoteHash && cardRemoteFingerprint(card) === ext.remoteHash && !locallyMoved;
      if (clean) {
        removed++;
        changed = true;
      } else {
        keep.push(card);
      }
    });
    col.cards = keep;
  });
  return { changed, matched: seen.size, removed };
}
