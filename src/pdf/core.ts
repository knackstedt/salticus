// ============================================================================
// pdf/core.ts — PDFKit lifecycle, virtual files, fonts, images, attachments.
//
// PDFKit is deliberately isolated behind this module. Host paths are never
// passed to it: bytes are registered under export-scoped virtual paths, which
// both works with PDFKit's browser build and gives stable keys for object
// reuse inside one document.
// ============================================================================

import PDFDocument from "pdfkit";
// @ts-expect-error pdfkit does not ship types for the output helper.
import { toBytes } from "pdfkit/output";
import { createHash } from "node:crypto";
import { encodePNG } from "@downdraft/platform-native";
import type { FaceDef } from "../text/run-cache";

type PdfDocument = PDFKit.PDFDocument;

type RegisterFileFn = (path: string, data?: Uint8Array, options?: { birthtime?: Date; ctime?: Date }) => void;
const registerVirtualFile = (PDFDocument as unknown as { registerFile?: RegisterFileFn }).registerFile;

// pdfkit 0.20 exports registerFile as a named ES export rather than a static
// on the constructor. Importing it directly is untyped in @types/pdfkit, so
// use a runtime import shape tolerant of either packaging mode.
import * as pdfkitModule from "pdfkit";
const moduleRegisterFile = (pdfkitModule as unknown as { registerFile?: RegisterFileFn }).registerFile;
const registerFile: RegisterFileFn | undefined = moduleRegisterFile ?? registerVirtualFile;

