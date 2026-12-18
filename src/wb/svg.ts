// ============================================================================
// wb/svg.ts — serialize a whiteboard to SVG markup.
//
// The exporter replays the same deterministic vector geometry as the live
// renderer (shared through rough-geometry.ts) at canonical zoom 1. Text stays
// real SVG text and the bundled faces it references are embedded, so the file
// renders like the app even on machines without Inter/Shantell/JetBrains.
// ============================================================================

import { readFileSync } from "node:fs";
import type { Rgba } from "../text/gpu-text";
import { withAlpha } from "../text/color";
import { bundledFacePath } from "../text/fonts";
import type { WbContent, WbItem } from "./model";
import { wbFontSize } from "./model";
import {
  frameOf, frameCenter, resolvedPoints, rot,
  rectRadius, connectorBasePoints, connectorRenderPoints,
  type Frame, type MeasureFn,
} from "./geometry";
import { STROKE_COLORS, FILL_COLORS, STICKY_COLORS, mdParseLine, mdWrapLine } from "./draw";
import { INLINE_HIGHLIGHT_COLORS, INLINE_TEXT_COLORS } from "../text/format-toolbar";
import {
  connectorTextLayout, lineBaseX, resolveStyle, richLayout, spansOf, textStartY,
  type RichLine, type RichSeg, type SpanField,
} from "./richtext";
import {
  hachureSegments, roughEllipsePaths, roughStrokePaths, roundedRectCorners,
  smoothPath, styledStrokePaths, type RoughPath,
} from "./rough-geometry";

const esc = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

const css = (c: Rgba, mul = 1): string => {
  const r = Math.round(c[0] * 255), g = Math.round(c[1] * 255), b = Math.round(c[2] * 255);
  const a = c[3] * mul;
  return a >= 0.999 ? `rgb(${r},${g},${b})` : `rgba(${r},${g},${b},${a.toFixed(3)})`;
};

const n = (v: number) => Math.round(v * 100) / 100;

/** Theme colors needed by canvas-matching details (outlined strokes, code
 *  chips, page backdrop). Values are linear-ish RGBA tuples like the renderer. */
export interface WbSvgTheme {
  bg: Rgba;
  text: Rgba;
  codeBg: Rgba;
}

const DARK_THEME: WbSvgTheme = {
  bg: [0.106, 0.106, 0.106, 1],
  text: [0.918, 0.918, 0.918, 1],
  codeBg: [0.094, 0.094, 0.094, 1],
};

export interface WbSvgOptions {
  theme?: WbSvgTheme;
  /** Optional shaped-run metrics. Supplying RunCache.getRun makes sticky
   *  baselines match the bitmap renderer closely; export still works without it. */
  textMetrics?: (face: string, sizePx: number, text: string) => { ascent: number } | null;
  /** Embed the bundled font files referenced by the exported text (default true). */
  embedFonts?: boolean;
}

function baseFamily(font: string | undefined): string {
  if (font === "mono" || font === "jetbrains") return "JetBrains Mono";
  if (font === "inter") return "Inter";
  return "Shantell Sans";
}

function fontFam(font: string | undefined): string {
  if (font === "mono" || font === "jetbrains") return "'JetBrains Mono', monospace";
  if (font === "inter") return "Inter, system-ui, sans-serif";
  return "'Shantell Sans', 'Segoe Print', cursive";
}

