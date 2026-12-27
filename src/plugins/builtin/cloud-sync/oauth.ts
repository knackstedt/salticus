import { createHash, randomBytes } from "node:crypto";
import { downdraft } from "@downdraft/engine/app/main";
import type { Api, OAuthTokens } from "./types";
import { httpJson } from "./http";
import { asRecord, stringProp } from "./util";

export interface OAuthProviderConfig {
  authorizationEndpoint: string;
  tokenEndpoint: string;
  clientId: string;
  scopes: string[];
  /** Redirect host sent to the provider. The loopback listener itself stays
   *  bound to IPv4 loopback; localhost normally resolves there on desktop
   *  systems and is required by Microsoft app registrations. */
  loopbackHost?: string;
  /** Providers that require an exact redirect registration (notably Dropbox)
   *  cannot use ephemeral ports, so they pin this well-known local port. */
  fixedLoopbackPort?: number;
  extraAuthorize?: Record<string, string>;
  extraToken?: Record<string, string>;
}

export const DROPBOX_LOOPBACK_PORT = 53682;

interface TokenResponse {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  token_type?: string;
  scope?: string;
}

function tokenFromResponse(raw: unknown, previous?: OAuthTokens): OAuthTokens {
  const r = raw as TokenResponse;
  if (!r.access_token) throw new Error("oauth token response did not include access_token");
  return {
    accessToken: r.access_token,
    refreshToken: r.refresh_token ?? previous?.refreshToken,
    expiresAt: r.expires_in ? Date.now() + r.expires_in * 1000 - 60_000 : previous?.expiresAt,
    tokenType: r.token_type ?? "Bearer",
    scope: r.scope ?? previous?.scope,
  };
}

function pkce(): { verifier: string; challenge: string } {
  const verifier = randomBytes(48).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

export async function authorizePkce(api: Api, cfg: OAuthProviderConfig, label: string): Promise<OAuthTokens> {
  const { verifier, challenge } = pkce();
  const state = randomBytes(16).toString("hex");
  let resolveCode: (v: { code: string; state: string }) => void = () => {};
  let rejectCode: (e: Error) => void = () => {};
  const codePromise = new Promise<{ code: string; state: string }>((resolve, reject) => {
    resolveCode = resolve;
    rejectCode = reject;
  });
  let server: Awaited<ReturnType<Api["net"]["createServer"]>>;
  try {
    server = await api.net.createServer({
      port: cfg.fixedLoopbackPort,
      routes: [{
        method: "GET",
        path: "/callback",
        handler: (req) => {
          const err = req.query.error;
          if (err) {
            rejectCode(new Error(`${label} authorization failed: ${err}`));
            return { headers: { "content-type": "text/html" }, body: "<html><body><h3>Authorization failed. You can close this tab.</h3></body></html>" };
          }
          const code = req.query.code ?? "";
          if (!code) {
            rejectCode(new Error(`${label} authorization callback did not include a code`));
            return { status: 400, headers: { "content-type": "text/html" }, body: "<html><body><h3>Missing code.</h3></body></html>" };
          }
          resolveCode({ code, state: req.query.state ?? "" });
          return { headers: { "content-type": "text/html" }, body: "<html><body><h3>Salticus authorization complete. You can close this tab.</h3></body></html>" };
        },
      }],
    });
  } catch (e) {
    if (cfg.fixedLoopbackPort) throw new Error(`${label} authorization could not bind 127.0.0.1:${cfg.fixedLoopbackPort}; close the application using that port and retry (${(e as Error).message})`);
    throw e;
  }
  try {
    const redirectUri = `http://${cfg.loopbackHost ?? "127.0.0.1"}:${server.port}/callback`;
    const u = new URL(cfg.authorizationEndpoint);
    u.searchParams.set("response_type", "code");
    u.searchParams.set("client_id", cfg.clientId);
    u.searchParams.set("redirect_uri", redirectUri);
    if (cfg.scopes.length) u.searchParams.set("scope", cfg.scopes.join(" "));
    u.searchParams.set("state", state);
    u.searchParams.set("code_challenge", challenge);
    u.searchParams.set("code_challenge_method", "S256");
    Object.entries(cfg.extraAuthorize ?? {}).forEach(([k, v]) => u.searchParams.set(k, v));
    downdraft.openExternal(u.toString());
    const timeout = setTimeout(() => rejectCode(new Error(`${label} authorization timed out waiting for the browser callback`)), 180_000);
    const got = await codePromise.finally(() => clearTimeout(timeout));
    if (got.state !== state) throw new Error(`${label} authorization state mismatch`);
    const body = new URLSearchParams({
      grant_type: "authorization_code",
      client_id: cfg.clientId,
      code: got.code,
      redirect_uri: redirectUri,
      code_verifier: verifier,
      ...cfg.extraToken,
    }).toString();
    const raw = await httpJson(api, cfg.tokenEndpoint, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body,
    });
    return tokenFromResponse(raw);
  } finally {
    server.close();
  }
}

