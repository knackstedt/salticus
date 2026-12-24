// ============================================================================
// editor/pdfexport.ts — vector/text document PDF export.
//
// Uses the same DocLayouter and pagination decisions as the software raster
// export, but emits positioned PDF text, vector decorations, and link
// annotations. Bitmap emission is reserved for color emoji and fonts PDFKit
// cannot embed.
// ============================================================================

import { PdfContext, colorAlpha, colorHex } from "../pdf/core";
import { drawPdfText, drawPdfTextWithFallback } from "../pdf/text";
import { fillRect, fillRoundedRect, strokePolyline } from "../pdf/vector";
import { documentSourceBytes, whiteboardSourceBytes, type EmbeddedAssetManifestEntry, type EmbeddedDiagramManifestEntry } from "../pdf/source";
import { loadFaces, FALLBACK_FACES } from "../text/fonts";
import type { RunCache } from "../text/run-cache";
import type { Rgba } from "../text/gpu-text";
import {
  DocLayouter, INDENT, TABLE_CELL_PAD_X, TABLE_CELL_PAD_Y,
  type DocLayout, type EditorTheme, type LaidLine, type LaidSegment,
} from "./layout";
import { blockText, spansText, type Block, type Doc } from "./model";
import { resolveTableColors } from "./table";
import { docLinks } from "./links";
import { loadPageContent } from "../app/workspace";
import { loadAsset } from "../wb/assets";
import { normalizeWbContent, type WbContent } from "../wb/model";
import { collectWbFaceKeys, renderWhiteboardToPdf, wbExportMeasure, type WbPdfTheme } from "../wb/pdf";
import { wbBounds } from "../wb/svg";
import {
  DOC_EXPORT_PAGE_W, DOC_EXPORT_PDF_W_PT,
  docExportGeometry, paginateDocLayout, type DocExportGeometry, type DocExportOptions, type DocPageSlice,
  type DocExportProgressReporter,
} from "./export";

const TITLE_FACE = "inter:600:normal";
const TITLE_PX = 24;
const PAD_TOP = 28;
const UNIT = DOC_EXPORT_PDF_W_PT / DOC_EXPORT_PAGE_W;

function layoutForExport(doc: Doc, cache: RunCache, theme: EditorTheme,
  geom: DocExportGeometry): DocLayout {
  return new DocLayouter(cache).layout(doc, geom.pageW - geom.marginX * 2, theme);
}

function fallbackChain(cache: RunCache): string[] {
  return FALLBACK_FACES.map(f => f.key).filter(k => cache.hasFace(k));
}

function addTextFaces(keys: Set<string>, cache: RunCache, face: string, size: number, text: string): void {
  cache.fallbackPieces(face, size, text, fallbackChain(cache)).forEach(p => keys.add(p.face));
}

function collectFaceKeys(doc: Doc, layout: DocLayout, cache: RunCache, title: string, includeTitle = true): Set<string> {
  const keys = new Set<string>();
  layout.lines.forEach(line => line.segments.forEach(seg => keys.add(seg.faceKey)));
  layout.tables.forEach(table => table.cells.forEach(cell =>
    cell.layout.lines.forEach(line => line.segments.forEach(seg => keys.add(seg.faceKey)))));
  if (includeTitle) addTextFaces(keys, cache, TITLE_FACE, TITLE_PX, title || "Untitled");
  doc.blocks.forEach(block => {
    if (block.kind === "number") addTextFaces(keys, cache, "inter:400:normal", 16, `${block.num ?? 1}.`);
  });
  const wbMeasure = wbExportMeasure(cache);
  resolveDiagrams(doc).forEach((diagram) => {
    if (!diagram.wb) return;
    collectWbFaceKeys(diagram.wb.items, cache, wbMeasure).forEach((key) => keys.add(key));
  });
  return keys;
}

interface ResolvedDiagram {
  block: number;
  id: string;
  wb: WbContent | null;
  view?: { x: number; y: number; w: number; h: number };
}

