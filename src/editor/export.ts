// ============================================================================
// editor/export.ts — software-rendered document export (PNG + paginated PDF).
//
// The editor's GPU pipeline is viewport-bound, so exports re-lay the document
// at an A4-like column width and rasterize it directly through RunCache.
// ============================================================================

import { encodePNG } from "@downdraft/platform-native";
import { pdfFromRgbaPageSource, type RgbaImage } from "../app/raster";
import type { Rgba } from "../text/gpu-text";
import type { ChunkPixels, RunCache } from "../text/run-cache";
import { DocLayouter, INDENT, TABLE_CELL_PAD_X, TABLE_CELL_PAD_Y, type DocLayout, type EditorTheme, type LaidLine, type LaidSegment } from "./layout";
import type { Block, Doc } from "./model";
import { resolveTableColors } from "./table";

export const DOC_EXPORT_PAGE_W = 794;
export const DOC_EXPORT_PAGE_H = 1123;
export const DOC_EXPORT_MARGIN_X = 56;
export const DOC_EXPORT_HEADER_H = 72;
export const DOC_EXPORT_PAGE_TOP = 48;
export const DOC_EXPORT_PAGE_BOTTOM = 48;
export const DOC_EXPORT_PAD_BOTTOM = 48;
export const DOC_EXPORT_PDF_W_PT = 595.28;
export const DOC_EXPORT_PDF_H_PT = 841.89;

const TITLE_FACE = "inter:600:normal";
const TITLE_PX = 24;
const PAD_TOP = 28;

export type DocPdfPageSize = "a4" | "letter";
export type DocPdfOrientation = "portrait" | "landscape";
export type DocPdfMarginPreset = "narrow" | "normal" | "wide";
export type DocPdfMode = "vector" | "raster";

export interface DocExportOptions {
  /** Raster supersampling for PNG output / raster PDF fallback. */
  scale?: number;
  /** PDF rendering backend. Vector is the default; raster is compatibility output. */
  mode?: DocPdfMode;
  pageSize?: DocPdfPageSize;
  orientation?: DocPdfOrientation;
  margins?: DocPdfMarginPreset;
  /** Include the document title header on the first page. */
  includeTitle?: boolean;
  /** Emit clickable PDF link annotations in vector mode. */
  includeLinks?: boolean;
  /** Embed machine-readable document/diagram source JSON. */
  includeSource?: boolean;
  /** Embed referenced image assets as separate PDF file attachments. */
  includeAssets?: boolean;
}

export type DocExportProgressPhase = "preparing" | "layout" | "fonts" | "rendering" | "embedding" | "compressing";

export interface DocExportProgress {
  phase: DocExportProgressPhase;
  progress: number;
  page?: number;
  pages?: number;
}

export type DocExportProgressReporter = (progress: DocExportProgress) => void;

export interface DocExportGeometry {
  pageW: number;
  pageH: number;
  pdfW: number;
  pdfH: number;
  marginX: number;
  headerH: number;
  pageTop: number;
  pageBottom: number;
  padBottom: number;
  includeTitle: boolean;
}

/** Export geometry in the same logical coordinate system the raster exporter
 *  has always used. Normal/A4/portrait exactly preserves the legacy layout. */
export function docExportGeometry(opts?: DocExportOptions): DocExportGeometry {
  const landscape = opts?.orientation === "landscape";
  const letter = opts?.pageSize === "letter";
  const baseW = letter ? 612 : DOC_EXPORT_PDF_W_PT;
  const baseH = letter ? 792 : DOC_EXPORT_PDF_H_PT;
  const pdfW = landscape ? baseH : baseW;
  const pdfH = landscape ? baseW : baseH;
  const unit = DOC_EXPORT_PDF_W_PT / DOC_EXPORT_PAGE_W;
  const marginPreset = opts?.margins ?? "normal";
  const marginX = marginPreset === "narrow" ? 36 : marginPreset === "wide" ? 80 : DOC_EXPORT_MARGIN_X;
  const marginY = marginPreset === "narrow" ? 36 : marginPreset === "wide" ? 72 : DOC_EXPORT_PAGE_TOP;
  const includeTitle = opts?.includeTitle ?? true;
  return {
    pageW: pdfW / unit,
    pageH: pdfH / unit,
    pdfW,
    pdfH,
    marginX,
    headerH: includeTitle ? marginY + 24 : marginY,
    pageTop: marginY,
    pageBottom: marginY,
    padBottom: marginY,
    includeTitle,
  };
}