export async function refreshOAuth(api: Api, cfg: OAuthProviderConfig, tokens: OAuthTokens): Promise<OAuthTokens> {
  if (!tokens.refreshToken) throw new Error("oauth token is expired and has no refresh token — reconnect the account");
  const body = new URLSearchParams({
    grant_type: "refresh_token",
    client_id: cfg.clientId,
    refresh_token: tokens.refreshToken,
    ...cfg.extraToken,
  }).toString();
  const raw = await httpJson(api, cfg.tokenEndpoint, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body,
  });
  return tokenFromResponse(raw, tokens);
}

export async function validOAuthToken(api: Api, cfg: OAuthProviderConfig, tokens: OAuthTokens): Promise<OAuthTokens> {
  if (!tokens.expiresAt || tokens.expiresAt > Date.now() + 30_000) return tokens;
  return refreshOAuth(api, cfg, tokens);
}

export function oauthConfigFor(kind: "googledrive" | "dropbox" | "onedrive", clientId: string): OAuthProviderConfig {
  if (kind === "googledrive") {
    return {
      authorizationEndpoint: "https://accounts.google.com/o/oauth2/v2/auth",
      tokenEndpoint: "https://oauth2.googleapis.com/token",
      clientId,
      scopes: ["https://www.googleapis.com/auth/drive.file"],
      extraAuthorize: { access_type: "offline", prompt: "consent" },
    };
  }
  if (kind === "dropbox") {
    return {
      authorizationEndpoint: "https://www.dropbox.com/oauth2/authorize",
      tokenEndpoint: "https://api.dropboxapi.com/oauth2/token",
      clientId,
      scopes: [],
      fixedLoopbackPort: DROPBOX_LOOPBACK_PORT,
      extraAuthorize: { token_access_type: "offline" },
    };
  }
  return {
    authorizationEndpoint: "https://login.microsoftonline.com/common/oauth2/v2.0/authorize",
    tokenEndpoint: "https://login.microsoftonline.com/common/oauth2/v2.0/token",
    clientId,
    scopes: ["offline_access", "Files.ReadWrite"],
    loopbackHost: "localhost",
  };
}

export function accountSecretKey(kind: string, account = "default"): string {
  return `oauth.${kind}.${account}`;
}

export function tokenExpiryText(tokens: OAuthTokens | null): string {
  if (!tokens) return "not connected";
  if (!tokens.expiresAt) return "connected";
  return tokens.expiresAt > Date.now() ? "connected" : "expired";
}

export function parseStoredTokens(v: string | null): OAuthTokens | null {
  if (!v) return null;
  try {
    const r = asRecord(JSON.parse(v));
    const accessToken = stringProp(r, "accessToken");
    if (!accessToken) return null;
    return {
      accessToken,
      refreshToken: stringProp(r, "refreshToken") || undefined,
      expiresAt: typeof r.expiresAt === "number" ? r.expiresAt : undefined,
      tokenType: stringProp(r, "tokenType") || undefined,
      scope: stringProp(r, "scope") || undefined,
    };
  } catch {
    return null;
  }
}
