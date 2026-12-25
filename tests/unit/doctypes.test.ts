import { describe, expect, test } from "bun:test";
import { normalizeContent } from "../../src/app/workspace";
import { store, type PageMeta } from "../../src/app/store";
import { ctxMenuMarkup } from "../../src/ui/shell-markup";
import {
  installBuiltinDocTypes, registerDocType, getDocType, listDocTypes,
  extractTextForType, emptyContentForType, unregisterPluginDocTypes,
} from "../../src/app/doctypes";

installBuiltinDocTypes();

describe("content envelope migration", () => {
  test("v1 doc normalizes to v2 data payload", () => {
    const doc = { blocks: [{ id: "b1", kind: "paragraph", spans: [{ text: "hi", style: {} }] }] };
    const c = normalizeContent({ type: "doc", doc } as never);
    expect(c.v).toBe(2);
    expect(c.type).toBe("doc");
    expect(c.data).toBe(doc);
  });

  test("v1 board/whiteboard normalize to v2", () => {
    const board = { columns: [] };
    const wb = { v: 2, items: [] };
    expect(normalizeContent({ type: "board", board } as never).data).toBe(board);
    expect(normalizeContent({ type: "whiteboard", wb } as never).data).toBe(wb);
  });

  test("v2 passes through unchanged", () => {
    const data = { anything: true };
    const c = normalizeContent({ v: 2, type: "plugin:custom", data } as never);
    expect(c.data).toBe(data);
  });
});

describe("document type registry", () => {
  test("built-in types are registered", () => {
    expect(getDocType("doc")).toBeTruthy();
    expect(getDocType("board")).toBeTruthy();
    expect(getDocType("whiteboard")).toBeTruthy();
    expect(getDocType("sheet")).toBeTruthy();
    expect(getDocType("chart")).toBeTruthy();
    expect(listDocTypes().length).toBeGreaterThanOrEqual(5);
  });

  test("sub-page creation menus offer spreadsheet and chart types", () => {
    const page: PageMeta = {
      id: "p", title: "Parent", type: "doc", parentId: null, children: [],
      icon: null, favorite: false, deleted: false, expanded: true,
      createdAt: 0, updatedAt: 0,
    };
    const state = { ...store.getState(), pages: { p: page }, windowW: 1280, windowH: 720, dpr: 1 };
    const subpage = ctxMenuMarkup(state, "p", "subpage", 20, 20);
    expect(subpage).toContain('data-type="sheet"');
    expect(subpage).toContain('data-type="chart"');
    expect(subpage).toContain("Spreadsheet");
    expect(subpage).toContain("Chart");
    const pageMenu = ctxMenuMarkup(state, "p", "page", 20, 20);
    expect(pageMenu).toContain("New Spreadsheet sub-page");
    expect(pageMenu).toContain("New Chart sub-page");
  });

  test("extractText for doc pulls span text", () => {
    const doc = { blocks: [{ id: "b", kind: "paragraph", spans: [{ text: "hello world", style: {} }] }] };
    expect(extractTextForType("doc", doc)).toContain("hello world");
  });

  test("extractText for unknown type is empty, not a throw", () => {
    expect(extractTextForType("nope:missing", { x: 1 })).toBe("");
  });

  test("emptyContentForType seeds built-ins, null for unknown", () => {
    const doc = emptyContentForType("doc") as { blocks: unknown[] };
    expect(doc.blocks.length).toBe(1);
    const board = emptyContentForType("board") as { columns: unknown[] };
    expect(board.columns.length).toBe(3);
    expect(emptyContentForType("no:type")).toBeNull();
  });

  test("plugin types register, extract, and cascade-unregister", () => {
    const dispose = registerDocType({
      type: "fixture:md",
      displayName: "Fixture",
      icon: "doc",
      surfaceKind: "panel",
      pluginId: "fixture",
      createEmpty: () => ({ text: "" }),
      extractText: (d) => (d as { text?: string }).text ?? "",
    });
    expect(extractTextForType("fixture:md", { text: "abc" })).toBe("abc");
    expect(getDocType("fixture:md")).toBeTruthy();
    dispose();
    expect(getDocType("fixture:md")).toBeFalsy();

    registerDocType({
      type: "fixture2:x", displayName: "F2", icon: "doc", surfaceKind: "panel",
      pluginId: "fixture2", createEmpty: () => null, extractText: () => "",
    });
    unregisterPluginDocTypes("fixture2");
    expect(getDocType("fixture2:x")).toBeFalsy();
  });
});