interface DrawRange {
  start: number;
  end: number;
}

const clamp01 = (v: number) => Math.max(0, Math.min(1, v));

class SoftCanvas {
  readonly w: number;
  readonly h: number;
  readonly data: Uint8Array;
  private cx0 = 0;
  private cy0 = 0;
  private cx1: number;
  private cy1: number;

  constructor(readonly logicalW: number, readonly logicalH: number, readonly scale: number, bg: Rgba) {
    this.w = Math.max(1, Math.ceil(logicalW * scale));
    this.h = Math.max(1, Math.ceil(logicalH * scale));
    this.data = new Uint8Array(this.w * this.h * 4);
    this.cx1 = this.w;
    this.cy1 = this.h;
    const r = Math.round(bg[0] * 255), g = Math.round(bg[1] * 255), b = Math.round(bg[2] * 255);
    for (let i = 0; i < this.data.length; i += 4) {
      this.data[i] = r; this.data[i + 1] = g; this.data[i + 2] = b; this.data[i + 3] = 255;
    }
  }

  image(): RgbaImage {
    return { w: this.w, h: this.h, data: this.data };
  }

  setClip(x: number, y: number, w: number, h: number): void {
    const s = this.scale;
    this.cx0 = Math.max(0, Math.floor(x * s));
    this.cy0 = Math.max(0, Math.floor(y * s));
    this.cx1 = Math.min(this.w, Math.ceil((x + w) * s));
    this.cy1 = Math.min(this.h, Math.ceil((y + h) * s));
  }

  clearClip(): void {
    this.cx0 = 0; this.cy0 = 0; this.cx1 = this.w; this.cy1 = this.h;
  }

  private blend(x: number, y: number, r: number, g: number, b: number, a: number): void {
    if (x < this.cx0 || x >= this.cx1 || y < this.cy0 || y >= this.cy1) return;
    const sa = clamp01(a);
    if (sa <= 0) return;
    const i = (y * this.w + x) * 4;
    const inv = 1 - sa;
    this.data[i] = r * sa + this.data[i]! * inv;
    this.data[i + 1] = g * sa + this.data[i + 1]! * inv;
    this.data[i + 2] = b * sa + this.data[i + 2]! * inv;
    this.data[i + 3] = 255;
  }

  private blendColor(x: number, y: number, c: Rgba, coverage: number): void {
    this.blend(x, y, c[0] * 255, c[1] * 255, c[2] * 255, c[3] * coverage);
  }

  rect(x: number, y: number, w: number, h: number, color: Rgba): void {
    if (w <= 0 || h <= 0) return;
    const s = this.scale;
    const x0 = x * s, y0 = y * s, x1 = (x + w) * s, y1 = (y + h) * s;
    const px0 = Math.max(this.cx0, Math.floor(x0));
    const py0 = Math.max(this.cy0, Math.floor(y0));
    const px1 = Math.min(this.cx1, Math.ceil(x1));
    const py1 = Math.min(this.cy1, Math.ceil(y1));
    for (let py = py0; py < py1; py++) {
      const cy = clamp01(Math.min(y1, py + 1) - Math.max(y0, py));
      if (cy <= 0) continue;
      for (let px = px0; px < px1; px++) {
        const cx = clamp01(Math.min(x1, px + 1) - Math.max(x0, px));
        if (cx > 0) this.blendColor(px, py, color, cx * cy);
      }
    }
  }

