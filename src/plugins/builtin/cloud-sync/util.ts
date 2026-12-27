import { createHash, randomBytes, createHash as hash256 } from "node:crypto";

export function sha256Text(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

export function sha256Bytes(bytes: Uint8Array): string {
  return hash256("sha256").update(bytes).digest("hex");
}

export function encodeUtf8(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

export function decodeUtf8(bytes: Uint8Array): string {
  return new TextDecoder().decode(bytes);
}

export function randomId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}_${randomBytes(5).toString("hex")}`;
}

export function sanitizePathPart(s: string): string {
  const stripped = [...s].map(ch => /[\\/:*?"<>|]/.test(ch) || ch.charCodeAt(0) < 32 ? "-" : ch).join("");
  const clean = stripped.replace(/\s+/g, " ").trim().replace(/^\.+$/, "-");
  return clean.slice(0, 96) || "Untitled";
}

export function normalizeRemotePath(path: string): string {
  return path.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "").split("/").filter(seg => !!seg && seg !== "." && seg !== "..").join("/");
}

export function joinRemote(...parts: string[]): string {
  return normalizeRemotePath(parts.filter(Boolean).join("/"));
}

export function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

export function basicAuth(user: string, password: string): string {
  return `Basic ${Buffer.from(`${user}:${password}`, "utf8").toString("base64")}`;
}

export function asRecord(v: unknown): Record<string, unknown> {
  return v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : {};
}

export function asArray(v: unknown): unknown[] {
  return Array.isArray(v) ? v : [];
}

export function stringProp(v: unknown, key: string, fallback = ""): string {
  const x = asRecord(v)[key];
  return typeof x === "string" ? x : fallback;
}

export function numberProp(v: unknown, key: string, fallback = 0): number {
  const x = asRecord(v)[key];
  return typeof x === "number" ? x : fallback;
}

export function ellipsize(s: string, n = 140): string {
  return s.length > n ? `${s.slice(0, n - 1)}…` : s;
}
