import type { Api, OAuthTokens, RemoteFileStore, SyncTarget } from "./types";
import { oauthConfigFor, parseStoredTokens, validOAuthToken, accountSecretKey } from "./oauth";
import { DropboxStore, OneDriveStore } from "./providers/dropbox";
import { GoogleDriveStore } from "./providers/googledrive";
import { GitStore } from "./providers/git";
import { RcloneStore } from "./providers/rclone";
import { ConfluenceStore } from "./providers/confluence";
import { secretGet, secretSet } from "./secrets";

export function oauthSecretName(kind: "googledrive" | "dropbox" | "onedrive", clientId: string): string {
  return accountSecretKey(kind, clientId);
}

export async function loadOAuthTokens(api: Api, kind: "googledrive" | "dropbox" | "onedrive", clientId: string): Promise<OAuthTokens> {
  const key = oauthSecretName(kind, clientId);
  const raw = secretGet(api, key);
  const tokens = parseStoredTokens(raw);
  if (!tokens) throw new Error(`${kind} is not connected — use Cloud Sync → Connect account`);
  const cfg = oauthConfigFor(kind, clientId);
  const valid = await validOAuthToken(api, cfg, tokens);
  if (valid !== tokens) secretSet(api, key, JSON.stringify(valid));
  return valid;
}

export async function makeFileStore(api: Api, target: SyncTarget): Promise<RemoteFileStore> {
  if (target.kind === "git") {
    if (!target.repoPath) throw new Error("git target is missing repoPath");
    return new GitStore(target.repoPath, target.remoteUrl, target.remotePath);
  }
  if (target.kind === "protondrive") {
    if (!target.rcloneRemote) throw new Error("Proton Drive target is missing an rclone remote name");
    return new RcloneStore(target.rcloneRemote, target.remotePath || "Salticus");
  }
  if (target.kind === "confluence") {
    if (!target.baseUrl || !target.spaceKey) throw new Error("Confluence target needs baseUrl and spaceKey");
    const token = secretGet(api, `pat.confluence.${target.id}`) ?? secretGet(api, "pat.confluence.default");
    const bearer = secretGet(api, `oauth.confluence.${target.id}`) ?? secretGet(api, "oauth.confluence.default");
    if (!token && !bearer) throw new Error("Confluence credentials are not configured");
    return new ConfluenceStore(api, target.baseUrl, target.spaceKey, {
      email: target.email,
      apiToken: token ?? undefined,
      bearerToken: bearer ?? undefined,
    }, target.parentPageId, target.remotePath || "Salticus");
  }
  if (!target.clientId) {
    throw new Error(`${target.kind} needs an OAuth client id — register a public OAuth app and configure it on the target`);
  }
  const tokens = await loadOAuthTokens(api, target.kind, target.clientId);
  if (target.kind === "dropbox") return new DropboxStore(api, tokens, target.remotePath || "Salticus");
  if (target.kind === "onedrive") return new OneDriveStore(api, tokens, target.remotePath || "Salticus");
  return new GoogleDriveStore(api, tokens, target.remotePath || "Salticus");
}
