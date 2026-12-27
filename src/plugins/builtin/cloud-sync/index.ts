import type { ModalField, PluginActivateFn } from "../../core/api/types";
import type { NavNode } from "../../core/registry";
import type { BoardContent } from "../../../board/model";
import { newColumn } from "../../../board/model";
import { createBoardView, removeBoardView, upsertBoardView } from "../../../board/views";
import { store as appStore } from "../../../app/store";
import { flushActivePageContent } from "../../../app/page-controller";
import type { Api, CloudProviderKind, IssueProviderKind, IssueSource, PluginStateShape, SyncTarget } from "./types";
import { emptyPluginState } from "./types";
import { randomId } from "./util";
import { authorizePkce, oauthConfigFor } from "./oauth";
import { makeFileStore, oauthSecretName } from "./factory";
import { secretGet, secretSet } from "./secrets";
import { synchronizeTarget, summaryText } from "./sync-engine";
import { makeIssueClient, materializeIssues, pendingIssueWriteback, markCardSynchronized, inferGitState, desiredJiraStatus } from "./issues";

const SECTION = "cloud";
const PROVIDERS: CloudProviderKind[] = ["git", "googledrive", "dropbox", "onedrive", "protondrive", "confluence"];
const ISSUE_PROVIDERS: IssueProviderKind[] = ["github", "gitlab", "jira"];
const runningTargets = new Set<string>();
const runningIssueSources = new Set<string>();
const runningWritebacks = new Set<string>();
const pendingWritebacks = new Set<string>();

function csv(v: unknown): string[] {
  return String(v ?? "").split(",").map(x => x.trim()).filter(Boolean);
}

function bool(v: unknown): boolean {
  return v === true || v === "true" || v === "on";
}

function str(v: unknown): string {
  return String(v ?? "").trim();
}

function parseStatusMap(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  csv(text).forEach(pair => {
    const i = pair.indexOf("=");
    if (i > 0) out[pair.slice(0, i).trim().toLowerCase()] = pair.slice(i + 1).trim();
  });
  return out;
}

function targetScope(target: SyncTarget): string {
  return JSON.stringify([
    target.kind,
    target.remotePath,
    target.repoPath ?? "",
    target.remoteUrl ?? "",
    target.rcloneRemote ?? "",
    target.baseUrl ?? "",
    target.spaceKey ?? "",
    target.parentPageId ?? "",
    target.clientId ?? "",
    target.email ?? "",
  ]);
}

function loadState(api: Api): PluginStateShape {
  const raw = api.settings.get<PluginStateShape>("state", emptyPluginState());
  return {
    targets: Array.isArray(raw?.targets) ? raw.targets : [],
    issueSources: Array.isArray(raw?.issueSources) ? raw.issueSources : [],
    targetState: raw?.targetState && typeof raw.targetState === "object" ? raw.targetState : {},
  };
}

function saveState(api: Api, state: PluginStateShape): void {
  api.settings.set("state", state);
}

function mcpWritesAllowed(): boolean {
  const d = (globalThis as Record<string, unknown>).downdraft as {
    settings?: { get<T>(key: string, fallback?: T): T };
  } | undefined;
  return d?.settings?.get<boolean>("mcp.allowWrites", true) !== false;
}

function requireMcpWrites(): void {
  if (!mcpWritesAllowed()) throw new Error("mcp writes disabled");
}

function targetSecretKey(source: IssueSource): string {
  return `pat.${source.provider}.${source.id}`;
}

async function issueToken(api: Api, source: IssueSource): Promise<string> {
  const key = targetSecretKey(source);
  return secretGet(api, key) ?? secretGet(api, `pat.${source.provider}.default`) ?? "";
}

async function ensureIssueToken(api: Api, source: IssueSource, prompt = true): Promise<string> {
  let token = await issueToken(api, source);
  if (token) return token;
  if (!prompt) throw new Error(`${source.provider} token is not configured`);
  const res = await api.ui.modal({
    title: `${source.provider} credentials`,
    fields: [
      { key: "info", label: `Enter a personal access token/API token for ${source.label}. It is stored in the OS keychain when available, otherwise only for this session.`, kind: "info" },
      { key: "token", label: "Token", kind: "password" },
    ],
    okLabel: "Save token",
  });
  token = str(res?.token);
  if (!token) throw new Error(`${source.provider} token is not configured`);
  secretSet(api, targetSecretKey(source), token);
  return token;
}

function emptyBoard(): BoardContent {
  return { columns: [newColumn("To Do", 0), newColumn("In Progress", 1), newColumn("Done", 3)], views: [], activeViewId: null };
}

function createIssueBoard(api: Api, label: string): string {
  return api.workspace.createPage({ type: "board", title: `${label} issues`, open: false }).id;
}

function isBoardPage(api: Api, pageId: string): boolean {
  return api.workspace.pages().some(p => p.id === pageId && p.type === "board");
}

function boardOptions(api: Api): Array<{ id: string; option: string }> {
  return api.workspace.pages()
    .filter(p => p.type === "board" && !p.deleted)
    .map(p => ({ id: p.id, option: `${p.title || "Untitled"} [${p.id.slice(-6)}]` }));
}

function boardIdFromOption(api: Api, selected: string): string {
  return boardOptions(api).find(b => b.option === selected)?.id ?? "";
}

async function loadBoard(api: Api, pageId: string): Promise<BoardContent> {
  if (!isBoardPage(api, pageId)) throw new Error(`page ${pageId} is not a kanban board`);
  if (appStore.getState().activePageId === pageId) {
    try {
      const mod = await import("../../../game-module");
      const live = mod.kanbanSurface?.getBoard() as BoardContent | undefined;
      if (live?.columns) return JSON.parse(JSON.stringify(live)) as BoardContent;
    } catch { /* fall through to durable content */ }
  }
  const c = await api.documents.getContent(pageId);
  const data = c?.data as BoardContent | undefined;
  if (data?.columns) return JSON.parse(JSON.stringify(data)) as BoardContent;
  return emptyBoard();
}

async function saveBoard(api: Api, pageId: string, board: BoardContent): Promise<void> {
  // Clear the page controller's debounced write first. Otherwise a timer
  // armed before the network writeback can fire afterwards and save a copy
  // lacking the external sync metadata this pass just won.
  flushActivePageContent();
  await api.documents.setContent(pageId, board);
  void import("../../../game-module").then(mod => {
    if (appStore.getState().activePageId === pageId) mod.kanbanSurface?.setBoard(board);
  }).catch(() => {});
}

let cloudMutationChain: Promise<unknown> = Promise.resolve();

function enqueueCloudMutation<T>(job: () => Promise<T>): Promise<T> {
  const run = cloudMutationChain.then(job);
  cloudMutationChain = run.catch(() => {});
  return run;
}

async function syncTargetNow(api: Api, state: PluginStateShape, target: SyncTarget): Promise<string> {
  if (runningTargets.has(target.id)) return "sync already running";
  runningTargets.add(target.id);
  const run = enqueueCloudMutation(() => syncTargetNowExclusive(api, state, target));
  try {
    return await run;
  } finally {
    runningTargets.delete(target.id);
  }
}

