// ============================================================================
// wb/pdf.ts — vector whiteboard PDF export preserving sketch-style geometry.
//
// Coordinates inside the renderer are world units at canonical zoom 1. The
// outer export applies one translation/scale transform, so the same renderer
// can also be embedded into document PDFs later.
// ============================================================================

import type { Rgba } from "../text/gpu-text";
import { withAlpha } from "../text/color";
import { INLINE_HIGHLIGHT_COLORS, INLINE_TEXT_COLORS } from "../text/format-toolbar";
import { FALLBACK_FACES, loadFaces } from "../text/fonts";
import type { RunCache } from "../text/run-cache";
import { PdfContext } from "../pdf/core";
import { drawPdfText, drawPdfTextWithFallback } from "../pdf/text";
import {
  fillCircle, fillEllipse, fillPolygon, fillRect, fillRoundedRect,
  strokeLine, strokePolyline,
} from "../pdf/vector";
import { whiteboardSourceBytes } from "../pdf/source";
import { wbBounds } from "./svg";
import { faceFor, wbFontSize, type WbContent, type WbItem } from "./model";
import {
  connectorRenderPoints, frameCenter, frameOf,
  rectRadius, resolvedPoints, worldAABB,
  type Frame, type MeasureFn,
} from "./geometry";
import {
  connectorTextLayout, lineBaseX, richLayout, spansOf, resolveStyle,
  textStartY, type RichLine, type RichSeg, type SpanField,
} from "./richtext";
import {
  FILL_COLORS, STICKY_COLORS, STROKE_COLORS, mdParseLine, mdWrapLine,
} from "./draw";
import {
  hachureSegments, roughEllipsePaths, roughStrokePaths,
  roundedRectCorners, smoothPath, styledStrokePaths, type RoughPath,
} from "./rough-geometry";

export interface WbPdfTheme {
  bg: Rgba;
  text: Rgba;
  codeBg: Rgba;
}

export interface WbPdfRenderOptions {
  pdf: PdfContext;
  cache: RunCache;
  measure: MeasureFn;
  theme: WbPdfTheme;
  items: WbItem[];
  drawItems: WbItem[];
  loadAsset: (id: string) => Uint8Array | null;
  /** Annotation transform from world coordinates to final PDF page points. */
  pagePoint?: (x: number, y: number) => { x: number; y: number };
}

function fallbackChain(cache: RunCache): string[] {
  return FALLBACK_FACES.map(f => f.key).filter(k => cache.hasFace(k));
}

/** Canonical zoom-1 measure used by export layout. */
export function wbExportMeasure(cache: RunCache): MeasureFn {
  const chain = fallbackChain(cache);
  return (font, size, text, weight, ital) => {
    if (!text) return 0;
    const face = faceFor(font, weight ?? 400, ital ?? false);
    const px = Math.max(5, size);
    let total = 0;
    cache.fallbackPieces(face, px, text, chain).forEach((p) => {
      total += cache.getRun(p.face, px, p.text)?.advance ?? 0;
    });
    return total > 0 ? total : text.length * size * (font === "hand" ? 0.7 : 0.52);
  };
}

class WbPdfPainter {
  private readonly pdf: PdfContext;
  private readonly cache: RunCache;
  private readonly measure: MeasureFn;
  private readonly theme: WbPdfTheme;
  private readonly items: WbItem[];
  private readonly loadAsset: (id: string) => Uint8Array | null;
  private readonly chain: string[];
  private readonly pagePoint: (x: number, y: number) => { x: number; y: number };

  constructor(o: WbPdfRenderOptions) {
    this.pdf = o.pdf;
    this.cache = o.cache;
    this.measure = o.measure;
    this.theme = o.theme;
    this.items = o.items;
    this.loadAsset = o.loadAsset;
    this.chain = fallbackChain(o.cache);
    this.pagePoint = o.pagePoint ?? ((x, y) => ({ x, y }));
  }

