import type { Api } from "./types";

/** Per-process fallback for platforms without an OS keychain. The secrets
 * API contract explicitly allows session-scoped prompting; keeping the value
 * in memory avoids modal loops during one run without writing tokens in
 * plaintext settings. */
const sessionSecrets = new Map<string, string>();

export function secretGet(api: Api, key: string): string | null {
  return api.secrets.get(key) ?? sessionSecrets.get(key) ?? null;
}

export function secretSet(api: Api, key: string, value: string): boolean {
  const persistent = api.secrets.set(key, value);
  if (!persistent) sessionSecrets.set(key, value);
  else sessionSecrets.delete(key);
  return persistent;
}