async function syncTargetNowExclusive(api: Api, state: PluginStateShape, target: SyncTarget): Promise<string> {
  const store = await makeFileStore(api, target);
  const scope = targetScope(target);
  const prior = state.targetState[target.id]?.scope === scope ? state.targetState[target.id] : undefined;
  const result = await synchronizeTarget(api, target, store, prior);
  result.identityMigrations.forEach(m => {
    state.issueSources.forEach(source => {
      if (source.boardPageId === m.from) source.boardPageId = m.to;
    });
  });
  state.targetState[target.id] = { ...result.state, scope };
  target.lastSyncAt = Date.now();
  target.lastSummary = summaryText(result.summary);
  target.lastError = result.summary.errors.length ? result.summary.errors.slice(0, 3).join("; ") : undefined;
  saveState(api, state);
  return target.lastSummary + (target.lastError ? ` — ${target.lastError}` : "");
}

async function syncIssueSourceNow(api: Api, state: PluginStateShape, source: IssueSource, promptForToken = true): Promise<string> {
  if (runningIssueSources.has(source.id)) return "issue sync already running";
  runningIssueSources.add(source.id);
  const run = enqueueCloudMutation(() => syncIssueSourceNowExclusive(api, state, source, promptForToken));
  try {
    return await run;
  } finally {
    runningIssueSources.delete(source.id);
  }
}

async function syncIssueSourceNowExclusive(api: Api, state: PluginStateShape, source: IssueSource, promptForToken: boolean): Promise<string> {
  const token = await ensureIssueToken(api, source, promptForToken);
  const client = makeIssueClient(api, source, token);
  const issues = await client.list();
  if (!source.boardPageId) source.boardPageId = createIssueBoard(api, source.label);
  const board = await loadBoard(api, source.boardPageId);
  const result = materializeIssues(board, source, issues);
  if (result.changed) await saveBoard(api, source.boardPageId, board);
  source.lastSyncAt = Date.now();
  source.lastSummary = `${issues.length} issues${result.removed ? ` · ${result.removed} removed` : ""}`;
  source.lastError = undefined;
  saveState(api, state);
  return source.lastSummary;
}

async function writebackBoard(api: Api, state: PluginStateShape, pageId: string): Promise<void> {
  if (runningWritebacks.has(pageId)) return;
  const sources = state.issueSources.filter(s => s.enabled && s.boardPageId === pageId);
  if (!sources.length) return;
  runningWritebacks.add(pageId);
  try {
    await enqueueCloudMutation(() => writebackBoardExclusive(api, state, pageId, sources));
  } finally {
    runningWritebacks.delete(pageId);
    if (pendingWritebacks.delete(pageId)) {
      void writebackBoard(api, state, pageId).catch(() => {});
    }
  }
}

async function writebackBoardExclusive(api: Api, state: PluginStateShape, pageId: string, sources: IssueSource[]): Promise<void> {
  const board = await loadBoard(api, pageId);
  if (!board?.columns) return;
  let dirty = false;
  const externalUpdates = new Map<string, NonNullable<BoardContent["columns"][number]["cards"][number]["external"]>>();

  // Card creation is unambiguous only for a single-source board. Multi-source
  // boards aggregate existing issues; users choose the source implicitly only
  // when one source is attached, otherwise automatic creation would duplicate
  // the same card into every provider.
  if (sources.length === 1) {
    const source = sources[0]!;
    const token = await issueToken(api, source);
    if (token) {
      const client = makeIssueClient(api, source, token);
      let failures = 0;
      for (let ci = 0; ci < board.columns.length; ci++) {
        const col = board.columns[ci]!;
        for (let i = 0; i < col.cards.length; i++) {
          const card = col.cards[i]!;
          if (card.external || !card.title.trim()) continue;
          try {
            const issue = await client.create({ title: card.title, desc: card.desc, tags: card.tags });
            card.external = {
              provider: issue.provider,
              sourceId: issue.sourceId,
              issueId: issue.issueId,
              key: issue.key,
              url: issue.url,
              state: issue.state,
              assignee: issue.assignee,
              updatedAt: issue.updatedAt,
              syncedAt: Date.now(),
              remoteHash: "",
            };
            markCardSynchronized(card);
            externalUpdates.set(card.id, { ...card.external });
            dirty = true;
          } catch (e) {
            failures++;
            source.lastError = `create issue failed: ${(e as Error).message}`;
          }
        }
      }
      if (!failures && source.lastError?.startsWith("create issue failed:")) source.lastError = undefined;
    }
  }

  for (let si = 0; si < sources.length; si++) {
    const source = sources[si]!;
    const token = await issueToken(api, source);
    if (!token) continue;
    const client = makeIssueClient(api, source, token);
    let failures = 0;
    let failureMessage = "";
    for (let ci = 0; ci < board.columns.length; ci++) {
      const col = board.columns[ci]!;
      for (let i = 0; i < col.cards.length; i++) {
        const card = col.cards[i]!;
        const pending = pendingIssueWriteback(source, card, col.title);
        if (!pending) continue;
        try {
          await client.update({
            provider: source.provider,
            sourceId: source.id,
            issueId: pending.issueId,
            key: pending.key,
            title: card.title,
            body: card.desc,
            url: card.external?.url ?? "",
            state: card.external?.state ?? "",
            labels: card.tags,
          }, { title: pending.title, body: pending.body, labels: pending.labels, targetColumn: pending.targetColumn });
          if (card.external) {
            if (pending.targetColumn) {
              card.external.state = source.provider === "jira" ? desiredJiraStatus(source, pending.targetColumn) : inferGitState(pending.targetColumn);
            }
            markCardSynchronized(card);
            card.external.syncedAt = Date.now();
            externalUpdates.set(card.id, { ...card.external });
            dirty = true;
          }
        } catch (e) {
          failures++;
          failureMessage = (e as Error).message;
        }
      }
    }
    if (!failures && source.lastError && !source.lastError.startsWith("create issue failed:")) source.lastError = undefined;
    else if (failures) source.lastError = `${failures} writeback update(s) failed${failureMessage ? `: ${failureMessage}` : ""}`;
  }
  if (dirty) {
    // Upstream API calls can take seconds while the user keeps editing the
    // live board. Never write the stale pre-writeback board object back over
    // those edits; merge only the external sync metadata won by this pass
    // into a fresh copy instead.
    const fresh = await loadBoard(api, pageId);
    let merged = false;
    fresh.columns.forEach(col => {
      col.cards.forEach(card => {
        const ext = externalUpdates.get(card.id);
        if (ext) {
          card.external = { ...ext };
          merged = true;
        }
      });
    });
    if (merged) await saveBoard(api, pageId, fresh);
  }
  saveState(api, state);
}

