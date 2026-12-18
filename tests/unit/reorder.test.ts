import { describe, expect, jest, test } from "bun:test";
import { canReorderPage, reorderPage, undoPageReorder } from "../../src/app/actions";
import { store, type PageMeta } from "../../src/app/store";

function meta(id: string, parentId: string | null = null, children: string[] = []): PageMeta {
  return {
    id,
    title: id,
    type: "doc",
    parentId,
    children,
    icon: null,
    favorite: false,
    deleted: false,
    expanded: true,
    createdAt: 0,
    updatedAt: 0,
  };
}

function seed(shape: { roots: string[]; children?: Record<string, string[]> }): void {
  const pages: Record<string, PageMeta> = {};
  const add = (id: string, parentId: string | null) => {
    const children = shape.children?.[id] ?? [];
    pages[id] = meta(id, parentId, children);
    children.forEach((child) => add(child, id));
  };
  shape.roots.forEach((id) => add(id, null));
  store.setState({ pages, rootOrder: [...shape.roots], reorderUndo: null });
}

describe("navigation reorder", () => {
  test("reorders root pages and undo restores the original order", () => {
    seed({ roots: ["a", "b", "c", "d"] });
    expect(reorderPage("a", "c", "after")).toBe(true);
    expect(store.getState().rootOrder).toEqual(["b", "c", "a", "d"]);
    expect(store.getState().reorderUndo).not.toBeNull();
    undoPageReorder();
    expect(store.getState().rootOrder).toEqual(["a", "b", "c", "d"]);
    expect(store.getState().reorderUndo).toBeNull();
  });

  test("reordering backward within one sibling list adjusts the insertion index", () => {
    seed({ roots: ["a", "b", "c", "d"] });
    expect(reorderPage("d", "b", "before")).toBe(true);
    expect(store.getState().rootOrder).toEqual(["a", "d", "b", "c"]);
    undoPageReorder();
    expect(store.getState().rootOrder).toEqual(["a", "b", "c", "d"]);
  });

  test("moves a child page into the root order and undo reparents it", () => {
    seed({ roots: ["a", "b"], children: { a: ["x"] } });
    expect(reorderPage("x", "b", "after")).toBe(true);
    let s = store.getState();
    expect(s.rootOrder).toEqual(["a", "b", "x"]);
    expect(s.pages.a!.children).toEqual([]);
    expect(s.pages.x!.parentId).toBeNull();
    undoPageReorder();
    s = store.getState();
    expect(s.rootOrder).toEqual(["a", "b"]);
    expect(s.pages.a!.children).toEqual(["x"]);
    expect(s.pages.x!.parentId).toBe("a");
  });

  test("reorders inside a nested sibling list", () => {
    seed({ roots: ["a"], children: { a: ["x", "y", "z"] } });
    expect(reorderPage("x", "z", "after")).toBe(true);
    expect(store.getState().pages.a!.children).toEqual(["y", "z", "x"]);
    undoPageReorder();
    expect(store.getState().pages.a!.children).toEqual(["x", "y", "z"]);
  });

  test("drops onto a childless page as a direct child and undo restores it", () => {
    seed({ roots: ["a", "b", "c"] });
    expect(reorderPage("c", "b", "inside")).toBe(true);
    let s = store.getState();
    expect(s.rootOrder).toEqual(["a", "b"]);
    expect(s.pages.b!.children).toEqual(["c"]);
    expect(s.pages.c!.parentId).toBe("b");
    undoPageReorder();
    s = store.getState();
    expect(s.rootOrder).toEqual(["a", "b", "c"]);
    expect(s.pages.b!.children).toEqual([]);
    expect(s.pages.c!.parentId).toBeNull();
  });

  test("drops onto a parent append after existing children", () => {
    seed({ roots: ["a", "b"], children: { a: ["x"] } });
    expect(reorderPage("b", "a", "inside")).toBe(true);
    expect(store.getState().pages.a!.children).toEqual(["x", "b"]);
    expect(store.getState().pages.b!.parentId).toBe("a");
  });

  test("dropping into a collapsed parent expands it", () => {
    seed({ roots: ["a", "b"], children: { a: ["x"] } });
    const s0 = store.getState();
    store.setState({ pages: { ...s0.pages, a: { ...s0.pages.a!, expanded: false } } });
    expect(reorderPage("b", "a", "inside")).toBe(true);
    expect(store.getState().pages.a!.expanded).toBe(true);
  });

  test("dropping an existing child onto its parent moves it to the end", () => {
    seed({ roots: ["a"], children: { a: ["x", "y"] } });
    expect(reorderPage("x", "a", "inside")).toBe(true);
    expect(store.getState().pages.a!.children).toEqual(["y", "x"]);
  });

  test("rejects dropping a page onto its own descendant", () => {
    seed({ roots: ["a"], children: { a: ["x"], x: ["y"] } });
    expect(reorderPage("a", "y", "inside")).toBe(false);
    expect(store.getState().pages.a!.parentId).toBeNull();
    expect(store.getState().pages.x!.children).toEqual(["y"]);
  });

  test("rejects drops that would make a page a sibling inside its own subtree", () => {
    seed({ roots: ["a", "b"], children: { a: ["x"], x: ["y"] } });
    expect(canReorderPage("a", "x")).toBe(false);
    expect(canReorderPage("a", "y")).toBe(false);
    expect(reorderPage("a", "y", "before")).toBe(false);
    expect(store.getState().rootOrder).toEqual(["a", "b"]);
  });

  test("a no-op drop does not offer undo", () => {
    seed({ roots: ["a", "b", "c"] });
    expect(reorderPage("b", "c", "before")).toBe(false);
    expect(store.getState().rootOrder).toEqual(["a", "b", "c"]);
    expect(store.getState().reorderUndo).toBeNull();
  });

  test("the undo offer auto-clears after five seconds", () => {
    jest.useFakeTimers();
    try {
      seed({ roots: ["a", "b", "c"] });
      expect(reorderPage("a", "c", "after")).toBe(true);
      expect(store.getState().reorderUndo).not.toBeNull();
      jest.advanceTimersByTime(4999);
      expect(store.getState().reorderUndo).not.toBeNull();
      jest.advanceTimersByTime(1);
      expect(store.getState().reorderUndo).toBeNull();
    } finally {
      jest.useRealTimers();
    }
  });
});
