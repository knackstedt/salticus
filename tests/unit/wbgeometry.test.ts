import { describe, expect, test } from "bun:test";
import {
  clipHatchLine, connectorBasePoints, connectorRenderPoints, hitItem,
  offsetPolyline, rectRadius, roundRectSdf, wavyPolyline,
} from "../../src/wb/geometry";
import { normalizeStroke } from "../../src/wb/model";
import type { WbItem } from "../../src/wb/model";

const measure = () => 0;

const ellipse = (extra: Partial<WbItem> = {}): WbItem => ({
  id: "e1", kind: "ellipse", x: 50, y: 50, w: 100, h: 100,
  color: 0, fill: -1, fillStyle: "hachure", strokeStyle: "solid",
  roughness: 0, size: 4, opacity: 1, angle: 0, round: false,
  ...extra,
});

describe("clipHatchLine", () => {
  test("keeps rounded-rect hatch endpoints inside huge boxes", () => {
    const f = { x: 0, y: 0, w: 10000, h: 8000 };
    const rad = Math.min(f.w, f.h) * 0.16;
    const cx = f.x + f.w / 2, cy = f.y + f.h / 2;
    const ux = Math.cos(Math.PI / 4), uy = Math.sin(Math.PI / 4);
    const nx = -uy, ny = ux;
    const spacing = 33.6; // 8.4 screen px at 25% zoom
    const ext = Math.hypot(f.w, f.h) / 2 + spacing;
    let worst = -Infinity, count = 0;
    for (let d = -ext; d <= ext; d += spacing) {
      const seg = clipHatchLine("rect", f, rad,
        cx + nx * d, cy + ny * d, ux, uy);
      if (!seg) continue;
      count++;
      [[seg[0], seg[1]], [seg[2], seg[3]]].forEach(([x, y]) => {
        worst = Math.max(worst, roundRectSdf(x!, y!, f, rad));
      });
    }
    expect(count).toBeGreaterThan(300);
    expect(worst).toBeLessThan(1e-6);
  });

  test("finds short chords across elongated shapes", () => {
    const f = { x: 0, y: 0, w: 10000, h: 100 };
    const rad = Math.min(f.w, f.h) * 0.16;
    const cx = f.x + f.w / 2, cy = f.y + f.h / 2;
    const ux = Math.cos(Math.PI / 4), uy = Math.sin(Math.PI / 4);
    const nx = -uy, ny = ux;
    const spacing = 33.6;
    const ext = Math.hypot(f.w, f.h) / 2 + spacing;
    let count = 0;
    for (let d = -ext; d <= ext; d += spacing) {
      if (clipHatchLine("rect", f, rad, cx + nx * d, cy + ny * d, ux, uy)) count++;
    }
    expect(count).toBeGreaterThan(180);
  });
});

describe("hitItem ellipse", () => {
  test("transparent fill hits only the stroke band plus tolerance", () => {
    const it = ellipse({ size: 4 });
    const hit = (x: number, y: number) => hitItem(it, x, y, 2, measure, [it]);

    expect(hit(100, 100)).toBe(false);
    expect(hit(100, 145.9)).toBe(false);
    expect(hit(100, 146.1)).toBe(true);
    expect(hit(100, 150)).toBe(true);
    expect(hit(100, 153.9)).toBe(true);
    expect(hit(100, 154.1)).toBe(false);
  });

  test("filled ellipse still hits its interior", () => {
    const it = ellipse({ fill: 0 });

    expect(hitItem(it, 100, 100, 2, measure, [it])).toBe(true);
    expect(hitItem(it, 100, 149, 2, measure, [it])).toBe(true);
    expect(hitItem(it, 100, 160, 0, measure, [it])).toBe(false);
  });
});


const linear = (extra: Partial<WbItem> = {}): WbItem => ({
  id: "ln", kind: "arrow", x: 0, y: 0, w: 100, h: 0,
  points: [0, 0, 100, 0],
  color: 0, fill: -1, fillStyle: "hachure", strokeStyle: "solid",
  roughness: 0, size: 2, opacity: 1, angle: 0, round: false,
  ...extra,
});