  render(items: WbItem[]): void {
    items.forEach((it) => this.drawItem(it));
  }

  private annotateItemLink(it: WbItem): void {
    if (!it.link) return;
    const box = worldAABB(it, this.measure);
    const pts = [
      this.pagePoint(box.x, box.y),
      this.pagePoint(box.x + box.w, box.y),
      this.pagePoint(box.x + box.w, box.y + box.h),
      this.pagePoint(box.x, box.y + box.h),
    ];
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    pts.forEach((p) => {
      x0 = Math.min(x0, p.x); y0 = Math.min(y0, p.y);
      x1 = Math.max(x1, p.x); y1 = Math.max(y1, p.y);
    });
    if (!(x1 > x0 && y1 > y0)) return;
    const target = /^https?:\/\//i.test(it.link) ? it.link
      : `salticus://page/${encodeURIComponent(it.link.replace(/^\[\[|\]\]$/g, ""))}`;
    this.pdf.doc.link(x0, y0, x1 - x0, y1 - y0, target);
  }

  private drawItem(it: WbItem): void {
    const color = STROKE_COLORS[it.color % STROKE_COLORS.length]!;
    const fillC = it.fill >= 0 ? FILL_COLORS[it.fill % FILL_COLORS.length]! : null;
    const alpha = it.opacity ?? 1;
    const strokeC = withAlpha(color, alpha);
    const fillCA = fillC ? withAlpha(fillC, alpha) : null;
    const f = frameOf(it, this.measure);
    const c = frameCenter(f);
    const lw = Math.max(0.8, it.size * 0.55);

    this.pdf.doc.save();
    if (it.angle) {
      this.pdf.doc.rotate(it.angle * 180 / Math.PI, { origin: [c.x, c.y] });
    }

    switch (it.kind) {
      case "stroke": {
        const pts = smoothPath(resolvedPoints(it, this.items, this.measure));
        this.stroke(pts, Math.max(0.8, it.size * 0.5), strokeC, false,
          it.strokeStyle === "dashed" ? [Math.max(6, lw * 4.5), Math.max(4, lw * 3)]
            : it.strokeStyle === "dotted" ? "dot" : undefined);
        break;
      }
      case "rect": {
        const rad = rectRadius(it, f, 1);
        if (fillCA) {
          if (it.fillStyle === "solid") {
            if (rad > 1) fillRoundedRect(this.pdf, f.x, f.y, f.w, f.h, rad, fillCA);
            else fillRect(this.pdf, f.x, f.y, f.w, f.h, fillCA);
          } else {
            this.hachure(it, f, withAlpha(fillCA, 0.8), lw * 0.6);
          }
        }
        this.styled(roundedRectCorners(f, rad), it.id, true, lw, strokeC, it.roughness, it.strokeStyle);
        this.boundText(it);
        break;
      }
      case "diamond": {
        const corners = [
          f.x + f.w / 2, f.y,
          f.x + f.w, f.y + f.h / 2,
          f.x + f.w / 2, f.y + f.h,
          f.x, f.y + f.h / 2,
        ];
        if (fillCA) {
          if (it.fillStyle === "solid") fillPolygon(this.pdf, corners, fillCA);
          else this.hachure(it, f, withAlpha(fillCA, 0.8), lw * 0.6);
        }
        this.styled(corners, it.id, true, lw, strokeC, it.roughness, it.strokeStyle);
        this.boundText(it);
        break;
      }
      case "ellipse": {
        if (fillCA) {
          if (it.fillStyle === "solid") fillEllipse(this.pdf, f.x, f.y, f.w, f.h, fillCA);
          else this.hachure(it, f, withAlpha(fillCA, 0.8), lw * 0.6);
        }
        if (it.strokeStyle === "solid") {
          this.roughPaths(roughEllipsePaths(f, it.id, lw, it.roughness), strokeC);
        } else {
          const n = Math.max(36, Math.min(240, Math.ceil(Math.PI * (f.w + f.h) / 24)));
          const ring: number[] = [];
          for (let i = 0; i <= n; i++) {
            const a = (i / n) * Math.PI * 2;
            ring.push(f.x + f.w / 2 + Math.cos(a) * f.w / 2, f.y + f.h / 2 + Math.sin(a) * f.h / 2);
          }
          this.styled(ring, it.id, true, lw, strokeC, it.roughness, it.strokeStyle);
        }
        this.boundText(it);
        break;
      }
      case "line":
      case "arrow": {
        const cp = connectorRenderPoints(it, this.items, this.measure, 1);
        if (cp.length >= 4) {
          const routed = it.arrowRoute === "bezier" || it.arrowRoute === "grid";
          this.styled(cp, it.id, false, lw, strokeC, routed ? 0 : it.roughness, it.strokeStyle);
          const head = it.kind === "arrow" ? (it.endArrow ?? "arrow") : it.endArrow;
          const tail = it.kind === "arrow" ? (it.startArrow ?? "none") : it.startArrow;
          const drawHead = (kind: WbItem["endArrow"], tipX: number, tipY: number, a: number) => {
            if (!kind || kind === "none") return;
            if (it.strokeStyle === "outlined") {
              this.arrowhead(kind, tipX, tipY, a, lw * 1.55, strokeC, it.roughness);
              this.arrowhead(kind, tipX, tipY, a, Math.max(0.45, lw * 0.72), withAlpha(this.theme.bg, alpha), it.roughness);
            } else {
              this.arrowhead(kind, tipX, tipY, a, lw, strokeC, it.roughness);
            }
          };
          if (head && head !== "none") {
            const a = Math.atan2(cp[cp.length - 1]! - cp[cp.length - 3]!, cp[cp.length - 2]! - cp[cp.length - 4]!);
            drawHead(head, cp[cp.length - 2]!, cp[cp.length - 1]!, a);
          }
          if (tail && tail !== "none") {
            const a = Math.atan2(cp[1]! - cp[3]!, cp[0]! - cp[2]!);
            drawHead(tail, cp[0]!, cp[1]!, a);
          }
        }
        this.boundText(it);
        break;
      }
      case "text": {
        this.textItem(it, withAlpha(color, alpha), f);
        break;
      }
      case "frame": {
        // Organizational chrome — dashed boundary + name label, whisper fill.
        fillRect(this.pdf, f.x, f.y, f.w, f.h, [1, 1, 1, 0.06 * alpha]);
        strokePolyline(this.pdf,
          [f.x, f.y, f.x + f.w, f.y, f.x + f.w, f.y + f.h, f.x, f.y + f.h, f.x, f.y],
          Math.max(0.8, lw * 0.8), withAlpha(color, alpha * 0.72), { closed: true, dash: [7, 5] });
        const label = it.text?.trim() || "Frame";
        const size = 13;
        const face = faceFor("inter");
        const tw = this.measure("inter", size, label, 500, false) + 12;
        fillRoundedRect(this.pdf, f.x, f.y - 19, tw, 18, 5, withAlpha(this.theme.codeBg, 0.9));
        drawPdfTextWithFallback(this.pdf, this.cache, face, size, label, this.chain,
          f.x + 6, f.y - 15, withAlpha(this.theme.text, 0.75), 1, alpha);
        break;
      }
      case "web": {
        const bytes = it.asset ? this.loadAsset(it.asset) : null;
        fillRect(this.pdf, f.x, f.y, f.w, f.h, this.theme.codeBg);
        if (bytes) {
          const ref = this.pdf.images.register(bytes, it.asset);
          this.pdf.images.draw(ref, f.x, f.y, f.w, f.h, alpha);
        } else {
          const label = it.link ?? "webpage frame";
          const size = Math.max(9, Math.min(15, f.h * 0.12));
          const face = faceFor("inter");
          const shown = label.length > 64 ? label.slice(0, 61) + "…" : label;
          const tw = this.measure("inter", size, shown, 400, false);
          drawPdfTextWithFallback(this.pdf, this.cache, face, size, shown, this.chain,
            f.x + Math.max(8, (f.w - tw) / 2), f.y + f.h / 2 - size * 0.4,
            withAlpha(this.theme.text, 0.6), 1, alpha);
        }
        strokePolyline(this.pdf,
          [f.x, f.y, f.x + f.w, f.y, f.x + f.w, f.y + f.h, f.x, f.y + f.h, f.x, f.y],
          lw, strokeC, { closed: true, opacity: alpha });
        break;
      }
      case "image": {
        const bytes = it.asset ? this.loadAsset(it.asset) : null;
        if (bytes) {
          const ref = this.pdf.images.register(bytes, it.asset);
          this.pdf.images.draw(ref, f.x, f.y, f.w, f.h, alpha);
        } else {
          const c = withAlpha(color, alpha * 0.7);
          this.roughPaths(roughStrokePaths(roundedRectCorners(f, 0), it.id, true, lw, 1,
            [Math.max(6, lw * 4.5), Math.max(4, lw * 3)]), c);
          const label = it.asset ? "image" : "missing image";
          const size = Math.max(9, Math.min(18, 14, f.h * 0.4));
          const face = faceFor("inter");
          const tw = this.measure("inter", size, label, 400, false);
          drawPdfTextWithFallback(this.pdf, this.cache, face, size, label, this.chain,
            f.x + (f.w - tw) / 2, f.y + f.h / 2 + size * 0.35, c, 1, alpha);
        }
        break;
      }
      case "sticky": {
        const bg = STICKY_COLORS[it.fill >= 0 ? it.fill % STICKY_COLORS.length : 0]!;
        fillRoundedRect(this.pdf, f.x + 3, f.y + 5, f.w, f.h, 7, [0, 0, 0, 0.35]);
        fillRoundedRect(this.pdf, f.x, f.y, f.w, f.h, 7, bg);
        this.roughPaths(roughStrokePaths(roundedRectCorners(f, 6), it.id, true, Math.max(1, 1.2), 1),
          [0.96, 0.96, 0.96, 0.4]);
        fillRoundedRect(this.pdf, f.x, f.y, f.w, Math.min(f.h, 26), 7, [1, 1, 1, 0.06]);
        this.stickyText(it, [0.94, 0.94, 0.94, 0.95], f);
        break;
      }
    }

    this.pdf.doc.restore();
    this.annotateItemLink(it);
  }

