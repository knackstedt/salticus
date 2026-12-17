// ============================================================================
// pdf/source.ts — deterministic source envelopes embedded into exported PDFs.
// ============================================================================

import type { Doc } from "../editor/model";
import type { WbContent } from "../wb/model";
import { encodeUtf8 } from "./core";

/** JSON stringify with object keys sorted recursively. Arrays retain order —
 * document/block/item order is semantic. */
export function stableJson(value: unknown): string {
  const normalize = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(normalize);
    if (!v || typeof v !== "object") return v;
    const out: Record<string, unknown> = {};
    Object.keys(v as Record<string, unknown>).sort().forEach((k) => {
      const val = normalize((v as Record<string, unknown>)[k]);
      if (val !== undefined) out[k] = val;
    });
    return out;
  };
  return JSON.stringify(normalize(value), null, 2);
}

export interface EmbeddedAssetManifestEntry {
  id: string;
  file: string;
  mime: string;
  sha256: string;
}

export interface EmbeddedDiagramManifestEntry {
  id: string;
  file: string;
}

export function documentSourceBytes(doc: Doc,
  embeds: EmbeddedDiagramManifestEntry[] = [],
  assets: EmbeddedAssetManifestEntry[] = []): Uint8Array {
  return encodeUtf8(stableJson({
    format: "salticus/document",
    formatVersion: 1,
    document: doc,
    embeds,
    assets,
  }));
}

export function whiteboardSourceBytes(wb: WbContent,
  assets: EmbeddedAssetManifestEntry[] = [],
  scope: "board" | "selection" = "board"): Uint8Array {
  return encodeUtf8(stableJson({
    format: "salticus/whiteboard",
    formatVersion: 1,
    modelVersion: wb.v ?? 3,
    exportedScope: scope,
    whiteboard: wb,
    assets,
  }));
}
