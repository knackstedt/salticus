import { describe, expect, test } from "bun:test";
import { wbBounds, wbSvg, type WbSvgTheme } from "../../src/wb/svg";
import type { WbContent, WbItem } from "../../src/wb/model";

const measure = (font: string | undefined, size: number, text: string) => text.length * size * 0.5;
const LIGHT: WbSvgTheme = { bg: [1, 1, 1, 1], text: [0.1, 0.1, 0.1, 1], codeBg: [0.95, 0.95, 0.95, 1] };
const svgNoFonts = (wb: WbContent, items?: WbItem[], theme?: WbSvgTheme) =>
  wbSvg(wb, measure, undefined, items, { embedFonts: false, theme });

const rect = (id: string, x: number, y: number): WbItem => ({
  id, kind: "rect", x, y, w: 100, h: 80,
  color: 0, fill: -1, fillStyle: "hachure", strokeStyle: "solid",
  roughness: 0, size: 2, opacity: 1, angle: 0, round: false,
});

function pathEndpoints(svg: string): { first: [number, number]; last: [number, number] } {
  const d = svg.match(/<path d="([^"]+)/)![1]!;
  const nums = [...d.matchAll(/-?\d+(?:\.\d+)?/g)].map(m => Number(m[0]));
  return {
    first: [nums[0]!, nums[1]!],
    last: [nums[nums.length - 2]!, nums[nums.length - 1]!],
  };
}

