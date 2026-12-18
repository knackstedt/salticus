import { describe, expect, test } from "bun:test";
import { emptyWhiteboard, normalizeWbContent, normalizeWbItem, type WbItem } from "../../src/wb/model";
import { wbSvg, type WbSvgTheme } from "../../src/wb/svg";
import { normalizeWebUrl } from "../../src/wb/webshot";

const measure = (font: string | undefined, size: number, text: string) => text.length * size * 0.5;
const LIGHT: WbSvgTheme = { bg: [1, 1, 1, 1], text: [0.1, 0.1, 0.1, 1], codeBg: [0.95, 0.95, 0.95, 1] };

const base = (id: string, kind: WbItem["kind"], x: number, y: number): WbItem => ({
  id, kind, x, y, w: 100, h: 80,
  color: 0, fill: -1, fillStyle: "hachure", strokeStyle: "solid",
  roughness: 0, size: 2, opacity: 1, angle: 0, round: false,
});

describe("frame/web model normalization", () => {
  test("frameId survives a normalize round-trip; frames never nest", () => {
    const child = normalizeWbItem({ ...base("c", "rect", 10, 10), frameId: "f1" });
    expect(child.frameId).toBe("f1");
    const frame = normalizeWbItem({ ...base("f1", "frame", 0, 0), frameId: "f2" });
    expect(frame.frameId).toBeUndefined();
    const selfRef = normalizeWbItem({ ...base("s", "rect", 0, 0), frameId: "s" });
    expect(selfRef.frameId).toBeUndefined();
  });

  test("frames and web embeds are forced upright", () => {
    expect(normalizeWbItem({ ...base("f", "frame", 0, 0), angle: 1.2 }).angle).toBe(0);
    expect(normalizeWbItem({ ...base("w", "web", 0, 0), angle: -0.5 }).angle).toBe(0);
    expect(normalizeWbItem({ ...base("r", "rect", 0, 0), angle: 0.7 }).angle).toBeCloseTo(0.7);
  });

  test("content format v4 round-trips frame/web items", () => {
    const wb = emptyWhiteboard();
    wb.items.push(
      normalizeWbItem({ ...base("f", "frame", 0, 0), text: "Frame 1" }),
      normalizeWbItem({ ...base("w", "web", 20, 20), link: "https://example.com", asset: "abc", frameId: "f" }),
    );
    const rt = normalizeWbContent(JSON.parse(JSON.stringify(wb)));
    expect(rt).not.toBeNull();
    expect(rt!.v).toBe(4);
    const web = rt!.items.find((i) => i.kind === "web")!;
    expect(web.link).toBe("https://example.com");
    expect(web.asset).toBe("abc");
    expect(web.frameId).toBe("f");
  });

  test("legacy content without a version still normalizes", () => {
    const rt = normalizeWbContent({ items: [{ ...base("r", "rect", 0, 0) }] });
    expect(rt).not.toBeNull();
    expect(rt!.v).toBe(4);
  });
});

describe("web url normalization", () => {
  test("bare hosts gain https, localhost http-ish URLs pass", () => {
    expect(normalizeWebUrl("example.com")).toBe("https://example.com");
    expect(normalizeWebUrl("https://a.b/c")).toBe("https://a.b/c");
    expect(normalizeWebUrl("  example.com/path?q=1  ")).toBe("https://example.com/path?q=1");
    expect(normalizeWebUrl("localhost:3000/x")).toBe("https://localhost:3000/x");
    expect(normalizeWebUrl("not a url")).toBeNull();
    expect(normalizeWebUrl("")).toBeNull();
    expect(normalizeWebUrl("javascript:alert(1)")).toBeNull();
  });
});

describe("frame/web svg export", () => {
  test("frame exports a dashed boundary plus its name label", () => {
    const wb = emptyWhiteboard();
    wb.items.push(normalizeWbItem({ ...base("f", "frame", 10, 10), text: "Sprint plan" }));
    const svg = wbSvg(wb, measure, undefined, wb.items, { embedFonts: false, theme: LIGHT });
    expect(svg).toContain("stroke-dasharray");
    expect(svg).toContain("Sprint plan");
  });

  test("web embed exports its snapshot image or URL placeholder", () => {
    const wb = emptyWhiteboard();
    wb.items.push(normalizeWbItem({ ...base("w", "web", 0, 0), link: "https://example.com" }));
    const svg = wbSvg(wb, measure, undefined, wb.items, { embedFonts: false, theme: LIGHT });
    expect(svg).toContain("https://example.com");
    const withAsset = emptyWhiteboard();
    withAsset.items.push(normalizeWbItem({ ...base("w", "web", 0, 0), link: "https://example.com", asset: "img1" }));
    const svg2 = wbSvg(withAsset, measure, () => "aGVsbG8=", withAsset.items, { embedFonts: false, theme: LIGHT });
    expect(svg2).toContain("data:image/png;base64,aGVsbG8=");
  });
});