function validateTargetConfig(target: SyncTarget): void {
  if (target.kind === "git" && !target.repoPath) throw new Error("git targets require repoPath");
  if (target.kind === "protondrive" && !target.rcloneRemote) throw new Error("Proton Drive targets require rcloneRemote");
  if ((target.kind === "googledrive" || target.kind === "dropbox" || target.kind === "onedrive") && !target.clientId) throw new Error(`${target.kind} targets require clientId`);
  if (target.kind === "confluence" && (!target.baseUrl || !target.spaceKey || !target.email)) throw new Error("Confluence targets require baseUrl, spaceKey, and email");
}

async function connectOAuth(api: Api, kind: "googledrive" | "dropbox" | "onedrive", clientIdSeed = ""): Promise<string | null> {
  const label = kind === "googledrive" ? "Google Drive" : kind === "dropbox" ? "Dropbox" : "OneDrive";
  const res = await api.ui.modal({
    title: `Connect ${label}`,
    fields: [
      { key: "info", label: kind === "dropbox"
        ? "Direct OAuth uses PKCE. Dropbox requires an exact loopback redirect registration: add http://127.0.0.1:53682/callback to the Dropbox app console. Tokens are stored in the OS keychain when available, otherwise only for this session."
        : kind === "onedrive"
          ? "Direct OAuth uses PKCE and a temporary loopback listener. Register http://localhost as a mobile/desktop redirect in the Microsoft application; the port is chosen at runtime. Tokens are stored in the OS keychain when available, otherwise only for this session."
          : "Direct OAuth uses PKCE and a temporary loopback listener. Use a desktop/public OAuth client; Google permits the runtime loopback port for installed applications. Tokens are stored in the OS keychain when available, otherwise only for this session.", kind: "info" },
      { key: "clientId", label: "OAuth client id", kind: "text", value: clientIdSeed },
    ],
    okLabel: "Open browser",
  });
  if (!res) return null;
  const clientId = str(res.clientId);
  if (!clientId) {
    api.ui.toast("OAuth client id is required", "error");
    return null;
  }
  if (!api.secrets.available) {
    api.ui.toast("OS keychain unavailable — token will last only for this session");
  }
  const tokens = await authorizePkce(api, oauthConfigFor(kind, clientId), label);
  secretSet(api, oauthSecretName(kind, clientId), JSON.stringify(tokens));
  api.ui.toast(`${label} connected`);
  return clientId;
}

function providerNeeds(kind: CloudProviderKind): string {
  if (kind === "git") return "repoPath + optional remoteUrl; remotePath is a subdirectory inside the repo";
  if (kind === "protondrive") return "rcloneRemote + remotePath (Proton Drive uses rclone because Proton does not expose a simple public Drive API)";
  if (kind === "confluence") return "baseUrl + spaceKey + email; API token is prompted separately";
  return "clientId + remotePath; connect the account after creating the target";
}

async function addTargetWizard(api: Api, state: PluginStateShape): Promise<void> {
  const pick = await api.ui.modal({
    title: "Add cloud sync target",
    fields: [
      { key: "info", label: "Choose the storage provider first; the next step only asks for that provider's settings.", kind: "info" },
      { key: "kind", label: "Provider", kind: "select", value: "git", options: PROVIDERS },
    ],
    okLabel: "Continue",
  });
  if (!pick) return;
  const kind = str(pick.kind) as CloudProviderKind;
  if (!PROVIDERS.includes(kind)) {
    api.ui.toast(`Unknown provider ${kind}`, "error");
    return;
  }
  const fields: ModalField[] = [
    { key: "label", label: "Label", kind: "text" as const, value: "Workspace sync" },
    { key: "remotePath", label: kind === "git" ? "Subdirectory inside the repository" : "Remote path / folder", kind: "text" as const, value: "Salticus" },
  ];
  if (kind === "git") {
    fields.push(
      { key: "repoPath", label: "Local repository path", kind: "text" },
      { key: "remoteUrl", label: "Remote clone URL (optional)", kind: "text" },
    );
  } else if (kind === "protondrive") {
    fields.push({ key: "rcloneRemote", label: "rclone remote name", kind: "text", value: "proton" });
  } else if (kind === "confluence") {
    fields.push(
      { key: "baseUrl", label: "Confluence base URL", kind: "text" },
      { key: "spaceKey", label: "Space key", kind: "text" },
      { key: "parentPageId", label: "Parent page id (optional)", kind: "text" },
      { key: "email", label: "Account email", kind: "text" },
    );
  } else {
    fields.push({ key: "clientId", label: "OAuth client id", kind: "text" });
  }
  fields.push({ key: "interval", label: "Automatic sync interval minutes (0 = manual)", kind: "text", value: "0" });
  const res = await api.ui.modal({
    title: `Configure ${kind}`,
    fields: [
      { key: "info", label: providerNeeds(kind), kind: "info" },
      ...fields,
    ],
    okLabel: "Add target",
  });
  if (!res) return;
  const target: SyncTarget = {
    id: randomId("target"),
    kind,
    label: str(res.label) || kind,
    enabled: true,
    remotePath: str(res.remotePath),
    repoPath: str(res.repoPath) || undefined,
    remoteUrl: str(res.remoteUrl) || undefined,
    rcloneRemote: str(res.rcloneRemote) || undefined,
    clientId: str(res.clientId) || undefined,
    baseUrl: str(res.baseUrl) || undefined,
    spaceKey: str(res.spaceKey) || undefined,
    parentPageId: str(res.parentPageId) || undefined,
    email: str(res.email) || undefined,
    syncIntervalMinutes: Math.max(0, Number(str(res.interval) || 0) || 0),
    createdAt: Date.now(),
  };
  if (kind === "git" && !target.repoPath) {
    api.ui.toast("git targets require a local repository path", "error");
    return;
  }
  if (kind === "protondrive" && !target.rcloneRemote) {
    api.ui.toast("Proton Drive targets require an rclone remote name", "error");
    return;
  }
  if ((kind === "googledrive" || kind === "dropbox" || kind === "onedrive") && !target.clientId) {
    api.ui.toast(`${kind} targets require an OAuth client id`, "error");
    return;
  }
  if (kind === "confluence" && (!target.baseUrl || !target.spaceKey || !target.email)) {
    api.ui.toast("Confluence targets require base URL, space key, and account email", "error");
    return;
  }
  state.targets.push(target);
  saveState(api, state);
  if (kind === "confluence") {
    const sec = await api.ui.modal({
      title: "Confluence API token",
      fields: [
        { key: "info", label: "Atlassian Cloud API tokens use your account email plus a token generated in Atlassian security settings.", kind: "info" },
        { key: "token", label: "API token", kind: "password" },
      ],
      okLabel: "Save token",
    });
    if (str(sec?.token)) secretSet(api, `pat.confluence.${target.id}`, str(sec?.token));
  }
  api.ui.toast(`Added ${target.label}. ${providerNeeds(kind)}`);
}