describe("connector routing", () => {
  test("two-point bezier connectors stay straight until a waypoint is added", () => {
    const it = linear({ arrowRoute: "bezier" });
    expect(connectorBasePoints(it, [it], measure)).toEqual([0, 0, 100, 0]);

    const bent = linear({
      id: "lb", arrowRoute: "bezier", h: 40,
      points: [0, 0, 50, -40, 100, 0],
    });
    const pts = connectorBasePoints(bent, [bent], measure);
    const minY = Math.min(...pts.filter((_, i) => i % 2 === 1));
    expect(pts.length).toBeGreaterThan(6);
    expect(minY).toBeLessThan(-10);
    expect(pts[0]).toBe(0);
    expect(pts[pts.length - 2]).toBe(100);
  });

  test("grid connectors are orthogonal at zero radius and round when configured", () => {
    const sharp = linear({ arrowRoute: "grid", cornerRadius: 0, points: [0, 0, 100, 80], w: 100, h: 80 });
    const sp = connectorBasePoints(sharp, [sharp], measure);
    for (let i = 0; i + 3 < sp.length; i += 2) {
      expect(Math.abs(sp[i + 2]! - sp[i]!) < 1e-4 || Math.abs(sp[i + 3]! - sp[i + 1]!) < 1e-4).toBe(true);
    }
    const rounded = linear({ ...sharp, id: "lr", cornerRadius: 16 });
    const rp = connectorBasePoints(rounded, [rounded], measure);
    expect(rp.length).toBeGreaterThan(sp.length);
  });

  test("edge crossings insert a jump only when enabled", () => {
    const across = linear({ arrowRoute: "grid", cornerRadius: 0, edgeJumps: true });
    const vertical = linear({
      id: "vv", kind: "line", x: 50, y: -50, w: 0, h: 100,
      points: [0, 0, 0, 100], endArrow: "none",
    });
    const maxAbsY = (pts: number[]) => Math.max(...pts.filter((_, i) => i % 2 === 1).map(Math.abs));
    expect(maxAbsY(connectorRenderPoints(across, [across, vertical], measure))).toBeGreaterThan(3);
    across.edgeJumps = false;
    expect(maxAbsY(connectorRenderPoints(across, [across, vertical], measure))).toBeLessThan(0.01);
  });
});

describe("connector stroke geometry", () => {
  test("wavy lines stay anchored at endpoints and displace interiors", () => {
    const pts = wavyPolyline([0, 0, 120, 0], 4, 24, 0);
    expect(pts[1]).toBeCloseTo(0, 5);
    expect(pts[pts.length - 1]).toBeCloseTo(0, 5);
    const maxY = Math.max(...pts.filter((_, i) => i % 2 === 1).map(Math.abs));
    expect(maxY).toBeGreaterThan(2);
  });

  test("offsetPolyline offsets horizontal segments by the requested distance", () => {
    const pts = offsetPolyline([0, 0, 100, 0], 6);
    expect(pts[1]).toBeCloseTo(6, 4);
    expect(pts[3]).toBeCloseTo(6, 4);
  });
});


describe("stroke normalization", () => {
  test("rebases negative relative points into the frame origin", () => {
    const it: WbItem = {
      id: "st", kind: "stroke", x: 100, y: 100, w: 0, h: 0,
      points: [0, 0, -40, -30, -80, 10],
      color: 0, fill: -1, fillStyle: "hachure", strokeStyle: "solid",
      roughness: 0, size: 2, opacity: 1, angle: 0, round: false,
    };
    normalizeStroke(it);
    expect(it.x).toBe(20);
    expect(it.y).toBe(70);
    expect(it.w).toBe(80);
    expect(it.h).toBe(40);
    expect(it.points).toEqual([80, 30, 40, 0, 0, 40]);
  });

  test("is idempotent for already normalized strokes", () => {
    const it: WbItem = {
      id: "st", kind: "stroke", x: 20, y: 70, w: 80, h: 40,
      points: [80, 30, 40, 0, 0, 40],
      color: 0, fill: -1, fillStyle: "hachure", strokeStyle: "solid",
      roughness: 0, size: 2, opacity: 1, angle: 0, round: false,
    };
    normalizeStroke(it);
    expect([it.x, it.y, it.w, it.h]).toEqual([20, 70, 80, 40]);
    expect(it.points).toEqual([80, 30, 40, 0, 0, 40]);
  });
});

describe("rectangle corner radius", () => {
  const roundedRect = (w: number, h: number, radius?: number): WbItem => ({
    id: "rr", kind: "rect", x: 0, y: 0, w, h,
    color: 0, fill: -1, fillStyle: "hachure", strokeStyle: "solid",
    roughness: 0, size: 2, opacity: 1, angle: 0, round: true,
    rectCornerRadius: radius,
  });

  test("keeps a constant screen-space radius across zoom on large rects", () => {
    const it = roundedRect(500, 300, 12);
    const f = { x: 0, y: 0, w: 500, h: 300 };
    expect(rectRadius(it, f, 1)).toBeCloseTo(12, 5);
    expect(rectRadius(it, f, 0.25) * 0.25).toBeCloseTo(12, 5);
    expect(rectRadius(it, f, 4) * 4).toBeCloseTo(12, 5);
  });

  test("clamps small or zoomed-out rects below pill radius", () => {
    const it = roundedRect(100, 80, 32);
    const f = { x: 0, y: 0, w: 100, h: 80 };
    [0.2, 0.5, 1, 2].forEach(z => {
      const screenRadius = rectRadius(it, f, z) * z;
      expect(screenRadius).toBeLessThanOrEqual(80 * z * 0.34 + 1e-6);
      expect(screenRadius).toBeLessThan(80 * z * 0.5);
    });
  });

  test("sharp rects and non-rects have zero radius", () => {
    const f = { x: 0, y: 0, w: 100, h: 80 };
    expect(rectRadius({ ...roundedRect(100, 80), round: false }, f, 1)).toBe(0);
    expect(rectRadius({ ...roundedRect(100, 80), kind: "ellipse" }, f, 1)).toBe(0);
  });
});
