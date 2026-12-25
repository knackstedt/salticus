import { writeFileSync } from "node:fs";
import { join } from "node:path";
import ExcelJS from "exceljs";
import { downloadsDir } from "../app/downloads";
import { tokens, type ThemeTokens } from "../app/theme";
import type { ThemeName } from "../app/store";
import { evaluateCell, formatCellDisplay } from "./formula";
import { activeSheet, cellKey, colName, getCell, type Sheet, type SheetCellStyle, type SpreadsheetContent } from "./model";
import { PdfContext, colorAlpha, colorHex } from "../pdf/core";
import { buildChartOption } from "../charts/build";
import { renderNativeChart } from "../charts/native-render";
import { resolveBoardPage, resolveSpreadsheetPage } from "./links";
import type { RunCache } from "../text/run-cache";
import { plainRichText, sliceRichSpans, splitRichLines, type RichInlineSpan, type RichInlineStyle } from "../text/rich-text";
import { sheetDisplayRichSpans, sheetRichSpans } from "./richtext";

function safeName(title: string): string {
  return (title || "spreadsheet").replace(/[\\/:*?"<>|]+/g, "-").replace(/\s+/g, "-").replace(/^-+|-+$/g, "") || "spreadsheet";
}

function stamp(): string {
  return new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-");
}

function usedBounds(sheet: Sheet): { rows: number; cols: number } {
  let rows = 0;
  let cols = 0;
  Object.keys(sheet.cells).forEach((key) => {
    const comma = key.indexOf(",");
    const r = Number(key.slice(0, comma));
    const c = Number(key.slice(comma + 1));
    const cell = sheet.cells[key];
    if (!cell?.v && !cell?.style) return;
    rows = Math.max(rows, r + 1);
    cols = Math.max(cols, c + 1);
  });
  return { rows, cols };
}

function argb(rgb?: [number, number, number, number], fallback = "FFFFFFFF"): string {
  if (!rgb) return fallback;
  const h = (v: number) => Math.round(Math.max(0, Math.min(1, v)) * 255).toString(16).padStart(2, "0");
  return `FF${h(rgb[0])}${h(rgb[1])}${h(rgb[2])}`.toUpperCase();
}

function exportEvalCtx(book: SpreadsheetContent, sheet: Sheet) {
  return {
    book,
    sheet,
    resolveExternal: (ref: string) => resolveSpreadsheetPage(ref),
  };
}

function xlsxFormula(raw: string): string | null {
  if (raw.includes("[[")) return null;
  return raw.replace(/(?:^|([^A-Za-z0-9_$.\]]))([A-Za-z0-9_ ]+)!/g, (_m, prefix: string, name: string) =>
    `${prefix ?? ""}${/\s/.test(name) ? `'${name.replace(/'/g, "''")}'` : name}!`);
}

function xlsxFormat(format?: string): string | undefined {
  if (format === "currency") return '"$"#,##0.00';
  if (format === "percent") return "0.##%";
  if (format === "number") return '#,##0.##########';
  return undefined;
}

function xlsxRichText(raw: string, style?: SheetCellStyle, spansInput?: RichInlineSpan[]): ExcelJS.CellRichTextValue | null {
  const spans = spansInput ?? sheetRichSpans(raw);
  const plain = plainRichText(spans);
  const styled = spans.some(span => span.style && Object.values(span.style).some(v => v !== undefined));
  if (!styled && plain === raw) return null;
  return {
    richText: spans.map((span) => {
      const st = span.style;
      const code = !!st?.code;
      const family = st?.family ?? (code ? "jetbrains" : "inter");
      return {
        text: span.text,
        font: {
          name: family === "jetbrains" ? "JetBrains Mono" : family === "hand" ? "Comic Sans MS" : "Inter",
          size: st?.sizePx ?? style?.fontSize ?? 11,
          bold: st?.weight !== undefined ? st.weight >= 600 : !!style?.bold,
          italic: st?.italic ?? !!style?.italic,
          underline: st?.underline ?? !!style?.underline,
          strike: st?.strikethrough ?? !!style?.strike,
          color: st?.color || style?.color ? { argb: argb(st?.color ?? style?.color, "FF000000") } : undefined,
        },
      };
    }),
  };
}