async function addIssueSourceWizard(api: Api, state: PluginStateShape): Promise<void> {
  const boards = boardOptions(api);
  const boardChoices = ["new board", ...boards.map(b => b.option)];
  const res = await api.ui.modal({
    title: "Add issue source",
    fields: [
      { key: "info", label: "Issue cards are two-way: edits, labels, and column moves write back. On a board attached to exactly one source, new local cards create upstream issues.", kind: "info" },
      { key: "provider", label: "Provider", kind: "select", value: "github", options: ISSUE_PROVIDERS },
      { key: "label", label: "Label", kind: "text", value: "Project issues" },
      { key: "project", label: "github owner/repo · gitlab project id/path · jira JQL", kind: "text" },
      { key: "baseUrl", label: "Base URL (gitlab self-hosted / jira cloud)", kind: "text" },
      { key: "email", label: "jira account email (for API-token auth)", kind: "text" },
      { key: "board", label: "Board", kind: "select", value: boardChoices[0], options: boardChoices },
      { key: "mapping", label: "Status mapping, e.g. open=To Do,in progress=In Progress,done=Done", kind: "text" },
      { key: "defaultColumn", label: "Default column", kind: "text", value: "To Do" },
      { key: "interval", label: "Automatic refresh minutes (0 = manual)", kind: "text", value: "0" },
    ],
    okLabel: "Add source",
  });
  if (!res) return;
  const provider = str(res.provider) as IssueProviderKind;
  if (!ISSUE_PROVIDERS.includes(provider)) {
    api.ui.toast(`Unknown issue provider ${provider}`, "error");
    return;
  }
  const source: IssueSource = {
    id: randomId("issues"),
    provider,
    label: str(res.label) || provider,
    enabled: true,
    project: str(res.project),
    baseUrl: str(res.baseUrl) || undefined,
    email: str(res.email) || undefined,
    boardPageId: undefined,
    statusColumns: parseStatusMap(str(res.mapping)),
    defaultColumn: str(res.defaultColumn) || "To Do",
    syncIntervalMinutes: Math.max(0, Number(str(res.interval) || 0) || 0),
    createdAt: Date.now(),
  };
  if (!source.project) {
    api.ui.toast("Project/JQL is required", "error");
    return;
  }
  if (source.boardPageId && !isBoardPage(api, source.boardPageId)) {
    api.ui.toast("Board page id does not belong to a kanban board", "error");
    return;
  }
  if (provider === "jira" && !source.baseUrl) {
    api.ui.toast("Jira sources require the cloud base URL", "error");
    return;
  }
  const chosenBoard = str(res.board);
  if (!chosenBoard || chosenBoard === "new board") source.boardPageId = createIssueBoard(api, source.label);
  else source.boardPageId = boardIdFromOption(api, chosenBoard) || undefined;
  state.issueSources.push(source);
  saveState(api, state);
  const sec = await api.ui.modal({
    title: `${provider} access token`,
    fields: [
      { key: "info", label: "The token is stored in the OS keychain when available, otherwise only for this session. GitHub/GitLab need issue read/write scope; Jira uses an Atlassian API token with the account email.", kind: "info" },
      { key: "token", label: "Token", kind: "password" },
    ],
    okLabel: "Save token",
  });
  if (str(sec?.token)) secretSet(api, targetSecretKey(source), str(sec?.token));
  api.ui.toast(`Added ${source.label}`);
}

async function manageViewsWizard(api: Api): Promise<void> {
  const activeId = appStore.getState().activePageId ?? "";
  const boards = boardOptions(api);
  if (!boards.length) {
    api.ui.toast("Create a kanban board first");
    return;
  }
  const activeBoard = boards.find(b => b.id === activeId) ?? boards[0]!;
  const pick = await api.ui.modal({
    title: "Filtered kanban views",
    fields: [
      { key: "info", label: "Views filter visibility only; cards remain stored once on the board. Filters can combine text, tags, issue source, remote state, and assignee.", kind: "info" },
      { key: "board", label: "Board", kind: "select", value: activeBoard.option, options: boards.map(b => b.option) },
      { key: "mode", label: "Action", kind: "select", value: "create", options: ["create", "edit", "delete"] },
    ],
    okLabel: "Continue",
  });
  if (!pick) return;
  const pageId = boardIdFromOption(api, str(pick.board));
  if (!pageId) return;
  const board = await loadBoard(api, pageId);
  const mode = str(pick.mode) || "create";
  const viewOptions = (board.views ?? []).map(v => `${v.title} [${v.id.slice(-6)}]`);
  let existing = null as null | NonNullable<BoardContent["views"]>[number];
  if (mode !== "create") {
    if (!board.views?.length) {
      api.ui.toast("That board has no filtered views");
      return;
    }
    const choose = await api.ui.modal({
      title: `${mode === "delete" ? "Delete" : "Edit"} filtered view`,
      fields: [{ key: "view", label: "View", kind: "select", value: viewOptions[0], options: viewOptions }],
      okLabel: "Continue",
    });
    if (!choose) return;
    const selected = str(choose.view);
    const suffix = selected.match(/\[([A-Za-z0-9_-]{6})\]$/)?.[1];
    existing = board.views?.find(v => `${v.title} [${v.id.slice(-6)}]` === selected)
      ?? board.views?.find(v => v.id.endsWith(suffix ?? ""))
      ?? null;
    if (!existing) {
      api.ui.toast("Choose a view", "error");
      return;
    }
  }
  if (mode === "delete" && existing) {
    const confirm = await api.ui.modal({
      title: `Delete view ${existing.title}?`,
      fields: [
        { key: "info", label: "Only the filtered view is removed. Cards and upstream issues are not deleted.", kind: "info" },
        { key: "confirm", label: "Delete this view", kind: "checkbox", value: false },
      ],
      okLabel: "Delete",
    });
    if (!confirm || !bool(confirm.confirm)) return;
    removeBoardView(board, existing.id);
    await saveBoard(api, pageId, board);
    api.ui.toast(`Deleted view ${existing.title}`);
    return;
  }

  const filter = existing?.filter ?? {};
  const res = await api.ui.modal({
    title: existing ? `Edit view ${existing.title}` : "Create kanban filtered view",
    fields: [
      { key: "title", label: "View title", kind: "text", value: existing?.title ?? "Filtered" },
      { key: "query", label: "Text query", kind: "text", value: filter.query ?? "" },
      { key: "tags", label: "Required tags (comma separated)", kind: "text", value: (filter.tags ?? []).join(",") },
      { key: "sources", label: "Sources (local,github,gitlab,jira)", kind: "text", value: (filter.sources ?? []).join(",") },
      { key: "states", label: "Remote states (comma separated)", kind: "text", value: (filter.states ?? []).join(",") },
      { key: "assignees", label: "Assignees (comma separated)", kind: "text", value: (filter.assignees ?? []).join(",") },
    ],
    okLabel: existing ? "Save view" : "Create view",
  });
  if (!res) return;
  const next = existing ?? createBoardView(str(res.title) || "Filtered", {});
  next.title = str(res.title) || next.title;
  next.filter = {
    query: str(res.query) || undefined,
    tags: csv(res.tags),
    sources: csv(res.sources).map(x => x.toLowerCase()).filter(x => ["local", "github", "gitlab", "jira"].includes(x)) as never,
    states: csv(res.states),
    assignees: csv(res.assignees),
  };
  upsertBoardView(board, next);
  board.activeViewId = next.id;
  await saveBoard(api, pageId, board);
  api.ui.toast(existing ? `Saved view ${next.title}` : `Created view ${next.title}`);
}

