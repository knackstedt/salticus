// ============================================================================
// pageshot-pdf.ts — license/source-page snapshot PDFs.
//
// Composes a provenance PDF: page 1 is a text metadata block (URL, accessed
// date, title, author, license) rendered as real text; following pages embed
// the offscreen webui raster capture of the page. Used by the asset/music
// library plugins to force-attach license evidence at import time. Falls
// back to a metadata-only PDF when no capture is available.
// ============================================================================

import { PdfContext } from "../pdf/core";

export interface PageshotMeta {
  url: string;
  accessedAt: string; // ISO
  title?: string;
  author?: string;
  license?: string;
  source?: string; // e.g. "itch.io"
}

/** Compose the provenance PDF. `png` is the offscreen capture (null →
 *  metadata-only). */
export async function composePageshotPdf(meta: PageshotMeta, pngs: Uint8Array[]): Promise<Uint8Array> {
  const pdf = new PdfContext({ title: `Source snapshot — ${meta.title ?? meta.url}`, subject: "license provenance" });
  // ── metadata page ──
  pdf.addPage(595, 842); // A4
  const doc = pdf.doc;
  doc.fontSize(18).fillColor("#222222").text("Source Page Snapshot", 50, 50);
  doc.fontSize(10).fillColor("#666666").text("Captured for license attribution — salticus asset library", 50, 76);
  let y = 110;
  const row = (label: string, value: string) => {
    doc.fontSize(9).fillColor("#888888").text(label, 50, y);
    doc.fontSize(11).fillColor("#222222").text(value || "—", 150, y - 1, { width: 395 });
    y += value.length > 60 ? 34 : 22;
  };
  row("Source URL", meta.url);
  row("Accessed at", meta.accessedAt);
  row("Title", meta.title ?? "");
  row("Author", meta.author ?? "");
  row("License", meta.license ?? "");
  row("Source", meta.source ?? "");
  y += 10;
  doc.fontSize(9).fillColor("#888888").text(
    "The following pages are a raster capture of the source page as it appeared at the access date.",
    50, y, { width: 495 });

  // ── capture pages ──
  for (const png of pngs) {
    try {
      const ref = pdf.images.register(png);
      // PNG dimensions come from the IHDR (bytes 16-24).
      if (png.length < 24) continue;
      const dv = new DataView(png.buffer, png.byteOffset, png.byteLength);
      const w = dv.getUint32(16), h = dv.getUint32(20);
      const scale = 595 / w;
      const pageH = Math.min(2000, Math.max(200, h * scale));
      pdf.addPage(595, pageH);
      doc.save();
      doc.image(ref.key, 0, 0, { width: w * scale, height: h * scale });
      doc.restore();
    } catch { /* undecodable capture — skip page */ }
  }
  return pdf.finish();
}