/** World-space AABB of one item (linears use their routed geometry). */
function itemAabb(it: WbItem, items: WbItem[], measure: MeasureFn): Frame {
  if (it.kind === "line" || it.kind === "arrow") {
    const pts = connectorBasePoints(it, items, measure);
    const c = frameCenter(frameOf(it, measure));
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (let i = 0; i + 1 < pts.length; i += 2) {
      const p = it.angle ? rot(pts[i]!, pts[i + 1]!, c.x, c.y, it.angle) : { x: pts[i]!, y: pts[i + 1]! };
      x0 = Math.min(x0, p.x); y0 = Math.min(y0, p.y);
      x1 = Math.max(x1, p.x); y1 = Math.max(y1, p.y);
    }
    if (it.boundText) {
      const lf = connectorTextLayout(it, items, measure).frame;
      [[lf.x, lf.y], [lf.x + lf.w, lf.y], [lf.x + lf.w, lf.y + lf.h], [lf.x, lf.y + lf.h]].forEach(([x, y]) => {
        const p = it.angle ? rot(x!, y!, c.x, c.y, it.angle) : { x: x!, y: y! };
        x0 = Math.min(x0, p.x); y0 = Math.min(y0, p.y);
        x1 = Math.max(x1, p.x); y1 = Math.max(y1, p.y);
      });
    }
    if (isFinite(x0)) return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
  }
  const f = frameOf(it, measure);
  if (!it.angle) return f;
  const c = frameCenter(f);
  const cs = [[f.x, f.y], [f.x + f.w, f.y], [f.x + f.w, f.y + f.h], [f.x, f.y + f.h]]
    .map(([x, y]) => rot(x!, y!, c.x, c.y, it.angle));
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  cs.forEach(p => {
    x0 = Math.min(x0, p.x); y0 = Math.min(y0, p.y);
    x1 = Math.max(x1, p.x); y1 = Math.max(y1, p.y);
  });
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

export function wbBounds(items: WbItem[], measure: MeasureFn, resolveItems: WbItem[] = items): Frame {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  items.forEach(it => {
    const b = itemAabb(it, resolveItems, measure);
    x0 = Math.min(x0, b.x); y0 = Math.min(y0, b.y);
    x1 = Math.max(x1, b.x + b.w); y1 = Math.max(y1, b.y + b.h);
  });
  if (!isFinite(x0)) return { x: 0, y: 0, w: 640, h: 480 };
  const pad = 24;
  return { x: x0 - pad, y: y0 - pad, w: x1 - x0 + pad * 2, h: y1 - y0 + pad * 2 };
}

// ── vector primitives ────────────────────────────────────────────────────────

function pointsD(pts: number[], closed = false): string {
  if (pts.length < 2) return "";
  const parts = [`M ${n(pts[0]!)} ${n(pts[1]!)}`];
  for (let i = 2; i + 1 < pts.length; i += 2) parts.push(`L ${n(pts[i]!)} ${n(pts[i + 1]!)}`);
  if (closed) parts.push("Z");
  return parts.join(" ");
}

function closedPts(pts: number[]): boolean {
  return pts.length >= 6 &&
    Math.abs(pts[0]! - pts[pts.length - 2]!) < 1e-6 &&
    Math.abs(pts[1]! - pts[pts.length - 1]!) < 1e-6;
}

function strokePathSvg(pts: number[], width: number, color: Rgba,
  opts: { alpha?: number; dash?: number[] | "dot"; closed?: boolean } = {}): string {
  if (width <= 0 || pts.length < 2) return "";
  if (pts.length < 4) {
    return `<circle cx="${n(pts[0]!)}" cy="${n(pts[1]!)}" r="${n(width / 2)}" fill="${css(color, opts.alpha)}"/>`;
  }
  let dash = "";
  if (opts.dash === "dot") {
    // A zero-length round-capped dash is a circle; the gap mirrors the PDF
    // exporter and the live dotted-stroke spacing closely.
    dash = ` stroke-dasharray="0.01 ${n(Math.max(0.01, width * 1.6))}"`;
  } else if (opts.dash?.length) {
    dash = ` stroke-dasharray="${n(Math.max(0.01, opts.dash[0]!))} ${n(Math.max(0.01, opts.dash[1]!))}"`;
  }
  const closed = opts.closed ?? closedPts(pts);
  return `<path d="${pointsD(pts, closed)}" fill="none" stroke="${css(color, opts.alpha)}" stroke-width="${n(width)}" stroke-linecap="round" stroke-linejoin="round"${dash}/>`;
}

function fillPathSvg(pts: number[], color: Rgba, alpha = 1): string {
  if (pts.length < 6) return "";
  return `<path d="${pointsD(pts, true)}" fill="${css(color, alpha)}"/>`;
}

function rectSvg(x: number, y: number, w: number, h: number, fill: Rgba,
  opts: { rx?: number; alpha?: number; stroke?: Rgba; strokeWidth?: number } = {}): string {
  if (w <= 0 || h <= 0) return "";
  const rx = opts.rx ? ` rx="${n(opts.rx)}"` : "";
  const stroke = opts.stroke ? ` stroke="${css(opts.stroke)}" stroke-width="${n(opts.strokeWidth ?? 1)}"` : "";
  return `<rect x="${n(x)}" y="${n(y)}" width="${n(w)}" height="${n(h)}"${rx} fill="${css(fill, opts.alpha)}"${stroke}/>`;
}

function ellipseSvg(f: Frame, fill: Rgba, alpha = 1): string {
  return `<ellipse cx="${n(f.x + f.w / 2)}" cy="${n(f.y + f.h / 2)}" rx="${n(Math.max(0.1, f.w / 2))}" ry="${n(Math.max(0.1, f.h / 2))}" fill="${css(fill, alpha)}"/>`;
}

function roughPathsSvg(paths: RoughPath[], color: Rgba): string {
  return paths.map(p => strokePathSvg(p.pts, p.width, color, {
    alpha: p.alpha,
    dash: p.dash,
    closed: closedPts(p.pts),
  })).join("");
}

function styledSvg(pts: number[], seed: string, closed: boolean, width: number,
  color: Rgba, roughness: number, style: WbItem["strokeStyle"], theme: WbSvgTheme): string {
  const s = styledStrokePaths(pts, seed, closed, width, roughness, style);
  return roughPathsSvg(s.paths, color) + (s.outlinedInner ? roughPathsSvg(s.outlinedInner, theme.bg) : "");
}

function hachureSvg(it: WbItem, f: Frame, color: Rgba, width: number): string {
  return hachureSegments(it, f, it.id, it.fillStyle === "cross", it.roughness)
    .map(seg => strokePathSvg(seg, width, color))
    .join("");
}

function arrowheadSvg(kind: string | undefined, tipX: number, tipY: number, segAngle: number,
  width: number, color: Rgba, roughness: number): string {
  if (!kind || kind === "none") return "";
  const len = Math.min(22 + width * 3, 60);
  if (kind === "dot") {
    return `<circle cx="${n(tipX)}" cy="${n(tipY)}" r="${n(Math.max(width * 1.7, 2.5))}" fill="${css(color)}"/>`;
  }
  const a0 = segAngle + Math.PI - 0.42;
  const a1 = segAngle + Math.PI + 0.42;
  const hx0 = tipX + Math.cos(a0) * len, hy0 = tipY + Math.sin(a0) * len;
  const hx1 = tipX + Math.cos(a1) * len, hy1 = tipY + Math.sin(a1) * len;
  if (kind === "triangle") return fillPathSvg([tipX, tipY, hx0, hy0, hx1, hy1], color);
  return roughPathsSvg(roughStrokePaths([hx0, hy0, tipX, tipY, hx1, hy1],
    `ah${tipX.toFixed(1)},${tipY.toFixed(1)}`, false, width, roughness), color);
}

// ── text ─────────────────────────────────────────────────────────────────────

function faceMeasure(measure: MeasureFn, face: string, px: number, str: string): number {
  const [famRaw, weightRaw, style] = face.split(":");
  const fam = famRaw === "jetbrains" ? "mono" : famRaw === "hand" ? "hand" : "inter";
  return measure(fam, px, str, Number(weightRaw) || 400, style === "italic");
}

function segColor(seg: RichSeg, it: WbItem, color: Rgba, theme: WbSvgTheme): Rgba {
  if (seg.r.c !== undefined) {
    return withAlpha(INLINE_TEXT_COLORS[seg.r.c % INLINE_TEXT_COLORS.length]!, it.opacity ?? 1);
  }
  if (seg.r.code) return withAlpha(theme.text, it.opacity ?? 1);
  return color;
}

function richLineSvg(line: RichLine, baseX: number, lineTop: number,
  it: WbItem, color: Rgba, theme: WbSvgTheme): string {
  const itemA = it.opacity ?? 1;
  const backs: string[] = [];
  line.segs.forEach(seg => {
    if (!seg.str) return;
    const x0 = baseX + seg.x;
    if (seg.r.code) {
      backs.push(rectSvg(x0 - 4, lineTop + line.h * 0.1, seg.w + 8, line.h * 0.8,
        theme.codeBg, { rx: Math.min(5, line.h * 0.2), alpha: itemA }));
    }
    if (seg.r.h !== undefined) {
      const hi = INLINE_HIGHLIGHT_COLORS[seg.r.h % INLINE_HIGHLIGHT_COLORS.length]!;
      backs.push(rectSvg(x0, lineTop + line.h * 0.12, seg.w, line.h * 0.76, hi, { alpha: itemA }));
    }
  });
  const baseline = lineTop + line.h * 0.71;
  const spans: string[] = [];
  const decorations: string[] = [];
  line.segs.forEach(seg => {
    if (!seg.str) return;
    const col = segColor(seg, it, color, theme);
    const x0 = baseX + seg.x;
    const attrs = [
      `x="${n(x0)}"`,
      `font-family="${fontFam(seg.r.font)}"`,
      `font-size="${n(seg.r.px)}"`,
      `fill="${css(col)}"`,
    ];
    if (seg.r.weight !== 400) attrs.push(`font-weight="${seg.r.weight}"`);
    if (seg.r.ital) attrs.push('font-style="italic"');
    spans.push(`<tspan ${attrs.join(" ")}>${esc(seg.str)}</tspan>`);
    const thick = Math.max(1, seg.r.px * 0.055);
    if (seg.r.u) {
      decorations.push(rectSvg(x0, baseline + Math.max(1, seg.r.px * 0.07), seg.w, thick, col));
    }
    if (seg.r.s) {
      decorations.push(rectSvg(x0, baseline - seg.r.px * 0.30 - thick / 2, seg.w, thick, col));
    }
  });
  return backs.join("")
    + `<text y="${n(baseline)}" xml:space="preserve">${spans.join("")}</text>`
    + decorations.join("");
}

function containerTextSvg(it: WbItem, str: string, color: Rgba, f: Frame,
  measure: MeasureFn, theme: WbSvgTheme): string {
  const field: SpanField = it.kind === "sticky" ? "text" : "boundText";
  if (!str) return "";
  const lay = richLayout(it, field, measure);
  const startY = textStartY(it, field, f, lay);
  return lay.lines.map(line =>
    richLineSvg(line, lineBaseX(it, field, f, line, lay), startY + line.y, it, color, theme)
  ).join("");
}

function boundTextSvg(it: WbItem, items: WbItem[], measure: MeasureFn, theme: WbSvgTheme): string {
  const str = it.boundText ?? "";
  if (!str) return "";
  if (it.kind !== "rect" && it.kind !== "diamond" && it.kind !== "ellipse" &&
      it.kind !== "line" && it.kind !== "arrow") return "";
  const color = withAlpha(STROKE_COLORS[it.color % STROKE_COLORS.length]!, it.opacity ?? 1);
  if (it.kind === "line" || it.kind === "arrow") {
    const label = connectorTextLayout(it, items, measure, 1);
    return rectSvg(label.frame.x, label.frame.y, label.frame.w, label.frame.h,
      [1, 1, 1, 0.82 * (it.opacity ?? 1)], { rx: 6 })
      + containerTextSvg(label.item, str, color, label.frame, measure, theme);
  }
  return containerTextSvg(it, str, color, frameOf(it, measure), measure, theme);
}

function textItemSvg(it: WbItem, color: Rgba, f: Frame, measure: MeasureFn, theme: WbSvgTheme): string {
  const lay = richLayout(it, "text", measure);
  return lay.lines.map(line => richLineSvg(line, f.x, f.y + line.y, it, color, theme)).join("");
}

function stickyTextSvg(it: WbItem, color: Rgba, f: Frame, measure: MeasureFn,
  metrics?: WbSvgOptions["textMetrics"]): string {
  const str = it.text ?? "";
  if (!str) return "";
  const fs = wbFontSize(it);
  const maxW = Math.max(24, f.w * 0.9 - 10);
  const x0 = f.x + 12;
  let wy = f.y + 26;
  const out: string[] = [];
  str.split("\n").forEach(raw => {
    const src = mdParseLine(raw, it.font);
    const vlines = mdWrapLine(src, it.font, fs, maxW,
      (face, px, s) => faceMeasure(measure, face, px, s));
    vlines.forEach(vl => {
      const pxW = fs * vl.sizeMul;
      let wx = x0 + vl.indent;
      const bmpTop = wy + (pxW * 1.25 - pxW) * 0.35;
      vl.segs.forEach(seg => {
        const text = seg.str || " ";
        const size = Math.max(5, pxW);
        const ascent = metrics?.(seg.face, size, text)?.ascent ?? pxW * 0.82;
        const [famRaw, weightRaw, style] = seg.face.split(":");
        const attrs = [
          `x="${n(wx)}"`, `y="${n(bmpTop + ascent)}"`,
          `font-family="${fontFam(famRaw === "jetbrains" ? "mono" : famRaw === "hand" ? "hand" : "inter")}"`,
          `font-size="${n(pxW)}"`, `fill="${css(color)}"`, 'xml:space="preserve"',
        ];
        if ((Number(weightRaw) || 400) !== 400) attrs.push(`font-weight="${Number(weightRaw) || 400}"`);
        if (style === "italic") attrs.push('font-style="italic"');
        out.push(`<text ${attrs.join(" ")}>${esc(text)}</text>`);
        wx += faceMeasure(measure, seg.face, pxW, seg.str);
      });
      wy += pxW * 1.25;
    });
  });
  return out.join("");
}

// ── items ────────────────────────────────────────────────────────────────────

interface SvgRenderContext {
  items: WbItem[];
  measure: MeasureFn;
  theme: WbSvgTheme;
  metrics?: WbSvgOptions["textMetrics"];
  imgData?: (asset: string) => string | null;
}

function itemBodySvg(it: WbItem, ctx: SvgRenderContext): string {
  const { measure, theme } = ctx;
  const color = STROKE_COLORS[it.color % STROKE_COLORS.length]!;
  const fillC = it.fill >= 0 ? FILL_COLORS[it.fill % FILL_COLORS.length]! : null;
  const alpha = it.opacity ?? 1;
  const strokeC = withAlpha(color, alpha);
  const fillCA = fillC ? withAlpha(fillC, alpha) : null;
  const f = frameOf(it, measure);
  const lw = Math.max(0.8, it.size * 0.55);

  switch (it.kind) {
    case "stroke": {
      const pts = smoothPath(resolvedPoints(it, ctx.items, measure));
      const width = Math.max(0.8, it.size * 0.5);
      const dash = it.strokeStyle === "dashed"
        ? [Math.max(6, lw * 4.5), Math.max(4, lw * 3)]
        : it.strokeStyle === "dotted" ? "dot" as const : undefined;
      return strokePathSvg(pts, width, strokeC, { dash });
    }
    case "rect": {
      const rad = rectRadius(it, f, 1);
      let out = "";
      if (fillCA) {
        if (it.fillStyle === "solid") out += rectSvg(f.x, f.y, f.w, f.h, fillCA, { rx: rad > 1 ? rad : 0 });
        else out += hachureSvg(it, f, withAlpha(fillCA, 0.8), lw * 0.6);
      }
      out += styledSvg(roundedRectCorners(f, rad), it.id, true, lw, strokeC, it.roughness, it.strokeStyle, theme);
      return out + boundTextSvg(it, ctx.items, measure, theme);
    }
    case "diamond": {
      const corners = [
        f.x + f.w / 2, f.y,
        f.x + f.w, f.y + f.h / 2,
        f.x + f.w / 2, f.y + f.h,
        f.x, f.y + f.h / 2,
      ];
      let out = "";
      if (fillCA) {
        if (it.fillStyle === "solid") out += fillPathSvg(corners, fillCA);
        else out += hachureSvg(it, f, withAlpha(fillCA, 0.8), lw * 0.6);
      }
      out += styledSvg(corners, it.id, true, lw, strokeC, it.roughness, it.strokeStyle, theme);
      return out + boundTextSvg(it, ctx.items, measure, theme);
    }
    case "ellipse": {
      let out = "";
      if (fillCA) {
        if (it.fillStyle === "solid") out += ellipseSvg(f, fillCA);
        else out += hachureSvg(it, f, withAlpha(fillCA, 0.8), lw * 0.6);
      }
      if (it.strokeStyle === "solid") {
        out += roughPathsSvg(roughEllipsePaths(f, it.id, lw, it.roughness), strokeC);
      } else {
        const count = Math.max(36, Math.min(240, Math.ceil(Math.PI * (f.w + f.h) / 24)));
        const ring: number[] = [];
        for (let i = 0; i <= count; i++) {
          const a = (i / count) * Math.PI * 2;
          ring.push(f.x + f.w / 2 + Math.cos(a) * f.w / 2, f.y + f.h / 2 + Math.sin(a) * f.h / 2);
        }
        out += styledSvg(ring, it.id, true, lw, strokeC, it.roughness, it.strokeStyle, theme);
      }
      return out + boundTextSvg(it, ctx.items, measure, theme);
    }
    case "line":
    case "arrow": {
      const cp = connectorRenderPoints(it, ctx.items, measure, 1);
      let out = "";
      if (cp.length >= 4) {
        const routed = it.arrowRoute === "bezier" || it.arrowRoute === "grid";
        out += styledSvg(cp, it.id, false, lw, strokeC, routed ? 0 : it.roughness, it.strokeStyle, theme);
        const head = it.kind === "arrow" ? (it.endArrow ?? "arrow") : it.endArrow;
        const tail = it.kind === "arrow" ? (it.startArrow ?? "none") : it.startArrow;
        const drawHead = (kind: WbItem["endArrow"], tipX: number, tipY: number, a: number) => {
          if (!kind || kind === "none") return "";
          if (it.strokeStyle === "outlined") {
            return arrowheadSvg(kind, tipX, tipY, a, lw * 1.55, strokeC, it.roughness)
              + arrowheadSvg(kind, tipX, tipY, a, Math.max(0.45, lw * 0.72), withAlpha(theme.bg, alpha), it.roughness);
          }
          return arrowheadSvg(kind, tipX, tipY, a, lw, strokeC, it.roughness);
        };
        if (head && head !== "none") {
          const a = Math.atan2(cp[cp.length - 1]! - cp[cp.length - 3]!, cp[cp.length - 2]! - cp[cp.length - 4]!);
          out += drawHead(head, cp[cp.length - 2]!, cp[cp.length - 1]!, a);
        }
        if (tail && tail !== "none") {
          const a = Math.atan2(cp[1]! - cp[3]!, cp[0]! - cp[2]!);
          out += drawHead(tail, cp[0]!, cp[1]!, a);
        }
      }
      return out + boundTextSvg(it, ctx.items, measure, theme);
    }
    case "text":
      return textItemSvg(it, strokeC, f, measure, theme);
    case "frame": {
      // Organizational chrome: whisper fill, dashed boundary, name label.
      const dash = [7, 5];
      const bc = withAlpha(color, alpha * 0.72);
      const body = rectSvg(f.x, f.y, f.w, f.h, [1, 1, 1, 0.06 * alpha])
        + `<rect x="${n(f.x)}" y="${n(f.y)}" width="${n(f.w)}" height="${n(f.h)}" fill="none" stroke="${css(bc)}" stroke-width="${n(Math.max(0.8, lw * 0.8))}" stroke-dasharray="${dash[0]} ${dash[1]}"/>`;
      const label = it.text?.trim() || "Frame";
      const size = 13;
      const tw = measure("inter", size, label, 500, false) + 12;
      return body
        + rectSvg(f.x, f.y - 19, tw, 18, theme.codeBg, { rx: 5 })
        + `<text x="${n(f.x + 6)}" y="${n(f.y - 6)}" font-family="${fontFam("inter")}" font-size="${size}" fill="${css(withAlpha(theme.text, 0.75))}" xml:space="preserve">${esc(label)}</text>`;
    }
    case "web": {
      // Static snapshot embeds export exactly like images; the placeholder
      // carries the URL so an uncaptured embed still means something.
      const b64 = it.asset && ctx.imgData ? ctx.imgData(it.asset) : null;
      const border = `<rect x="${n(f.x)}" y="${n(f.y)}" width="${n(f.w)}" height="${n(f.h)}" fill="none" stroke="${css(strokeC)}" stroke-width="${n(lw)}"/>`;
      if (b64) {
        const op = alpha < 0.999 ? ` opacity="${n(alpha)}"` : "";
        return rectSvg(f.x, f.y, f.w, f.h, theme.codeBg)
          + `<image x="${n(f.x)}" y="${n(f.y)}" width="${n(f.w)}" height="${n(f.h)}" href="data:image/png;base64,${b64}"${op}/>`
          + border;
      }
      const label = it.link ?? "webpage frame";
      const size = Math.max(9, Math.min(15, f.h * 0.12));
      const tw = measure("inter", size, label, 400, false);
      return rectSvg(f.x, f.y, f.w, f.h, theme.codeBg)
        + `<text x="${n(f.x + Math.max(8, (f.w - tw) / 2))}" y="${n(f.y + f.h / 2)}" font-family="${fontFam("inter")}" font-size="${n(size)}" fill="${css(withAlpha(theme.text, 0.6))}" xml:space="preserve">${esc(label.length > 64 ? label.slice(0, 61) + "…" : label)}</text>`
        + border;
    }
    case "image": {
      const b64 = it.asset && ctx.imgData ? ctx.imgData(it.asset) : null;
      if (b64) {
        const op = alpha < 0.999 ? ` opacity="${n(alpha)}"` : "";
        return `<image x="${n(f.x)}" y="${n(f.y)}" width="${n(f.w)}" height="${n(f.h)}" href="data:image/png;base64,${b64}"${op}/>`;
      }
      const c = withAlpha(color, alpha * 0.7);
      const label = it.asset ? "image" : "missing image";
      const size = Math.max(9, Math.min(18, 14, f.h * 0.4));
      const tw = measure("inter", size, label, 400, false);
      return roughPathsSvg(roughStrokePaths(roundedRectCorners(f, 0), it.id, true, lw, 1,
        [Math.max(6, lw * 4.5), Math.max(4, lw * 3)]), c)
        + `<text x="${n(f.x + (f.w - tw) / 2)}" y="${n(f.y + f.h / 2 + size * 0.35)}" font-family="${fontFam("inter")}" font-size="${n(size)}" fill="${css(c)}" xml:space="preserve">${esc(label)}</text>`;
    }
    case "sticky": {
      const bg = STICKY_COLORS[it.fill >= 0 ? it.fill % STICKY_COLORS.length : 0]!;
      return rectSvg(f.x + 3, f.y + 5, f.w, f.h, [0, 0, 0, 0.35], { rx: 7 })
        + rectSvg(f.x, f.y, f.w, f.h, bg, { rx: 7 })
        + roughPathsSvg(roughStrokePaths(roundedRectCorners(f, 6), it.id, true, Math.max(1, 1.2), 1),
          [0.96, 0.96, 0.96, 0.4])
        + rectSvg(f.x, f.y, f.w, Math.min(f.h, 26), [1, 1, 1, 0.06], { rx: 7 })
        + stickyTextSvg(it, [0.94, 0.94, 0.94, 0.95], f, measure, ctx.metrics);
    }
  }
  return "";
}

export function itemSvg(it: WbItem, items: WbItem[], measure: MeasureFn,
  imgData?: (asset: string) => string | null, opts: WbSvgOptions = {}): string {
  const f = frameOf(it, measure);
  const c = frameCenter(f);
  const tr = it.angle ? ` transform="rotate(${n(it.angle * 180 / Math.PI)} ${n(c.x)} ${n(c.y)})"` : "";
  const body = itemBodySvg(it, {
    items, measure,
    theme: opts.theme ?? DARK_THEME,
    metrics: opts.textMetrics,
    imgData,
  });
  return `<g${tr}>${body}</g>`;
}

// ── embedded fonts ───────────────────────────────────────────────────────────

function collectFontKeys(items: WbItem[]): Set<string> {
  const keys = new Set<string>();
  const addRich = (it: WbItem, field: SpanField) => {
    spansOf(it, field).forEach(sp => keys.add(resolveStyle(it, sp.st).face));
  };
  items.forEach(it => {
    if (it.kind === "text") addRich(it, "text");
    if (it.boundText) addRich(it, "boundText");
    if (it.kind === "sticky") {
      (it.text ?? "").split("\n").forEach(raw => {
        mdParseLine(raw, it.font).segs.forEach(seg => keys.add(seg.face));
      });
    }
    if (it.kind === "image" && !it.asset) keys.add("inter:400:normal");
    if (it.kind === "frame") { keys.add("inter:500:normal"); keys.add("inter:400:normal"); }
    if (it.kind === "web" && !it.asset) keys.add("inter:400:normal");
  });
  return keys;
}

function fontFaceCss(keys: Set<string>): string {
  const blocks: string[] = [];
  [...keys].sort().forEach(key => {
    const path = bundledFacePath(key);
    if (!path) return;
    try {
      const [famRaw, weightRaw, styleRaw] = key.split(":");
      const family = baseFamily(famRaw === "jetbrains" ? "mono" : famRaw);
      const b64 = readFileSync(path).toString("base64");
      blocks.push(`@font-face{font-family:'${family}';font-weight:${Number(weightRaw) || 400};font-style:${styleRaw === "italic" ? "italic" : "normal"};src:url(data:font/ttf;base64,${b64}) format('truetype');}`);
    } catch { /* missing staged font — viewers will use their local fallback */ }
  });
  return blocks.join("\n");
}

/** Full SVG document for the whiteboard contents (cropped to content + pad). */
export function wbSvg(wb: WbContent, measure: MeasureFn,
  imgData?: (asset: string) => string | null, exportItems: WbItem[] = wb.items,
  opts: WbSvgOptions = {}): string {
  const theme = opts.theme ?? DARK_THEME;
  const b = wbBounds(exportItems, measure, wb.items);
  const body: string[] = [];
  exportItems.forEach(it => {
    // Bindings still resolve against the full board even when the connected
    // shapes themselves are outside the exported subset.
    body.push(itemSvg(it, wb.items, measure, imgData, { ...opts, theme }));
  });
  const fonts = opts.embedFonts === false ? "" : fontFaceCss(collectFontKeys(exportItems));
  return [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${n(b.x)} ${n(b.y)} ${n(b.w)} ${n(b.h)}" width="${n(b.w)}" height="${n(b.h)}">`,
    fonts ? `<style>${fonts}</style>` : "",
    `<rect x="${n(b.x)}" y="${n(b.y)}" width="${n(b.w)}" height="${n(b.h)}" fill="${css(theme.bg)}"/>`,
    ...body,
    `</svg>`,
  ].join("\n");
}
