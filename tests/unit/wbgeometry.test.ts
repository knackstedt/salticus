import { describe, expect, test } from "bun:test";
import { hitItem } from "../../src/wb/geometry";
import type { WbItem } from "../../src/wb/model";

const measure = () => 0;

const ellipse = (extra: Partial<WbItem> = {}): WbItem => ({
  id: "e1", kind: "ellipse", x: 50, y: 50, w: 100, h: 100,
  color: 0, fill: -1, fillStyle: "hachure", strokeStyle: "solid",
  roughness: 0, size: 4, opacity: 1, angle: 0, round: false,
  ...extra,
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