function resolveDiagrams(doc: Doc): ResolvedDiagram[] {
  const out: ResolvedDiagram[] = [];
  doc.blocks.forEach((block, index) => {
    if (block.kind !== "diagram") return;
    let wb: WbContent | null = block.diagram?.snapshot ?? null;
    if (!wb && block.diagram?.pageId) {
      const content = loadPageContent(block.diagram.pageId);
      if (content?.type === "whiteboard" && content.data) wb = normalizeWbContent(content.data as WbContent);
    }
    out.push({ block: index, id: block.diagram?.pageId ?? block.id, wb, view: block.diagram?.view });
  });
  return out;
}

function diagramTheme(theme: EditorTheme): WbPdfTheme {
  return { bg: theme.bg, text: theme.text, codeBg: theme.codeBg };
}

function xForPos(line: LaidLine, offset: number): number {
  for (let si = 0; si < line.segments.length; si++) {
    const s = line.segments[si]!;
    if (offset < s.blockOffset || offset > s.blockOffset + (s.end - s.start)) continue;
    const inner = Math.max(s.start, Math.min(s.end, offset - s.blockOffset + s.start));
    const lo = Math.min(s.run.clusterOffsets[s.start] ?? 0, s.run.clusterOffsets[s.end] ?? 0);
    const at = s.run.clusterOffsets[inner] ?? lo;
    return s.x + (at - lo);
  }
  const first = line.segments[0];
  if (first && offset <= first.blockOffset) return first.x;
  const last = line.segments[line.segments.length - 1];
  if (last) {
    const lo = Math.min(last.run.clusterOffsets[last.end] ?? 0, last.run.clusterOffsets[last.start] ?? 0);
    return last.x + ((last.run.clusterOffsets[last.end] ?? lo) - lo);
  }
  return line.indent;
}

function rr(pdf: PdfContext, x: number, y: number, w: number, h: number, r: number, c: Rgba): void {
  fillRoundedRect(pdf, x * UNIT, y * UNIT, w * UNIT, h * UNIT, r * UNIT, c);
}

function rect(pdf: PdfContext, x: number, y: number, w: number, h: number, c: Rgba): void {
  fillRect(pdf, x * UNIT, y * UNIT, w * UNIT, h * UNIT, c);
}

function drawSegment(pdf: PdfContext, cache: RunCache, seg: LaidSegment, block: Block,
  line: LaidLine, ox: number, oy: number, theme: EditorTheme): void {
  const text = seg.runText.slice(seg.start, seg.end);
  if (!text) return;
  let color = seg.style.color ?? theme.text;
  if (block.kind === "todo" && block.checked) color = [color[0], color[1], color[2], color[3] * 0.55];
  const baselineY = oy + line.baseline;
  const co = seg.run.clusterOffsets;
  const segW = Math.abs((co[seg.end] ?? 0) - (co[seg.start] ?? 0));
  const penX = ox + seg.x;
  drawPdfText(pdf, cache, {
    faceKey: seg.faceKey,
    text,
    x: penX,
    baseline: baselineY,
    sizePx: seg.sizePx,
    color,
    unitScale: UNIT,
    rasterScale: 2,
    partialComplexRun: seg.start > 0 || seg.end < seg.runText.length,
  });
  if (seg.style.underline) rect(pdf, penX, baselineY + 2, segW, 1.5, color);
  if (seg.style.strikethrough) rect(pdf, penX, baselineY - seg.run.ascent * 0.32, segW, 1.5, color);
}

function drawTitle(pdf: PdfContext, cache: RunCache, title: string, theme: EditorTheme, marginX: number): void {
  const shown = title || "Untitled";
  const run = cache.getRun(TITLE_FACE, TITLE_PX, shown);
  const ascent = run?.ascent ?? 19;
  const baseline = PAD_TOP - 8 + ascent;
  drawPdfTextWithFallback(pdf, cache, TITLE_FACE, TITLE_PX, shown, fallbackChain(cache),
    marginX, baseline, title ? theme.text : theme.textMuted, UNIT);
}

function drawCheckGlyph(pdf: PdfContext, x: number, y: number): void {
  const pts = [x + 3.2, y + 7.2, x + 6.0, y + 10.2, x + 11.0, y + 3.9];
  strokePolyline(pdf, pts.map((v) => v * UNIT), 1.8 * UNIT, [1, 1, 1, 1]);
}

