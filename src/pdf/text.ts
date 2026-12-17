// ============================================================================
// pdf/text.ts — positioned text emission with granular bitmap fallback.
// ============================================================================

import type { RunCache } from "../text/run-cache";
import { EMOJI_FACE } from "../text/fonts";
import { colorAlpha, colorHex, type PdfColor, type PdfContext } from "./core";

export interface PdfTextRun {
  faceKey: string;
  text: string;
  /** Pen x in source logical units. */
  x: number;
  /** Alphabetic baseline y in source logical units. */
  baseline: number;
  /** Font size in source logical units. */
  sizePx: number;
  color: PdfColor;
  /** Source logical unit → PDF point scale. */
  unitScale: number;
  /** Supersampling for raster fallback. */
  rasterScale?: number;
  opacity?: number;
  partialComplexRun?: boolean;
}

function isComplexScript(text: string): boolean {
  return /[\u0590-\u08ff\u0e00-\u0fff\u1000-\u109f\u1780-\u17ff]/.test(text);
}

export function shouldRasterizeText(pdf: PdfContext, faceKey: string, text: string,
  opts: { partialComplexRun?: boolean } = {}): boolean {
  if (!text) return false;
  if (faceKey === EMOJI_FACE) return true;
  if (!pdf.fonts.pdfName(faceKey)) return true;
  // A hard slice through a shaped complex-script run can change joining forms
  // when PDFKit reshapes it in isolation. Bitmap is the faithful fallback.
  if (opts.partialComplexRun && isComplexScript(text)) return true;
  return false;
}

/** Draw one already-positioned run. Returns true when real PDF text was used. */
export function drawPdfText(pdf: PdfContext, cache: RunCache, run: PdfTextRun): boolean {
  if (!run.text) return true;
  const scale = run.unitScale;
  const opacity = (run.opacity ?? 1) * colorAlpha(run.color);
  if (!shouldRasterizeText(pdf, run.faceKey, run.text, { partialComplexRun: run.partialComplexRun })) {
    const font = pdf.fonts.pdfName(run.faceKey)!;
    pdf.doc.save();
    pdf.doc.font(font).fontSize(Math.max(0.1, run.sizePx * scale));
    pdf.doc.fillColor(colorHex(run.color), opacity);
    pdf.doc.text(run.text, run.x * scale, run.baseline * scale, {
      lineBreak: false,
      baseline: "alphabetic",
    });
    pdf.doc.restore();
    return true;
  }

  const rs = Math.max(1, run.rasterScale ?? 2);
  const px = cache.renderChunkPixels(run.faceKey, Math.max(1, run.sizePx * rs), run.text);
  if (!px) return false;
  const ref = pdf.images.registerRgba(px.width, px.height, px.data);
  const logicalW = px.drawW / rs;
  const logicalH = px.drawH / rs;
  const baselineInBitmap = px.baselineInBitmap / rs;
  pdf.images.draw(ref,
    run.x * scale,
    (run.baseline - baselineInBitmap) * scale,
    logicalW * scale,
    logicalH * scale,
    opacity);
  return false;
}

/** Draw a segment split across the same fallback chain the screen uses. */
export function drawPdfTextWithFallback(pdf: PdfContext, cache: RunCache,
  faceKey: string, sizePx: number, text: string, chain: string[],
  x: number, baseline: number, color: PdfColor, unitScale: number,
  opacity = 1): void {
  if (!text) return;
  let penX = x;
  cache.fallbackPieces(faceKey, sizePx, text, chain).forEach((piece) => {
    if (/^\u200D+$/.test(piece.text)) return;
    drawPdfText(pdf, cache, {
      faceKey: piece.face,
      text: piece.text,
      x: penX,
      baseline,
      sizePx,
      color,
      unitScale,
      opacity,
    });
    penX += cache.getRun(piece.face, sizePx, piece.text)?.advance ?? 0;
  });
}