  roundedRect(x: number, y: number, w: number, h: number, radius: number, color: Rgba): void {
    if (w <= 0 || h <= 0) return;
    if (radius <= 0) { this.rect(x, y, w, h, color); return; }
    const s = this.scale;
    const x0 = x * s, y0 = y * s, x1 = (x + w) * s, y1 = (y + h) * s;
    const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2;
    const hw = Math.max(0.5, (x1 - x0) / 2), hh = Math.max(0.5, (y1 - y0) / 2);
    const r = Math.max(0, Math.min(radius * s, hw, hh));
    const px0 = Math.max(this.cx0, Math.floor(x0 - 1));
    const py0 = Math.max(this.cy0, Math.floor(y0 - 1));
    const px1 = Math.min(this.cx1, Math.ceil(x1 + 1));
    const py1 = Math.min(this.cy1, Math.ceil(y1 + 1));
    for (let py = py0; py < py1; py++) {
      for (let px = px0; px < px1; px++) {
        const dx = Math.abs(px + 0.5 - cx) - (hw - r);
        const dy = Math.abs(py + 0.5 - cy) - (hh - r);
        const ax = Math.max(dx, 0), ay = Math.max(dy, 0);
        const sdf = Math.sqrt(ax * ax + ay * ay) + Math.min(Math.max(dx, dy), 0) - r;
        const cov = clamp01(0.5 - sdf);
        if (cov > 0) this.blendColor(px, py, color, cov);
      }
    }
  }

  /** Draw a device-pixel bitmap. x/y/w/h are device px; `color` tints coverage
   *  bitmaps and alpha-dims self-colored bitmaps. */
  bitmap(x: number, y: number, w: number, h: number, bmp: ChunkPixels, color: Rgba): void {
    if (w <= 0 || h <= 0 || bmp.width <= 0 || bmp.height <= 0) return;
    const px0 = Math.max(this.cx0, Math.floor(x));
    const py0 = Math.max(this.cy0, Math.floor(y));
    const px1 = Math.min(this.cx1, Math.ceil(x + w));
    const py1 = Math.min(this.cy1, Math.ceil(y + h));
    const sample = (sx: number, sy: number, channel: number) =>
      bmp.data[(Math.max(0, Math.min(bmp.height - 1, sy)) * bmp.width + Math.max(0, Math.min(bmp.width - 1, sx))) * 4 + channel]!;
    for (let py = py0; py < py1; py++) {
      const v = ((py + 0.5 - y) / h) * bmp.height - 0.5;
      const yA = Math.max(0, Math.min(bmp.height - 1, Math.floor(v)));
      const yB = Math.max(0, Math.min(bmp.height - 1, yA + 1));
      const fy = Math.max(0, Math.min(1, v - Math.floor(v)));
      for (let px = px0; px < px1; px++) {
        const u = ((px + 0.5 - x) / w) * bmp.width - 0.5;
        const xA = Math.max(0, Math.min(bmp.width - 1, Math.floor(u)));
        const xB = Math.max(0, Math.min(bmp.width - 1, xA + 1));
        const fx = Math.max(0, Math.min(1, u - Math.floor(u)));
        let ar = 0, rr = 0, gg = 0, bb = 0;
        for (let c = 0; c < 4; c++) {
          const top = sample(xA, yA, c) * (1 - fx) + sample(xB, yA, c) * fx;
          const bot = sample(xA, yB, c) * (1 - fx) + sample(xB, yB, c) * fx;
          const val = top * (1 - fy) + bot * fy;
          if (c === 0) rr = val;
          else if (c === 1) gg = val;
          else if (c === 2) bb = val;
          else ar = val;
        }
        const a = (ar / 255) * color[3];
        if (bmp.color) this.blend(px, py, rr, gg, bb, a);
        else this.blend(px, py, color[0] * 255, color[1] * 255, color[2] * 255, a);
      }
    }
  }
}

function drawText(canvas: SoftCanvas, cache: RunCache, face: string, sizePx: number,
  text: string, x: number, baselineY: number, color: Rgba, scale: number): void {
  if (!text) return;
  const px = cache.renderChunkPixels(face, sizePx * scale, text);
  if (!px) return;
  canvas.bitmap(
    Math.round(x * scale),
    Math.round(baselineY * scale - px.baselineInBitmap),
    px.drawW, px.drawH, px, color,
  );
}