  private stroke(pts: number[], width: number, color: Rgba, closed: boolean,
    dash?: number[] | "dot", alpha = 1): void {
    strokePolyline(this.pdf, pts, width, color, { closed, dash, opacity: alpha });
  }

  private roughPaths(paths: RoughPath[], color: Rgba): void {
    paths.forEach((p) => {
      strokePolyline(this.pdf, p.pts, p.width, color, {
        opacity: p.alpha,
        dash: p.dash,
        closed: p.pts.length >= 6 &&
          Math.abs(p.pts[0]! - p.pts[p.pts.length - 2]!) < 1e-6 &&
          Math.abs(p.pts[1]! - p.pts[p.pts.length - 1]!) < 1e-6,
      });
    });
  }

  private styled(pts: number[], seed: string, closed: boolean, width: number,
    color: Rgba, roughness: number, style: WbItem["strokeStyle"]): void {
    const s = styledStrokePaths(pts, seed, closed, width, roughness, style);
    this.roughPaths(s.paths, color);
    if (s.outlinedInner) this.roughPaths(s.outlinedInner, this.theme.bg);
  }

  private hachure(it: WbItem, f: Frame, color: Rgba, width: number): void {
    hachureSegments(it, f, it.id, it.fillStyle === "cross", it.roughness).forEach((seg) => {
      strokeLine(this.pdf, seg[0], seg[1], seg[2], seg[3], width, color);
    });
  }