export async function exportSpreadsheetXlsx(book: SpreadsheetContent, title: string): Promise<string> {
  const wb = new ExcelJS.Workbook();
  wb.creator = "salticus";
  wb.created = new Date();
  book.sheets.forEach((sheet) => {
    const ws = wb.addWorksheet(sheet.name.slice(0, 31) || "Sheet", {
      views: [{ state: "frozen", xSplit: sheet.freezeCols, ySplit: sheet.freezeRows }],
    });
    const bounds = usedBounds(sheet);
    for (let c = 0; c < bounds.cols; c++) {
      const col = ws.getColumn(c + 1);
      col.width = Math.max(6, Math.min(80, (sheet.cols?.[c]?.width ?? 96) / 7));
      col.hidden = !!sheet.cols?.[c]?.hidden;
    }
    for (let r = 0; r < bounds.rows; r++) {
      const row = ws.getRow(r + 1);
      row.height = Math.max(15, (sheet.rows?.[r]?.height ?? 26) * 0.78);
      row.hidden = !!sheet.rows?.[r]?.hidden;
      for (let c = 0; c < bounds.cols; c++) {
        const cell = getCell(sheet, r, c);
        if (!cell) continue;
        const xc = row.getCell(c + 1);
        const raw = cell.v ?? "";
        if (raw.startsWith("=")) {
          const value = evaluateCell(exportEvalCtx(book, sheet), r, c);
          const scalar = typeof value === "boolean" || typeof value === "number" || typeof value === "string" ? value : undefined;
          const formula = xlsxFormula(raw.slice(1));
          xc.value = formula
            ? { formula, result: scalar } as ExcelJS.CellFormulaValue
            : scalar ?? formatCellDisplay(value, cell.style);
        } else if (/^-?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(raw.trim())) {
          xc.value = Number(raw);
        } else if (/^true$/i.test(raw)) {
          xc.value = true;
        } else if (/^false$/i.test(raw)) {
          xc.value = false;
        } else {
          xc.value = xlsxRichText(raw, cell.style, sheetDisplayRichSpans(cell, raw)) ?? raw;
        }
        const style = cell.style;
        if (style) {
          xc.font = {
            bold: !!style.bold,
            italic: !!style.italic,
            underline: !!style.underline,
            strike: !!style.strike,
            size: style.fontSize ?? 11,
            color: style.color ? { argb: argb(style.color, "FF000000") } : undefined,
            name: "Inter",
          };
          if (style.bg) {
            xc.fill = { type: "pattern", pattern: "solid", fgColor: { argb: argb(style.bg) } };
          }
          xc.alignment = { horizontal: style.align ?? "left", vertical: "middle", wrapText: raw.includes("\n") };
          const fmt = xlsxFormat(style.format);
          if (fmt) xc.numFmt = fmt;
        }
        xc.border = {
          top: { style: "thin", color: { argb: "FFD8DDE6" } },
          left: { style: "thin", color: { argb: "FFD8DDE6" } },
          bottom: { style: "thin", color: { argb: "FFD8DDE6" } },
          right: { style: "thin", color: { argb: "FFD8DDE6" } },
        };
      }
      row.commit();
    }
  });
  const bytes = await wb.xlsx.writeBuffer();
  const path = join(downloadsDir(), `${safeName(title)}-${stamp()}.xlsx`);
  writeFileSync(path, new Uint8Array(bytes as ArrayBuffer));
  return path;
}

function cssColor(style: SheetCellStyle | undefined, key: "color" | "bg", tokens: ThemeTokens): string {
  const v = style?.[key];
  if (!v) return key === "color" ? tokens.text : tokens.bg;
  return colorHex(v);
}

interface PdfCellBase {
  size: number;
  color: string;
  bold: boolean;
  italic: boolean;
  underline: boolean;
  strike: boolean;
}

function pdfSpanProps(span: RichInlineSpan, base: PdfCellBase): {
  font: string;
  size: number;
  color?: string;
  underline: boolean;
  strike: boolean;
  code: boolean;
  highlight?: [number, number, number, number];
} {
  const st: RichInlineStyle | undefined = span.style;
  const bold = st?.weight !== undefined ? st.weight >= 600 : base.bold;
  const italic = st?.italic ?? base.italic;
  const code = !!st?.code;
  const font = code
    ? bold ? "Courier-Bold" : "Courier"
    : bold ? italic ? "Helvetica-BoldOblique" : "Helvetica-Bold" : italic ? "Helvetica-Oblique" : "Helvetica";
  return {
    font,
    size: Math.min(10, (st?.sizePx ?? base.size) * 0.72),
    color: st?.color ? colorHex(st.color) : undefined,
    underline: st?.underline ?? base.underline,
    strike: st?.strikethrough ?? base.strike,
    code,
    highlight: st?.highlight,
  };
}