function drawSegment(canvas: SoftCanvas, cache: RunCache, seg: LaidSegment, block: Block,
  line: LaidLine, ox: number, oy: number, theme: EditorTheme, scale: number): void {
  const text = seg.runText.slice(seg.start, seg.end);
  if (!text) return;
  let color = seg.style.color ?? theme.text;
  if (block.kind === "todo" && block.checked) color = [color[0], color[1], color[2], color[3] * 0.55];
  const baselineY = oy + line.baseline;
  const co = seg.run.clusterOffsets;
  const segW = Math.abs((co[seg.end] ?? 0) - (co[seg.start] ?? 0));
  drawText(canvas, cache, seg.faceKey, seg.sizePx, text, ox + seg.x, baselineY, color, scale);
  const penX = ox + seg.x;
  if (seg.style.underline) canvas.rect(penX, baselineY + 2, segW, 1.5, color);
  if (seg.style.strikethrough) canvas.rect(penX, baselineY - seg.run.ascent * 0.32, segW, 1.5, color);
}

function drawCheckGlyph(canvas: SoftCanvas, cache: RunCache, x: number, y: number, scale: number): void {
  const px = cache.renderChunkPixels("inter:700:normal", 12 * scale, "✓");
  if (!px) return;
  const logicalW = px.drawW / scale;
  const logicalH = px.drawH / scale;
  canvas.bitmap(
    Math.round((x + (14 - logicalW) / 2) * scale),
    Math.round((y + (14 - logicalH) / 2 - 1) * scale),
    px.drawW, px.drawH, px, [1, 1, 1, 1],
  );
}

function drawTables(canvas: SoftCanvas, doc: Doc, layout: DocLayout, cache: RunCache,
  theme: EditorTheme, ox: number, oy: number, range: DrawRange, scale: number): void {
  layout.tables.forEach(table => {
    if (table.y + table.height <= range.start || table.y >= range.end) return;
    const tx = ox;
    const tableBottom = table.y + table.height;
    const visTop = Math.max(range.start, table.y);
    const visBottom = Math.min(range.end, tableBottom);
    if (visBottom <= visTop) return;
    const data = doc.blocks[table.block]?.table;
    const colors = resolveTableColors(data, theme);
    if (colors.bodyBg) {
      canvas.rect(tx, oy + visTop, table.width, visBottom - visTop, colors.bodyBg);
    }
    table.cells.forEach(cell => {
      const bg = data?.rows[cell.row]?.[cell.col]?.bg;
      if (!bg) return;
      canvas.rect(tx + cell.x, oy + table.y + cell.y, cell.w, cell.h, bg);
    });
    const headerH = table.rowHeights[0] ?? 0;
    if (colors.headerBg && headerH > 0) {
      const hs = Math.max(table.y, range.start);
      const he = Math.min(table.y + headerH, range.end);
      if (he > hs) {
        canvas.rect(tx, oy + hs, table.width, he - hs, colors.headerBg);
      }
    }

    const lineVisible = (absY: number, height: number) =>
      absY + height > range.start && absY < range.end;

    table.cells.forEach(cell => {
      const cx = tx + cell.x + TABLE_CELL_PAD_X;
      const cy = oy + table.y + cell.y + TABLE_CELL_PAD_Y;
      cell.layout.lines.forEach(line => {
        const absY = table.y + cell.y + TABLE_CELL_PAD_Y + line.y;
        if (!lineVisible(absY, line.height)) return;
        const ly = cy + line.y;
        line.segments.forEach(seg => {
          const segW = Math.abs((seg.run.clusterOffsets[seg.end] ?? 0) - (seg.run.clusterOffsets[seg.start] ?? 0));
          if (segW <= 0) return;
          if (seg.style.code) {
            canvas.roundedRect(cx + seg.x - 4, ly + line.height * 0.1, segW + 8, line.height * 0.8, 5, theme.codeBg);
          }
          if (seg.style.highlight) {
            canvas.rect(cx + seg.x, ly + line.height * 0.12, segW, line.height * 0.76, seg.style.highlight);
          }
        });
      });
    });

    const vy = oy + visTop;
    const vh = visBottom - visTop;
    if (table.y >= range.start && table.y < range.end) {
      canvas.rect(tx, oy + table.y, table.width, 1, colors.border);
    }
    if (tableBottom >= range.start && tableBottom <= range.end) {
      canvas.rect(tx, oy + tableBottom - 1, table.width, 1, colors.border);
    }
    if (colors.verticals) {
      let x = 0;
      table.colWidths.forEach(w => {
        canvas.rect(tx + x, vy, 1, vh, colors.border);
        x += w;
      });
      canvas.rect(tx + x - 1, vy, 1, vh, colors.border);
    }
    let y = table.y;
    table.rowHeights.forEach((h, ri) => {
      y += h;
      // The final boundary is the bottom border already handled above.
      if (ri === table.rowHeights.length - 1) return;
      if (y < range.start || y >= range.end) return;
      const strong = ri === 0 ? 2 : 1;
      canvas.rect(tx, oy + y - (strong === 2 ? 1 : 0), table.width, strong, colors.border);
    });

    table.cells.forEach(cell => {
      const block = doc.blocks[table.block]!;
      const cx = tx + cell.x + TABLE_CELL_PAD_X;
      const cy = oy + table.y + cell.y + TABLE_CELL_PAD_Y;
      cell.layout.lines.forEach(line => {
        const absY = table.y + cell.y + TABLE_CELL_PAD_Y + line.y;
        if (!lineVisible(absY, line.height)) return;
        line.segments.forEach(seg => drawSegment(canvas, cache, seg, block, line, cx, cy, theme, scale));
      });
    });
  });
}

