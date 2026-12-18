import type { Doc } from "./model";
import type { EditorTheme } from "./layout";
import type { DocExportOptions, DocExportProgress } from "./export";

export interface PdfExportJob {
  doc: Doc;
  theme: EditorTheme;
  title: string;
  options?: DocExportOptions;
  forceRaster: boolean;
}

export type PdfExportWorkerRequest = PdfExportJob & {
  type: "export";
  jobId: number;
};

export type PdfExportWorkerResponse =
  | { type: "progress"; jobId: number; progress: DocExportProgress }
  | { type: "result"; jobId: number; bytes: Uint8Array; rasterFallback: boolean; fallbackError?: string }
  | { type: "error"; jobId: number; error: string };