function strokeRoundedRect(pdf: PdfContext, x: number, y: number, w: number, h: number,
  radius: number, width: number, color: Rgba): void {
  pdf.doc.save();
  pdf.doc.lineWidth(width * UNIT);
  pdf.doc.strokeColor(colorHex(color), colorAlpha(color));
  pdf.doc.roundedRect(x * UNIT, y * UNIT, w * UNIT, h * UNIT, radius * UNIT).stroke();
  pdf.doc.restore();
}

/** Render one future embedded-diagram block into the document export. The
 *  whiteboard renderer is shared with standalone diagram export; fonts and
 *  images are document-global, so repeated assets are embedded once. */
function drawEmbeddedDiagram(pdf: PdfContext, cache: RunCache, theme: EditorTheme,
  diagram: ResolvedDiagram | undefined, x: number, y: number, w: number, h: number): void {
  fillRoundedRect(pdf, x * UNIT, y * UNIT, w * UNIT, h * UNIT, 8 * UNIT, theme.codeBg);
  strokeRoundedRect(pdf, x, y, w, h, 8, 1, theme.divider);
  const wb = diagram?.wb ?? null;
  if (!wb || !wb.items.length) {
    drawPdfTextWithFallback(pdf, cache, "inter:400:normal", 14, "missing diagram",
      fallbackChain(cache), x + 14, y + 30, theme.textMuted, UNIT);
    return;
  }
  const measure = wbExportMeasure(cache);
  const view = diagram && diagram.wb ? undefined : undefined;
  void view;
  const block = diagram ? undefined : undefined;
  void block;
  const embed = diagram ? null : null;
  void embed;
  const diagramBlock = diagram ? diagram.wb : null;
  void diagramBlock;
  const bounds = wbBounds(wb.items, measure);
  const pad = 8;
  const innerW = Math.max(1, w - pad * 2);
  const innerH = Math.max(1, h - pad * 2);
  const scale = Math.max(0.01, Math.min(innerW / Math.max(1, bounds.w), innerH / Math.max(1, bounds.h)));
  const dx = (innerW - bounds.w * scale) / 2;
  const dy = (innerH - bounds.h * scale) / 2;
  const originX = x + pad + dx - bounds.x * scale;
  const originY = y + pad + dy - bounds.y * scale;

  pdf.doc.save();
  pdf.doc.roundedRect(x * UNIT, y * UNIT, w * UNIT, h * UNIT, 8 * UNIT).clip();
  pdf.doc.transform(scale * UNIT, 0, 0, scale * UNIT, originX * UNIT, originY * UNIT);
  renderWhiteboardToPdf({
    pdf,
    cache,
    measure,
    theme: diagramTheme(theme),
    items: wb.items,
    drawItems: wb.items,
    loadAsset,
    pagePoint: (wx, wy) => ({
      x: (originX + wx * scale) * UNIT,
      y: (originY + wy * scale) * UNIT,
    }),
  });
  pdf.doc.restore();
}