function drawBody(canvas: SoftCanvas, doc: Doc, layout: DocLayout, cache: RunCache,
  theme: EditorTheme, ox: number, oy: number, range: DrawRange, scale: number, pageW: number, pageH: number, bodyTop: number): void {
  canvas.setClip(0, Math.max(0, bodyTop - 12), pageW, pageH - Math.max(0, bodyTop - 12));

  for (let bi = 0; bi < layout.blocks.length; bi++) {
    const lb = layout.blocks[bi]!;
    if (lb.y + lb.height <= range.start || lb.y >= range.end) continue;
    const by = oy + lb.y;
    const block = doc.blocks[lb.block]!;
    if (block.kind === "codeblock") {
      canvas.roundedRect(ox, by, layout.width, lb.height, 8, theme.codeBg);
    } else if (block.kind === "callout") {
      canvas.roundedRect(8, by - 4, pageW - 16, lb.height + 8, 8, theme.calloutBg);
    } else if (block.kind === "quote") {
      canvas.roundedRect(ox + INDENT - 14, by + 4, 3, lb.height - 8, 1.5, theme.quoteBar);
    }
  }

  drawTables(canvas, doc, layout, cache, theme, ox, oy, range, scale);

  for (let li = 0; li < layout.lines.length; li++) {
    const line = layout.lines[li]!;
    if (line.y + line.height <= range.start || line.y >= range.end) continue;
    const ly = oy + line.y;
    const isCodeblock = doc.blocks[line.block]!.kind === "codeblock";
    line.segments.forEach((seg) => {
      const segW = Math.abs((seg.run.clusterOffsets[seg.end] ?? 0) - (seg.run.clusterOffsets[seg.start] ?? 0));
      if (segW <= 0) return;
      if (!isCodeblock && seg.style.code) {
        canvas.roundedRect(ox + seg.x - 4, ly + line.height * 0.1, segW + 8, line.height * 0.8, 5, theme.codeBg);
      }
      if (seg.style.highlight) {
        canvas.rect(ox + seg.x, ly + line.height * 0.12, segW, line.height * 0.76, seg.style.highlight);
      }
    });
  }

  for (let li = 0; li < layout.lines.length; li++) {
    const line = layout.lines[li]!;
    if (line.y + line.height <= range.start || line.y >= range.end) continue;
    const ly = oy + line.y;
    const block = doc.blocks[line.block]!;
    if (line.segments.length === 0 && block.kind !== "divider") continue;

    if (block.kind === "divider") {
      canvas.rect(ox, ly + line.height / 2 - 0.5, pageW - DOC_EXPORT_MARGIN_X * 2, 1, theme.divider);
    } else if (block.kind === "bullet" && line.blockFirst) {
      let asc = 0;
      line.segments.forEach((seg) => { asc = Math.max(asc, seg.run.ascent); });
      canvas.roundedRect(ox + INDENT - 17, Math.round(line.baseline + oy - asc * 0.32 - 3), 6, 6, 3, theme.bulletColor);
    } else if (block.kind === "number" && line.blockFirst) {
      const label = `${block.num ?? 1}.`;
      const run = cache.getRun("inter:400:normal", 16, label);
      const advance = run?.advance ?? label.length * 8;
      drawText(canvas, cache, "inter:400:normal", 16, label,
        ox + INDENT - 9 - advance, line.baseline + oy, theme.bulletColor, scale);
    } else if (block.kind === "todo" && line.blockFirst) {
      const size = 14;
      const x = ox + INDENT - 22;
      let asc = 0;
      line.segments.forEach((seg) => { asc = Math.max(asc, seg.run.ascent); });
      const y = oy + line.baseline - asc * 0.32 - size / 2;
      canvas.roundedRect(x, y, size, size, 4,
        block.checked ? theme.caret : [theme.bulletColor[0], theme.bulletColor[1], theme.bulletColor[2], 0.55]);
      canvas.roundedRect(x + 1.5, y + 1.5, size - 3, size - 3, 3, block.checked ? theme.caret : theme.bg);
      if (block.checked) drawCheckGlyph(canvas, cache, x, y, scale);
    }

    line.segments.forEach((seg) => drawSegment(canvas, cache, seg, block, line, ox, oy, theme, scale));
  }
  canvas.clearClip();
}

