import { RunCache } from "../text/run-cache";
import { loadFaces } from "../text/fonts";
import { docPdfBytes, type DocExportProgress } from "./export";
import { docVectorPdfBytes } from "./pdfexport";
import type { PdfExportWorkerRequest, PdfExportWorkerResponse } from "./pdf-export-protocol";

let cachePromise: Promise<RunCache> | null = null;

function post(msg: PdfExportWorkerResponse, transfer?: Transferable[]): void {
  (self as unknown as { postMessage: (msg: PdfExportWorkerResponse, transfer?: Transferable[]) => void }).postMessage(msg, transfer);
}

async function exportCache(): Promise<RunCache> {
  if (!cachePromise) {
    cachePromise = (async () => {
      const cache = new RunCache(null);
      await cache.init();
      const defs = await loadFaces();
      defs.forEach(def => cache.registerFace(def));
      if (!cache.ready) throw new Error("worker text pipeline unavailable");
      return cache;
    })();
  }
  try {
    return await cachePromise;
  } catch (err) {
    cachePromise = null;
    throw err;
  }
}

function exactBytes(bytes: Uint8Array): Uint8Array {
  return bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
    ? bytes : new Uint8Array(bytes);
}

async function runExport(req: PdfExportWorkerRequest): Promise<void> {
  let lastPost = 0;
  let lastKey = "";
  const report = (progress: DocExportProgress, force = false) => {
    const key = `${progress.phase}:${progress.page ?? 0}:${progress.pages ?? 0}`;
    const now = performance.now();
    if (!force && key === lastKey && now - lastPost < 40) return;
    lastPost = now;
    lastKey = key;
    post({ type: "progress", jobId: req.jobId, progress });
  };
  report({ phase: "preparing", progress: 0.01 }, true);
  try {
    const cache = await exportCache();
    const reporter = (progress: DocExportProgress) => report(progress);
    let bytes: Uint8Array;
    let rasterFallback = req.forceRaster;
    let fallbackError: string | undefined;
    if (req.forceRaster) {
      bytes = docPdfBytes(req.doc, cache, req.theme, req.title, req.options, reporter);
    } else {
      try {
        bytes = await docVectorPdfBytes(req.doc, cache, req.theme, req.title, req.options, reporter);
      } catch (err) {
        rasterFallback = true;
        fallbackError = String(err);
        bytes = docPdfBytes(req.doc, cache, req.theme, req.title, req.options, reporter);
      }
    }
    const out = exactBytes(bytes);
    report({ phase: "compressing", progress: 1 }, true);
    post({ type: "result", jobId: req.jobId, bytes: out, rasterFallback, fallbackError }, [out.buffer]);
  } catch (err) {
    post({ type: "error", jobId: req.jobId, error: err instanceof Error ? err.message : String(err) });
  }
}

self.onmessage = (e: MessageEvent) => {
  const req = e.data as PdfExportWorkerRequest;
  if (!req || req.type !== "export") return;
  void runExport(req);
};
