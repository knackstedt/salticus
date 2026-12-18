import type { DocExportProgress } from "./export";
import type { PdfExportJob, PdfExportWorkerResponse } from "./pdf-export-protocol";

export interface PdfExportWorkerResult {
  bytes: Uint8Array;
  rasterFallback: boolean;
  fallbackError?: string;
}

interface PendingExport {
  resolve: (result: PdfExportWorkerResult) => void;
  reject: (err: Error) => void;
  onProgress?: (progress: DocExportProgress) => void;
}

export class DocPdfExportClient {
  private worker: Worker | null = null;
  private pending = new Map<number, PendingExport>();
  private nextJobId = 1;

  private ensureWorker(): Worker {
    if (this.worker) return this.worker;
    const worker = new Worker(new URL("./pdf-export-worker.ts", import.meta.url), { type: "module" });
    worker.addEventListener("message", (e: MessageEvent) => this.handleMessage(e.data as PdfExportWorkerResponse));
    worker.addEventListener("error", (e: ErrorEvent) => {
      this.failAll(new Error(e.message || "PDF export worker failed"));
    });
    this.worker = worker;
    return worker;
  }

  export(job: PdfExportJob, onProgress?: (progress: DocExportProgress) => void): Promise<PdfExportWorkerResult> {
    return new Promise((resolve, reject) => {
      let worker: Worker;
      try {
        worker = this.ensureWorker();
      } catch (err) {
        reject(err instanceof Error ? err : new Error(String(err)));
        return;
      }
      const jobId = this.nextJobId++;
      this.pending.set(jobId, { resolve, reject, onProgress });
      try {
        worker.postMessage({ type: "export", jobId, ...job });
      } catch (err) {
        this.pending.delete(jobId);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private handleMessage(msg: PdfExportWorkerResponse): void {
    if (!msg || typeof msg.jobId !== "number") return;
    const pending = this.pending.get(msg.jobId);
    if (!pending) return;
    if (msg.type === "progress") {
      pending.onProgress?.(msg.progress);
      return;
    }
    this.pending.delete(msg.jobId);
    if (msg.type === "result") {
      pending.resolve({ bytes: msg.bytes, rasterFallback: msg.rasterFallback, fallbackError: msg.fallbackError });
    } else {
      pending.reject(new Error(msg.error));
    }
  }

  private failAll(err: Error): void {
    const worker = this.worker;
    this.worker = null;
    if (worker) {
      try { worker.terminate(); } catch { }
    }
    this.pending.forEach(p => p.reject(err));
    this.pending.clear();
  }

  terminate(): void {
    this.failAll(new Error("PDF export worker terminated"));
  }
}