function drawTitle(canvas: SoftCanvas, cache: RunCache, title: string, theme: EditorTheme, scale: number, marginX = DOC_EXPORT_MARGIN_X): void {
  const shown = title || "Untitled";
  const run = cache.getRun(TITLE_FACE, TITLE_PX, shown);
  const ascent = run?.ascent ?? 19;
  const baseline = PAD_TOP - 8 + ascent;
  drawText(canvas, cache, TITLE_FACE, TITLE_PX, shown, marginX, baseline,
    title ? theme.text : theme.textMuted, scale);
}

function exportScale(opts?: DocExportOptions): number {
  return Math.max(1, Math.min(3, opts?.scale ?? 2));
}

function layoutForExport(doc: Doc, cache: RunCache, theme: EditorTheme,
  geom: DocExportGeometry = docExportGeometry()): DocLayout {
  return new DocLayouter(cache).layout(doc, geom.pageW - geom.marginX * 2, theme);
}

export function renderDocPngImage(doc: Doc, cache: RunCache, theme: EditorTheme,
  title: string, opts?: DocExportOptions): RgbaImage {
  const scale = exportScale(opts);
  const geom = docExportGeometry(opts);
  const layout = layoutForExport(doc, cache, theme, geom);
  const logicalH = Math.max(1, geom.headerH + layout.height + geom.padBottom);
  const canvas = new SoftCanvas(geom.pageW, logicalH, scale, theme.bg);
  if (geom.includeTitle) drawTitle(canvas, cache, title, theme, scale, geom.marginX);
  drawBody(canvas, doc, layout, cache, theme, geom.marginX, geom.headerH,
    { start: 0, end: layout.height }, scale, geom.pageW, logicalH, geom.headerH);
  return canvas.image();
}

export interface DocPageSlice {
  start: number;
  end: number;
  first: boolean;
}

/** Pick vertical page slices at line bottoms so exported PDF pages don't cut
 *  text lines in half. Coordinates are continuous body-layout space. */