function measurePdfSpan(doc: PDFKit.PDFDocument, span: RichInlineSpan, base: PdfCellBase): number {
  const props = pdfSpanProps(span, base);
  doc.font(props.font).fontSize(props.size);
  return doc.widthOfString(span.text);
}

function measurePdfSpans(doc: PDFKit.PDFDocument, spans: RichInlineSpan[], base: PdfCellBase): number {
  let width = 0;
  spans.forEach(span => { width += measurePdfSpan(doc, span, base); });
  return width;
}

function fitPdfSpans(doc: PDFKit.PDFDocument, spans: RichInlineSpan[], base: PdfCellBase, maxWidth: number): RichInlineSpan[] {
  if (measurePdfSpans(doc, spans, base) <= maxWidth) return spans;
  const ellipsisWidth = measurePdfSpans(doc, [{ text: "…" }], base);
  if (maxWidth <= ellipsisWidth + 1) return [];
  const total = plainRichText(spans).length;
  let lo = 0;
  let hi = total;
  for (; lo < hi;) {
    const mid = Math.ceil((lo + hi) / 2);
    const width = measurePdfSpans(doc, sliceRichSpans(spans, 0, mid), base) + ellipsisWidth;
    if (width <= maxWidth) lo = mid;
    else hi = mid - 1;
  }
  return lo > 0 ? [...sliceRichSpans(spans, 0, lo), { text: "…" }] : [];
}

function drawPdfRichCell(doc: PDFKit.PDFDocument, text: string, sourceSpans: RichInlineSpan[], x: number, y: number, w: number, rowH: number,
  style: SheetCellStyle | undefined, t: ThemeTokens): void {
  const base: PdfCellBase = {
    size: style?.fontSize ?? 12,
    color: cssColor(style, "color", t),
    bold: !!style?.bold,
    italic: !!style?.italic,
    underline: !!style?.underline,
    strike: !!style?.strike,
  };
  const fontSize = Math.min(10, base.size * 0.72);
  const maxW = Math.max(8, w - 6);
  const line = splitRichLines(sourceSpans)[0] ?? [];
  const spans = fitPdfSpans(doc, line, base, maxW);
  if (!spans.length) return;
  const width = measurePdfSpans(doc, spans, base);
  let penX = x + 3;
  if (style?.align === "center") penX = x + Math.max(3, (w - width) / 2);
  else if (style?.align === "right") penX = x + w - width - 3;
  const top = y + Math.max(3, (rowH - fontSize * 1.25) / 2);
  const metrics = spans.map(span => ({ span, props: pdfSpanProps(span, base), width: measurePdfSpan(doc, span, base) }));
  let bx = penX;
  metrics.forEach((m) => {
    if (m.props.code) {
      doc.save().rect(bx - 1.5, top - 1, m.width + 3, fontSize * 1.35).fill(t.codeBg).restore();
    }
    if (m.props.highlight) {
      doc.save().opacity(colorAlpha(m.props.highlight)).rect(bx, top - 1, m.width, fontSize * 1.35).fill(colorHex(m.props.highlight)).restore();
    }
    bx += m.width;
  });
  metrics.forEach((m) => {
    const color = m.props.color ?? (m.props.code ? t.accentText : base.color);
    doc.font(m.props.font).fontSize(m.props.size).fillColor(color).text(m.span.text, penX, top, { lineBreak: false });
    if (m.props.underline) {
      doc.save().moveTo(penX, top + m.props.size + 1.5).lineTo(penX + m.width, top + m.props.size + 1.5).lineWidth(0.6).stroke(color).restore();
    }
    if (m.props.strike) {
      doc.save().moveTo(penX, top + m.props.size * 0.58).lineTo(penX + m.width, top + m.props.size * 0.58).lineWidth(0.6).stroke(color).restore();
    }
    penX += m.width;
  });
}

