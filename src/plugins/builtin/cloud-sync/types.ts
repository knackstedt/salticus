import type { SalticusPluginAPI } from "../../core/api/types";

export type CloudProviderKind = "git" | "googledrive" | "dropbox" | "onedrive" | "protondrive" | "confluence";
export type IssueProviderKind = "github" | "gitlab" | "jira";

export interface SyncTarget {
  id: string;
  kind: CloudProviderKind;
  label: string;
  enabled: boolean;
  /** Remote folder/path. Google Drive accepts a folder id or a drive path. */
  remotePath: string;
  /** git: local working-tree path. */
  repoPath?: string;
  /** git: clone/remote URL. */
  remoteUrl?: string;
  /** protondrive: rclone remote name. */
  rcloneRemote?: string;
  /** confluence: cloud base URL, space key, optional parent page id. */
  baseUrl?: string;
  spaceKey?: string;
  parentPageId?: string;
  email?: string;
  /** oauth providers: user-registered public client id. */
  clientId?: string;
  createdAt: number;
  /** Minutes between automatic sync passes; 0/undefined = manual. */
  syncIntervalMinutes?: number;
  lastSyncAt?: number;
  lastError?: string;
  lastSummary?: string;
}

export interface IssueSource {
  id: string;
  provider: IssueProviderKind;
  label: string;
  enabled: boolean;
  /** github: owner/repo. gitlab: numeric id or group/project. jira: JQL. */
  project: string;
  baseUrl?: string;
  email?: string;
  /** Board page id to project issues into. */
  boardPageId?: string;
  /** JSON-ish status/column mapping; keys are lower-case remote statuses. */
  statusColumns?: Record<string, string>;
  defaultColumn?: string;
  createdAt: number;
  /** Minutes between automatic issue refreshes; 0/undefined = manual. */
  syncIntervalMinutes?: number;
  lastSyncAt?: number;
  lastError?: string;
  lastSummary?: string;
}

export interface OAuthTokens {
  accessToken: string;
  refreshToken?: string;
  expiresAt?: number;
  tokenType?: string;
  scope?: string;
}

export interface RemoteFileEntry {
  path: string;
  id?: string;
  rev?: string;
  hash?: string;
  size?: number;
  modifiedAt?: number;
  isDir?: boolean;
}

export interface RemoteFileStore {
  readonly kind: CloudProviderKind;
  readonly label: string;
  prepare?(): Promise<void>;
  finalize?(message: string): Promise<void>;
  list(): Promise<RemoteFileEntry[]>;
  read(path: string): Promise<{ bytes: Uint8Array; entry?: RemoteFileEntry } | null>;
  write(path: string, bytes: Uint8Array): Promise<RemoteFileEntry>;
  delete(path: string): Promise<void>;
}

export interface SyncFileState {
  pageId?: string;
  localHash?: string;
  remoteHash?: string;
}

export interface ManifestPageSyncState {
  title: string;
  type: string;
  parentId: string | null;
  favorite: boolean;
  icon?: string | null;
  updatedAt: number;
}

export interface TargetSyncState {
  /** Fingerprint of the provider/location this baseline belongs to. Changing
   *  remotePath/repo/account/space must not interpret the new empty location
   *  as a mass remote deletion of the old location's files. */
  scope?: string;
  /** Last converged per-page metadata used as the three-way base for renames,
   *  favorites, and hierarchy changes. */
  manifestPages?: Record<string, ManifestPageSyncState>;
  files: Record<string, SyncFileState>;
  remoteRevs?: Record<string, string>;
  lastSyncAt?: number;
}

export interface PluginStateShape {
  targets: SyncTarget[];
  issueSources: IssueSource[];
  targetState: Record<string, TargetSyncState>;
}

export type Api = SalticusPluginAPI;

export function emptyPluginState(): PluginStateShape {
  return { targets: [], issueSources: [], targetState: {} };
}