  private arrowhead(kind: string, tipX: number, tipY: number, segAngle: number,
    width: number, color: Rgba, roughness: number): void {
    const len = Math.min(22 + width * 3, 60);
    if (kind === "dot") {
      fillCircle(this.pdf, tipX, tipY, Math.max(width * 1.7, 2.5), color);
      return;
    }
    const a0 = segAngle + Math.PI - 0.42;
    const a1 = segAngle + Math.PI + 0.42;
    const hx0 = tipX + Math.cos(a0) * len, hy0 = tipY + Math.sin(a0) * len;
    const hx1 = tipX + Math.cos(a1) * len, hy1 = tipY + Math.sin(a1) * len;
    if (kind === "triangle") {
      fillPolygon(this.pdf, [tipX, tipY, hx0, hy0, hx1, hy1], color);
      return;
    }
    this.roughPaths(roughStrokePaths([hx0, hy0, tipX, tipY, hx1, hy1],
      `ah${tipX.toFixed(1)},${tipY.toFixed(1)}`, false, width, roughness), color);
  }

  // ── text ──────────────────────────────────────────────────────────────────

  private segColor(seg: RichSeg, it: WbItem, color: Rgba): Rgba {
    if (seg.r.c !== undefined) {
      return withAlpha(INLINE_TEXT_COLORS[seg.r.c % INLINE_TEXT_COLORS.length]!, it.opacity ?? 1);
    }
    if (seg.r.code) return withAlpha(this.theme.text, it.opacity ?? 1);
    return color;
  }