export function paginateDocLayout(layout: DocLayout,
  firstCapacity = DOC_EXPORT_PAGE_H - DOC_EXPORT_HEADER_H - DOC_EXPORT_PAGE_BOTTOM,
  laterCapacity = DOC_EXPORT_PAGE_H - DOC_EXPORT_PAGE_TOP - DOC_EXPORT_PAGE_BOTTOM): DocPageSlice[] {
  const out: DocPageSlice[] = [];
  let contentHeight = 0;
  layout.lines.forEach((line) => { contentHeight = Math.max(contentHeight, line.y + line.height); });
  layout.blocks.forEach((block) => { contentHeight = Math.max(contentHeight, block.y + block.height); });
  if (contentHeight <= 0) contentHeight = layout.height;
  if (contentHeight <= 0) return [{ start: 0, end: 0, first: true }];
  for (let start = 0, first = true, guard = 0; start < contentHeight - 0.01 && guard < 10000; guard++) {
    const capacity = first ? firstCapacity : laterCapacity;
    const limit = Math.min(contentHeight, start + capacity);
    let end = limit;
    if (limit < contentHeight - 0.01) {
      let breakY = -1;
      layout.lines.forEach((line) => {
        if (line.y >= start - 0.01 && line.y + line.height <= limit + 0.01) {
          breakY = Math.max(breakY, line.y + line.height);
        }
      });
      layout.blocks.forEach((block) => {
        const bottom = block.y + block.height;
        if (bottom >= start - 0.01 && bottom <= limit + 0.01) {
          breakY = Math.max(breakY, bottom);
        }
      });
      // Tables occupy one structural line, but row boundaries are safe break
      // points too. Without these a long table is either pushed wholesale to
      // the next page or truncated after its first slice.
      layout.tables.forEach((table) => {
        let rowY = table.y;
        table.rowHeights.forEach((h) => {
          rowY += h;
          if (rowY >= start - 0.01 && rowY <= limit + 0.01) breakY = Math.max(breakY, rowY);
        });
      });
      if (breakY > start + 1) end = breakY;
    }
    if (end <= start + 0.01) end = limit;
    out.push({ start, end, first });
    start = end;
    first = false;
  }
  if (out.length === 0) out.push({ start: 0, end: contentHeight, first: true });
  return out;
}

function renderPdfPage(doc: Doc, layout: DocLayout, cache: RunCache, theme: EditorTheme,
  title: string, slice: DocPageSlice, scale: number, geom: DocExportGeometry): RgbaImage {
  const canvas = new SoftCanvas(geom.pageW, geom.pageH, scale, theme.bg);
  if (slice.first && geom.includeTitle) drawTitle(canvas, cache, title, theme, scale, geom.marginX);
  const bodyTop = slice.first ? geom.headerH : geom.pageTop;
  const oy = bodyTop - slice.start;
  drawBody(canvas, doc, layout, cache, theme, geom.marginX, oy,
    { start: slice.start, end: slice.end }, scale, geom.pageW, geom.pageH, bodyTop);
  return canvas.image();
}

export function renderDocPdfImages(doc: Doc, cache: RunCache, theme: EditorTheme,
  title: string, opts?: DocExportOptions): RgbaImage[] {
  const scale = exportScale(opts);
  const geom = docExportGeometry(opts);
  const layout = layoutForExport(doc, cache, theme, geom);
  return paginateDocLayout(layout,
    geom.pageH - geom.headerH - geom.pageBottom,
    geom.pageH - geom.pageTop - geom.pageBottom).map((slice) =>
    renderPdfPage(doc, layout, cache, theme, title, slice, scale, geom));
}

export function docPngBytes(doc: Doc, cache: RunCache, theme: EditorTheme,
  title: string, opts?: DocExportOptions): Uint8Array {
  const img = renderDocPngImage(doc, cache, theme, title, opts);
  return encodePNG(img.w, img.h, img.data);
}

export function docPdfBytes(doc: Doc, cache: RunCache, theme: EditorTheme,
  title: string, opts?: DocExportOptions, report?: DocExportProgressReporter): Uint8Array {
  report?.({ phase: "layout", progress: 0.04 });
  const scale = exportScale(opts);
  const geom = docExportGeometry(opts);
  const layout = layoutForExport(doc, cache, theme, geom);
  const slices = paginateDocLayout(layout,
    geom.pageH - geom.headerH - geom.pageBottom,
    geom.pageH - geom.pageTop - geom.pageBottom);
  report?.({ phase: "rendering", progress: 0.12, page: 0, pages: slices.length });
  return pdfFromRgbaPageSource(slices.length,
    (i) => renderPdfPage(doc, layout, cache, theme, title, slices[i]!, scale, geom), {
    widthPt: geom.pdfW,
    heightPt: geom.pdfH,
  }, (page, pages) => {
    report?.({ phase: "rendering", progress: 0.12 + 0.8 * (page / pages), page, pages });
  });
}
