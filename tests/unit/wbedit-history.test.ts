import { describe, expect, test } from "bun:test";
import { WhiteboardSurface } from "../../src/wb/surface";
import { emptyWhiteboard, newWbItem, type WbItem } from "../../src/wb/model";

type Harness = {
  wb: ReturnType<typeof emptyWhiteboard>;
  editing: {
    itemId: string;
    caret: number;
    anchor: number;
    undoText: unknown[];
    redoText: unknown[];
  } | null;
  undoStack: WbItem[][];
  cloneItems(): WbItem[];
  openEdit(it: WbItem, field: "text" | "boundText" | "link", caret: number, isNew: boolean, snapshot?: WbItem[]): void;
  insertEditTextPublic(s: string): void;
  editKey(e: Pick<KeyboardEvent, "key" | "ctrlKey" | "metaKey" | "shiftKey">): boolean;
  applyMark(k: "b" | "i" | "u" | "s" | "m"): void;
  commitEdit(): void;
};

function surface(): Harness {
  const s = Object.create(WhiteboardSurface.prototype) as Harness & {
    selected: Set<string>;
    redoStack: WbItem[][];
    framePending: boolean;
    blinkT: number;
    fmtPop: unknown;
    onChange: null;
  };
  s.wb = emptyWhiteboard();
  s.editing = null;
  s.selected = new Set();
  s.undoStack = [];
  s.redoStack = [];
  s.framePending = false;
  s.blinkT = 0;
  s.fmtPop = null;
  s.onChange = null;
  return s;
}

function textItem(s: Harness, isNew = false): WbItem {
  const it = newWbItem("text", 0, 0, 0, 20);
  it.text = "";
  const pre = s.cloneItems();
  s.wb.items.push(it);
  s.openEdit(it, "text", 0, isNew, pre);
  return it;
}

const z = (shiftKey = false) => ({ key: "z", ctrlKey: true, metaKey: false, shiftKey }) as Pick<KeyboardEvent, "key" | "ctrlKey" | "metaKey" | "shiftKey">;

describe("whiteboard text-edit history", () => {
  test("ctrl+z undoes typing without removing a newly edited node", () => {
    const s = surface();
    const it = textItem(s, true);
    s.insertEditTextPublic("abc");
    expect(it.text).toBe("abc");

    s.editKey(z());

    expect(it.text).toBe("");
    expect(s.wb.items.map((i) => i.id)).toContain(it.id);
    expect(s.editing?.itemId).toBe(it.id);
    expect(s.undoStack).toHaveLength(0);
  });

  test("exhausted text undo does not fall through to diagram history", () => {
    const s = surface();
    const it = textItem(s, true);
    s.insertEditTextPublic("abc");
    s.editKey(z());
    s.undoStack.push([]);

    s.editKey(z());

    expect(s.wb.items.map((i) => i.id)).toContain(it.id);
    expect(s.editing?.itemId).toBe(it.id);
    expect(s.undoStack).toHaveLength(1);
  });

  test("ctrl+shift+z redoes the text edit in place", () => {
    const s = surface();
    const it = textItem(s, true);
    s.insertEditTextPublic("abc");
    s.editKey(z());
    expect(it.text).toBe("");

    s.editKey(z(true));

    expect(it.text).toBe("abc");
    expect(s.editing?.itemId).toBe(it.id);
    expect(s.wb.items.map((i) => i.id)).toContain(it.id);
  });

  test("typing bursts coalesce while deletions stay separate", () => {
    const s = surface();
    const it = textItem(s, true);
    s.insertEditTextPublic("a");
    s.insertEditTextPublic("b");
    expect(s.editing?.undoText).toHaveLength(1);

    s.editKey({ key: "Backspace", ctrlKey: false, metaKey: false, shiftKey: false });
    expect(it.text).toBe("a");
    expect(s.editing?.undoText).toHaveLength(2);

    s.editKey(z());
    expect(it.text).toBe("ab");
    s.editKey(z());
    expect(it.text).toBe("");
    expect(s.editing?.undoText).toHaveLength(0);
  });

  test("formatting changes participate in text-local undo", () => {
    const s = surface();
    const it = textItem(s, true);
    s.insertEditTextPublic("abc");
    s.editing!.anchor = 0;
    s.editing!.caret = 3;
    s.applyMark("b");
    expect(it.spans?.every((sp) => sp.st?.b)).toBe(true);

    s.editKey(z());

    expect(it.text).toBe("abc");
    expect(it.spans).toBeUndefined();
    expect(s.editing?.itemId).toBe(it.id);
  });


  test("typed inline markdown uses the shared autoformat core", () => {
    const s = surface();
    const it = textItem(s, true);
    s.insertEditTextPublic("**bold** ");
    expect(it.text).toBe("bold ");
    expect(it.spans?.[0]?.text).toBe("bold");
    expect(it.spans?.[0]?.st?.b).toBe(true);
    expect(s.editing?.caret).toBe(5);
  });

  test("backspace and caret arrows never split surrogate pairs", () => {
    const s = surface();
    const it = textItem(s, true);
    s.insertEditTextPublic("a😀b");
    expect(s.editing?.caret).toBe(4); // UTF-16 caret offsets count the astral char as 2

    s.editKey({ key: "ArrowLeft", ctrlKey: false, metaKey: false, shiftKey: false });
    expect(s.editing?.caret).toBe(3);
    s.editKey({ key: "ArrowLeft", ctrlKey: false, metaKey: false, shiftKey: false });
    expect(s.editing?.caret).toBe(1); // skipped over 😀 as one codepoint
    s.editKey({ key: "ArrowRight", ctrlKey: false, metaKey: false, shiftKey: false });
    expect(s.editing?.caret).toBe(3);

    s.editing!.caret = 3;
    s.editing!.anchor = 3;
    s.editKey({ key: "Backspace", ctrlKey: false, metaKey: false, shiftKey: false });
    expect(it.text).toBe("ab");
    expect(s.editing?.caret).toBe(1);
  });
});