  private drawRichTextPiece(face: string, size: number, text: string,
    x: number, baseline: number, color: Rgba): number {
    let penX = x;
    this.cache.fallbackPieces(face, size, text, this.chain).forEach((piece) => {
      if (/^\u200D+$/.test(piece.text)) return;
      drawPdfText(this.pdf, this.cache, {
        faceKey: piece.face,
        text: piece.text,
        x: penX,
        baseline,
        sizePx: size,
        color,
        unitScale: 1,
        rasterScale: 2,
      });
      penX += this.cache.getRun(piece.face, size, piece.text)?.advance ?? 0;
    });
    return penX - x;
  }

  private richLine(line: RichLine, baseX: number, lineTop: number, it: WbItem, color: Rgba): void {
    const itemA = it.opacity ?? 1;
    line.segs.forEach((seg) => {
      if (!seg.str) return;
      const x0 = baseX + seg.x;
      if (seg.r.code) {
        fillRoundedRect(this.pdf, x0 - 4, lineTop + line.h * 0.1, seg.w + 8, line.h * 0.8,
          5, withAlpha(this.theme.codeBg, itemA));
      }
      if (seg.r.h !== undefined) {
        const hi = INLINE_HIGHLIGHT_COLORS[seg.r.h % INLINE_HIGHLIGHT_COLORS.length]!;
        fillRect(this.pdf, x0, lineTop + line.h * 0.12, seg.w, line.h * 0.76, withAlpha(hi, itemA));
      }
    });
    const baseline = lineTop + line.h * 0.71;
    line.segs.forEach((seg) => {
      if (!seg.str) return;
      const col = this.segColor(seg, it, color);
      const x0 = baseX + seg.x;
      this.drawRichTextPiece(seg.r.face, Math.max(4, seg.r.px), seg.str, x0, baseline, col);
      const thick = Math.max(1, seg.r.px * 0.055);
      if (seg.r.u) fillRect(this.pdf, x0, baseline + Math.max(1, seg.r.px * 0.07), seg.w, thick, col);
      if (seg.r.s) fillRect(this.pdf, x0, baseline - seg.r.px * 0.30 - thick / 2, seg.w, thick, col);
    });
  }