function drawTables(pdf: PdfContext, doc: Doc, layout: DocLayout, cache: RunCache,
  theme: EditorTheme, ox: number, oy: number, range: { start: number; end: number }): void {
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
      rect(pdf, tx, oy + visTop, table.width, visBottom - visTop, colors.bodyBg);
    }
    table.cells.forEach(cell => {
      const bg = data?.rows[cell.row]?.[cell.col]?.bg;
      if (!bg) return;
      rect(pdf, tx + cell.x, oy + table.y + cell.y, cell.w, cell.h, bg);
    });
    const headerH = table.rowHeights[0] ?? 0;
    if (colors.headerBg && headerH > 0) {
      const hs = Math.max(table.y, range.start);
      const he = Math.min(table.y + headerH, range.end);
      if (he > hs) {
        rect(pdf, tx, oy + hs, table.width, he - hs, colors.headerBg);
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
          if (seg.style.code) rr(pdf, cx + seg.x - 4, ly + line.height * 0.1, segW + 8, line.height * 0.8, 5, theme.codeBg);
          if (seg.style.highlight) rect(pdf, cx + seg.x, ly + line.height * 0.12, segW, line.height * 0.76, seg.style.highlight);
        });
      });
    });

    const vy = oy + visTop;
    const vh = visBottom - visTop;
    if (table.y >= range.start && table.y < range.end) rect(pdf, tx, oy + table.y, table.width, 1, colors.border);
    if (tableBottom >= range.start && tableBottom <= range.end) {
      rect(pdf, tx, oy + tableBottom - 1, table.width, 1, colors.border);
    }
    if (colors.verticals) {
      let x = 0;
      table.colWidths.forEach(w => {
        rect(pdf, tx + x, vy, 1, vh, colors.border);
        x += w;
      });
      rect(pdf, tx + x - 1, vy, 1, vh, colors.border);
    }
    let y = table.y;
    table.rowHeights.forEach((h, ri) => {
      y += h;
      if (ri === table.rowHeights.length - 1) return;
      if (y < range.start || y >= range.end) return;
      const strong = ri === 0 ? 2 : 1;
      rect(pdf, tx, oy + y - (strong === 2 ? 1 : 0), table.width, strong, colors.border);
    });

    table.cells.forEach(cell => {
      const block = doc.blocks[table.block]!;
      const cx = tx + cell.x + TABLE_CELL_PAD_X;
      const cy = oy + table.y + cell.y + TABLE_CELL_PAD_Y;
      cell.layout.lines.forEach(line => {
        const absY = table.y + cell.y + TABLE_CELL_PAD_Y + line.y;
        if (!lineVisible(absY, line.height)) return;
        line.segments.forEach(seg => drawSegment(pdf, cache, seg, block, line, cx, cy, theme));
      });
    });
  });
}

