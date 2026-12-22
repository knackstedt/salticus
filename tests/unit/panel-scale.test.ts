import { describe, expect, test } from "bun:test";
import { panelRasterScale } from "../../src/ui/panel-scale";

describe("panelRasterScale", () => {
  test("keeps desktop chrome supersampled at every display density", () => {
    expect(panelRasterScale(1, "linux")).toBe(2);
    expect(panelRasterScale(2, "linux")).toBe(2);
    expect(panelRasterScale(2, "win32")).toBe(2);
  });

  test("uses native-res raster only for high-density Android panels", () => {
    expect(panelRasterScale(1, "android")).toBe(2);
    expect(panelRasterScale(1.5, "android")).toBe(1);
    expect(panelRasterScale(2, "android")).toBe(1);
  });
});
