import { describe, expect, test } from "bun:test";
import { store, type AppState, type PageMeta } from "../../src/app/store";
import { installBuiltinDocTypes } from "../../src/app/doctypes";
import { ctxMenuMarkup, sidebarMarkup, visibleTreePageIds } from "../../src/ui/shell-markup";

installBuiltinDocTypes();

function page(id: string, title = id): PageMeta {
  return {
    id, title, type: "doc", parentId: null, children: [], icon: null,
    favorite: false, deleted: false, expanded: true, createdAt: 0, updatedAt: 0,
  };
}

function state(
  pages: Record<string, PageMeta>,
  rootOrder: string[],
  containerExpanded: Record<string, boolean> = { local: true },
): AppState {
  return {
    ...store.getState(),
    pages,
    rootOrder,
    openTabs: [],
    activePageId: null,
    sidebarView: "pages",
    containerExpanded,
    windowW: 1280,
    windowH: 720,
    displayDpr: 1,
    dpr: 1,
  };
}

describe("sidebar local data container", () => {
  test("groups root pages under a collapsible Local row without top-level type buttons", () => {
    const root = page("root", "Root page");
    const html = sidebarMarkup(state({ root }, ["root"]));
    expect(html).toContain("PAGES");
    expect(html).toContain('data-action="toggle-container"');
    expect(html).toContain('data-container="local"');
    expect(html).toContain('<span class="lb">Local</span>');
    expect(html).toContain('data-action="new-page-menu"');
    expect(html).not.toContain('data-action="new-page"');
    expect(html).toContain('data-nav-id="root"');
    expect(html).toContain('padding-left:18px');
  });

  test("collapsing Local hides its page tree", () => {
    const root = page("root", "Root page");
    const st = state({ root }, ["root"], { local: false });
    const html = sidebarMarkup(st);
    expect(visibleTreePageIds(st)).toEqual([]);
    expect(html).toContain('data-container="local"');
    expect(html).toContain("ui://icons/chevron.svg");
    expect(html).not.toContain('data-nav-id="root"');
  });

  test("the empty tree creates through the type menu rather than a fixed document button", () => {
    const html = sidebarMarkup(state({}, []));
    expect(html).toContain("New page");
    expect(html).toContain('data-action="new-page-menu"');
    expect(html).not.toContain('data-action="new-page"');
  });

  test("the container creation menu offers every creatable type without a page id", () => {
    const html = ctxMenuMarkup(state({}, []), null, "new-page", 20, 20);
    expect(html).toContain('data-action="ctx-new-page"');
    expect(html).toContain('data-type="doc"');
    expect(html).toContain('data-type="board"');
    expect(html).toContain('data-type="whiteboard"');
    expect(html).toContain('data-type="sheet"');
    expect(html).toContain('data-type="chart"');
    expect(html).not.toContain("data-id=");
  });
});