export async function exportSpreadsheetPdf(book: SpreadsheetContent, title: string,
  theme: ThemeName, cache: RunCache | null): Promise<string> {
  const t = tokens(theme);
  const pdf = new PdfContext({ title });
  const pageW = 792;
  const pageH = 612;
  const margin = 34;
  const rowH = 18;
  const headerH = 20;
  for (let si = 0; si < book.sheets.length; si++) {
    const sheet = book.sheets[si]!;
    const bounds = usedBounds(sheet);
    const rows = Math.max(bounds.rows, 1);
    const cols = Math.max(bounds.cols, 1);
    const widths: number[] = [];
    let totalW = 0;
    for (let c = 0; c < cols; c++) {
      widths[c] = sheet.cols?.[c]?.width ?? 96;
      totalW += widths[c]!;
    }
    const fit = Math.min(1, (pageW - margin * 2) / Math.max(1, totalW));
    const scaled = widths.map(w => w * fit);
    const rowsPerPage = Math.max(1, Math.floor((pageH - margin * 2 - 58) / rowH));
    for (let start = 0; start < rows; start += rowsPerPage) {
      pdf.addPage(pageW, pageH);
      const doc = pdf.doc;
      doc.font("Helvetica-Bold").fontSize(15).fillColor(t.text).text(`${title} — ${sheet.name}`, margin, 22);
      doc.font("Helvetica").fontSize(8).fillColor(t.textDim).text(`Exported by salticus · ${new Date().toLocaleString()}`, pageW - margin - 170, 27, { width: 170, align: "right" });
      let x = margin;
      const y0 = 48;
      doc.save().rect(margin, y0, pageW - margin * 2, headerH).fill(t.bgPanel).restore();
      for (let c = 0; c < cols; c++) {
        doc.font("Helvetica-Bold").fontSize(8).fillColor(t.textDim).text(colName(c), x + 3, y0 + 6, { width: Math.max(8, scaled[c]! - 6), ellipsis: true });
        x += scaled[c]!;
      }
      const end = Math.min(rows, start + rowsPerPage);
      for (let r = start; r < end; r++) {
        const y = y0 + headerH + (r - start) * rowH;
        x = margin;
        for (let c = 0; c < cols; c++) {
          const cell = getCell(sheet, r, c);
          const style = cell?.style;
          const bg = style?.bg;
          if (bg) {
            doc.save().opacity(colorAlpha(bg)).rect(x, y, scaled[c]!, rowH).fill(colorHex(bg)).restore();
          }
          doc.save().rect(x, y, scaled[c]!, rowH).lineWidth(0.35).stroke(t.lineSoft).restore();
          const value = evaluateCell(exportEvalCtx(book, sheet), r, c);
          const text = formatCellDisplay(value, style);
          if (text) drawPdfRichCell(doc, text, sheetDisplayRichSpans(cell, text), x, y, scaled[c]!, rowH, style, t);
          x += scaled[c]!;
        }
      }
    }
    for (let ci = 0; ci < sheet.charts.length; ci++) {
      const chart = sheet.charts[ci]!;
      const option = buildChartOption({
        type: chart.type,
        title: chart.title,
        source: chart.source,
        currentBook: book,
        currentSheet: sheet,
        resolveBook: ref => resolveSpreadsheetPage(ref),
        resolveBoard: ref => resolveBoardPage(ref)?.board ?? null,
        theme,
      });
      if (!option) continue;
      const img = renderNativeChart(option, 720, 430, 2, cache);
      if (!img) continue;
      pdf.addPage(pageW, pageH);
      pdf.doc.font("Helvetica-Bold").fontSize(15).fillColor(t.text).text(chart.title || "Chart", margin, 24);
      const ref = pdf.images.registerRgba(img.width, img.height, img.data);
      pdf.images.draw(ref, margin, 52, pageW - margin * 2, 510);
    }
  }
  const bytes = await pdf.finish();
  const path = join(downloadsDir(), `${safeName(title)}-${stamp()}.pdf`);
  writeFileSync(path, bytes);
  return path;
}

export function exportSheetCsv(book: SpreadsheetContent): string {
  const sheet = activeSheet(book);
  const bounds = usedBounds(sheet);
  const lines: string[] = [];
  for (let r = 0; r < bounds.rows; r++) {
    const parts: string[] = [];
    for (let c = 0; c < bounds.cols; c++) {
      const value = formatCellDisplay(evaluateCell(exportEvalCtx(book, sheet), r, c), getCell(sheet, r, c)?.style);
      parts.push(/[",\n]/.test(value) ? `"${value.replace(/"/g, "\"\"")}"` : value);
    }
    lines.push(parts.join(","));
  }
  return lines.join("\n");
}

export function mutationKey(book: SpreadsheetContent): string {
  return Object.keys(activeSheet(book).cells).length + ":" + Object.keys(book.sheets).join(",");
}

export function cellDebugDump(book: SpreadsheetContent): Record<string, string> {
  const sheet = activeSheet(book);
  const out: Record<string, string> = {};
  Object.keys(sheet.cells).sort().forEach((key) => {
    out[cellKey(0, 0) === key ? `A1:${key}` : key] = sheet.cells[key]?.v ?? "";
  });
  return out;
}
