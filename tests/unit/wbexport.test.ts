import { describe, expect, test } from "bun:test";
import { wbBounds, wbSvg } from "../../src/wb/svg";
import type { WbContent, WbItem } from "../../src/wb/model";

const measure = (font: string | undefined, size: number, text: string) => text.length * size * 0.5;

const rect = (id: string, x: number, y: number): WbItem => ({
  id, kind: "rect", x, y, w: 100, h: 80,
  color: 0, fill: -1, fillStyle: "hachure", strokeStyle: "solid",
  roughness: 0, size: 2, opacity: 1, angle: 0, round: false,
});

describe("whiteboard selection export", () => {
  test("wbBounds covers only the explicit subset", () => {
    const a = rect("a", 0, 0);
    const b = rect("b", 500, 300);
    expect(wbBounds([a, b], measure)).toEqual({ x: -24, y: -24, w: 648, h: 428 });
    expect(wbBounds([b], measure)).toEqual({ x: 476, y: 276, w: 148, h: 128 });
  });

  test("wbSvg uses subset bounds while bindings resolve against the full board", () => {
    const a = rect("a", 0, 0);
    const b = rect("b", 500, 300);
    const arrow: WbItem = {
      id: "arrow", kind: "arrow", x: 100, y: 40, w: 400, h: 300,
      points: [0, 0, 400, 300],
      color: 0, fill: -1, fillStyle: "hachure", strokeStyle: "solid",
      roughness: 0, size: 2, opacity: 1, angle: 0, round: false,
      bindStart: { id: "a", fx: 1, fy: 0.5 }, bindEnd: { id: "b", fx: 0, fy: 0.5 },
    };
    const wb: WbContent = { v: 3, cam: { x: 0, y: 0, zoom: 1 }, items: [a, b, arrow] };
    const svg = wbSvg(wb, measure, undefined, [arrow]);
    expect(svg).toContain('viewBox="76 16 448 348"');
    // The endpoints come from both bound shapes even though neither shape is
    // part of the exported subset.
    expect(svg).toContain('points="100,40 500,340"');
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
    const grid = wbSvg(wb, measure);
    const pts = grid.match(/<polyline points="([^"]+)/)![1]!.trim().split(/\s+/);
    expect(pts.length).toBeGreaterThanOrEqual(4);
    expect(pts[1]).toBe("60,0");

    arrow.strokeStyle = "double";
    const doubles = wbSvg(wb, measure).match(/<polyline /g) ?? [];
    expect(doubles.length).toBe(2);

    arrow.strokeStyle = "wavy";
    const wavyPts = wbSvg(wb, measure).match(/<polyline points="([^"]+)/)![1]!.trim().split(/\s+/);
    expect(wavyPts.length).toBeGreaterThan(20);

    arrow.strokeStyle = "outlined";
    const outlined = wbSvg(wb, measure);
    expect(outlined).toContain('stroke="#ffffff"');

    arrow.strokeStyle = "dashed";
    expect(wbSvg(wb, measure)).toContain("stroke-dasharray");
  });

  test("rounded rect exports its configured clamped corner radius", () => {
    const r: WbItem = {
      ...rect("round", 0, 0), round: true, rectCornerRadius: 12,
    };
    const wb: WbContent = { v: 3, cam: { x: 0, y: 0, zoom: 1 }, items: [r] };
    expect(wbSvg(wb, measure)).toContain('rx="12"');
    r.rectCornerRadius = 32;
    r.h = 60;
    // SVG uses the zoom=1 vector geometry; small shapes clamp below pill radius.
    expect(wbSvg(wb, measure)).toContain('rx="20.4"');
  });

});
