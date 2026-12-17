// ============================================================================
// pdf/vector.ts — small PDFKit drawing helpers using salticus RGBA colors.
// ============================================================================

import { colorAlpha, colorHex, type PdfColor, type PdfContext } from "./core";

export function fillRect(pdf: PdfContext, x: number, y: number, w: number, h: number,
  color: PdfColor, opacity = 1): void {
  if (w <= 0 || h <= 0) return;
  pdf.doc.save();
  pdf.doc.fillColor(colorHex(color), colorAlpha(color, opacity));
  pdf.doc.rect(x, y, w, h).fill();
  pdf.doc.restore();
}

export function fillRoundedRect(pdf: PdfContext, x: number, y: number, w: number, h: number,
  radius: number, color: PdfColor, opacity = 1): void {
  if (w <= 0 || h <= 0) return;
  pdf.doc.save();
  pdf.doc.fillColor(colorHex(color), colorAlpha(color, opacity));
  pdf.doc.roundedRect(x, y, w, h, Math.max(0, radius)).fill();
  pdf.doc.restore();
}

export function strokeLine(pdf: PdfContext, x1: number, y1: number, x2: number, y2: number,
  width: number, color: PdfColor, opacity = 1): void {
  if (width <= 0) return;
  pdf.doc.save();
  pdf.doc.lineWidth(width).lineCap("round");
  pdf.doc.strokeColor(colorHex(color), colorAlpha(color, opacity));
  pdf.doc.moveTo(x1, y1).lineTo(x2, y2).stroke();
  pdf.doc.restore();
}

export function strokePolyline(pdf: PdfContext, pts: number[], width: number,
  color: PdfColor, opts: { closed?: boolean; opacity?: number; dash?: number[] | "dot"; dashPhase?: number; fill?: PdfColor } = {}): void {
  if (pts.length < 4 || width <= 0) return;
  pdf.doc.save();
  if (opts.dash === "dot") {
    pdf.doc.dash(0.01, { space: Math.max(0.01, width * 1.6), phase: opts.dashPhase ?? 0 });
  } else if (opts.dash?.length) {
    const first = opts.dash[0]!;
    pdf.doc.dash(Math.max(0.01, first), { space: Math.max(0.01, opts.dash[1] ?? first), phase: opts.dashPhase ?? 0 });
  }
  pdf.doc.lineWidth(width).lineCap("round").lineJoin("round");
  pdf.doc.strokeColor(colorHex(color), colorAlpha(color, opts.opacity ?? 1));
  if (opts.fill) pdf.doc.fillColor(colorHex(opts.fill), colorAlpha(opts.fill, opts.opacity ?? 1));
  pdf.doc.moveTo(pts[0]!, pts[1]!);
  for (let i = 2; i + 1 < pts.length; i += 2) pdf.doc.lineTo(pts[i]!, pts[i + 1]!);
  if (opts.closed) pdf.doc.closePath();
  if (opts.fill) pdf.doc.fillAndStroke() as unknown as void;
  else pdf.doc.stroke();
  pdf.doc.restore();
}

export function fillPolygon(pdf: PdfContext, pts: number[], color: PdfColor, opacity = 1): void {
  if (pts.length < 6) return;
  pdf.doc.save();
  pdf.doc.fillColor(colorHex(color), colorAlpha(color, opacity));
  pdf.doc.moveTo(pts[0]!, pts[1]!);
  for (let i = 2; i + 1 < pts.length; i += 2) pdf.doc.lineTo(pts[i]!, pts[i + 1]!);
  pdf.doc.closePath().fill();
  pdf.doc.restore();
}

export function fillEllipse(pdf: PdfContext, x: number, y: number, w: number, h: number,
  color: PdfColor, opacity = 1): void {
  if (w <= 0 || h <= 0) return;
  pdf.doc.save();
  pdf.doc.fillColor(colorHex(color), colorAlpha(color, opacity));
  pdf.doc.ellipse(x + w / 2, y + h / 2, w / 2, h / 2).fill();
  pdf.doc.restore();
}

export function fillCircle(pdf: PdfContext, cx: number, cy: number, r: number,
  color: PdfColor, opacity = 1): void {
  if (r <= 0) return;
  pdf.doc.save();
  pdf.doc.fillColor(colorHex(color), colorAlpha(color, opacity));
  pdf.doc.circle(cx, cy, r).fill();
  pdf.doc.restore();
}