function drawBody(pdf: PdfContext, doc: Doc, layout: DocLayout, cache: RunCache,
  theme: EditorTheme, ox: number, oy: number, range: { start: number; end: number },
  pageW: number, pageH: number, bodyTop: number, diagrams: ResolvedDiagram[]): void {
  const clipY = Math.max(0, bodyTop - 12);
  pdf.doc.save();
  pdf.doc.rect(0, clipY * UNIT, pageW * UNIT, (pageH - clipY) * UNIT).clip();

  for (let bi = 0; bi < layout.blocks.length; bi++) {
    const lb = layout.blocks[bi]!;
    if (lb.y + lb.height <= range.start || lb.y >= range.end) continue;
    const by = oy + lb.y;
    const block = doc.blocks[lb.block]!;
    if (block.kind === "codeblock") {
      rr(pdf, 8, by - 4, pageW - 16, lb.height + 8, 8, theme.codeBg);
    } else if (block.kind === "callout") {
      rr(pdf, 8, by - 4, pageW - 16, lb.height + 8, 8, theme.calloutBg);
    } else if (block.kind === "quote") {
      rr(pdf, ox + INDENT - 14, by + 4, 3, lb.height - 8, 1.5, theme.quoteBar);
    } else if (block.kind === "diagram") {
      drawEmbeddedDiagram(pdf, cache, theme, diagrams.find(d => d.block === lb.block),
        ox, by, pageW - ox * 2, lb.height);
    }
  }

  drawTables(pdf, doc, layout, cache, theme, ox, oy, range);

  for (let li = 0; li < layout.lines.length; li++) {
    const line = layout.lines[li]!;
    if (line.y + line.height <= range.start || line.y >= range.end) continue;
    const ly = oy + line.y;
    const isCodeblock = doc.blocks[line.block]!.kind === "codeblock";
    line.segments.forEach((seg) => {
      const segW = Math.abs((seg.run.clusterOffsets[seg.end] ?? 0) - (seg.run.clusterOffsets[seg.start] ?? 0));
      if (segW <= 0) return;
      if (!isCodeblock && seg.style.code) {
        rr(pdf, ox + seg.x - 4, ly + line.height * 0.1, segW + 8, line.height * 0.8, 5, theme.codeBg);
      }
      if (seg.style.highlight) {
        rect(pdf, ox + seg.x, ly + line.height * 0.12, segW, line.height * 0.76, seg.style.highlight);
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
      rect(pdf, ox, ly + line.height / 2 - 0.5, pageW - ox * 2, 1, theme.divider);
    } else if (block.kind === "bullet" && line.blockFirst) {
      let asc = 0;
      line.segments.forEach((seg) => { asc = Math.max(asc, seg.run.ascent); });
      rr(pdf, ox + INDENT - 17, Math.round(line.baseline + oy - asc * 0.32 - 3), 6, 6, 3, theme.bulletColor);
    } else if (block.kind === "number" && line.blockFirst) {
      const label = `${block.num ?? 1}.`;
      const run = cache.getRun("inter:400:normal", 16, label);
      const advance = run?.advance ?? label.length * 8;
      drawPdfTextWithFallback(pdf, cache, "inter:400:normal", 16, label, fallbackChain(cache),
        ox + INDENT - 9 - advance, line.baseline + oy, theme.bulletColor, UNIT);
    } else if (block.kind === "todo" && line.blockFirst) {
      const size = 14;
      const x = ox + INDENT - 22;
      let asc = 0;
      line.segments.forEach((seg) => { asc = Math.max(asc, seg.run.ascent); });
      const y = oy + line.baseline - asc * 0.32 - size / 2;
      rr(pdf, x, y, size, size, 4,
        block.checked ? theme.caret : [theme.bulletColor[0], theme.bulletColor[1], theme.bulletColor[2], 0.55]);
      rr(pdf, x + 1.5, y + 1.5, size - 3, size - 3, 3, block.checked ? theme.caret : theme.bg);
      if (block.checked) drawCheckGlyph(pdf, x, y);
    }

    line.segments.forEach((seg) => drawSegment(pdf, cache, seg, block, line, ox, oy, theme));
  }
  pdf.doc.restore();
}

function emitLinkAnnotations(pdf: PdfContext, doc: Doc, layout: DocLayout,
  ox: number, oy: number, range: { start: number; end: number }): void {
  layout.lines.forEach((line) => {
    if (line.y + line.height <= range.start || line.y >= range.end) return;
    const block = doc.blocks[line.block]!;
    if (block.kind === "codeblock") return;
    const links = docLinks(blockText(block));
    if (!links.length) return;
    links.forEach((link) => {
      const lo = Math.max(link.start, line.blockStart);
      const hi = Math.min(link.end, line.blockEnd);
      if (hi <= lo) return;
      const x0 = xForPos(line, lo);
      const x1 = xForPos(line, hi);
      const x = ox + Math.min(x0, x1);
      const w = Math.abs(x1 - x0);
      if (w <= 0) return;
      const target = link.kind === "url" ? link.target : `salticus://page/${encodeURIComponent(link.target)}`;
      const y = oy + line.y + line.height * 0.1;
      pdf.doc.link(x * UNIT, y * UNIT, w * UNIT, line.height * 0.8 * UNIT, target);
    });
  });
  layout.tables.forEach((table) => {
    if (table.y + table.height <= range.start || table.y >= range.end) return;
    const block = doc.blocks[table.block];
    if (!block?.table) return;
    table.cells.forEach((cell) => {
      const data = block.table!.rows[cell.row]?.[cell.col];
      if (!data) return;
      const links = docLinks(spansText(data.spans));
      if (!links.length) return;
      cell.layout.lines.forEach((line) => {
        const absY = table.y + cell.y + TABLE_CELL_PAD_Y + line.y;
        if (absY + line.height <= range.start || absY >= range.end) return;
        links.forEach((link) => {
          const lo = Math.max(link.start, line.blockStart);
          const hi = Math.min(link.end, line.blockEnd);
          if (hi <= lo) return;
          const x0 = xForPos(line, lo);
          const x1 = xForPos(line, hi);
          const x = ox + cell.x + TABLE_CELL_PAD_X + Math.min(x0, x1);
          const w = Math.abs(x1 - x0);
          if (w <= 0) return;
          const target = link.kind === "url" ? link.target : `salticus://page/${encodeURIComponent(link.target)}`;
          const y = oy + table.y + cell.y + TABLE_CELL_PAD_Y + line.y + line.height * 0.1;
          pdf.doc.link(x * UNIT, y * UNIT, w * UNIT, line.height * 0.8 * UNIT, target);
        });
      });
    });
  });
}

/** Render a vector/text PDF. Async because only the fonts used by this export
 *  are re-read for embedding; RunCache intentionally does not retain their
 *  bytes after registration. */
export async function docVectorPdfBytes(doc: Doc, cache: RunCache, theme: EditorTheme,
  title: string, opts?: DocExportOptions, report?: DocExportProgressReporter): Promise<Uint8Array> {
  report?.({ phase: "layout", progress: 0.04 });
  const geom = docExportGeometry(opts);
  const layout = layoutForExport(doc, cache, theme, geom);
  const diagrams = resolveDiagrams(doc);
  const slices = paginateDocLayout(layout,
    geom.pageH - geom.headerH - geom.pageBottom,
    geom.pageH - geom.pageTop - geom.pageBottom);
  report?.({ phase: "fonts", progress: 0.12, page: 0, pages: slices.length });
  const pdf = new PdfContext({ title: title || "Untitled", subject: "salticus document" });
  try {
    const keys = collectFaceKeys(doc, layout, cache, title, geom.includeTitle);
    pdf.fonts.register(await loadFaces(keys));
    report?.({ phase: "rendering", progress: 0.2, page: 0, pages: slices.length });

    slices.forEach((slice: DocPageSlice, pageIndex: number) => {
      pdf.addPage(geom.pdfW, geom.pdfH);
      rect(pdf, 0, 0, geom.pageW, geom.pageH, theme.bg);
      if (slice.first && geom.includeTitle) drawTitle(pdf, cache, title, theme, geom.marginX);
      const bodyTop = slice.first ? geom.headerH : geom.pageTop;
      const oy = bodyTop - slice.start;
      drawBody(pdf, doc, layout, cache, theme, geom.marginX, oy,
        { start: slice.start, end: slice.end }, geom.pageW, geom.pageH, bodyTop, diagrams);
      if (opts?.includeLinks ?? true) {
        emitLinkAnnotations(pdf, doc, layout, geom.marginX, oy,
          { start: slice.start, end: slice.end });
      }
      report?.({
        phase: "rendering",
        progress: 0.2 + 0.58 * ((pageIndex + 1) / slices.length),
        page: pageIndex + 1,
        pages: slices.length,
      });
    });

    report?.({ phase: "embedding", progress: 0.82, page: slices.length, pages: slices.length });
    const embeddedAssets: EmbeddedAssetManifestEntry[] = [];
    const embeddedDiagrams: EmbeddedDiagramManifestEntry[] = [];
    const seenAssets = new Set<string>();
    const includeAssets = opts?.includeAssets ?? true;
    const includeSource = opts?.includeSource ?? true;
    diagrams.forEach((diagram) => {
      if (!diagram.wb) return;
      const diagramAssets: EmbeddedAssetManifestEntry[] = [];
      diagram.wb.items.forEach((item) => {
        if (item.kind !== "image" || !item.asset) return;
        let entry = embeddedAssets.find(a => a.id === item.asset);
        if (!entry && includeAssets && !seenAssets.has(item.asset)) {
          seenAssets.add(item.asset);
          const bytes = loadAsset(item.asset);
          if (bytes) {
            const ref = pdf.attachments.attach(bytes, `salticus-asset-${item.asset}.png`,
              "image/png", "Data", `embedded diagram image asset ${item.asset}`);
            entry = { id: item.asset, file: ref.name, mime: "image/png", sha256: ref.sha256 };
            embeddedAssets.push(entry);
          }
        }
        if (entry) diagramAssets.push(entry);
      });
      const safeId = diagram.id.replace(/[^A-Za-z0-9_.-]/g, "_").slice(0, 80) || "diagram";
      if (!includeSource) return;
      const ref = pdf.attachments.attach(
        whiteboardSourceBytes(diagram.wb, diagramAssets, "board"),
        `salticus-diagram-${safeId}.json`,
        "application/vnd.salticus.whiteboard+json", "Source",
        "embedded salticus diagram source");
      embeddedDiagrams.push({ id: diagram.id, file: ref.name });
    });
    if (includeSource) {
      pdf.attachments.attach(documentSourceBytes(doc, embeddedDiagrams, embeddedAssets), "salticus-document.json",
        "application/vnd.salticus.document+json", "Source", "salticus document source");
    }
    report?.({ phase: "compressing", progress: 0.92, page: slices.length, pages: slices.length });
    return await pdf.finish();
  } catch (err) {
    pdf.cleanup();
    throw err;
  }
}