  private containerText(it: WbItem, str: string, color: Rgba, f: Frame): void {
    const field: SpanField = it.kind === "sticky" ? "text" : "boundText";
    if (!str) return;
    const lay = richLayout(it, field, this.measure);
    const startY = textStartY(it, field, f, lay);
    lay.lines.forEach((line) => {
      this.richLine(line, lineBaseX(it, field, f, line, lay), startY + line.y, it, color);
    });
  }

  private boundText(it: WbItem): void {
    const str = it.boundText ?? "";
    if (!str) return;
    if (it.kind !== "rect" && it.kind !== "diamond" && it.kind !== "ellipse" &&
        it.kind !== "line" && it.kind !== "arrow") return;
    const color = withAlpha(STROKE_COLORS[it.color % STROKE_COLORS.length]!, it.opacity ?? 1);
    if (it.kind === "line" || it.kind === "arrow") {
      const label = connectorTextLayout(it, this.items, this.measure, 1);
      fillRoundedRect(this.pdf, label.frame.x, label.frame.y, label.frame.w, label.frame.h,
        6, [1, 1, 1, 0.82 * (it.opacity ?? 1)]);
      this.containerText(label.item, str, color, label.frame);
    } else {
      this.containerText(it, str, color, frameOf(it, this.measure));
    }
  }

  private textItem(it: WbItem, color: Rgba, f: Frame): void {
    const lay = richLayout(it, "text", this.measure);
    lay.lines.forEach((line) => this.richLine(line, f.x, f.y + line.y, it, color));
  }

  private measureFace(face: string, size: number, str: string): number {
    if (!str) return 0;
    let total = 0;
    this.cache.fallbackPieces(face, Math.max(5, size), str, this.chain).forEach((p) => {
      total += this.cache.getRun(p.face, Math.max(5, size), p.text)?.advance ?? 0;
    });
    return total > 0 ? total : str.length * size * 0.52;
  }

  private stickyText(it: WbItem, color: Rgba, f: Frame): void {
    const str = it.text ?? "";
    if (!str) return;
    const fs = wbFontSize(it);
    const maxW = Math.max(24, f.w * 0.9 - 10);
    const x0 = f.x + 12;
    let wy = f.y + 26;
    str.split("\n").forEach((raw) => {
      const src = mdParseLine(raw, it.font);
      const vlines = mdWrapLine(src, it.font, fs, maxW, (fc, px, s) => this.measureFace(fc, px, s));
      vlines.forEach((vl) => {
        const pxW = fs * vl.sizeMul;
        let wx = x0 + vl.indent;
        const bmpTop = wy + (pxW * 1.25 - pxW) * 0.35;
        vl.segs.forEach((seg) => {
          const run = this.cache.getRun(seg.face, Math.max(5, pxW), seg.str || " ");
          const baseline = bmpTop + (run?.ascent ?? pxW * 0.8);
          this.drawRichTextPiece(seg.face, Math.max(5, pxW), seg.str || " ", wx, baseline, color);
          wx += this.measureFace(seg.face, pxW, seg.str);
        });
        wy += pxW * 1.25;
      });
    });
  }
}

function addFallbackKeys(keys: Set<string>, cache: RunCache, face: string, size: number, text: string): void {
  cache.fallbackPieces(face, Math.max(5, size), text, fallbackChain(cache)).forEach((p) => keys.add(p.face));
}

