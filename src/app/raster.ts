// ============================================================================
// app/raster.ts — RGBA image helpers + minimal image-backed PDF writer.
// ============================================================================

import { deflateSync } from "node:zlib";

export interface RgbaImage { w: number; h: number; data: Uint8Array }

/** Crop RGBA pixels to a rect (clamped to bounds). */
export function cropRgba(img: RgbaImage, x: number, y: number, w: number, h: number): RgbaImage {
  const x0 = Math.max(0, Math.round(x)), y0 = Math.max(0, Math.round(y));
  const x1 = Math.min(img.w, Math.round(x + w)), y1 = Math.min(img.h, Math.round(y + h));
  const cw = Math.max(1, x1 - x0), chh = Math.max(1, y1 - y0);
  const out = new Uint8Array(cw * chh * 4);
  for (let r = 0; r < chh; r++) {
    out.set(img.data.subarray(((y0 + r) * img.w + x0) * 4, ((y0 + r) * img.w + x0 + cw) * 4), r * cw * 4);
  }
  return { w: cw, h: chh, data: out };
}

export interface PdfPageSize {
  widthPt: number;
  heightPt: number;
}

function rgbDeflate(img: RgbaImage): Uint8Array {
  const rgb = new Uint8Array(img.w * img.h * 3);
  for (let i = 0, j = 0; i < img.data.length; i += 4, j += 3) {
    rgb[j] = img.data[i]!; rgb[j + 1] = img.data[i + 1]!; rgb[j + 2] = img.data[i + 2]!;
  }
  return deflateSync(rgb, { level: 6 });
}

const pdfNum = (v: number) => Math.round(v * 100) / 100;

function buildPdf(pageCount: number, imageAt: (index: number) => RgbaImage, pageSize?: PdfPageSize, onPage?: (page: number, pages: number) => void): Uint8Array {
  if (pageCount <= 0) throw new Error("pdf export needs at least one image");
  const enc = new TextEncoder();
  const objects: { id: number; parts: Uint8Array[] }[] = [];
  const kids: string[] = [];

  for (let i = 0; i < pageCount; i++) {
    const img = imageAt(i);
    const pageId = 3 + i * 3;
    const imageId = pageId + 1;
    const contentId = pageId + 2;
    kids.push(`${pageId} 0 R`);
    const pw = pdfNum(pageSize?.widthPt ?? img.w);
    const ph = pdfNum(pageSize?.heightPt ?? img.h);
    const imgData = rgbDeflate(img);
    const stream = `q\n${pw} 0 0 ${ph} 0 0 cm\n/Im0 Do\nQ\n`;
    objects.push(
      {
        id: pageId,
        parts: [enc.encode(`${pageId} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${pw} ${ph}] /Resources << /XObject << /Im0 ${imageId} 0 R >> >> /Contents ${contentId} 0 R >>\nendobj\n`)],
      },
      {
        id: imageId,
        parts: [
          enc.encode(`${imageId} 0 obj\n<< /Type /XObject /Subtype /Image /Width ${img.w} /Height ${img.h} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /FlateDecode /Length ${imgData.length} >>\nstream\n`),
          imgData,
          enc.encode(`\nendstream\nendobj\n`),
        ],
      },
      {
        id: contentId,
        parts: [enc.encode(`${contentId} 0 obj\n<< /Length ${enc.encode(stream).length} >>\nstream\n${stream}endstream\nendobj\n`)],
      },
    );
    onPage?.(i + 1, pageCount);
  }

  objects.unshift(
    { id: 1, parts: [enc.encode(`1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n`)] },
    { id: 2, parts: [enc.encode(`2 0 obj\n<< /Type /Pages /Kids [${kids.join(" ")}] /Count ${pageCount} >>\nendobj\n`)] },
  );

  const maxId = 2 + pageCount * 3;
  const head = enc.encode("%PDF-1.4\n");
  const parts: Uint8Array[] = [head];
  const offsets = Array.from({ length: maxId + 1 }, () => 0);
  let pos = head.length;
  objects.forEach((obj) => {
    offsets[obj.id] = pos;
    obj.parts.forEach((part) => {
      parts.push(part);
      pos += part.length;
    });
  });
  const xrefPos = pos;
  const xref = [`xref\n0 ${maxId + 1}\n0000000000 65535 f \n`];
  for (let id = 1; id <= maxId; id++) {
    xref.push(`${String(offsets[id]!).padStart(10, "0")} 00000 n \n`);
  }
  parts.push(enc.encode(xref.join("") + `trailer\n<< /Size ${maxId + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF`));
  const out = new Uint8Array(parts.reduce((s, p) => s + p.length, 0));
  let at = 0;
  parts.forEach((part) => { out.set(part, at); at += part.length; });
  return out;
}

/** Minimal PDF embedding each RGBA image as one full page (FlateDecode, RGB).
 *  Page dimensions default to pixel dimensions; callers that know their
 *  logical units can supply physical-point dimensions explicitly. */
export function pdfFromRgbaPages(images: RgbaImage[], pageSize?: PdfPageSize): Uint8Array {
  return buildPdf(images.length, (i) => images[i]!, pageSize);
}

/** Callback-backed variant: rendering each page inside the PDF loop lets raw
 *  page bitmaps be garbage-collected after their compressed stream is built. */
export function pdfFromRgbaPageSource(pageCount: number,
  imageAt: (index: number) => RgbaImage, pageSize?: PdfPageSize,
  onPage?: (page: number, pages: number) => void): Uint8Array {
  return buildPdf(pageCount, imageAt, pageSize, onPage);
}

/** Minimal single-page PDF embedding an RGBA image. */
export function pdfFromRgba(img: RgbaImage, pageSize?: PdfPageSize): Uint8Array {
  return pdfFromRgbaPages([img], pageSize);
}
