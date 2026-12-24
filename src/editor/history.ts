// ============================================================================
// history.ts — snapshot undo/redo for the document.
//
// Push a deep snapshot before each mutation; coalesce consecutive entries
// of the same kind within a window so typing doesn't flood the stack.
// Snapshots also carry the page title — the title is edited inside the
// document surface and shares the undo stack.
// ============================================================================

import type { Block, DocPos, TablePos } from "./model";
import { cloneBlockPayload } from "./table";

export interface Snapshot {
  blocks: Block[];
  caret: DocPos;
  anchor: DocPos | null;
  tableCaret: TablePos | null;
  tableAnchor: TablePos | null;
  title: string;
}

export class History {
  private undoStack: Snapshot[] = [];
  private redoStack: Snapshot[] = [];
  private lastKind = "";
  private lastTime = 0;
  private readonly LIMIT = 200;
  private readonly COALESCE_MS = 900;

  /** Call BEFORE mutating. `kind` groups coalescible edits ("type", etc). */
  push(blocks: Block[], caret: DocPos, anchor: DocPos | null, kind = "edit", title = "",
    tableCaret: TablePos | null = null, tableAnchor: TablePos | null = null): void {
    const now = Date.now();
    if (kind === this.lastKind && kind === "type" && now - this.lastTime < this.COALESCE_MS) {
      this.lastTime = now;
      return; // same typing burst — keep the older snapshot
    }
    this.lastKind = kind;
    this.lastTime = now;
    this.undoStack.push(clone(blocks, caret, anchor, title, tableCaret, tableAnchor));
    if (this.undoStack.length > this.LIMIT) this.undoStack.shift();
    this.redoStack.length = 0;
  }

  /** Breaks coalescing so the next push always lands (e.g. after blur). */
  barrier(): void {
    this.lastKind = "";
  }

  canUndo(): boolean { return this.undoStack.length > 0; }
  canRedo(): boolean { return this.redoStack.length > 0; }

  undo(blocks: Block[], caret: DocPos, anchor: DocPos | null, title = "",
    tableCaret: TablePos | null = null, tableAnchor: TablePos | null = null): Snapshot | null {
    const s = this.undoStack.pop();
    if (!s) return null;
    this.redoStack.push(clone(blocks, caret, anchor, title, tableCaret, tableAnchor));
    this.lastKind = "";
    return s;
  }

  redo(blocks: Block[], caret: DocPos, anchor: DocPos | null, title = "",
    tableCaret: TablePos | null = null, tableAnchor: TablePos | null = null): Snapshot | null {
    const s = this.redoStack.pop();
    if (!s) return null;
    this.undoStack.push(clone(blocks, caret, anchor, title, tableCaret, tableAnchor));
    this.lastKind = "";
    return s;
  }

  clear(): void {
    this.undoStack.length = 0;
    this.redoStack.length = 0;
    this.lastKind = "";
  }
}

function clone(blocks: Block[], caret: DocPos, anchor: DocPos | null, title: string,
  tableCaret: TablePos | null, tableAnchor: TablePos | null): Snapshot {
  return {
    blocks: blocks.map((b) => {
      const copy: Block = {
        ...b,
        spans: b.spans.map((s) => ({ ...s, style: { ...s.style } })),
        table: undefined,
        diagram: undefined,
      };
      cloneBlockPayload(b, copy);
      return copy;
    }),
    caret: { ...caret },
    anchor: anchor ? { ...anchor } : null,
    tableCaret: tableCaret ? { ...tableCaret } : null,
    tableAnchor: tableAnchor ? { ...tableAnchor } : null,
    title,
  };
}