export function collectWbFaceKeys(items: WbItem[], cache: RunCache, measure: MeasureFn): Set<string> {
  const keys = new Set<string>();
  const addRich = (it: WbItem, field: SpanField) => {
    spansOf(it, field).forEach((sp) => {
      const r = resolveStyle(it, sp.st);
      addFallbackKeys(keys, cache, r.face, r.px, sp.text);
    });
  };
  items.forEach((it) => {
    if (it.kind === "text") addRich(it, "text");
    if (it.kind === "sticky") {
      (it.text ?? "").split("\n").forEach((raw) => {
        mdParseLine(raw, it.font).segs.forEach((seg) => {
          addFallbackKeys(keys, cache, seg.face, wbFontSize(it), seg.str);
        });
      });
    }
    if (it.boundText) addRich(it, "boundText");
    if (it.kind === "image") addFallbackKeys(keys, cache, faceFor("inter"), 14, "missing image");
    // Connector labels can force a layout even when the item frame itself is
    // tiny; force measurement cache construction for consistent wrapping.
    if (it.boundText && (it.kind === "line" || it.kind === "arrow")) {
      connectorTextLayout(it, items, measure, 1);
    }
  });
  return keys;
}

/** Render already-created PDF content. The caller is responsible for any
 *  outer crop/transform. This is the reusable future embedded-diagram API. */
export function renderWhiteboardToPdf(o: WbPdfRenderOptions): void {
  new WbPdfPainter(o).render(o.drawItems);
}

export interface WbVectorPdfOptions {
  title?: string;
  scope?: "board" | "selection";
  maxPagePt?: number;
}

/** Vector whiteboard PDF bytes, including source JSON and deduplicated image
 *  asset attachments. `exportItems` may be a selection; bindings still resolve
 *  against `wb.items`. */
export async function wbVectorPdfBytes(wb: WbContent, cache: RunCache,
  theme: WbPdfTheme, loadAsset: (id: string) => Uint8Array | null,
  exportItems: WbItem[] = wb.items, opts: WbVectorPdfOptions = {}): Promise<Uint8Array> {
  const measure = wbExportMeasure(cache);
  const bounds = wbBounds(exportItems, measure, wb.items);
  const maxPage = opts.maxPagePt ?? 14000;
  const scale = Math.min(1, maxPage / Math.max(bounds.w, bounds.h, 1));
  const pageW = Math.max(1, bounds.w * scale);
  const pageH = Math.max(1, bounds.h * scale);
  const pdf = new PdfContext({ title: opts.title ?? "salticus whiteboard", subject: "salticus whiteboard" });
  try {
    pdf.fonts.register(await loadFaces(collectWbFaceKeys(exportItems, cache, measure)));
    pdf.addPage(pageW, pageH);
    // Match the live canvas theme rather than assuming paper white.
    fillRect(pdf, 0, 0, pageW, pageH, theme.bg);
    pdf.doc.save();
    pdf.doc.transform(scale, 0, 0, scale, -bounds.x * scale, -bounds.y * scale);
    renderWhiteboardToPdf({
      pdf, cache, measure, theme,
      items: wb.items,
      drawItems: exportItems,
      loadAsset,
      pagePoint: (x, y) => ({ x: (x - bounds.x) * scale, y: (y - bounds.y) * scale }),
    });
    pdf.doc.restore();

    const assetManifest: { id: string; file: string; mime: string; sha256: string }[] = [];
    const seen = new Set<string>();
    exportItems.forEach((it) => {
      if (it.kind !== "image" || !it.asset || seen.has(it.asset)) return;
      seen.add(it.asset);
      const bytes = loadAsset(it.asset);
      if (!bytes) return;
      const ref = pdf.attachments.attach(bytes, `salticus-asset-${it.asset}.png`,
        "image/png", "Data", `whiteboard image asset ${it.asset}`);
      assetManifest.push({ id: it.asset, file: ref.name, mime: "image/png", sha256: ref.sha256 });
    });

    const scope = opts.scope ?? (exportItems.length === wb.items.length ? "board" : "selection");
    const sourceWb: WbContent = { ...wb, items: exportItems };
    pdf.attachments.attach(whiteboardSourceBytes(sourceWb, assetManifest, scope),
      "salticus-whiteboard.json", "application/vnd.salticus.whiteboard+json", "Source",
      "salticus whiteboard source");
    return await pdf.finish();
  } catch (err) {
    pdf.cleanup();
    throw err;
  }
}