export function sha256Hex(data: Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

function virtualBytes(path: string, data: Uint8Array): void {
  if (!registerFile) throw new Error("pdfkit registerFile unavailable");
  registerFile(path, data);
}

function unregisterVirtualBytes(path: string): void {
  if (!registerFile) return;
  try { registerFile(path, undefined); } catch { /* best effort cleanup */ }
}

export interface PdfContextOptions {
  title?: string;
  author?: string;
  subject?: string;
  creator?: string;
  compress?: boolean;
}

export class PdfContext {
  readonly doc: PdfDocument;
  readonly id = `pdf-${Date.now().toString(36)}-${Math.floor(Math.random() * 0xffffffff).toString(36)}`;
  readonly fonts: PdfFontRegistry;
  readonly images: PdfImageRegistry;
  readonly attachments: PdfAttachmentRegistry;
  private readonly virtualPaths = new Set<string>();
  private cleaned = false;

  constructor(opts: PdfContextOptions = {}) {
    const info: Record<string, string> = {
      Title: opts.title ?? "salticus export",
      Creator: opts.creator ?? "salticus",
      Producer: "salticus pdf exporter",
    };
    if (opts.author) info.Author = opts.author;
    if (opts.subject) info.Subject = opts.subject;
    this.doc = new PDFDocument({
      autoFirstPage: false,
      compress: opts.compress ?? true,
      margin: 0,
      info,
    });
    this.fonts = new PdfFontRegistry(this);
    this.images = new PdfImageRegistry(this);
    this.attachments = new PdfAttachmentRegistry(this);
  }

  virtualPath(kind: string, name: string): string {
    return `salticus://${this.id}/${kind}/${name}`;
  }

  registerVirtual(path: string, data: Uint8Array): string {
    virtualBytes(path, data);
    this.virtualPaths.add(path);
    return path;
  }

  addPage(widthPt: number, heightPt: number): void {
    this.doc.addPage({ size: [Math.max(1, widthPt), Math.max(1, heightPt)], margin: 0 });
  }

  async finish(): Promise<Uint8Array> {
    try {
      this.doc.end();
      const bytes = await toBytes(this.doc) as Uint8Array;
      return bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    } finally {
      this.cleanup();
    }
  }

  cleanup(): void {
    if (this.cleaned) return;
    this.cleaned = true;
    this.virtualPaths.forEach((p) => unregisterVirtualBytes(p));
    this.virtualPaths.clear();
  }
}

// ── fonts ───────────────────────────────────────────────────────────────────

export type PdfFontStatus = "embeddable" | "collection-unsupported" | "error";

export interface PdfFontInfo {
  key: string;
  pdfName?: string;
  status: PdfFontStatus;
  error?: string;
}

const COLLECTION_MEMBER: Record<string, string> = {
  "notosanscjk-regular.ttc": "NotoSansCJKjp-Regular",
  "msjh.ttc": "MicrosoftJhengHeiRegular",
  "msjhbd.ttc": "MicrosoftJhengHeiBold",
  "yugothr.ttc": "YuGothR-Regular",
  "yugothb.ttc": "YuGothB-Bold",
  "simsun.ttc": "SimSun",
  "apple color emoji.ttc": "AppleColorEmoji",
};

function basenameLower(path: string): string {
  const p = path.replace(/\\/g, "/");
  return p.slice(p.lastIndexOf("/") + 1).toLowerCase();
}

function isCollection(data: Uint8Array): boolean {
  return data.length >= 4 && data[0] === 0x74 && data[1] === 0x74 && data[2] === 0x63 && data[3] === 0x66;
}

export class PdfFontRegistry {
  private readonly infos = new Map<string, PdfFontInfo>();

  constructor(private readonly pdf: PdfContext) {}

  register(defs: FaceDef[]): void {
    defs.forEach((def) => this.registerFace(def));
  }

  registerFace(def: FaceDef): PdfFontInfo {
    const existing = this.infos.get(def.key);
    if (existing) return existing;
    const info: PdfFontInfo = { key: def.key, status: "embeddable" };
    this.infos.set(def.key, info);
    try {
      const cleanKey = def.key.replace(/[^A-Za-z0-9_.-]/g, "_");
      const ext = isCollection(def.data) ? "ttc" : "ttf";
      const path = this.pdf.virtualPath("font", `${cleanKey}.${ext}`);
      this.pdf.registerVirtual(path, def.data);
      const pdfName = `salticus-${cleanKey}`;
      const family = isCollection(def.data) ? COLLECTION_MEMBER[basenameLower(def.path)] : undefined;
      if (isCollection(def.data) && !family) {
        info.status = "collection-unsupported";
        info.error = `no collection member mapping for ${def.path}`;
        return info;
      }
      // PDFKit's typings predate the collection-family argument shape.
      (this.pdf.doc as unknown as { registerFont(name: string, src: string, family?: string): unknown })
        .registerFont(pdfName, path, family);
      info.pdfName = pdfName;
    } catch (err) {
      info.status = "error";
      info.error = err instanceof Error ? err.message : String(err);
      info.pdfName = undefined;
    }
    return info;
  }

  info(key: string): PdfFontInfo | undefined {
    return this.infos.get(key);
  }

  pdfName(key: string): string | undefined {
    const info = this.infos.get(key);
    return info?.status === "embeddable" ? info.pdfName : undefined;
  }
}

// ── images ──────────────────────────────────────────────────────────────────

export interface PdfImageRef {
  key: string;
  path: string;
  mime: "image/png" | "image/jpeg";
  bytes: Uint8Array;
}

export class PdfImageRegistry {
  private readonly byHash = new Map<string, PdfImageRef>();

  constructor(private readonly pdf: PdfContext) {}

  register(bytes: Uint8Array, preferredKey?: string): PdfImageRef {
    const hash = sha256Hex(bytes);
    const key = preferredKey ? `${preferredKey}:${hash}` : hash;
    const existing = this.byHash.get(key) ?? this.byHash.get(hash);
    if (existing) return existing;
    const png = bytes.length >= 4 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47;
    const jpeg = bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xd8;
    if (!png && !jpeg) throw new Error("PDF image fallback supports PNG/JPEG bytes only");
    const mime = png ? "image/png" as const : "image/jpeg" as const;
    const path = this.pdf.virtualPath("image", `${hash}.${png ? "png" : "jpg"}`);
    this.pdf.registerVirtual(path, bytes);
    const ref: PdfImageRef = { key, path, mime, bytes };
    this.byHash.set(key, ref);
    this.byHash.set(hash, ref);
    return ref;
  }

  registerRgba(width: number, height: number, rgba: Uint8Array): PdfImageRef {
    return this.register(encodePNG(width, height, rgba));
  }

  draw(ref: PdfImageRef, x: number, y: number, w: number, h: number, opacity = 1): void {
    if (w <= 0 || h <= 0) return;
    this.pdf.doc.save();
    (this.pdf.doc as unknown as { image(src: string, x: number, y: number, options: Record<string, unknown>): unknown })
      .image(ref.path, x, y, { width: w, height: h, opacity });
    this.pdf.doc.restore();
  }
}

// ── attachments ─────────────────────────────────────────────────────────────

export interface PdfAttachmentRef {
  key: string;
  name: string;
  sha256: string;
}

export class PdfAttachmentRegistry {
  private readonly byHash = new Map<string, PdfAttachmentRef>();
  private readonly usedNames = new Set<string>();

  constructor(private readonly pdf: PdfContext) {}

  attach(data: Uint8Array, name: string, type: string,
    relationship: "Source" | "Data" | "Supplement" | "Unspecified" = "Unspecified",
    description?: string): PdfAttachmentRef {
    const sha256 = sha256Hex(data);
    const existing = this.byHash.get(sha256);
    if (existing) return existing;
    let finalName = name;
    for (let i = 2; this.usedNames.has(finalName); i++) {
      const dot = name.lastIndexOf(".");
      finalName = dot > 0 ? `${name.slice(0, dot)}-${i}${name.slice(dot)}` : `${name}-${i}`;
    }
    this.usedNames.add(finalName);
    (this.pdf.doc as unknown as {
      file(src: Uint8Array, options: Record<string, unknown>): unknown;
    }).file(data, {
      name: finalName,
      type,
      relationship,
      description,
    });
    const ref = { key: sha256, name: finalName, sha256 };
    this.byHash.set(sha256, ref);
    return ref;
  }
}

// ── colors and small helpers ────────────────────────────────────────────────

export type PdfColor = [number, number, number, number];

export function colorHex(c: PdfColor): string {
  const r = Math.round(Math.max(0, Math.min(1, c[0])) * 255);
  const g = Math.round(Math.max(0, Math.min(1, c[1])) * 255);
  const b = Math.round(Math.max(0, Math.min(1, c[2])) * 255);
  return `#${((1 << 24) | (r << 16) | (g << 8) | b).toString(16).slice(1)}`;
}

export function colorAlpha(c: PdfColor, mul = 1): number {
  return Math.max(0, Math.min(1, c[3] * mul));
}

export function encodeUtf8(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}