function statusBadgeTarget(t: SyncTarget): string {
  if (t.lastError) return "error";
  if (!t.lastSyncAt) return "never";
  return new Date(t.lastSyncAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

async function refreshTree(api: Api, state: PluginStateShape): Promise<void> {
  const targetNodes: NavNode[] = state.targets.map(t => ({
    id: `target:${t.id}`,
    label: t.label,
    icon: t.kind === "git" ? "box" : "server",
    badge: statusBadgeTarget(t),
    action: "target-menu",
    data: { id: t.id },
  }));
  const issueNodes: NavNode[] = state.issueSources.map(s => ({
    id: `issues:${s.id}`,
    label: s.label,
    icon: "board",
    badge: s.lastError ? "error" : (s.lastSummary ?? "never"),
    action: "issue-sync",
    data: { id: s.id },
  }));
  api.ui.setNavTree(SECTION, [
    {
      id: "actions", label: "Actions", icon: "plus", children: [
        { id: "sync-all", label: "Sync everything now", icon: "refresh", action: "sync-all" },
        { id: "add-target", label: "Add cloud target…", icon: "server", action: "add-target" },
        { id: "connect", label: "Connect cloud account…", icon: "link", action: "connect" },
        { id: "add-issues", label: "Add issue source…", icon: "board", action: "add-issues" },
        { id: "create-view", label: "Manage filtered kanban views…", icon: "grid", action: "create-view" },
      ],
    },
    { id: "targets", label: `Cloud targets (${state.targets.length})`, icon: "server", children: targetNodes },
    { id: "issue-sources", label: `Issue sources (${state.issueSources.length})`, icon: "board", children: issueNodes },
  ]);
  const errCount = state.targets.filter(t => t.lastError).length + state.issueSources.filter(s => s.lastError).length;
  api.ui.setNavStatus(SECTION, errCount ? `${errCount} err` : `${state.targets.length + state.issueSources.length}`);
}

function findTarget(state: PluginStateShape, data: unknown): SyncTarget | undefined {
  const id = (data as { id?: string } | null)?.id;
  return state.targets.find(t => t.id === id);
}

function deleteUnusedOAuthSecret(api: Api, state: PluginStateShape, removed: SyncTarget): void {
  if (removed.kind !== "googledrive" && removed.kind !== "dropbox" && removed.kind !== "onedrive") return;
  if (!removed.clientId) return;
  if (state.targets.some(t => t.kind === removed.kind && t.clientId === removed.clientId)) return;
  api.secrets.delete(oauthSecretName(removed.kind, removed.clientId));
}

function findIssueSource(state: PluginStateShape, data: unknown): IssueSource | undefined {
  const id = (data as { id?: string } | null)?.id;
  return state.issueSources.find(s => s.id === id);
}

async function targetMenu(api: Api, state: PluginStateShape, target: SyncTarget): Promise<void> {
  const oauthKind = target.kind === "googledrive" || target.kind === "dropbox" || target.kind === "onedrive";
  const fields: ModalField[] = [
    { key: "info", label: `${target.kind} · ${providerNeeds(target.kind)}${target.lastError ? `
Last error: ${target.lastError}` : ""}`, kind: "info" },
    { key: "sync", label: "Sync now", kind: "checkbox", value: true },
    { key: "label", label: "Label", kind: "text", value: target.label },
  ];
  if (oauthKind) fields.push({ key: "connect", label: "Connect/reconnect OAuth account", kind: "checkbox", value: false });
  fields.push({ key: "remotePath", label: target.kind === "git" ? "Subdirectory inside the repository" : "Remote path / folder", kind: "text", value: target.remotePath });
  if (target.kind === "git") {
    fields.push(
      { key: "repoPath", label: "Local repository path", kind: "text", value: target.repoPath ?? "" },
      { key: "remoteUrl", label: "Remote clone URL", kind: "text", value: target.remoteUrl ?? "" },
    );
  } else if (target.kind === "protondrive") {
    fields.push({ key: "rcloneRemote", label: "rclone remote name", kind: "text", value: target.rcloneRemote ?? "" });
  } else if (target.kind === "confluence") {
    fields.push(
      { key: "baseUrl", label: "Confluence base URL", kind: "text", value: target.baseUrl ?? "" },
      { key: "spaceKey", label: "Space key", kind: "text", value: target.spaceKey ?? "" },
      { key: "parentPageId", label: "Parent page id (optional)", kind: "text", value: target.parentPageId ?? "" },
      { key: "email", label: "Account email", kind: "text", value: target.email ?? "" },
    );
  } else if (oauthKind) {
    fields.push({ key: "clientId", label: "OAuth client id", kind: "text", value: target.clientId ?? "" });
  }
  fields.push({ key: "interval", label: "Automatic sync interval minutes (0 = manual)", kind: "text", value: String(target.syncIntervalMinutes ?? 0) });
  if (target.kind === "confluence") fields.push({ key: "token", label: "New API token (blank = keep current)", kind: "password", value: "" });
  fields.push(
    { key: "enabled", label: "Enabled", kind: "checkbox", value: target.enabled },
    { key: "remove", label: "Remove this target from Salticus (remote data is not deleted)", kind: "checkbox", value: false },
  );
  const res = await api.ui.modal({
    title: target.label,
    fields,
    okLabel: "Apply",
  });
  if (!res) return;
  if (bool(res.remove)) {
    state.targets = state.targets.filter(t => t.id !== target.id);
    delete state.targetState[target.id];
    api.secrets.delete(`pat.confluence.${target.id}`);
    deleteUnusedOAuthSecret(api, state, target);
    saveState(api, state);
    await refreshTree(api, state);
    api.ui.toast(`Removed ${target.label}`);
    return;
  }
  const nextTarget: SyncTarget = { ...target };
  nextTarget.enabled = bool(res.enabled);
  nextTarget.label = str(res.label) || target.label;
  nextTarget.remotePath = str(res.remotePath);
  if (nextTarget.kind === "git") {
    nextTarget.repoPath = str(res.repoPath) || undefined;
    nextTarget.remoteUrl = str(res.remoteUrl) || undefined;
  } else if (nextTarget.kind === "protondrive") {
    nextTarget.rcloneRemote = str(res.rcloneRemote) || undefined;
  } else if (nextTarget.kind === "confluence") {
    nextTarget.baseUrl = str(res.baseUrl) || undefined;
    nextTarget.spaceKey = str(res.spaceKey) || undefined;
    nextTarget.parentPageId = str(res.parentPageId) || undefined;
    nextTarget.email = str(res.email) || undefined;
  } else if (oauthKind) {
    nextTarget.clientId = str(res.clientId) || undefined;
  }
  nextTarget.syncIntervalMinutes = Math.max(0, Number(str(res.interval) || 0) || 0);
  try {
    validateTargetConfig(nextTarget);
  } catch (e) {
    api.ui.toast((e as Error).message, "error");
    return;
  }
  Object.assign(target, nextTarget);
  if (target.kind === "confluence" && str(res.token)) secretSet(api, `pat.confluence.${target.id}`, str(res.token));
  saveState(api, state);
  if (bool(res.connect) && (target.kind === "googledrive" || target.kind === "dropbox" || target.kind === "onedrive")) {
    const clientId = await connectOAuth(api, target.kind, target.clientId ?? "");
    if (clientId) {
      target.clientId = clientId;
      delete state.targetState[target.id];
      saveState(api, state);
    }
  }
  if (bool(res.sync)) {
    api.ui.toast(`Syncing ${target.label}…`);
    try {
      const text = await syncTargetNow(api, state, target);
      api.ui.toast(text, target.lastError ? "error" : "info");
    } catch (e) {
      target.lastError = (e as Error).message;
      saveState(api, state);
      api.ui.toast(target.lastError, "error");
    }
  }
  await refreshTree(api, state);
}

async function detachIssueProjectionCards(api: Api, source: IssueSource, keepCopies: boolean): Promise<void> {
  if (!source.boardPageId || !isBoardPage(api, source.boardPageId)) return;
  const board = await loadBoard(api, source.boardPageId);
  let changed = false;
  board.columns.forEach(col => {
    if (!keepCopies) {
      const before = col.cards.length;
      col.cards = col.cards.filter(card => !(card.external?.provider === source.provider && card.external.sourceId === source.id));
      changed ||= col.cards.length !== before;
      return;
    }
    col.cards.forEach(card => {
      if (card.external?.provider === source.provider && card.external.sourceId === source.id) {
        delete card.external;
        changed = true;
      }
    });
  });
  if (changed) await saveBoard(api, source.boardPageId, board);
}

async function issueSourceMenu(api: Api, state: PluginStateShape, source: IssueSource): Promise<void> {
  const boards = boardOptions(api);
  const boardChoices = ["new board", ...boards.map(b => b.option)];
  const currentBoard = boards.find(b => b.id === source.boardPageId)?.option ?? "new board";
  const res = await api.ui.modal({
    title: source.label,
    fields: [
      { key: "info", label: `${source.provider} · ${source.project}${source.lastError ? `
Last error: ${source.lastError}` : ""}`, kind: "info" },
      { key: "sync", label: "Refresh issues now", kind: "checkbox", value: true },
      { key: "label", label: "Label", kind: "text", value: source.label },
      { key: "project", label: "github owner/repo · gitlab project id/path · jira JQL", kind: "text", value: source.project },
      { key: "baseUrl", label: "Base URL (gitlab self-hosted / jira cloud)", kind: "text", value: source.baseUrl ?? "" },
      { key: "email", label: "Jira account email", kind: "text", value: source.email ?? "" },
      { key: "board", label: "Board", kind: "select", value: currentBoard, options: boardChoices },
      { key: "mapping", label: "Status mapping (status=Column, comma separated)", kind: "text", value: Object.entries(source.statusColumns ?? {}).map(([k, v]) => `${k}=${v}`).join(",") },
      { key: "defaultColumn", label: "Default column", kind: "text", value: source.defaultColumn ?? "To Do" },
      { key: "interval", label: "Automatic refresh minutes (0 = manual)", kind: "text", value: String(source.syncIntervalMinutes ?? 0) },
      { key: "token", label: "New access token (blank = keep current)", kind: "password", value: "" },
      { key: "enabled", label: "Enabled", kind: "checkbox", value: source.enabled },
      { key: "keepCards", label: "When removing: keep projected cards as local copies", kind: "checkbox", value: true },
      { key: "remove", label: "Remove this source from Salticus (upstream issues are not deleted)", kind: "checkbox", value: false },
    ],
    okLabel: "Apply",
  });
  if (!res) return;
  if (bool(res.remove)) {
    try {
      await detachIssueProjectionCards(api, source, bool(res.keepCards));
    } catch (e) {
      api.ui.toast(`Could not update projected cards: ${(e as Error).message}`, "error");
      return;
    }
    state.issueSources = state.issueSources.filter(s => s.id !== source.id);
    api.secrets.delete(targetSecretKey(source));
    saveState(api, state);
    await refreshTree(api, state);
    api.ui.toast(`Removed ${source.label}`);
    return;
  }
  source.label = str(res.label) || source.label;
  source.project = str(res.project) || source.project;
  source.baseUrl = str(res.baseUrl) || undefined;
  source.email = str(res.email) || undefined;
  const selectedBoard = str(res.board);
  if (selectedBoard === "new board") source.boardPageId = createIssueBoard(api, source.label);
  else if (selectedBoard) {
    const selectedBoardId = boardIdFromOption(api, selectedBoard);
    if (selectedBoardId) source.boardPageId = selectedBoardId;
  }
  if (source.provider === "jira" && !source.baseUrl) {
    api.ui.toast("Jira sources require the cloud base URL", "error");
    return;
  }
  source.enabled = bool(res.enabled);
  source.statusColumns = parseStatusMap(str(res.mapping));
  source.defaultColumn = str(res.defaultColumn) || "To Do";
  source.syncIntervalMinutes = Math.max(0, Number(str(res.interval) || 0) || 0);
  if (str(res.token)) secretSet(api, targetSecretKey(source), str(res.token));
  saveState(api, state);
  if (bool(res.sync)) {
    api.ui.toast(`Syncing ${source.label}…`);
    try {
      const text = await syncIssueSourceNow(api, state, source);
      api.ui.toast(text);
    } catch (e) {
      source.lastError = (e as Error).message;
      saveState(api, state);
      api.ui.toast(source.lastError, "error");
    }
  }
  await refreshTree(api, state);
}

async function runAutoSync(api: Api, state: PluginStateShape): Promise<void> {
  const now = Date.now();
  for (let i = 0; i < state.targets.length; i++) {
    const t = state.targets[i]!;
    const interval = (t.syncIntervalMinutes ?? 0) * 60_000;
    if (!t.enabled || !interval || (t.lastSyncAt && now - t.lastSyncAt < interval)) continue;
    try { await syncTargetNow(api, state, t); } catch (e) { t.lastError = (e as Error).message; saveState(api, state); }
  }
  for (let i = 0; i < state.issueSources.length; i++) {
    const s = state.issueSources[i]!;
    const interval = (s.syncIntervalMinutes ?? 0) * 60_000;
    if (!s.enabled || !interval || (s.lastSyncAt && now - s.lastSyncAt < interval)) continue;
    try { await syncIssueSourceNow(api, state, s, false); } catch (e) { s.lastError = (e as Error).message; saveState(api, state); }
  }
  await refreshTree(api, state);
}

async function syncEverything(api: Api, state: PluginStateShape): Promise<void> {
  api.ui.toast("Cloud sync started");
  for (let i = 0; i < state.targets.length; i++) {
    const t = state.targets[i]!;
    if (!t.enabled) continue;
    try { await syncTargetNow(api, state, t); } catch (e) { t.lastError = (e as Error).message; saveState(api, state); }
  }
  for (let i = 0; i < state.issueSources.length; i++) {
    const src = state.issueSources[i]!;
    if (!src.enabled) continue;
    try { await syncIssueSourceNow(api, state, src); } catch (e) { src.lastError = (e as Error).message; saveState(api, state); }
  }
  await refreshTree(api, state);
  api.ui.toast("Cloud sync finished");
}

const activate: PluginActivateFn = async (rawApi) => {
  const api = rawApi as Api;
  const state = loadState(api);
  api.ui.registerNavSection({ id: SECTION, label: "Cloud Sync", icon: "server", order: 10 });

  api.ui.onNavAction((sectionId, _nodeId, action, data) => {
    if (sectionId !== SECTION) return;
    if (action === "add-target") void addTargetWizard(api, state).then(() => refreshTree(api, state));
    if (action === "add-issues") void addIssueSourceWizard(api, state).then(() => refreshTree(api, state));
    if (action === "create-view") void manageViewsWizard(api).catch(e => api.ui.toast((e as Error).message, "error"));
    if (action === "connect") {
      void api.ui.modal({
        title: "Connect cloud account",
        fields: [{ key: "kind", label: "Provider", kind: "select", value: "googledrive", options: ["googledrive", "dropbox", "onedrive"] }],
        okLabel: "Continue",
      }).then(async res => {
        if (!res) return;
        const kind = str(res.kind) as "googledrive" | "dropbox" | "onedrive";
        const clientId = await connectOAuth(api, kind);
        if (clientId) {
          state.targets.forEach(t => {
            if (t.kind === kind && (!t.clientId || t.clientId === clientId)) {
              t.clientId = clientId;
              delete state.targetState[t.id];
            }
          });
          saveState(api, state);
        }
      }).catch(e => api.ui.toast((e as Error).message, "error"));
    }
    if (action === "sync-all") void syncEverything(api, state).catch(e => api.ui.toast((e as Error).message, "error"));
    if (action === "target-menu") {
      const t = findTarget(state, data);
      if (t) void targetMenu(api, state, t);
    }
    if (action === "issue-sync") {
      const s = findIssueSource(state, data);
      if (s) void issueSourceMenu(api, state, s);
    }
  });

  api.ui.registerCommand({ id: "cloud-sync-all", title: "Cloud Sync: Sync everything now", run: () => {
    void syncEverything(api, state).catch(e => api.ui.toast((e as Error).message, "error"));
  } });
  api.ui.registerCommand({ id: "cloud-add-target", title: "Cloud Sync: Add target", run: () => void addTargetWizard(api, state) });
  api.ui.registerCommand({ id: "cloud-add-issues", title: "Cloud Sync: Add issue source", run: () => void addIssueSourceWizard(api, state) });

  api.documents.onDidChange((pageId) => {
    if (runningWritebacks.has(pageId)) pendingWritebacks.add(pageId);
    else void writebackBoard(api, state, pageId).catch(() => {});
  }, 900);

  api.mcp.registerTool({
    name: "status",
    description: "Cloud sync targets, issue sources, and last sync status.",
    inputSchema: { type: "object", properties: {} },
    handler: () => ({ content: [{ type: "text", text: JSON.stringify({ targets: state.targets, issueSources: state.issueSources }, null, 1) }] }),
  });
  api.mcp.registerTool({
    name: "sync_target",
    description: "Run two-way workspace sync for one configured target. Params: id",
    inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
    handler: async (p) => {
      requireMcpWrites();
      const t = state.targets.find(x => x.id === p.id);
      if (!t) throw new Error(`unknown target ${p.id}`);
      const text = await syncTargetNow(api, state, t);
      await refreshTree(api, state);
      return { content: [{ type: "text", text }] };
    },
  });
  api.mcp.registerTool({
    name: "sync_issues",
    description: "Refresh GitHub/GitLab/Jira issues into their mapped kanban board. Params: id? (omit for all)",
    inputSchema: { type: "object", properties: { id: { type: "string" } } },
    handler: async (p) => {
      requireMcpWrites();
      const rows: string[] = [];
      const list = p.id ? state.issueSources.filter(s => s.id === p.id) : state.issueSources;
      if (p.id && !list.length) throw new Error(`unknown issue source ${p.id}`);
      for (let i = 0; i < list.length; i++) rows.push(await syncIssueSourceNow(api, state, list[i]!));
      await refreshTree(api, state);
      return { content: [{ type: "text", text: rows.join("\n") || "no issue sources" }] };
    },
  });

  api.mcp.registerTool({
    name: "upsert_target",
    description: "Create or update a cloud sync target. Params: kind,label,remotePath plus provider fields (repoPath/remoteUrl/rcloneRemote/clientId/baseUrl/spaceKey/parentPageId/email), interval?, token? (Confluence API token, stored in keychain), id? to update.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string" }, kind: { type: "string" }, label: { type: "string" }, remotePath: { type: "string" },
        repoPath: { type: "string" }, remoteUrl: { type: "string" }, rcloneRemote: { type: "string" }, clientId: { type: "string" },
        baseUrl: { type: "string" }, spaceKey: { type: "string" }, parentPageId: { type: "string" }, email: { type: "string" }, token: { type: "string" },
        interval: { type: "number" }, enabled: { type: "boolean" },
      },
      required: ["kind"],
    },
    handler: (p) => {
      requireMcpWrites();
      const kind = str(p.kind) as CloudProviderKind;
      if (!PROVIDERS.includes(kind)) throw new Error(`unknown provider ${kind}`);
      const existing = p.id ? state.targets.find(t => t.id === p.id) : undefined;
      const target: SyncTarget = existing
        ? { ...existing }
        : { id: randomId("target"), kind, label: str(p.label) || kind, enabled: true, remotePath: str(p.remotePath), createdAt: Date.now() };
      target.kind = kind;
      target.label = str(p.label) || target.label;
      target.remotePath = str(p.remotePath) || target.remotePath;
      if (p.repoPath !== undefined) target.repoPath = str(p.repoPath) || undefined;
      if (p.remoteUrl !== undefined) target.remoteUrl = str(p.remoteUrl) || undefined;
      if (p.rcloneRemote !== undefined) target.rcloneRemote = str(p.rcloneRemote) || undefined;
      if (p.clientId !== undefined) target.clientId = str(p.clientId) || undefined;
      if (p.baseUrl !== undefined) target.baseUrl = str(p.baseUrl) || undefined;
      if (p.spaceKey !== undefined) target.spaceKey = str(p.spaceKey) || undefined;
      if (p.parentPageId !== undefined) target.parentPageId = str(p.parentPageId) || undefined;
      if (p.email !== undefined) target.email = str(p.email) || undefined;
      if (p.interval !== undefined) target.syncIntervalMinutes = Math.max(0, Number(p.interval) || 0);
      if (p.enabled !== undefined) target.enabled = bool(p.enabled);
      validateTargetConfig(target);
      if (target.kind === "confluence" && str(p.token)) secretSet(api, `pat.confluence.${target.id}`, str(p.token));
      if (existing) Object.assign(existing, target);
      else state.targets.push(target);
      saveState(api, state);
      void refreshTree(api, state);
      return { content: [{ type: "text", text: JSON.stringify(target) }] };
    },
  });
  api.mcp.registerTool({
    name: "remove_target",
    description: "Remove a configured cloud sync target without deleting remote data. Params: id",
    inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
    handler: (p) => {
      requireMcpWrites();
      const removed = state.targets.find(t => t.id === p.id);
      state.targets = state.targets.filter(t => t.id !== p.id);
      delete state.targetState[String(p.id)];
      if (removed) {
        api.secrets.delete(`pat.confluence.${removed.id}`);
        deleteUnusedOAuthSecret(api, state, removed);
      }
      saveState(api, state);
      void refreshTree(api, state);
      return { content: [{ type: "text", text: "removed" }] };
    },
  });
  api.mcp.registerTool({
    name: "upsert_issue_source",
    description: "Create or update a GitHub/GitLab/Jira issue projection. Params: provider,project,label?,baseUrl?,email?,boardPageId?,mapping? (status=Column comma list),defaultColumn?,interval?,enabled?,id? to update. token? may be supplied once and is stored in the OS keychain/session secret store; otherwise the UI prompts.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string" }, provider: { type: "string" }, project: { type: "string" }, label: { type: "string" },
        baseUrl: { type: "string" }, email: { type: "string" }, boardPageId: { type: "string" }, mapping: { type: "string" },
        defaultColumn: { type: "string" }, interval: { type: "number" }, enabled: { type: "boolean" }, token: { type: "string" },
      },
      required: ["provider", "project"],
    },
    handler: (p) => {
      requireMcpWrites();
      const provider = str(p.provider) as IssueProviderKind;
      if (!ISSUE_PROVIDERS.includes(provider)) throw new Error(`unknown issue provider ${provider}`);
      if (provider === "jira" && !str(p.baseUrl) && !(p.id && state.issueSources.find(x => x.id === p.id)?.baseUrl)) throw new Error("jira sources require baseUrl");
      let source = p.id ? state.issueSources.find(x => x.id === p.id) : undefined;
      const nextBoardPageId = p.boardPageId !== undefined ? str(p.boardPageId) || undefined : source?.boardPageId;
      if (nextBoardPageId && !isBoardPage(api, nextBoardPageId)) throw new Error(`page ${nextBoardPageId} is not a kanban board`);
      if (!source) {
        if (!str(p.project)) throw new Error("project/JQL is required");
        source = { id: randomId("issues"), provider, label: str(p.label) || provider, enabled: true, project: str(p.project), createdAt: Date.now() };
        state.issueSources.push(source);
      }
      source.provider = provider;
      source.project = str(p.project) || source.project;
      source.label = str(p.label) || source.label;
      if (p.baseUrl !== undefined) source.baseUrl = str(p.baseUrl) || undefined;
      if (p.email !== undefined) source.email = str(p.email) || undefined;
      if (p.boardPageId !== undefined) source.boardPageId = nextBoardPageId;
      if (p.mapping !== undefined) source.statusColumns = parseStatusMap(str(p.mapping));
      if (p.defaultColumn !== undefined || !source.defaultColumn) source.defaultColumn = str(p.defaultColumn) || "To Do";
      if (p.interval !== undefined) source.syncIntervalMinutes = Math.max(0, Number(p.interval) || 0);
      if (p.enabled !== undefined) source.enabled = bool(p.enabled);
      if (str(p.token)) secretSet(api, targetSecretKey(source), str(p.token));
      saveState(api, state);
      void refreshTree(api, state);
      return { content: [{ type: "text", text: JSON.stringify(source) }] };
    },
  });

  api.mcp.registerTool({
    name: "remove_issue_source",
    description: "Remove a configured issue projection without deleting upstream issues. Params: id, keepCards? (default true; false removes projected cards from the local board)",
    inputSchema: { type: "object", properties: { id: { type: "string" }, keepCards: { type: "boolean" } }, required: ["id"] },
    handler: async (p) => {
      requireMcpWrites();
      const id = String(p.id);
      const existing = state.issueSources.find(s => s.id === id);
      const existed = !!existing;
      if (existing) await detachIssueProjectionCards(api, existing, p.keepCards === undefined ? true : bool(p.keepCards));
      state.issueSources = state.issueSources.filter(s => s.id !== id);
      api.secrets.delete(`pat.github.${id}`);
      api.secrets.delete(`pat.gitlab.${id}`);
      api.secrets.delete(`pat.jira.${id}`);
      saveState(api, state);
      void refreshTree(api, state);
      return { content: [{ type: "text", text: existed ? "removed" : "not found" }] };
    },
  });

  api.mcp.registerTool({
    name: "create_board_view",
    description: "Create or update a filtered kanban view. Params: boardPageId,title,query?,tags?,sources?,states?,assignees?,viewId? to update an existing view.",
    inputSchema: {
      type: "object",
      properties: {
        boardPageId: { type: "string" }, title: { type: "string" }, query: { type: "string" },
        tags: { type: "string" }, sources: { type: "string" }, states: { type: "string" }, assignees: { type: "string" },
        viewId: { type: "string" },
      },
      required: ["boardPageId", "title"],
    },
    handler: async (p) => {
      requireMcpWrites();
      const board = await loadBoard(api, String(p.boardPageId));
      const view = createBoardView(String(p.title), {
        query: str(p.query) || undefined,
        tags: csv(p.tags), sources: csv(p.sources).map(x => x.toLowerCase()).filter(x => ["local", "github", "gitlab", "jira"].includes(x)) as never,
        states: csv(p.states), assignees: csv(p.assignees),
      });
      if (p.viewId) view.id = String(p.viewId);
      upsertBoardView(board, view);
      board.activeViewId = view.id;
      await saveBoard(api, String(p.boardPageId), board);
      return { content: [{ type: "text", text: JSON.stringify(view) }] };
    },
  });

  api.mcp.registerTool({
    name: "delete_board_view",
    description: "Delete a filtered kanban view without deleting cards. Params: boardPageId,viewId",
    inputSchema: { type: "object", properties: { boardPageId: { type: "string" }, viewId: { type: "string" } }, required: ["boardPageId", "viewId"] },
    handler: async (p) => {
      requireMcpWrites();
      const board = await loadBoard(api, String(p.boardPageId));
      const removed = removeBoardView(board, String(p.viewId));
      if (removed) await saveBoard(api, String(p.boardPageId), board);
      return { content: [{ type: "text", text: removed ? "removed" : "not found" }] };
    },
  });

  const timer = setInterval(() => { void runAutoSync(api, state).catch(() => {}); }, 60_000);
  (timer as unknown as { unref?: () => void }).unref?.();
  api.app.onDispose(() => clearInterval(timer));
  await refreshTree(api, state);
};

export default activate;
