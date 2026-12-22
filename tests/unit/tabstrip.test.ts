import { describe, expect, test } from "bun:test";
import { tabStripWindow, topbarMarkup } from "../../src/ui/shell-markup";
import type { AppState, PageMeta } from "../../src/app/store";

function page(id: string): PageMeta {
  return {
    id, title: id, type: "doc", parentId: null, children: [], icon: null,
    favorite: false, deleted: false, expanded: true, createdAt: 0, updatedAt: 0,
  };
}

function state(count: number, activePageId: string | null): AppState {
  const pages: Record<string, PageMeta> = {};
  const openTabs: string[] = [];
  for (let i = 0; i < count; i++) {
    const id = `p${i}`;
    pages[id] = page(id);
    openTabs.push(id);
  }
  return {
    running: true,
    pages,
    rootOrder: [...openTabs],
    openTabs,
    activePageId,
    contentRect: { x: 520, y: 92, w: 1880, h: 1508 },
    sidebarWidth: 260,
    sidebarCollapsed: false,
    topbarHeight: 46,
    windowW: 2400,
    windowH: 1600,
    dpr: 2,
    theme: "dark",
    editorAnimations: true,
    linkCtrlClick: false,
    showBreadcrumb: true,
    saveIndicator: "saved",
    docVersion: 0,
    boardVersion: 0,
    wbVersion: 0,
    paletteOpen: false,
    searchOpen: false,
    thumbVersion: 0,
    pluginUiVersion: 0,
    sidebarView: "pages",
    renamingId: null,
    renamingDraft: "",
    reorderUndo: null,
  };
}

describe("tabStripWindow", () => {
  test("bounds the rendered tab count and reports hidden tabs", () => {
    const win = tabStripWindow(state(20, "p0"), 0, false);
    expect(win.maxVisible).toBe(6);
    expect(win.start).toBe(0);
    expect(win.before).toBe(0);
    expect(win.after).toBe(14);
  });

  test("recenters around an active tab outside the current window", () => {
    const win = tabStripWindow(state(20, "p7"), 0, true);
    expect(win.start).toBe(4);
    expect(win.activeIndex).toBe(7);
    expect(win.activeInRequested).toBe(false);
  });

  test("can preserve an explicit scroll position", () => {
    const win = tabStripWindow(state(20, "p0"), 5, false);
    expect(win.start).toBe(5);
    expect(win.activeInRequested).toBe(false);
  });

  test("markup emits only the visible window", () => {
    const html = topbarMarkup(state(20, "p0"), 0);
    expect((html.match(/data-tab-id=/g) ?? []).length).toBe(6);
    expect(html).toContain('data-action="tab-strip-right"');
    expect(html).not.toContain('data-action="tab-strip-left"');
  });
});