describe("whiteboard selection export", () => {
  test("wbBounds covers only the explicit subset", () => {
    const a = rect("a", 0, 0);
    const b = rect("b", 500, 300);
    expect(wbBounds([a, b], measure)).toEqual({ x: -24, y: -24, w: 648, h: 428 });
    expect(wbBounds([b], measure)).toEqual({ x: 476, y: 276, w: 148, h: 128 });
  });

  test("wbSvg uses subset bounds while bindings resolve against the full board", () => {
    const a = rect("a", 0, 0);
    const b = rect("b", 1000, 300);
    const arrow: WbItem = {
      id: "arrow", kind: "arrow", x: 100, y: 40, w: 400, h: 300,
      points: [0, 0, 400, 300],
      color: 0, fill: -1, fillStyle: "hachure", strokeStyle: "solid",
      roughness: 0, size: 2, opacity: 1, angle: 0, round: false,
      bindStart: { id: "a", fx: 1, fy: 0.5 }, bindEnd: { id: "b", fx: 0, fy: 0.5 },
    };
    const wb: WbContent = { v: 3, cam: { x: 0, y: 0, zoom: 1 }, items: [a, b, arrow] };
    const svg = svgNoFonts(wb, [arrow]);
    expect(svg).toContain('viewBox="76 16 948 348"');
    // The endpoints come from both bound shapes even though neither shape is
    // part of the exported subset. Sketch jitter can move them a fraction of
    // a pixel, exactly as it does in the live renderer.
    const ep = pathEndpoints(svg);
    expect(Math.abs(ep.first[0] - 100)).toBeLessThan(0.3);
    expect(Math.abs(ep.first[1] - 40)).toBeLessThan(0.3);
    expect(Math.abs(ep.last[0] - 1000)).toBeLessThan(0.3);
    expect(Math.abs(ep.last[1] - 340)).toBeLessThan(0.3);
    expect(svg).not.toContain('width="100" height="80"');
  });

  test("routed and styled connectors export matching vector geometry", () => {
    const arrow: WbItem = {
      id: "route", kind: "arrow", x: 0, y: 0, w: 120, h: 80,
      points: [0, 0, 120, 80],
      color: 0, fill: -1, fillStyle: "hachure", strokeStyle: "solid",
      roughness: 0, size: 2, opacity: 1, angle: 0, round: false,
      arrowRoute: "grid", cornerRadius: 0, endArrow: "none",
    };
    const wb: WbContent = { v: 3, cam: { x: 0, y: 0, zoom: 1 }, items: [arrow] };
    const grid = svgNoFonts(wb);
    const d = grid.match(/<path d="([^"]+)/)![1]!;
    expect((d.match(/L /g) ?? []).length).toBeGreaterThanOrEqual(3);
    expect(d).toContain("60");

    arrow.strokeStyle = "double";
    const doubles = svgNoFonts(wb).match(/<path /g) ?? [];
    expect(doubles.length).toBe(2);

    arrow.strokeStyle = "wavy";
    const wavyD = svgNoFonts(wb).match(/<path d="([^"]+)/)![1]!;
    expect((wavyD.match(/L /g) ?? []).length).toBeGreaterThan(20);

    arrow.strokeStyle = "outlined";
    const outlined = svgNoFonts(wb, undefined, LIGHT);
    expect(outlined).toContain('stroke="rgb(255,255,255)"');

    arrow.strokeStyle = "dashed";
    expect(svgNoFonts(wb)).toContain("stroke-dasharray");
  });

  test("rounded rect solid fill exports its configured clamped corner radius", () => {
    const r: WbItem = {
      ...rect("round", 0, 0), round: true, rectCornerRadius: 12,
      fill: 0, fillStyle: "solid",
    };
    const wb: WbContent = { v: 3, cam: { x: 0, y: 0, zoom: 1 }, items: [r] };
    expect(svgNoFonts(wb)).toContain('rx="12"');
    r.rectCornerRadius = 32;
    r.h = 60;
    // SVG uses the zoom=1 vector geometry; small shapes clamp below pill radius.
    expect(svgNoFonts(wb)).toContain('rx="20.4"');
  });

  test("unfilled shapes do not fall through to SVG's default black fill", () => {
    const r = rect("empty", 0, 0);
    const wb: WbContent = { v: 3, cam: { x: 0, y: 0, zoom: 1 }, items: [r] };
    const svg = svgNoFonts(wb);
    // Shape outlines are explicit fill="none" vector paths. The only rect in
    // this minimal export is the themed backdrop, which has an explicit fill.
    expect(svg).toContain('fill="none"');
    expect(svg).not.toContain("<rect x=\"0\" y=\"0\" width=\"100\" height=\"80\"");
  });

  test("bound text inherits the host shape rotation", () => {
    const r: WbItem = { ...rect("host", 0, 0), angle: Math.PI / 6, boundText: "label" };
    const wb: WbContent = { v: 3, cam: { x: 0, y: 0, zoom: 1 }, items: [r] };
    const svg = svgNoFonts(wb);
    expect(svg).toContain('<g transform="rotate(30 50 40)">');
  });

  test("connector labels export at the routed path midpoint with a backplate", () => {
    const arrow: WbItem = {
      id: "labelled", kind: "arrow", x: 0, y: 0, w: 100, h: 100,
      points: [0, 0, 100, 0, 100, 100], arrowRoute: "linear", boundText: "abcd",
      color: 0, fill: -1, fillStyle: "hachure", strokeStyle: "solid",
      roughness: 0, size: 2, opacity: 1, angle: 0, round: false,
    };
    const wb: WbContent = { v: 3, cam: { x: 0, y: 0, zoom: 1 }, items: [arrow] };
    const svg = svgNoFonts(wb);
    // The path midpoint is the elbow (100,0), not the connector AABB center
    // (50,50): the 64px label frame centers at x=100 and text begins at x=80.
    expect(svg).toContain('<rect x="68" y="-20.5" width="64" height="41" rx="6"');
    expect(svg).toContain('<tspan x="80"');
    expect(svg).toContain('xml:space="preserve"');
  });

  test("rotated connector exports shaft and arrowheads in one rotated item group", () => {
    const arrow: WbItem = {
      id: "rot-arrow", kind: "arrow", x: 0, y: 0, w: 100, h: 0,
      points: [0, 0, 100, 0], angle: Math.PI / 2,
      color: 0, fill: -1, fillStyle: "hachure", strokeStyle: "solid",
      roughness: 0, size: 2, opacity: 1, round: false,
      startArrow: "dot", endArrow: "triangle",
    };
    const wb: WbContent = { v: 3, cam: { x: 0, y: 0, zoom: 1 }, items: [arrow] };
    const svg = svgNoFonts(wb);
    const rotated = svg.match(/transform="rotate\(90 50 0\)"/g) ?? [];
    expect(rotated.length).toBe(1);
    expect(svg).toContain("<circle");
    expect(svg).toContain("<path");
  });

  test("sticky markdown uses light text and embeds referenced fonts by default", () => {
    const sticky: WbItem = {
      id: "note", kind: "sticky", x: 0, y: 0, w: 160, h: 120,
      color: 0, fill: 3, fillStyle: "hachure", strokeStyle: "solid",
      roughness: 1, size: 13, opacity: 1, angle: 0, round: false,
      font: "inter", text: "# Title\n- **bold** note",
    };
    const wb: WbContent = { v: 3, cam: { x: 0, y: 0, zoom: 1 }, items: [sticky] };
    const svg = wbSvg(wb, measure);
    expect(svg).toContain("rgba(240,240,240,0.950)");
    expect(svg).toContain("@font-face{font-family:'Inter'");
    expect(svg).toContain("data:font/ttf;base64,");
  });
});
