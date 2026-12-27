import type { Api } from "./types";
import { ellipsize } from "./util";

export interface HttpOptions {
  method?: string;
  headers?: Record<string, string>;
  body?: string | Uint8Array;
  timeoutMs?: number;
}

export async function httpJson(api: Api, url: string, opts: HttpOptions = {}): Promise<unknown> {
  const res = await api.net.fetch(url, {
    method: opts.method ?? "GET",
    headers: opts.headers,
    body: opts.body,
    timeoutMs: opts.timeoutMs ?? 45_000,
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${opts.method ?? "GET"} ${url} failed (${res.status}): ${ellipsize(text, 240)}`);
  if (!text.trim()) return null;
  try { return JSON.parse(text); } catch { return text; }
}

export async function httpBytes(api: Api, url: string, opts: HttpOptions = {}): Promise<{ bytes: Uint8Array; headers: Record<string, string>; status: number }> {
  const res = await api.net.fetch(url, {
    method: opts.method ?? "GET",
    headers: opts.headers,
    body: opts.body,
    timeoutMs: opts.timeoutMs ?? 60_000,
  });
  const bytes = await res.bytes();
  if (!res.ok) {
    const text = new TextDecoder().decode(bytes);
    throw new Error(`${opts.method ?? "GET"} ${url} failed (${res.status}): ${ellipsize(text, 240)}`);
  }
  return { bytes, headers: res.headers, status: res.status };
}

export function qs(params: Record<string, string | number | boolean | undefined>): string {
  const u = new URLSearchParams();
  Object.entries(params).forEach(([k, v]) => {
    if (v !== undefined && v !== "") u.set(k, String(v));
  });
  const s = u.toString();
  return s ? `?${s}` : "";
}
