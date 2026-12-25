// ============================================================================
// surface.ts — the custom GPU editor surface.
//
// A ScreenUiCompositor drawn underneath the html-ui chrome (order -10):
// owns the run cache/atlas/quad pass, lays out the document, renders
// visible lines + decorations + selection + animated caret + overlays
// (slash menu, format toolbar, scrollbar), and handles pointer/wheel/key
// input.
//
// Coordinates: surface pixels (y-down), same space the input bus reports.
// Document space = surface coords minus origin, plus scroll.
//
// Animations (all toggleable via setAnimationsEnabled): block flash on
// markdown/slash transforms, todo checkbox pop, slash menu + toolbar rise-in,
// scrollbar fade.
// ============================================================================

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ScreenUiCompositor, RendererModuleContext } from "@downdraft/engine/module/renderer-module";
import { GpuTextPass, drawTextChunk, fragmentCorners, type Rgba } from "../text/gpu-text";
import { TextAtlas } from "../text/atlas";
import { RunCache, type ChunkBitmap } from "../text/run-cache";
import {
  DocLayouter, INDENT, TABLE_CELL_PAD_X, TABLE_CELL_PAD_Y,
  type DocLayout, type EditorTheme, type LaidLine, type LaidSegment, type LineBias,
  type TableCellLayout, type TableLayout,
} from "./layout";
import {
  docCompare, blockText, newBlockId, spansText, spliceSpans, takeSpansFrom,
  wordBackInDoc, wordEndOffset, wordForwardInDoc, wordStartOffset,
  type Block, type BlockKind, type Doc, type DocPos, type Span, type SpanStyle,
  type TableCell, type TablePos, type TableStylePreset, type TextStyle,
} from "./model";
import { itemToBlock, markdownToItems, mergeBlocksAtCaret, parseInline, parseMarkdownBlocks, serializeBlocks, serializeFragment } from "./clipmd";
import { htmlToMarkdown } from "./htmlmd";
import { History } from "./history";
import { matchBlockShortcut, matchInlineShortcut, inlineMarkerLen, stripBlockPrefix, styleRange } from "./markdown";
import { darkSyntax, lightSyntax } from "./highlight";
import {
  cellLength, cloneBlockPayload, createTableBlock, createTableData,
  deleteTableColumn, deleteTableRow, insertTableColumn, insertTableRow,
  moveTableColumn, moveTableRow, normalizeTable, resolveTableColors, tableOf,
} from "./table";
import { docLinkAt, type DocLink } from "./links";
import { store } from "../app/store";
import { IS_ANDROID, textInputWindow } from "../app/ime";
import { openPageByTitle, pinTab, renamePage } from "../app/actions";
import { downdraft } from "@downdraft/engine/app/main";
import { downloadsDir } from "../app/downloads";
import { clipboardGetRich, clipboardSet, clipboardSetFile, clipboardSetImage } from "../app/clipboard";
import { docPdfBytes, docPngBytes, renderDocPngImage, type DocExportOptions, type DocExportProgress } from "./export";
import { DocPdfExportClient } from "./pdf-export-client";
import { docVectorPdfBytes } from "./pdfexport";
import { createLogger } from "@downdraft/engine/util/logger";
import {
  INLINE_HIGHLIGHT_COLORS, INLINE_TEXT_COLORS, formatBarWidth,
  renderFormatBar, renderTonePopover, type FormatBarTheme, type FormatButtonSpec,
} from "../text/format-toolbar";

const log = createLogger();

const PAD_X = 56;
const PAD_TOP = 28;
/** Height of the fixed page-title header above the scrolling doc. */
const TITLE_H = 44;
/** Sentinel block index — a caret/anchor with this block sits in the page
 *  title (the strip above the body), not a doc block. The title/body seam
 *  never holds a selection: crossing moves collapse the anchor. */
const TITLE_BLOCK = -1;
const TITLE_FACE = "inter:600:normal";
const TITLE_PX = 24;
/** Breathing room below the last block in the scroll range. */
const PAD_BOTTOM = 48;
const SCROLL_LERP = 14;   // /s — exponential smoothing rate
const CARET_LERP = 22;

// Animation timings (seconds).
const FLASH_DUR = 0.45;     // block highlight after a markdown/slash transform
const CHECK_DUR = 0.28;     // todo checkbox pop
const POP_DUR = 0.13;       // slash menu / toolbar rise-in
/** Caret on-fraction of each 1s blink cycle — tick() marks frames on the
 *  same transition render() draws, or an OFF window can go unpresented. */
const BLINK_DUTY = 0.53;

export interface EditorRect { x: number; y: number; w: number; h: number }

// ── Slash menu ──────────────────────────────────────────────────────────────

interface SlashItem { kind: Block["kind"]; label: string; hint: string; kw: string; insertOnly?: boolean }
const SLASH_ITEMS: SlashItem[] = [
  { kind: "paragraph", label: "Text", hint: "Plain paragraph", kw: "text paragraph plain p" },
  { kind: "h1", label: "Heading 1", hint: "Big section title", kw: "h1 heading title" },
  { kind: "h2", label: "Heading 2", hint: "Section heading", kw: "h2 heading" },
  { kind: "h3", label: "Heading 3", hint: "Sub heading", kw: "h3 heading" },
  { kind: "bullet", label: "Bulleted list", hint: "Unordered list", kw: "bullet list ul" },
  { kind: "number", label: "Numbered list", hint: "Ordered list", kw: "number list ol ordered" },
  { kind: "todo", label: "To-do", hint: "Checkbox task", kw: "todo task checkbox check" },
  { kind: "quote", label: "Quote", hint: "Block quote", kw: "quote blockquote" },
  { kind: "codeblock", label: "Code", hint: "Code block", kw: "code block pre" },
  { kind: "divider", label: "Divider", hint: "Horizontal rule", kw: "divider rule hr line" },
  { kind: "callout", label: "Callout", hint: "Highlighted note", kw: "callout note info" },
  { kind: "table", label: "Table", hint: "Rows and columns", kw: "table grid rows columns", insertOnly: true },
];

/** Block conversions offered by "Turn into". Structural insert-only blocks
 *  (tables) can't represent arbitrary prose losslessly, so they stay out. */
const TURN_INTO_ITEMS = SLASH_ITEMS.filter(item => !item.insertOnly);

interface SlashState {
  block: number;
  slashOffset: number;
  index: number;
  items: SlashItem[];
  /** Screen-space rect — set during render for hit testing. */
  rect: { x: number; y: number; w: number; h: number } | null;
  /** Surface time when the menu opened (rise-in animation). */
  t0: number;
}

// ── Table editing ───────────────────────────────────────────────────────────

interface TableHit {
  table: TableLayout;
  cell: TableCellLayout;
  pos: TablePos;
  bias: LineBias;
}

// ── Format toolbar ──────────────────────────────────────────────────────────

const TOOLBAR_BTNS: FormatButtonSpec[] = [
  { id: "bold", kind: "bold", w: 30 },
  { id: "italic", kind: "italic", w: 28 },
  { id: "underline", kind: "underline", w: 30 },
  { id: "strike", kind: "strike", w: 30 },
  { id: "code", kind: "code", w: 36 },
  { id: "color", kind: "color", w: 30 },
  { id: "highlight", kind: "highlight", w: 30 },
];

type ToolbarTone = "color" | "highlight";

interface ToolbarState {
  rect: { x: number; y: number; w: number; h: number };
  /** Surface time when the toolbar appeared (pop-in animation). */
  t0: number;
  /** Selection bounds the rect was positioned for — repositioned lazily
   *  when the selection keeps growing (keyboard shift-selection). */
  forA: DocPos;
  forB: DocPos;
}

function rgbaSame(a: Rgba | undefined, b: Rgba | undefined): boolean {
  if (!a || !b) return a === b;
  return a[0] === b[0] && a[1] === b[1] && a[2] === b[2] && a[3] === b[3];
}

// ── Context menu / block actions ─────────────────────────────────────────────

type MenuRow = { id: string; label: string; hint?: string; disabled?: boolean } | { sep: true };

interface CtxMenuState {
  rows: MenuRow[];
  index: number;
  /** Screen-space rect — set during render for hit testing. */
  rect: { x: number; y: number; w: number; h: number } | null;
  /** Cascading submenu — which one is open, or null. */
  subOpen: boolean;
  subKind: "turn" | "row" | "column" | "style" | null;
  subIndex: number;
  subRect: { x: number; y: number; w: number; h: number } | null;
  /** Doc position where the menu was invoked — target for block ops. */
  pos: DocPos;
  /** Cell position when invoked inside a table. */
  tablePos?: TablePos;
  /** Link under the cursor when the menu opened on one (wiki or URL). */
  link?: DocLink;
  x: number;
  y: number;
  t0: number;
}

const MENU_W = 216;
const MENU_ROW_H = 26;
const MENU_SEP_H = 9;
const MENU_PAD = 6;
const SUB_W = 204;

// ── Unified export dialog ───────────────────────────────────────────────────

type ExportDialogControl = {
  id: string;
  label: string;
  rect: EditorRect;
  row: number;
  disabled?: boolean;
};

interface ExportDialogState {
  format: "pdf" | "png";
  options: DocExportOptions;
  selected: number;
  t0: number;
}

const EXPORT_DIALOG_W = 430;
const EXPORT_DIALOG_H = 390;

function defaultExportOptions(): DocExportOptions {
  return {
    mode: "vector",
    pageSize: "a4",
    orientation: "portrait",
    margins: "normal",
    scale: 2,
    includeTitle: true,
    includeLinks: true,
    includeSource: true,
    includeAssets: true,
  };
}

export class EditorSurface implements ScreenUiCompositor {
  order = -10;
  private pass: GpuTextPass;
  private atlas: TextAtlas;
  private cache: RunCache;
  private layouter: DocLayouter;
  private doc: Doc = { blocks: [] };
  private layout: DocLayout | null = null;
  private rect: EditorRect = { x: 0, y: 0, w: 0, h: 0 };
  private theme: EditorTheme;
  private unsubs: (() => void)[] = [];
  private textInputUnsub: (() => void) | null = null;
  private disposed = false;
  private history = new History();
  private slash: SlashState | null = null;
  /** Active cell editor. While set, ordinary block caret/selection state is
   *  inert and key/text input routes through the table editing methods. */
  private tableCaret: TablePos | null = null;
  private tableAnchor: TablePos | null = null;
  private tableCaretBias: LineBias = "prev";
  private tableGoalX: number | null = null;
  private tableDragging = false;
  private tableDragStart: TablePos | null = null;
  private toolbar: ToolbarState | null = null;
  private toolbarPop: ToolbarTone | null = null;
  private toolbarPopRect: { x: number; y: number; w: number; h: number } | null = null;
  private toolbarPopCells: { value: Rgba | undefined; r: { x: number; y: number; w: number; h: number } }[] = [];
  /** View routing — the doc editor only renders/claims input for doc pages. */
  private active = true;

  // Interaction state.
  caret: DocPos = { block: 0, offset: 0 };
  anchor: DocPos | null = null;
  private focused = false;
  /** Android only: a direct caret/title tap asked for the soft keyboard.
   *  focusEnd() still focuses for hardware keyboards without popping the IME
   *  merely because a page became active. */
  private androidImeWanted = false;
  private scrollY = 0;
  private scrollTarget = 0;
  /** Tracks caret position so scroll-into-view only runs on real moves. */
  private lastCaretKey = "";
  private caretX = 0;
  private caretY = 0;
  private caretH = 20;
  private caretShownX = 0;
  private caretShownY = 0;
  private blinkT = 0;
  private goalX: number | null = null;
  /** Visual-line ownership when the caret sits exactly on a soft-wrap seam. */
  private caretBias: LineBias = "prev";
  private dragging = false;
  /** Drag granularity set by multi-click — word after a double-click, block
   *  after a triple+. Plain drags stay char-granular. */
  private dragMode: "char" | "word" | "block" = "char";
  /** The unit the multi-click grabbed — its far edge becomes the anchor when
   *  the drag reverses across it. */
  private dragRange: [DocPos, DocPos] | null = null;
  /** Last pointer position while drag-selecting — drives edge auto-scroll. */
  private dragX = 0;
  private dragY = 0;
  /** Scrollbar drag (pointer grabbed the scrollbar lane). */
  private scrollDrag = false;
  /** Last time scroll was active — scrollbar fades in/out around it. */
  private scrollActiveT = -10;
  /** Double/triple click tracking for word/paragraph selection. */
  private clickN = 0;
  private clickT = -1;
  private clickPX = 0;
  private clickPY = 0;
  private dirty = true;
  private time = 0;
  private lastTickMs = 0;
  private textInputActive = false;
  private blinkOn = true;
  private lastAnim = false;
  /** Focused state captured when the OS window blurs — restored on refocus. */
  private winBlurWasFocused = false;

  // ── Context menu + block drag ─────────────────────────────────────────────
  private ctxMenu: CtxMenuState | null = null;
  /** Floating color grid for table fills/borders — opened from the ctx menu,
   *  rendered through the shared tone-popover chrome. */
  private tableTonePop: {
    target: "headerBg" | "bodyBg" | "cellBg" | "border";
    tablePos: TablePos;
    rect: { x: number; y: number; w: number; h: number } | null;
    cells: { value: Rgba | undefined; r: { x: number; y: number; w: number; h: number } }[];
    x: number;
    y: number;
    t0: number;
  } | null = null;
  /** Last known pointer position in surface space — drives hover chrome
   *  (table edge add buttons) even when no drag is active. -1 = unknown. */
  private pointerX = -1;
  private pointerY = -1;
  /** Bottom-center export status pill. */
  private toast: { text: string; t: number; progress?: number; sticky?: boolean } | null = null;
  private pdfExporter: DocPdfExportClient | null = null;
  /** Modal export options dialog. */
  private exportDialog: ExportDialogState | null = null;
  private lastExportOptions: DocExportOptions = defaultExportOptions();
  private lastExportFormat: "pdf" | "png" = "pdf";
  /** Block under the pointer — drives the gutter drag grip (-1 = none). */
  private hoverBlock = -1;
  /** Grip hit rect — set during render, like slash.rect. */
  private gripRect: { x: number; y: number; w: number; h: number } | null = null;
  private gripHot = false;
  /** Active block drag (grip grabbed, moving to a new slot). */
  private blockDrag: { src: number; insert: number; downY: number; moved: boolean } | null = null;

  // ── Animation state (all gated by animationsOn) ──────────────────────────
  private animationsOn = true;
  /** Block highlight after a markdown/slash transform. */
  private flashAnim: { block: string; t0: number } | null = null;
  /** Todo checkbox pop after a toggle. */
  private todoAnim: { block: string; checked: boolean; t0: number } | null = null;

  onChange: (() => void) | null = null;

  private ownsCache: boolean;

  constructor(private ctx: RendererModuleContext, sharedCache?: RunCache) {
    const device = ctx.getDevice();
    this.pass = new GpuTextPass(device, ctx.getFormat());
    this.ownsCache = !sharedCache;
    this.cache = sharedCache ?? new RunCache(new TextAtlas(device, 2048));
    this.atlas = this.cache.atlas!;
    this.layouter = new DocLayouter(this.cache);
    this.theme = darkTheme();
    this.installInput();
  }

  get ready(): boolean {
    return this.cache.ready;
  }

  get runCache(): RunCache {
    return this.cache;
  }

  /** Flat segment dump for MCP debugging: line index, x, face, drawn text. */
  layoutDebug(): { line: number; x: number; face: string; text: string }[] {
    const out: { line: number; x: number; face: string; text: string }[] = [];
    if (!this.layout) return out;
    this.layout.lines.forEach((line, li) => {
      line.segments.forEach(seg => {
        out.push({ line: li, x: seg.x, face: seg.faceKey, text: seg.runText.slice(seg.start, seg.end) });
      });
    });
    return out;
  }

  debugTableCaret(): TablePos | null {
    return this.tableCaret ? { ...this.tableCaret } : null;
  }

  debugTableAnchor(): TablePos | null {
    return this.tableAnchor ? { ...this.tableAnchor } : null;
  }

  get hasFocus(): boolean {
    return this.focused;
  }

  async init(): Promise<void> {
    await this.cache.init();
  }

  setTheme(theme: EditorTheme): void {
    this.theme = theme;
    this.dirty = true;
  }

  /** Toggle all cosmetic animations (typewriter pop, flashes, pop-ins). */
  setAnimationsEnabled(on: boolean): void {
    this.animationsOn = on;
    if (!on) {
      this.flashAnim = null;
      this.todoAnim = null;
    }
  }

  setActive(a: boolean): void {
    if (this.active === a) return;
    this.active = a;
    if (!a) { this.focused = false; this.androidImeWanted = false; this.slash = null; this.clearTableEdit(); this.hideToolbar(); this.ctxMenu = null; this.exportDialog = null; this.blockDrag = null; this.hoverBlock = -1; }
    this.syncAndroidTextInput();
    this.dirty = true; // damage gate: the activation transition needs a frame
  }

  get isActive(): boolean {
    return this.active;
  }

  /** Buffer px per logical px — set by setRect; converts input + projection. */
  private dpr = 1;

  setRect(r: EditorRect, dpr = 1): void {
    this.dpr = dpr;
    // All surface math is logical px; the caller's rect is buffer px.
    const lr = { x: r.x / dpr, y: r.y / dpr, w: r.w / dpr, h: r.h / dpr };
    if (lr.x === this.rect.x && lr.y === this.rect.y &&
      lr.w === this.rect.w && lr.h === this.rect.h) return;
    this.rect = lr;
    this.dirty = true;
  }

  /** Input events arrive in buffer px — convert to this surface's logical px. */
  private loc<E extends object>(e: E): E {
    const d = this.dpr;
    if (d === 1) return e;
    const c = { ...(e as Record<string, unknown>) };
    ["clientX", "clientY", "deltaX", "deltaY", "dx", "dy"].forEach((k) => {
      if (typeof c[k] === "number") c[k] = (c[k] as number) / d;
    });
    return c as E;
  }

  setDoc(doc: Doc): void {
    // Repair structured table payloads. Codeblocks that happen to contain
    // pipe-table-looking text are left alone — code is user content, not a
    // legacy encoding we can safely reinterpret without provenance.
    doc.blocks.forEach(b => {
      if (b.kind === "table") {
        b.table = normalizeTable(b.table);
        b.spans = [];
      }
    });
    // A doc always has ≥1 block so the caret has somewhere to land.
    this.doc = doc.blocks.length ? doc : { blocks: [{ id: newBlockId(), kind: "paragraph", spans: [] }] };
    this.caret = { block: 0, offset: 0 };
    this.caretBias = "prev";
    this.goalX = null;
    this.anchor = null;
    this.history.clear();
    this.slash = null;
    this.clearTableEdit();
    this.hideToolbar();
    this.ctxMenu = null;
    this.blockDrag = null;
    this.hoverBlock = -1;
    this.pending = null;
    this.flashAnim = null;
    this.todoAnim = null;
    this.renumberLists();
    // New document opens scrolled to the top.
    this.scrollY = 0;
    this.scrollTarget = 0;
    this.lastCaretKey = "0:0:prev";
    this.dirty = true;
  }

  get document(): Doc {
    return this.doc;
  }

  /** Whether native text input was enabled (real typing via textinput). */
  enableTextInput(): void {
    const win = (globalThis as {
      __nativeWindow?: {
        startTextInput?: () => void;
        stopTextInput?: () => void;
        requestTextInput?: () => void;
        setTextInputRect?: (x: number, y: number, w: number, h: number) => void;
      };
      window?: {
        addEventListener?: (t: string, f: (e: unknown) => void) => void;
        removeEventListener?: (t: string, f: (e: unknown) => void) => void;
      };
    });
    try {
      const nw = win.__nativeWindow;
      if (!IS_ANDROID && nw?.startTextInput) {
        // Desktop IME stays armed for the editor's lifetime. Android instead
        // arms only while an edit session explicitly wants the soft keyboard —
        // otherwise merely opening a page leaves half the screen covered.
        nw.startTextInput();
        this.textInputActive = true;
      }
      const onText = (e: unknown) => {
        const text = (e as { text?: string }).text;
        if (!text || !this.focused || !this.active) return;
        if (store.getState().paletteOpen) return;
        // winit emits "\r" for Enter — keydown already splits the block, so a
        // textinput that is only newlines would double-split. Drop it.
        if (/^[\r\n]+$/.test(text)) return;
        this.insertText(text);
      };
      win.window?.addEventListener?.("textinput", onText);
      // OS window focus loss — hide the caret; restore focus on return.
      const onWinBlur = () => {
        this.winBlurWasFocused = this.focused;
        this.blur();
      };
      const onWinFocus = () => {
        if (!this.winBlurWasFocused) return;
        this.winBlurWasFocused = false;
        this.focused = true;
        this.ctx.requestFrame();
      };
      win.window?.addEventListener?.("blur", onWinBlur);
      win.window?.addEventListener?.("focus", onWinFocus);
      this.textInputUnsub = () => {
        win.window?.removeEventListener?.("textinput", onText);
        win.window?.removeEventListener?.("blur", onWinBlur);
        win.window?.removeEventListener?.("focus", onWinFocus);
      };
    } catch (e) {
      log.warn("editor", `text input unavailable: ${e}`);
    }
  }

  /** Public text insertion (MCP type_text tool). */
  insertTextPublic(text: string): void {
    this.insertText(text);
  }

  private syncAndroidTextInput(): void {
    if (!IS_ANDROID) return;
    const nw = textInputWindow();
    const want = this.active && this.focused && this.androidImeWanted;
    if (want) {
      if (!this.textInputActive && nw?.startTextInput) {
        nw.startTextInput();
        this.textInputActive = true;
      } else if (this.textInputActive) {
        // The user can dismiss the keyboard while the logical edit session
        // stays active; another tap must be able to raise it again without
        // unbalancing the native arm refcount.
        nw?.requestTextInput?.();
      }
    } else if (this.textInputActive && nw?.stopTextInput) {
      nw.stopTextInput();
      this.textInputActive = false;
    }
  }

  private wantAndroidTextInput(want: boolean): void {
    if (!IS_ANDROID) return;
    this.androidImeWanted = want;
    this.syncAndroidTextInput();
  }

  focus(): void {
    this.focused = true;
  }

  /** Drop keyboard focus — the caret hides and stops blinking. Called when
   *  the user interacts with chrome (sidebar/topbar) or the window blurs. */
  blur(): void {
    if (!this.focused) return;
    this.focused = false;
    this.wantAndroidTextInput(false);
    this.history.barrier();
    // Mid-edit the title keeps raw whitespace so caret offsets stay honest —
    // normalize once focus leaves (matches sidebar rename semantics).
    const t = this.titleText();
    const tt = t.trim();
    if (tt !== t) {
      this.commitTitle(tt);
      if (this.caret.block === TITLE_BLOCK) this.caret = { ...this.caret, offset: Math.min(this.caret.offset, tt.length) };
      if (this.anchor?.block === TITLE_BLOCK) this.anchor = { ...this.anchor, offset: Math.min(this.anchor.offset, tt.length) };
    }
    this.slash = null;
    this.clearTableEdit();
    this.hideToolbar();
    this.ctxMenu = null;
    this.ctx.requestFrame();
  }

  /** Focus and place the caret at the end of the document — called when a doc
   *  page activates so typing works without needing a click first. */
  focusEnd(): void {
    if (!this.active || this.doc.blocks.length === 0) return;
    this.focused = true;
    const last = this.doc.blocks.length - 1;
    this.caret = { block: last, offset: blockText(this.doc.blocks[last]!).length };
    this.caretBias = "prev";
    this.goalX = null;
    this.lastCaretKey = `${this.caret.block}:${this.caret.offset}:prev`;
    this.anchor = null;
    this.clearTableEdit();
    this.blinkT = 0;
  }

  // ── Input ────────────────────────────────────────────────────────────────

  private installInput(): void {
    const bus = this.ctx.getInputBus();
    const inRect = (x: number, y: number) =>
      this.active &&
      x >= this.rect.x && x <= this.rect.x + this.rect.w &&
      y >= this.rect.y && y <= this.rect.y + this.rect.h;

    this.unsubs.push(bus.onPointerDown((e, ctrl) => {
      e = this.loc(e);
      this.scrollDrag = false;
      // The export-options dialog is modal: it consumes every pointer down
      // in the window while open; backdrop clicks dismiss it.
      if (this.exportDialog) {
        ctrl.stopPropagation();
        const hit = this.exportDialogHit(e.clientX, e.clientY);
        if (hit) {
          const { controls } = this.exportDialogLayout();
          const idx = controls.findIndex(c => c.id === hit.id);
          if (idx >= 0) this.exportDialog.selected = idx;
          this.activateExportDialogControl(hit.id);
        } else {
          const { panel } = this.exportDialogLayout();
          if (!inside(e.clientX, e.clientY, panel)) this.closeExportDialog();
        }
        return;
      }
      // Context menu eats its own clicks first.
      if (this.ctxMenu) {
        const m = this.ctxMenu;
        if (m.subOpen && m.subRect && inside(e.clientX, e.clientY, m.subRect)) {
          ctrl.stopPropagation();
          const idx = Math.floor((e.clientY - m.subRect.y - MENU_PAD) / MENU_ROW_H);
          this.activateSubmenuEntry(m, idx);
          return;
        }
        if (m.rect && inside(e.clientX, e.clientY, m.rect)) {
          ctrl.stopPropagation();
          const hit = this.menuRowAt(m, e.clientY);
          const row = hit >= 0 ? m.rows[hit]! : null;
          if (row && !("sep" in row) && !row.disabled) {
            if (this.subKindForRow(row) !== null) this.openSubmenu(m, hit);
            else this.ctxAction(row.id);
          }
          return;
        }
        this.ctxMenu = null; // click outside dismisses (a right-click re-opens below)
      }
      // Table color grid eats its own clicks; anywhere else dismisses it.
      if (this.tableTonePop) {
        const pop = this.tableTonePop;
        ctrl.stopPropagation();
        const cell = pop.rect && inside(e.clientX, e.clientY, pop.rect)
          ? pop.cells.find(c => inside(e.clientX, e.clientY, c.r)) : undefined;
        if (cell) this.applyTableTone(pop.target, cell.value);
        else this.tableTonePop = null;
        return;
      }
      // Overlays eat their own clicks first.
      if (this.slash?.rect && inside(e.clientX, e.clientY, this.slash.rect)) {
        ctrl.stopPropagation();
        const idx = Math.floor((e.clientY - this.slash.rect.y - 6) / 30);
        if (idx >= 0 && idx < this.slash.items.length) this.applySlash(idx);
        return;
      }
      const tonePop = this.toolbarPop;
      if (this.toolbar && tonePop && this.toolbarPopRect && inside(e.clientX, e.clientY, this.toolbarPopRect)) {
        ctrl.stopPropagation();
        const cell = this.toolbarPopCells.find(c => inside(e.clientX, e.clientY, c.r));
        if (cell) this.applyTone(tonePop, cell.value);
        return;
      }
      if (this.toolbar && inside(e.clientX, e.clientY, this.toolbar.rect)) {
        ctrl.stopPropagation();
        this.toolbarClick(e.clientX);
        return;
      }
      if (!inRect(e.clientX, e.clientY)) {
        this.clearTableEdit();
        if (this.focused) { this.focused = false; this.history.barrier(); }
        this.wantAndroidTextInput(false);
        this.slash = null;
        this.toolbarPop = null;
        return;
      }
      ctrl.stopPropagation();
      if (e.button === 0) this.wantAndroidTextInput(true);

      // Right click — context menu. A right-click inside the live selection
      // keeps it (standard editor behavior); elsewhere the caret moves.
      if (e.button === 2) {
        this.focused = true;
        this.slash = null;
        this.hideToolbar();
        if (this.inTitleBand(e.clientY)) {
          // No context menu on the title — just plant the caret.
          this.caret = { block: TITLE_BLOCK, offset: this.titleOffsetAtX(e.clientX - this.rect.x - PAD_X) };
          this.anchor = null;
          this.dragging = false;
          this.blinkT = 0;
          return;
        }
        const tableHit = this.hitTableAtSurface(e.clientX, e.clientY);
        if (tableHit) {
          const sel = this.tableSelRange();
          const insideSel = sel !== null && this.sameTableCell(sel[0], tableHit.pos) &&
            tableHit.pos.offset >= sel[0].offset && tableHit.pos.offset <= sel[1].offset;
          if (!insideSel) this.activateTable(tableHit.pos, tableHit.bias);
          this.dragging = false;
          this.tableDragging = false;
          this.blinkT = 0;
          this.openCtxMenu(e.clientX, e.clientY, { block: tableHit.pos.block, offset: 0 }, "text", tableHit.pos);
          return;
        }
        this.clearTableEdit();
        const hit = this.hitAtSurface(e.clientX, e.clientY);
        const pos = hit.pos;
        const sel = this.selRange();
        const insideSel = sel !== null && docCompare(sel[0], pos) <= 0 && docCompare(pos, sel[1]) <= 0;
        if (!insideSel) {
          this.caret = pos;
          this.caretBias = hit.bias;
          this.anchor = null;
        }
        this.dragging = false;
        this.blinkT = 0;
        this.openCtxMenu(e.clientX, e.clientY, pos, "text");
        return;
      }
      if (e.button !== 0) return; // middle/aux buttons don't place a caret

      // Scrollbar lane — right edge of the surface, when content overflows.
      if (this.maxScroll() > 0 && e.clientX >= this.rect.x + this.rect.w - 14) {
        this.clearTableEdit();
        this.scrollDrag = true;
        this.scrollActiveT = this.time;
        this.scrollbarJump(e.clientY);
        return;
      }

      this.focused = true;
      this.slash = null;
      this.hideToolbar();

      // Gutter drag grip — starts a block move instead of a caret click.
      if (this.gripRect && inside(e.clientX, e.clientY, this.gripRect) && this.hoverBlock >= 0) {
        this.clearTableEdit();
        this.blockDrag = { src: this.hoverBlock, insert: this.hoverBlock, downY: e.clientY, moved: false };
        this.dragX = e.clientX;
        this.dragY = e.clientY;
        this.anchor = null;
        return;
      }

      // Page-title strip — editable in place. Multi-click selects a word /
      // the whole title; drags stay char-granular.
      if (this.inTitleBand(e.clientY)) {
        this.clearTableEdit();
        const off = this.titleOffsetAtX(e.clientX - this.rect.x - PAD_X);
        this.pending = null;
        const near = Math.abs(e.clientX - this.clickPX) < 8 && Math.abs(e.clientY - this.clickPY) < 8;
        this.clickN = near && this.time - this.clickT < 0.5 ? this.clickN + 1 : 1;
        this.clickT = this.time;
        this.clickPX = e.clientX;
        this.clickPY = e.clientY;
        if (!e.shiftKey) this.anchor = null;
        else if (this.anchor === null && this.caret.block === TITLE_BLOCK) this.anchor = { ...this.caret };
        else if (this.anchor !== null && this.anchor.block !== TITLE_BLOCK) this.anchor = null;
        this.caret = { block: TITLE_BLOCK, offset: off };
        this.blinkT = 0;
        this.goalX = null;
        this.dragMode = "char";
        this.dragRange = null;
        if (!e.shiftKey && this.clickN === 2) this.titleSelectWordAt(off);
        else if (!e.shiftKey && this.clickN >= 3) this.titleSelectAll();
        this.dragX = e.clientX;
        this.dragY = e.clientY;
        this.dragging = true;
        return;
      }

      // Edge add-buttons intercept before cell hit-testing — they overlap
      // the grid border and must win there. Only hot tables render them, and
      // invisible chrome is never clickable.
      if (this.layout) {
        const oyx = this.rect.y + PAD_TOP + TITLE_H - this.scrollY;
        let edgeHit: { table: TableLayout; kind: "row" | "col" } | null = null;
        for (const tl of this.layout.tables) {
          if (!this.tableEdgeHot(tl, oyx)) continue;
          const btns = this.tableEdgeButtonRects(tl, oyx);
          if (inside(e.clientX, e.clientY, { x: btns.row.x - 3, y: btns.row.y - 3, w: btns.row.w + 6, h: btns.row.h + 6 })) {
            edgeHit = { table: tl, kind: "row" };
            break;
          }
          if (inside(e.clientX, e.clientY, { x: btns.col.x - 3, y: btns.col.y - 3, w: btns.col.w + 6, h: btns.col.h + 6 })) {
            edgeHit = { table: tl, kind: "col" };
            break;
          }
        }
        if (edgeHit) {
          ctrl.stopPropagation();
          const table = tableOf(this.doc.blocks[edgeHit.table.block]);
          if (table) {
            this.mutate("table-structure");
            let pos: TablePos;
            if (edgeHit.kind === "row") {
              insertTableRow(table, table.rows.length);
              pos = { block: edgeHit.table.block, row: table.rows.length - 1, col: 0, offset: 0 };
            } else {
              insertTableColumn(table, table.rows[0]?.length ?? 1);
              pos = {
                block: edgeHit.table.block,
                row: this.tableCaret?.block === edgeHit.table.block ? this.tableCaret.row : 0,
                col: (table.rows[0]?.length ?? 1) - 1, offset: 0,
              };
            }
            this.inserted();
            const cp = this.clampTablePos(pos);
            if (cp) this.activateTable(cp);
          }
          return;
        }
      }

      // Table cells have their own hit/caret space — intercept before the
      // structural document hit test collapses every click to the table block.
      const tableHit = this.hitTableAtSurface(e.clientX, e.clientY);
      if (tableHit) {
        this.pending = null;
        const link = this.tableLinkAt(tableHit.pos);
        if (link && (store.getState().linkCtrlClick ? (e.ctrlKey || e.metaKey) : true)) {
          this.focused = true;
          this.dragging = false;
          this.tableDragging = false;
          this.followLink(link);
          return;
        }
        const near = Math.abs(e.clientX - this.clickPX) < 8 && Math.abs(e.clientY - this.clickPY) < 8;
        this.clickN = near && this.time - this.clickT < 0.5 ? this.clickN + 1 : 1;
        this.clickT = this.time;
        this.clickPX = e.clientX;
        this.clickPY = e.clientY;
        const prior = this.tableCaret ? { ...this.tableCaret } : null;
        if (e.shiftKey && prior && this.sameTableCell(prior, tableHit.pos)) {
          if (!this.tableAnchor) this.tableAnchor = prior;
          this.activateTable(tableHit.pos, tableHit.bias, true);
          this.tableDragging = false;
          this.tableDragStart = null;
        } else {
          this.activateTable(tableHit.pos, tableHit.bias);
          if (!e.shiftKey && this.clickN === 2) this.selectTableWordAt(tableHit.pos);
          else if (!e.shiftKey && this.clickN >= 3) this.selectTableCell();
          this.tableDragging = !e.shiftKey && this.clickN === 1;
          this.tableDragStart = this.tableDragging && this.tableCaret ? { ...this.tableCaret } : null;
        }
        this.dragging = false;
        this.dragMode = "char";
        this.dragRange = null;
        this.dragX = e.clientX;
        this.dragY = e.clientY;
        this.blinkT = 0;
        return;
      }
      if (this.tableCaret) this.clearTableEdit();

      // Todo checkbox hit?
      const hit = this.hitAtSurface(e.clientX, e.clientY);
      const pos = hit.pos;
      if (this.tryToggleTodo(e.clientX, e.clientY)) {
        this.dragging = false;
        return;
      }

      // Link click — follow `[[Title]]`/URL instead of placing a caret when
      // the click qualifies (plain click, or Ctrl/Cmd+click under the
      // linkCtrlClick setting). Clicking the edge still plants the caret.
      const link = this.linkAtPos(pos);
      if (link && (store.getState().linkCtrlClick ? (e.ctrlKey || e.metaKey) : true)) {
        this.focused = true;
        this.dragging = false;
        this.followLink(link);
        return;
      }
      this.dragX = e.clientX;
      this.dragY = e.clientY;

      // Multi-click: double = word, triple+ = whole block.
      const near = Math.abs(e.clientX - this.clickPX) < 8 && Math.abs(e.clientY - this.clickPY) < 8;
      this.clickN = near && this.time - this.clickT < 0.5 ? this.clickN + 1 : 1;
      this.clickT = this.time;
      this.clickPX = e.clientX;
      this.clickPY = e.clientY;
      if (!e.shiftKey && this.clickN >= 2) {
        this.pending = null;
        if (this.clickN === 2) this.selectWordAt(pos);
        else this.selectBlockAt(pos);
        this.caretBias = "prev";
        // Keep dragging — the selection extends at the grabbed unit's
        // granularity (word for double-click, block for triple+).
        const sel = this.selRange();
        this.dragMode = this.clickN === 2 ? "word" : "block";
        this.dragRange = sel ? [{ ...sel[0] }, { ...sel[1] }] : null;
        this.dragging = true;
        this.blinkT = 0;
        return;
      }

      this.dragMode = "char";
      this.dragRange = null;
      this.dragging = true;
      this.pending = null;
      if (e.shiftKey && this.anchor === null) this.anchor = { ...this.caret };
      if (e.shiftKey) {
        this.caret = pos;
      } else {
        this.caret = pos;
        this.anchor = null;
      }
      this.caretBias = hit.bias;
      // A shift-click can't extend a title selection across the seam.
      if (this.anchor !== null && this.anchor.block === TITLE_BLOCK) this.anchor = null;
      this.blinkT = 0;
      this.goalX = null;
    }, 50));

    this.unsubs.push(bus.onDrag((_d, ctrl) => {
      if (!this.dragging && !this.scrollDrag) return;
      ctrl.stopPropagation();
    }, 50));

    this.unsubs.push(bus.onPointerMove((e, ctrl) => {
      e = this.loc(e);
      this.pointerX = e.clientX;
      this.pointerY = e.clientY;
      if (this.tableDragging) {
        ctrl.stopPropagation();
        const hit = this.hitTableAtSurface(e.clientX, e.clientY);
        if (hit && this.tableCaret) {
          if (this.tableDragStart && this.sameTableCell(this.tableDragStart, hit.pos)) {
            this.tableAnchor = { ...this.tableDragStart };
          } else {
            this.tableAnchor = null;
          }
          this.tableCaret = hit.pos;
          this.tableCaretBias = hit.bias;
          this.blinkT = 0;
        }
        this.dragX = e.clientX;
        this.dragY = e.clientY;
        return;
      }
      if (this.blockDrag) {
        ctrl.stopPropagation();
        this.dragX = e.clientX;
        this.dragY = e.clientY;
        const ins = this.blockInsertIndex(this.docY(e.clientY));
        if (ins !== this.blockDrag.insert) this.blockDrag.insert = ins;
        // Past the dead zone the drag is real — a tiny jiggle stays a click.
        if (ins !== this.blockDrag.src || Math.abs(e.clientY - this.blockDrag.downY) > 3) {
          this.blockDrag.moved = true;
        }
        return;
      }
      if (this.scrollDrag) {
        ctrl.stopPropagation();
        this.scrollActiveT = this.time;
        this.scrollbarJump(e.clientY);
        return;
      }
      if (!this.dragging) {
        // Gutter grip + menu hover tracking (block lookup is y-only so the
        // left margin counts toward its block).
        this.hoverBlock = this.blockAtY(e.clientX, e.clientY);
        this.gripHot = this.gripRect !== null && inside(e.clientX, e.clientY, this.gripRect);
        if (this.ctxMenu) this.ctxMenuHover(e.clientX, e.clientY);
        // Slash menu hover highlight.
        if (this.slash?.rect && inside(e.clientX, e.clientY, this.slash.rect)) {
          const idx = Math.floor((e.clientY - this.slash.rect.y - 6) / 30);
          if (idx >= 0 && idx < this.slash.items.length && idx !== this.slash.index) {
            this.slash.index = idx;
          }
        }
        return;
      }
      ctrl.stopPropagation();
      this.dragX = e.clientX;
      this.dragY = e.clientY;
      this.extendDragTo(e.clientX, e.clientY);
    }, 50));

    this.unsubs.push(bus.onPointerUp((_e, ctrl) => {
      this.scrollDrag = false;
      if (this.tableDragging) {
        ctrl.stopPropagation();
        this.tableDragging = false;
        this.tableDragStart = null;
        if (this.tableSelRange()) this.showTableToolbar();
        return;
      }
      if (this.blockDrag) {
        ctrl.stopPropagation();
        const bd = this.blockDrag;
        this.blockDrag = null;
        if (bd.moved && bd.insert !== bd.src && bd.insert !== bd.src + 1) {
          this.mutate("move");
          const [blk] = this.doc.blocks.splice(bd.src, 1);
          const ins = bd.insert > bd.src ? bd.insert - 1 : bd.insert;
          this.doc.blocks.splice(ins, 0, blk!);
          this.caret = { block: ins, offset: 0 };
          this.anchor = null;
          if (this.animationsOn) this.flashAnim = { block: blk!.id, t0: this.time };
          this.inserted();
        } else if (!bd.moved) {
          // Plain click on the grip → block action menu (AppFlowy parity).
          const g = this.gripRect;
          this.openCtxMenu(g ? g.x + g.w + 4 : 0, g ? g.y + 4 : 0, { block: bd.src, offset: 0 }, "block");
        }
        return;
      }
      if (this.dragging) ctrl.stopPropagation();
      this.dragging = false;
      this.dragMode = "char";
      this.dragRange = null;
      // Show the format toolbar whenever a selection settles — after a drag
      // or a double/triple-click word/block selection.
      if (this.anchor !== null && docCompare(this.anchor, this.caret) !== 0) {
        this.showToolbar();
      }
    }, -20));

    this.unsubs.push(bus.onWheel((e, ctrl) => {
      e = this.loc(e);
      if (this.exportDialog) { ctrl.stopPropagation(); return; }
      if (!inRect(e.clientX, e.clientY)) return;
      ctrl.stopPropagation();
      this.scrollTarget = clamp(this.scrollTarget + e.deltaY, 0, this.maxScroll());
      this.scrollActiveT = this.time;
      this.hideToolbar();
      this.ctxMenu = null;
    }, 50));

    this.unsubs.push(bus.onKeyDown((e, ctrl) => {
      if (this.blockDrag && e.key === "Escape") {
        this.blockDrag = null;
        ctrl.stopPropagation();
        return;
      }
      if (this.exportDialog && this.active) {
        if (this.handleExportDialogKey(e)) ctrl.stopPropagation();
        return;
      }
      if (!this.focused || !this.active) return;
      if (this.handleKey(e)) ctrl.stopPropagation();
    }, 50));
  }

  /** Doc-space y for a surface-space y (accounts for the title header). */
  private docY(sy: number): number {
    return sy - this.rect.y + this.scrollY - PAD_TOP - TITLE_H;
  }

  private hitAtSurface(sx: number, sy: number): { pos: DocPos; bias: LineBias } {
    if (!this.layout) return { pos: { block: 0, offset: 0 }, bias: "prev" };
    const dx = sx - this.rect.x - PAD_X;
    return this.layouter.posAtWithBias(this.layout, dx, this.docY(sy));
  }

  private tryToggleTodo(sx: number, sy: number): boolean {
    if (!this.layout) return false;
    const dx = sx - this.rect.x - PAD_X;
    const dy = this.docY(sy);
    if (dx < -26 || dx > -2) return false; // marker column only
    for (const line of this.layout.lines) {
      if (dy < line.y || dy >= line.y + line.height) continue;
      const b = this.doc.blocks[line.block];
      if (b?.kind === "todo" && line.blockFirst) {
        this.history.push(this.doc.blocks, this.caret, this.anchor, "toggle", this.titleText());
        b.checked = !b.checked;
        this.anchor = null;
        if (this.animationsOn) this.todoAnim = { block: b.id, checked: b.checked, t0: this.time };
        this.onChange?.();
        return true;
      }
      return false;
    }
    return false;
  }

  /** Scroll range bottom — content height plus padding, minus viewport. */
  private maxScroll(): number {
    return Math.max(0, (this.layout?.height ?? 0) + PAD_TOP + TITLE_H + PAD_BOTTOM - this.rect.h);
  }

  /** Map a pointer y to a scroll position (scrollbar drag). */
  private scrollbarJump(y: number): void {
    const trackH = this.rect.h - 8;
    const total = (this.layout?.height ?? 0) + PAD_TOP + TITLE_H + PAD_BOTTOM;
    const thumbH = Math.max(28, trackH * (this.rect.h / Math.max(total, 1)));
    const ratio = (y - this.rect.y - 4 - thumbH / 2) / Math.max(1, trackH - thumbH);
    this.scrollTarget = clamp(ratio * this.maxScroll(), 0, this.maxScroll());
  }

  /** Contiguous run of the char class at `offset` — word chars, whitespace,
   *  or punctuation — without crossing into neighbors. */
  private wordBounds(t: string, offset: number): [number, number] {
    const n = t.length;
    if (n === 0) return [0, 0];
    const clsOf = (c: string) => (/\w/.test(c) ? 1 : /\s/.test(c) ? 0 : 2);
    const at = Math.min(clamp(offset, 0, n), n - 1);
    const cls = clsOf(t[at]!);
    let lo = at, hi = at + 1;
    for (; lo > 0 && clsOf(t[lo - 1]!) === cls; lo--) {}
    for (; hi < n && clsOf(t[hi]!) === cls; hi++) {}
    return [lo, hi];
  }

  /** Word-class range at `pos` as doc positions (for word-granular drags). */
  private wordRangeAt(pos: DocPos): [DocPos, DocPos] {
    const b = this.blockOf(pos);
    const [lo, hi] = b ? this.wordBounds(blockText(b), pos.offset) : [0, 0];
    return [{ block: pos.block, offset: lo }, { block: pos.block, offset: hi }];
  }

  /** Whole-block range at `pos` as doc positions (for block-granular drags). */
  private blockRangeAt(pos: DocPos): [DocPos, DocPos] {
    const b = this.blockOf(pos);
    return [{ block: pos.block, offset: 0 },
      { block: pos.block, offset: b ? blockText(b).length : 0 }];
  }

  /** Double-click: select the word under the caret position. */
  private selectWordAt(pos: DocPos): void {
    const b = this.blockOf(pos);
    if (!b) return;
    if (blockText(b).length === 0) { this.caret = { block: pos.block, offset: 0 }; this.anchor = null; return; }
    const [lo, hi] = this.wordBounds(blockText(b), pos.offset);
    this.anchor = { block: pos.block, offset: lo };
    this.caret = { block: pos.block, offset: hi };
  }

  /** Triple-click: select the whole block's text. */
  private selectBlockAt(pos: DocPos): void {
    const b = this.blockOf(pos);
    if (!b) return;
    this.anchor = { block: pos.block, offset: 0 };
    this.caret = { block: pos.block, offset: blockText(b).length };
  }

  /** Extend the drag selection to a surface-space point. Char drags track
   *  the caret position directly; word/block drags snap both ends to unit
   *  boundaries — reversing across the grabbed unit flips the anchor to its
   *  far edge, and returning inside it restores the original selection. */
  private extendDragTo(sx: number, sy: number): void {
    // A drag that started in the title stays in the title — selections
    // never span the title/body seam.
    if (this.caret.block === TITLE_BLOCK) {
      if (this.anchor === null) this.anchor = { ...this.caret };
      this.caret = { block: TITLE_BLOCK, offset: this.titleOffsetAtX(sx - this.rect.x - PAD_X) };
      return;
    }
    const hit = this.hitAtSurface(sx, sy);
    const pos = hit.pos;
    if (this.dragMode !== "char" && this.dragRange) {
      const [lo, hi] = this.dragRange;
      if (docCompare(pos, lo) >= 0 && docCompare(pos, hi) <= 0) {
        this.anchor = { ...lo };
        this.caret = { ...hi };
        this.caretBias = "prev";
        return;
      }
      const [ulo, uhi] = this.dragMode === "word" ? this.wordRangeAt(pos) : this.blockRangeAt(pos);
      if (docCompare(pos, lo) < 0) {
        this.anchor = { ...hi };
        this.caret = ulo;
        this.caretBias = "next";
      } else {
        this.anchor = { ...lo };
        this.caret = uhi;
        this.caretBias = "prev";
      }
      return;
    }
    if (this.anchor === null) this.anchor = { ...this.caret };
    this.caret = pos;
    this.caretBias = hit.bias;
  }

  // ── Context menu + block drag ────────────────────────────────────────────

  /** Normalized [lo, hi] selection, or null when collapsed/no selection. */
  private selRange(): [DocPos, DocPos] | null {
    if (this.anchor === null || docCompare(this.anchor, this.caret) === 0) return null;
    return docCompare(this.anchor, this.caret) <= 0
      ? [this.anchor, this.caret] : [this.caret, this.anchor];
  }

  /** Block index under a surface-space point (vertical only — the gutter
   *  margin counts toward its block). -1 outside the doc column. */
  private blockAtY(sx: number, sy: number): number {
    if (!this.layout || !this.active) return -1;
    if (sx < this.rect.x || sx > this.rect.x + this.rect.w ||
      sy < this.rect.y || sy > this.rect.y + this.rect.h) return -1;
    const dy = this.docY(sy);
    if (dy < 0) return -1;
    const lbs = this.layout.blocks;
    for (let i = 0; i < lbs.length; i++) {
      const lb = lbs[i]!;
      if (dy < lb.y + lb.height) return lb.block;
    }
    return lbs.length ? lbs[lbs.length - 1]!.block : -1;
  }

  /** Insertion slot for a block drop at doc-space y — the index the dragged
   *  block would occupy (0..blocks.length). */
  private blockInsertIndex(dy: number): number {
    const lbs = this.layout?.blocks ?? [];
    for (let i = 0; i < lbs.length; i++) {
      const lb = lbs[i]!;
      if (dy < lb.y + lb.height / 2) return i;
    }
    return lbs.length;
  }

  /** Doc-space y of the boundary where an insert at `idx` would land —
   *  the midpoint of the gap between the neighboring blocks. */
  private insertLineY(idx: number): number {
    const lbs = this.layout?.blocks ?? [];
    if (lbs.length === 0) return 0;
    if (idx <= 0) return lbs[0]!.y - 5;
    if (idx >= lbs.length) return lbs[lbs.length - 1]!.y + lbs[lbs.length - 1]!.height + 5;
    const prev = lbs[idx - 1]!;
    return (prev.y + prev.height + lbs[idx]!.y) / 2;
  }

  /** Link under a doc position, if any — never inside codeblocks, nor inside
   *  an inline-code span (those ranges don't draw link styling either). */
  private linkAtPos(pos: DocPos): DocLink | null {
    const b = this.doc.blocks[pos.block];
    if (!b || b.kind === "codeblock") return null;
    const link = docLinkAt(blockText(b), pos.offset);
    if (!link) return null;
    let off = 0;
    for (const s of b.spans) {
      const e = off + s.text.length;
      if (pos.offset > off && pos.offset <= e) return s.style.code ? null : link;
      off = e;
    }
    return link;
  }

  private tableLinkAt(pos: TablePos): DocLink | null {
    const cell = this.tableCellAt(pos);
    if (!cell) return null;
    const link = docLinkAt(spansText(cell.spans), pos.offset);
    if (!link) return null;
    let off = 0;
    for (const span of cell.spans) {
      const end = off + span.text.length;
      if (pos.offset > off && pos.offset <= end) return span.style.code ? null : link;
      off = end;
    }
    return link;
  }

  /** Follow a link: wiki targets open a doc page, URLs hand off to the OS. */
  private followLink(link: DocLink): void {
    if (link.kind === "url") { downdraft.openExternal(link.target); return; }
    openPageByTitle(link.target);
  }

  private openCtxMenu(x: number, y: number, pos: DocPos, mode: "text" | "block", tablePos?: TablePos): void {
    const hasSel = tablePos ? this.tableSelRange() !== null : this.selRange() !== null;
    const link = mode === "text" ? (tablePos ? this.tableLinkAt(tablePos) : this.linkAtPos(pos)) : null;
    let rows: MenuRow[];
    if (tablePos) {
      const table = tableOf(this.doc.blocks[tablePos.block]);
      rows = [
        ...(link ? [
          { id: "openLink", label: "Open link", hint: link.target } satisfies MenuRow,
          { sep: true } satisfies MenuRow,
        ] : []),
        { id: "cut", label: "Cut", hint: "Ctrl+X", disabled: !hasSel },
        { id: "copy", label: "Copy", hint: "Ctrl+C", disabled: !hasSel },
        { id: "paste", label: "Paste", hint: "Ctrl+V" },
        { sep: true },
        { id: "rowOps", label: "Row", hint: "›" },
        { id: "colOps", label: "Column", hint: "›" },
        { sep: true },
        { id: "styleOps", label: "Table style", hint: "›" },
        { id: "colorHeader", label: "Header background…" },
        { id: "colorBody", label: "Body background…" },
        { id: "colorCell", label: "Cell background…" },
        { id: "colorBorder", label: "Border color…" },
        { id: "freezeHeader", label: "Freeze header row", hint: table?.freezeHeader ? "✓" : undefined },
        { sep: true },
        { id: "duplicate", label: "Duplicate table" },
        { id: "delete", label: "Delete table" },
      ];
    } else {
      rows = mode === "text" ? [
        ...(link ? [
          { id: "openLink", label: "Open link", hint: link.target } satisfies MenuRow,
          { sep: true } satisfies MenuRow,
        ] : []),
        { id: "cut", label: "Cut", hint: "Ctrl+X", disabled: !hasSel },
        { id: "copy", label: "Copy", hint: "Ctrl+C", disabled: !hasSel },
        { id: "paste", label: "Paste", hint: "Ctrl+V" },
        { sep: true },
        { id: "turn", label: "Turn into", hint: "›" },
        { sep: true },
        { id: "duplicate", label: "Duplicate" },
        { id: "delete", label: "Delete" },
        { sep: true },
        { id: "export", label: "Export" },
      ] : [
        { id: "turn", label: "Turn into", hint: "›" },
        { sep: true },
        { id: "insertBelow", label: "Insert below" },
        { id: "duplicate", label: "Duplicate" },
        { id: "moveUp", label: "Move up", hint: "Ctrl+⇧↑", disabled: pos.block === 0 },
        { id: "moveDown", label: "Move down", hint: "Ctrl+⇧↓", disabled: pos.block >= this.doc.blocks.length - 1 },
        { sep: true },
        { id: "delete", label: "Delete" },
        { sep: true },
        { id: "export", label: "Export" },
      ];
    }
    // Initial highlight lands on the first actionable row.
    let index = 0;
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i]!;
      if (!("sep" in r) && !r.disabled) { index = i; break; }
    }
    this.ctxMenu = {
      rows, index, rect: null, subOpen: false, subKind: null, subIndex: 0, subRect: null,
      pos, tablePos, link: link ?? undefined, x, y, t0: this.time,
    };
    this.slash = null;
    this.hideToolbar();
  }

  private menuRowTop(m: CtxMenuState, i: number): number {
    let y = (m.rect?.y ?? m.y) + MENU_PAD;
    for (let k = 0; k < i; k++) y += "sep" in m.rows[k]! ? MENU_SEP_H : MENU_ROW_H;
    return y;
  }

  private menuRowAt(m: CtxMenuState, py: number): number {
    if (!m.rect) return -1;
    let y = m.rect.y + MENU_PAD;
    for (let i = 0; i < m.rows.length; i++) {
      const h = "sep" in m.rows[i]! ? MENU_SEP_H : MENU_ROW_H;
      if (py >= y && py < y + h) return i;
      y += h;
    }
    return -1;
  }

  private openSubmenu(m: CtxMenuState, row: number): void {
    m.subOpen = true;
    m.subKind = this.subKindForRow(m.rows[row]);
    m.subIndex = 0;
    m.index = row;
  }

  /** Root rows carrying a cascade. */
  private subKindForRow(row: MenuRow | undefined): CtxMenuState["subKind"] {
    if (!row || "sep" in row) return null;
    if (row.id === "turn") return "turn";
    if (row.id === "rowOps") return "row";
    if (row.id === "colOps") return "column";
    if (row.id === "styleOps") return "style";
    return null;
  }

  /** Entries of the currently open cascade. Ids either route back through
   *  ctxAction (structure ops, style presets) or are handled specially
   *  ("turn", exact alignment). */
  private submenuEntries(m: CtxMenuState): { id: string; label: string; chip?: Rgba; dot?: boolean; disabled?: boolean }[] {
    const tp = m.tablePos;
    const table = tp ? tableOf(this.doc.blocks[tp.block]) : null;
    if (m.subKind === "turn") {
      const curKind = this.doc.blocks[clamp(m.pos.block, 0, Math.max(0, this.doc.blocks.length - 1))]?.kind;
      return TURN_INTO_ITEMS.map(item => ({ id: `turn:${item.kind}`, label: item.label, dot: item.kind === curKind }));
    }
    if (m.subKind === "row") {
      const row = tp?.row ?? 0;
      const rows = table?.rows.length ?? 1;
      return [
        { id: "insertRowAbove", label: "Insert row above" },
        { id: "insertRowBelow", label: "Insert row below" },
        { id: "moveRowUp", label: "Move row up", disabled: row <= 0 },
        { id: "moveRowDown", label: "Move row down", disabled: row >= rows - 1 },
        { id: "deleteRow", label: "Delete row", disabled: rows <= 1 },
      ];
    }
    if (m.subKind === "column") {
      const col = tp?.col ?? 0;
      const cols = table?.rows[0]?.length ?? 1;
      const align = table?.align[col] ?? "left";
      return [
        { id: "insertColumnLeft", label: "Insert column left" },
        { id: "insertColumnRight", label: "Insert column right" },
        { id: "moveColumnLeft", label: "Move column left", disabled: col <= 0 },
        { id: "moveColumnRight", label: "Move column right", disabled: col >= cols - 1 },
        { id: "align:left", label: "Align left", dot: align === "left" },
        { id: "align:center", label: "Align center", dot: align === "center" },
        { id: "align:right", label: "Align right", dot: align === "right" },
        { id: "deleteColumn", label: "Delete column", disabled: cols <= 1 },
      ];
    }
    if (m.subKind === "style") {
      const theme = this.theme;
      const preview = (preset: TableStylePreset): Rgba => {
        const c = resolveTableColors({ rows: [], align: [], style: preset }, theme);
        return c.headerBg ?? [theme.divider[0], theme.divider[1], theme.divider[2], 0.35];
      };
      const cur = table?.style ?? "default";
      return (["default", "good", "bad", "neutral", "clear"] as TableStylePreset[]).map(preset => ({
        id: `style:${preset}`,
        label: preset[0]!.toUpperCase() + preset.slice(1),
        chip: preview(preset),
        dot: cur === preset,
      }));
    }
    return [];
  }

  private activateSubmenuEntry(m: CtxMenuState, index: number): void {
    if (m.subKind === "turn") {
      const item = TURN_INTO_ITEMS[index];
      if (item) this.applyTurnInto(item.kind);
      return;
    }
    const entry = this.submenuEntries(m)[index];
    if (!entry || entry.disabled) return;
    this.ctxAction(entry.id);
  }

  private ctxMenuHover(x: number, y: number): void {
    const m = this.ctxMenu;
    if (!m) return;
    if (m.subOpen && m.subRect && inside(x, y, m.subRect)) {
      const count = this.submenuEntries(m).length;
      const idx = Math.floor((y - m.subRect.y - MENU_PAD) / MENU_ROW_H);
      if (idx >= 0 && idx < count) m.subIndex = idx;
      return;
    }
    if (m.rect && inside(x, y, m.rect)) {
      const hit = this.menuRowAt(m, y);
      if (hit < 0) return;
      m.index = hit;
      const row = m.rows[hit]!;
      // Hovering a cascade row opens its submenu; anything else closes it.
      const kind = this.subKindForRow(row);
      m.subOpen = kind !== null;
      m.subKind = kind;
      if (m.subOpen) m.subIndex = Math.min(m.subIndex, this.submenuEntries(m).length - 1);
    }
  }

  private ctxAction(id: string): void {
    const m = this.ctxMenu;
    this.ctxMenu = null;
    if (!m) return;
    const target = clamp(m.pos.block, 0, Math.max(0, this.doc.blocks.length - 1));
    // Parameterized cascade entries — `style:<preset>` and `align:<dir>`.
    if (id.startsWith("style:") || id.startsWith("align:")) {
      const tp = m.tablePos;
      const table = tp ? tableOf(this.doc.blocks[tp.block]) : null;
      if (!tp || !table) return;
      this.mutate("table-style");
      if (id.startsWith("style:")) {
        const preset = id.slice(6) as TableStylePreset;
        if (preset === "default") delete table.style;
        else table.style = preset;
      } else {
        table.align[tp.col] = id.slice(6) as "left" | "center" | "right";
      }
      this.inserted();
      return;
    }
    switch (id) {
      case "openLink": if (m.link) {
        if (m.link.kind === "url") this.followLink(m.link);
        else openPageByTitle(m.link.target, { pin: true });
      } return;
      case "cut": this.copy(true); return;
      case "copy": this.copy(false); return;
      case "paste": this.paste(); return;
      case "insertRowAbove": case "insertRowBelow":
      case "insertColumnLeft": case "insertColumnRight":
      case "deleteRow": case "deleteColumn": {
        const tp = m.tablePos;
        const table = tp ? tableOf(this.doc.blocks[tp.block]) : null;
        if (!tp || !table) return;
        this.mutate("table-structure");
        let row = tp.row;
        let col = tp.col;
        if (id === "insertRowAbove") insertTableRow(table, row);
        else if (id === "insertRowBelow") insertTableRow(table, row + 1);
        else if (id === "insertColumnLeft") insertTableColumn(table, col);
        else if (id === "insertColumnRight") insertTableColumn(table, col + 1);
        else if (id === "deleteRow") {
          deleteTableRow(table, row);
          row = Math.min(row, table.rows.length - 1);
          // Row 0 is the markdown header row. When the old header is deleted
          // the promoted row takes over that presentation instead of staying
          // visually body-weight until the next markdown round-trip.
          if (tp.row === 0) {
            table.rows[0]?.forEach(cell => cell.spans.forEach(sp => {
              if ((sp.style.weight ?? 400) < 700) sp.style.weight = 700;
            }));
          }
        } else if (id === "deleteColumn") {
          deleteTableColumn(table, col);
          col = Math.min(col, (table.rows[0]?.length ?? 1) - 1);
        }
        if (id === "insertRowBelow") row++;
        if (id === "insertColumnRight") col++;
        const next = this.clampTablePos({ block: tp.block, row, col, offset: 0 });
        if (next) this.activateTable(next);
        this.inserted();
        return;
      }
      case "moveRowUp": case "moveRowDown":
      case "moveColumnLeft": case "moveColumnRight": {
        const tp = m.tablePos;
        const table = tp ? tableOf(this.doc.blocks[tp.block]) : null;
        if (!tp || !table) return;
        this.mutate("table-structure");
        let row = tp.row;
        let col = tp.col;
        if (id === "moveRowUp") { moveTableRow(table, row, -1); row--; }
        else if (id === "moveRowDown") { moveTableRow(table, row, 1); row++; }
        else if (id === "moveColumnLeft") { moveTableColumn(table, col, -1); col--; }
        else { moveTableColumn(table, col, 1); col++; }
        // The caret follows the moved content so repeated invocations keep
        // shifting the same row/column.
        const next = this.clampTablePos({ block: tp.block, row, col, offset: tp.offset });
        if (next) this.activateTable(next, "prev", this.tableAnchor !== null);
        this.inserted();
        return;
      }
      case "freezeHeader": {
        const tp = m.tablePos;
        const table = tp ? tableOf(this.doc.blocks[tp.block]) : null;
        if (!tp || !table) return;
        this.mutate("table-style");
        if (table.freezeHeader) delete table.freezeHeader;
        else table.freezeHeader = true;
        this.inserted();
        return;
      }
      case "colorHeader": case "colorBody": case "colorCell": case "colorBorder": {
        const tp = m.tablePos;
        if (!tp) return;
        const target = id === "colorHeader" ? "headerBg"
          : id === "colorBody" ? "bodyBg"
          : id === "colorCell" ? "cellBg" : "border";
        this.tableTonePop = {
          target: target as "headerBg" | "bodyBg" | "cellBg" | "border",
          tablePos: { ...tp },
          rect: null, cells: [],
          x: m.x, y: m.y, t0: this.time,
        };
        return;
      }
      case "export": this.openExportDialog(); return;
      case "delete": {
        if (this.selRange()) { this.deleteSelection(); return; }
        this.mutate("delete");
        if (this.tableCaret?.block === target) this.clearTableEdit();
        if (this.doc.blocks.length <= 1) {
          // Last block — clear it rather than leaving an empty document.
          const b = this.doc.blocks[0];
          if (b) { b.kind = "paragraph"; b.spans = []; delete b.lang; delete b.checked; delete b.num; delete b.table; }
          this.caret = { block: 0, offset: 0 };
        } else {
          this.doc.blocks.splice(target, 1);
          this.caret = { block: Math.min(target, this.doc.blocks.length - 1), offset: 0 };
        }
        this.anchor = null;
        this.inserted();
        return;
      }
      case "duplicate": {
        const b = this.doc.blocks[target];
        if (!b) return;
        this.mutate("duplicate");
        const clone: Block = {
          id: newBlockId(), kind: b.kind,
          spans: b.spans.map(s => ({ text: s.text, style: { ...s.style } })),
        };
        cloneBlockPayload(b, clone);
        this.doc.blocks.splice(target + 1, 0, clone);
        this.caret = { block: target + 1, offset: this.caret.block === target ? this.caret.offset : 0 };
        this.anchor = null;
        if (m.tablePos?.block === target && clone.kind === "table") {
          const pos = this.clampTablePos({
            block: target + 1, row: m.tablePos.row, col: m.tablePos.col,
            offset: m.tablePos.offset,
          });
          if (pos) this.activateTable(pos);
        }
        this.inserted();
        return;
      }
      case "insertBelow": {
        this.mutate("insert");
        this.doc.blocks.splice(target + 1, 0, { id: newBlockId(), kind: "paragraph", spans: [] });
        this.caret = { block: target + 1, offset: 0 };
        this.anchor = null;
        this.inserted();
        return;
      }
      case "moveUp": case "moveDown": {
        this.caret = { block: target, offset: 0 };
        this.anchor = null;
        this.moveBlock(id === "moveUp" ? -1 : 1);
        return;
      }
    }
  }

  /** Apply a block kind ("Turn into") — to the selection's span of blocks
   *  when one exists, else the block the menu was invoked on. */
  private applyTurnInto(kind: BlockKind): void {
    const m = this.ctxMenu;
    this.ctxMenu = null;
    const sel = this.selRange();
    const a = sel ? sel[0].block : clamp(m?.pos.block ?? 0, 0, Math.max(0, this.doc.blocks.length - 1));
    const b = sel ? sel[1].block : a;
    this.mutate("format");
    for (let i = a; i <= b; i++) {
      const blk = this.doc.blocks[i];
      if (!blk) continue;
      if (blk.kind === "table" && kind !== "table" && blk.table) {
        // Turning a table back into prose preserves its contents as readable
        // pipe-separated rows rather than silently dropping the cells.
        const text = blk.table.rows.map(row =>
          row.map(cell => spansText(cell.spans)).join(" | ")).join("\n");
        blk.spans = text ? [{ text, style: {} }] : [];
      }
      blk.kind = kind;
      if (kind !== "table") delete blk.table;
      if (kind === "todo") blk.checked = false;
      if (kind === "number") blk.num = 1;
      if (kind === "codeblock" && !blk.lang) blk.lang = "ts";
      if (kind === "divider") blk.spans = [];
      if (this.animationsOn) this.flashAnim = { block: blk.id, t0: this.time };
    }
    if (this.tableCaret && this.tableCaret.block >= a && this.tableCaret.block <= b) this.clearTableEdit();
    this.anchor = null;
    const cb = this.blockOf(this.caret);
    if (cb) this.caret = { ...this.caret, offset: Math.min(this.caret.offset, blockText(cb).length) };
    this.inserted();
  }

  /** Move the caret's block one slot (Ctrl+Shift+Arrow / menu). */
  private moveBlock(dir: -1 | 1): void {
    const i = this.caret.block;
    const j = i + dir;
    if (i < 0 || i >= this.doc.blocks.length || j < 0 || j >= this.doc.blocks.length) return;
    this.mutate("move");
    const [blk] = this.doc.blocks.splice(i, 1);
    this.doc.blocks.splice(j, 0, blk!);
    this.caret = { ...this.caret, block: j };
    this.anchor = null;
    this.inserted();
  }

  // ── Editing ─────────────────────────────────────────────────────────────

  private blockOf(pos: DocPos): Block | undefined {
    return this.doc.blocks[clamp(pos.block, 0, Math.max(0, this.doc.blocks.length - 1))];
  }

  // ── Table cell editing ───────────────────────────────────────────────────

  private tableLayoutAt(block: number): TableLayout | null {
    return this.layout?.tables.find(t => t.block === block) ?? null;
  }

  private tableCellAt(pos: TablePos): TableCell | null {
    const table = tableOf(this.doc.blocks[pos.block]);
    return table?.rows[pos.row]?.[pos.col] ?? null;
  }

  private tableShape(pos: TablePos): { rows: number; cols: number } | null {
    const table = tableOf(this.doc.blocks[pos.block]);
    if (!table) return null;
    return { rows: table.rows.length, cols: table.rows[0]?.length ?? table.align.length };
  }

  private clampTablePos(pos: TablePos): TablePos | null {
    const shape = this.tableShape(pos);
    if (!shape) return null;
    const row = clamp(pos.row, 0, shape.rows - 1);
    const col = clamp(pos.col, 0, shape.cols - 1);
    const cell = this.tableCellAt({ ...pos, row, col });
    return { block: pos.block, row, col, offset: clamp(pos.offset, 0, cell ? cellLength(cell) : 0) };
  }

  private clearTableEdit(): void {
    this.tableCaret = null;
    this.tableAnchor = null;
    this.tableDragging = false;
    this.tableGoalX = null;
  }

  private activateTable(pos: TablePos, bias: LineBias = "prev", keepAnchor = false): void {
    const cp = this.clampTablePos(pos);
    if (!cp) return;
    this.tableCaret = cp;
    this.tableCaretBias = bias;
    if (!keepAnchor) this.tableAnchor = null;
    this.caret = { block: cp.block, offset: 0 };
    this.anchor = null;
    this.slash = null;
    this.focused = true;
    this.blinkT = 0;
    this.goalX = null;
  }

  private activateTableEnd(block: number): boolean {
    const table = tableOf(this.doc.blocks[block]);
    if (!table) return false;
    const row = table.rows.length - 1;
    const col = (table.rows[row]?.length ?? table.align.length) - 1;
    const cell = table.rows[row]?.[col];
    this.activateTable({
      block, row, col,
      offset: cell ? cellLength(cell) : 0,
    });
    return true;
  }

  private deactivateTable(pos?: DocPos): void {
    const block = this.tableCaret?.block;
    this.clearTableEdit();
    if (pos) this.caret = pos;
    else if (block !== undefined) this.caret = { block, offset: 0 };
    this.anchor = null;
    this.hideToolbar();
    this.blinkT = 0;
  }

  private enterTableBlock(block: number, dir: -1 | 1, goalX?: number): boolean {
    const table = tableOf(this.doc.blocks[block]);
    if (!table) return false;
    const rows = table.rows.length;
    const cols = table.rows[0]?.length ?? table.align.length;
    const row = dir > 0 ? 0 : rows - 1;
    let col = dir > 0 ? 0 : cols - 1;
    // Vertical entry preserves the caret's horizontal goal by choosing the
    // nearest column; horizontal entry deliberately starts at the edge cell.
    if (goalX !== undefined) {
      const grid = this.tableLayoutAt(block);
      if (grid) {
        let best = Infinity;
        let x = 0;
        for (let c = 0; c < cols; c++) {
          const w = grid.colWidths[c] ?? 0;
          const d = Math.abs(goalX - (x + w / 2));
          if (d < best) { best = d; col = c; }
          x += w;
        }
      }
    }
    const cell = table.rows[row]?.[col];
    this.activateTable({
      block, row, col,
      offset: dir > 0 ? 0 : cell ? cellLength(cell) : 0,
    }, dir > 0 ? "next" : "prev");
    return true;
  }

  private sameTableCell(a: TablePos, b: TablePos): boolean {
    return a.block === b.block && a.row === b.row && a.col === b.col;
  }

  /** Normalized in-cell selection. Selections intentionally do not span
   *  cells yet — crossing a cell boundary collapses the anchor and moves the
   *  caret, which keeps editing/copy semantics unambiguous. */
  private tableSelRange(): [TablePos, TablePos] | null {
    if (!this.tableCaret || !this.tableAnchor) return null;
    if (!this.sameTableCell(this.tableCaret, this.tableAnchor)) return null;
    if (this.tableCaret.offset === this.tableAnchor.offset) return null;
    return this.tableAnchor.offset <= this.tableCaret.offset
      ? [this.tableAnchor, this.tableCaret]
      : [this.tableCaret, this.tableAnchor];
  }

  private extendTableSelection(extend: boolean): void {
    this.pending = null;
    if (extend) {
      if (!this.tableAnchor && this.tableCaret) this.tableAnchor = { ...this.tableCaret };
    } else {
      this.tableAnchor = null;
      this.hideToolbar();
    }
  }

  private tableCellLayout(pos: TablePos): { table: TableLayout; cell: TableCellLayout } | null {
    const table = this.tableLayoutAt(pos.block);
    const cell = table?.cells.find(c => c.row === pos.row && c.col === pos.col);
    return table && cell ? { table, cell } : null;
  }

  /** Normal carets parked on a table block are structural (after Escape or
   *  a fresh page load), not cell carets. The table occupies one very tall
   *  placeholder line, so the ordinary line-derived caret would paint as a
   *  full-height stripe; show a normal text-height caret at the grid corner
   *  instead. */
  private structuralTableCaretRect(block: number): { x: number; y: number; h: number } {
    const table = this.tableLayoutAt(block);
    if (!table) return { x: 0, y: 0, h: 20 };
    return { x: 0, y: table.y + TABLE_CELL_PAD_Y, h: 20 };
  }

  /** Caret geometry in document-column coordinates (same space the ordinary
   *  layouter reports). Padding is included here so rendering/scroll logic
   *  can treat table and prose carets uniformly. */
  private tableCaretRect(pos: TablePos, bias: LineBias = "prev"): { x: number; y: number; h: number } {
    const found = this.tableCellLayout(pos);
    if (!found) return { x: 0, y: 0, h: 20 };
    const r = this.layouter.caretRect(found.cell.layout, { block: 0, offset: pos.offset }, bias);
    return {
      x: found.cell.x + TABLE_CELL_PAD_X + r.x,
      y: found.table.y + found.cell.y + TABLE_CELL_PAD_Y + r.y,
      h: r.h,
    };
  }

  /** Cell hit from table-local content coordinates — shared by the normal
   *  doc-space path and the pinned frozen header's screen-space strip. */
  private hitTableCell(table: TableLayout, cell: TableCellLayout, lx: number, lyContent: number): TableHit | null {
    let contentH = 0;
    cell.layout.lines.forEach(line => { contentH = Math.max(contentH, line.y + line.height); });
    const ly = clamp(lyContent, 0, Math.max(0, contentH - 0.01));
    const hit = this.layouter.posAtWithBias(cell.layout, lx, ly);
    const pos = this.clampTablePos({
      block: table.block, row: cell.row, col: cell.col, offset: hit.pos.offset,
    });
    return pos ? { table, cell, pos, bias: hit.bias } : null;
  }

  private hitTableAtSurface(sx: number, sy: number): TableHit | null {
    if (!this.layout) return null;
    const dx = sx - this.rect.x - PAD_X;
    const dy = this.docY(sy);
    for (const table of this.layout.tables) {
      // The pinned frozen header floats in screen space — a click inside its
      // strip targets row-0 cells before any doc-space row beneath it.
      const pin = this.pinnedHeaderRect(table);
      if (pin && sy >= pin.y && sy <= pin.y + pin.h && sx >= pin.x && sx <= pin.x + pin.w) {
        let x = 0;
        for (let c = 0; c < table.colWidths.length; c++) {
          const w = table.colWidths[c]!;
          if (dx >= x && dx <= x + w) {
            const cell = table.cells.find(cc => cc.row === 0 && cc.col === c);
            if (cell) {
              const hit = this.hitTableCell(table, cell,
                dx - cell.x - TABLE_CELL_PAD_X, sy - pin.y - TABLE_CELL_PAD_Y);
              if (hit) return hit;
            }
            break;
          }
          x += w;
        }
      }
      if (dx < 0 || dx > table.width || dy < table.y || dy > table.y + table.height) continue;
      for (const cell of table.cells) {
        const cy0 = table.y + cell.y;
        if (dx < cell.x || dx > cell.x + cell.w || dy < cy0 || dy > cy0 + cell.h) continue;
        const hit = this.hitTableCell(table, cell,
          dx - cell.x - TABLE_CELL_PAD_X, dy - cy0 - TABLE_CELL_PAD_Y);
        if (hit) return hit;
      }
      // Inside the table frame but outside a reconstructed cell (should only
      // happen for malformed content) — target the first cell.
      const first = table.cells[0];
      if (first) {
        const pos = this.clampTablePos({ block: table.block, row: first.row, col: first.col, offset: 0 });
        if (pos) return { table, cell: first, pos, bias: "prev" };
      }
    }
    return null;
  }

  private insertTableRaw(text: string, styled = true): void {
    if (!this.tableCaret || !text) return;
    const cp = this.clampTablePos(this.tableCaret);
    if (!cp) { this.clearTableEdit(); return; }
    this.tableCaret = cp;
    const cell = this.tableCellAt(cp);
    if (!cell) return;
    if (this.tableSelRange()) this.deleteTableSelection(false);
    const start = cp.offset;
    if (cell.spans.length === 0) {
      cell.spans.push({
        text,
        style: { ...FALLBACK_STYLE, ...(cp.row === 0 ? { weight: 700 } : {}) },
      });
    } else {
      let off = 0;
      for (let i = 0; i < cell.spans.length; i++) {
        const sp = cell.spans[i]!;
        if (cp.offset <= off + sp.text.length || i === cell.spans.length - 1) {
          const inner = clamp(cp.offset - off, 0, sp.text.length);
          sp.text = sp.text.slice(0, inner) + text + sp.text.slice(inner);
          break;
        }
        off += sp.text.length;
      }
    }
    const ps = styled ? this.pendingStyle() : null;
    if (ps) styleRange(cell, start, start + text.length, ps);
    this.tableCaret = { ...cp, offset: start + text.length };
  }

  /** Cell-local equivalent of checkInlineMarkdown — `**x**` + space/punct
   *  collapses markers into real styled spans inside the active cell. */
  private checkTableInlineMarkdown(): void {
    if (!this.tableCaret) return;
    const cell = this.tableCellAt(this.tableCaret);
    if (!cell) return;
    const text = spansText(cell.spans);
    const scan = text.slice(0, this.tableCaret.offset - 1);
    const m = matchInlineShortcut(scan);
    if (!m) return;
    const markerLen = inlineMarkerLen(scan);
    const innerStart = m.start + markerLen;
    const innerEnd = m.end - markerLen;
    if (innerStart >= innerEnd) return;
    spliceSpans(cell, innerEnd, markerLen);
    spliceSpans(cell, m.start, markerLen);
    styleRange(cell, m.start, innerEnd - markerLen, m.style);
    this.tableCaret = { ...this.tableCaret, offset: this.tableCaret.offset - markerLen * 2 };
  }

  private insertTableText(text: string): void {
    if (!this.tableCaret || !text) return;
    this.mutate("type");
    for (let i = 0; i < text.length; i++) {
      const ch = text[i]!;
      if (ch === "\n") this.tableEnter(false);
      else {
        this.insertTableRaw(ch);
        if (ch === " " || /^[.,;:!?)]$/.test(ch)) this.checkTableInlineMarkdown();
      }
    }
    this.inserted();
  }

  /** Insert already styled inline spans at the table caret (rich paste). */
  private insertTableSpans(spans: { text: string; patch?: Partial<TextStyle>; style?: SpanStyle }[]): void {
    if (!this.tableCaret) return;
    this.mutate("paste");
    spans.forEach(src => {
      const cell = this.tableCellAt(this.tableCaret!);
      if (!cell || !src.text) return;
      const start = this.tableCaret!.offset;
      this.insertTableRaw(src.text, false);
      const patch = src.style ?? src.patch;
      if (patch) styleRange(cell, start, start + src.text.length, patch);
    });
    this.inserted();
  }

  private deleteTableSelection(mutate = true): boolean {
    const sel = this.tableSelRange();
    if (!sel) return false;
    if (mutate) this.mutate("delete");
    const [a, b] = sel;
    const cell = this.tableCellAt(a);
    if (!cell) return false;
    spliceSpans(cell, a.offset, b.offset - a.offset);
    this.tableCaret = { ...a };
    this.tableAnchor = null;
    return true;
  }

  private stepTableCell(pos: TablePos, dir: -1 | 1): TablePos | null {
    const shape = this.tableShape(pos);
    if (!shape) return null;
    const index = pos.row * shape.cols + pos.col + dir;
    if (index < 0 || index >= shape.rows * shape.cols) return null;
    const row = Math.floor(index / shape.cols);
    const col = index % shape.cols;
    const probe = this.clampTablePos({ block: pos.block, row, col, offset: 0 });
    if (!probe) return null;
    const cell = this.tableCellAt(probe);
    return { ...probe, offset: dir < 0 && cell ? cellLength(cell) : 0 };
  }

  private tableEnter(addRowAtEnd = true): void {
    if (!this.tableCaret) return;
    const pos = this.tableCaret;
    const shape = this.tableShape(pos);
    if (!shape) return;
    let row = pos.row + 1;
    if (row >= shape.rows) {
      if (!addRowAtEnd) return;
      this.mutate("table-row");
      const table = tableOf(this.doc.blocks[pos.block]);
      if (!table) return;
      insertTableRow(table, table.rows.length);
      row = table.rows.length - 1;
    }
    this.tableCaret = { block: pos.block, row, col: pos.col, offset: 0 };
    this.tableAnchor = null;
    this.tableCaretBias = "prev";
    this.tableGoalX = null;
  }

  private moveTableCellStep(dir: -1 | 1, shift: boolean): void {
    if (!this.tableCaret) return;
    this.extendTableSelection(shift);
    const next = this.stepTableCell(this.tableCaret, dir);
    if (!next) {
      // At the far end, Tab creates another row; plain arrows leave the
      // table instead of trapping the caret inside structure.
      this.deactivateTable();
      return;
    }
    if (!this.sameTableCell(next, this.tableCaret)) this.tableAnchor = shift ? this.tableAnchor : null;
    this.tableCaret = next;
    this.tableCaretBias = dir < 0 ? "next" : "prev";
    this.tableGoalX = null;
    this.blinkT = 0;
  }

  private moveTableHorizontal(dir: -1 | 1, shift: boolean): void {
    if (!this.tableCaret) return;
    this.extendTableSelection(shift);
    const pos = this.tableCaret;
    const cell = this.tableCellAt(pos);
    if (!cell) return;
    const len = cellLength(cell);
    let offset = pos.offset + dir;
    if (offset >= 0 && offset <= len) {
      const text = spansText(cell.spans);
      if (offset > 0 && offset < len && isLowSurrogate(text.charCodeAt(offset)) && isHighSurrogate(text.charCodeAt(offset - 1))) {
        offset += dir;
      }
      this.tableCaret = { ...pos, offset: clamp(offset, 0, len) };
      this.tableCaretBias = dir < 0 ? "next" : "prev";
    } else {
      const next = this.stepTableCell(pos, dir);
      if (!next) {
        this.deactivateTable();
        this.moveCaret(dir, false);
        return;
      }
      // Cross-cell selections are deliberately unsupported for now.
      this.tableAnchor = null;
      this.tableCaret = next;
      this.tableCaretBias = dir < 0 ? "next" : "prev";
    }
    this.tableGoalX = null;
    this.blinkT = 0;
  }

  private moveTableVertical(dir: -1 | 1, shift: boolean): void {
    if (!this.tableCaret || !this.layout) return;
    this.extendTableSelection(shift);
    const pos = this.tableCaret;
    const found = this.tableCellLayout(pos);
    if (!found) return;
    const cr = this.tableCaretRect(pos, this.tableCaretBias);
    const gx = this.tableGoalX ?? (cr.x - found.cell.x - TABLE_CELL_PAD_X);
    const li = this.layouter.lineIndexOf(found.cell.layout, { block: 0, offset: pos.offset }, this.tableCaretBias);
    const targetIndex = li + dir;
    if (li >= 0 && targetIndex >= 0 && targetIndex < found.cell.layout.lines.length) {
      const target = found.cell.layout.lines[targetIndex]!;
      const off = this.layouter.offsetNearX(target, gx);
      this.tableCaret = { ...pos, offset: off };
      this.tableCaretBias = off === target.blockStart ? "next" : "prev";
    } else {
      const shape = this.tableShape(pos);
      const row = pos.row + dir;
      if (!shape || row < 0 || row >= shape.rows) {
        if (dir > 0 && pos.block >= this.doc.blocks.length - 1) {
          const line = found.cell.layout.lines[Math.max(0, li)];
          this.tableCaret = { ...pos, offset: line ? line.blockEnd : pos.offset };
          this.tableCaretBias = "prev";
        } else {
          this.goalX = found.cell.x + TABLE_CELL_PAD_X + gx;
          this.deactivateTable();
          if (dir > 0) this.moveLine(1, false);
          else this.moveLine(-1, false);
          return;
        }
      } else {
        const nextCell = this.tableCellLayout({ ...pos, row });
        if (!nextCell) return;
        const lines = nextCell.cell.layout.lines;
        const target = dir > 0 ? lines[0] : lines[lines.length - 1];
        const off = target ? this.layouter.offsetNearX(target, gx) : 0;
        this.tableAnchor = null; // no cross-cell selection yet
        this.tableCaret = { block: pos.block, row, col: pos.col, offset: off };
        this.tableCaretBias = target && off === target.blockStart ? "next" : "prev";
      }
    }
    this.tableGoalX = gx;
    this.blinkT = 0;
  }

  private moveTableHomeEnd(dir: -1 | 1, shift: boolean): void {
    if (!this.tableCaret) return;
    this.extendTableSelection(shift);
    const found = this.tableCellLayout(this.tableCaret);
    if (!found) return;
    const li = this.layouter.lineIndexOf(found.cell.layout, { block: 0, offset: this.tableCaret.offset }, this.tableCaretBias);
    const line = found.cell.layout.lines[Math.max(0, li)];
    this.tableCaret = { ...this.tableCaret, offset: line ? (dir < 0 ? line.blockStart : line.blockEnd) : 0 };
    this.tableCaretBias = dir < 0 ? "next" : "prev";
    this.tableGoalX = null;
    this.blinkT = 0;
  }

  private backspaceTable(): void {
    if (!this.tableCaret) return;
    if (this.deleteTableSelection()) { this.inserted(); return; }
    const pos = this.tableCaret;
    const cell = this.tableCellAt(pos);
    if (!cell) return;
    if (pos.offset > 0) {
      this.mutate("delete");
      const text = spansText(cell.spans);
      const n = pos.offset >= 2 && isLowSurrogate(text.charCodeAt(pos.offset - 1)) && isHighSurrogate(text.charCodeAt(pos.offset - 2)) ? 2 : 1;
      spliceSpans(cell, pos.offset - n, n);
      this.tableCaret = { ...pos, offset: pos.offset - n };
      this.inserted();
      return;
    }
    // At a cell boundary Backspace is navigation, not structural deletion.
    const prev = this.stepTableCell(pos, -1);
    if (prev) {
      this.tableCaret = prev;
      this.tableAnchor = null;
      this.tableCaretBias = "prev";
      this.blinkT = 0;
    } else {
      this.deactivateTable();
    }
  }

  private forwardDeleteTable(): void {
    if (!this.tableCaret) return;
    if (this.deleteTableSelection()) { this.inserted(); return; }
    const pos = this.tableCaret;
    const cell = this.tableCellAt(pos);
    if (!cell) return;
    const len = cellLength(cell);
    if (pos.offset < len) {
      this.mutate("delete");
      const text = spansText(cell.spans);
      const n = pos.offset + 1 < len && isHighSurrogate(text.charCodeAt(pos.offset)) && isLowSurrogate(text.charCodeAt(pos.offset + 1)) ? 2 : 1;
      spliceSpans(cell, pos.offset, n);
      this.inserted();
      return;
    }
    const next = this.stepTableCell(pos, 1);
    if (next) {
      this.tableCaret = next;
      this.tableAnchor = null;
      this.tableCaretBias = "next";
      this.blinkT = 0;
    } else {
      this.deactivateTable();
    }
  }

  private selectTableCell(): void {
    if (!this.tableCaret) return;
    const cell = this.tableCellAt(this.tableCaret);
    this.tableAnchor = { ...this.tableCaret, offset: 0 };
    this.tableCaret = { ...this.tableCaret, offset: cell ? cellLength(cell) : 0 };
  }

  private selectTableWordAt(pos: TablePos): void {
    const cell = this.tableCellAt(pos);
    if (!cell) return;
    const len = cellLength(cell);
    if (len === 0) {
      this.tableCaret = { ...pos, offset: 0 };
      this.tableAnchor = null;
      return;
    }
    const [lo, hi] = this.wordBounds(spansText(cell.spans), pos.offset);
    this.tableAnchor = { ...pos, offset: lo };
    this.tableCaret = { ...pos, offset: hi };
  }

  private sliceTableSelection(): Span[] {
    const sel = this.tableSelRange();
    if (!sel) return [];
    const [a, b] = sel;
    const cell = this.tableCellAt(a);
    if (!cell) return [];
    const tmp = { spans: cell.spans.map(sp => ({ text: sp.text, style: { ...sp.style } })) };
    spliceSpans(tmp, b.offset, Infinity);
    spliceSpans(tmp, 0, a.offset);
    return tmp.spans;
  }

  /** Paste a rectangular matrix into the table, expanding it as needed.
   *  Like spreadsheet paste, the covered target cells are replaced rather
   *  than concatenated. */
  private pasteTableMatrix(matrix: Span[][][]): void {
    if (!this.tableCaret || matrix.length === 0) return;
    const start = this.tableCaret;
    const table = tableOf(this.doc.blocks[start.block]);
    if (!table) return;
    this.mutate("paste");
    const width = Math.max(...matrix.map(row => row.length));
    while (start.row + matrix.length > table.rows.length) insertTableRow(table, table.rows.length);
    while (start.col + width > (table.rows[0]?.length ?? 0)) insertTableColumn(table, table.rows[0]?.length ?? 0);
    let endRow = start.row;
    let endCol = start.col;
    matrix.forEach((cells, ri) => {
      const r = start.row + ri;
      cells.forEach((spans, ci) => {
        const c = start.col + ci;
        const cell = table.rows[r]?.[c];
        if (!cell) return;
        cell.spans = spans.map(sp => ({
          text: sp.text,
          style: r === 0 ? { weight: 700, ...sp.style } : { ...sp.style },
        }));
        endRow = r;
        endCol = c;
      });
    });
    const endCell = table.rows[endRow]?.[endCol];
    this.tableCaret = {
      block: start.block, row: endRow, col: endCol,
      offset: endCell ? cellLength(endCell) : 0,
    };
    this.tableAnchor = null;
    this.inserted();
  }

  private pasteTableClipboard(text: string, html: string | undefined, plain: boolean): void {
    if (!plain) {
      const md = html ? htmlToMarkdown(html) : text;
      const items = md ? parseMarkdownBlocks(md) : [];
      if (items.length === 1 && items[0]!.kind === "table" && items[0]!.table) {
        const matrix = items[0]!.table.rows.map((row) => row.map((cell) => {
          const spans: Span[] = cell.spans
            .filter(sp => sp.text)
            .map(sp => ({ text: sp.text, style: { ...sp.patch } }));
          return spans;
        }));
        this.pasteTableMatrix(matrix);
        return;
      }
    }
    // Row/column-separated clipboard text pastes as a cell matrix even when
    // the user asked for plain text — "plain" controls formatting, not shape.
    if (text.includes("\t") || text.includes("\n")) {
      const matrixText = text.endsWith("\n") ? text.slice(0, -1) : text;
      const matrix = matrixText.split("\n").map(line => line.split("\t").map(cellText =>
        cellText ? [{ text: cellText, style: {} as SpanStyle }] : []));
      this.pasteTableMatrix(matrix);
      return;
    }
    if (!plain) {
      const inlineSource = html ? (htmlToMarkdown(html) ?? text) : text;
      const parsed = parseInline(inlineSource);
      this.insertTableSpans(parsed.map(sp => ({ text: sp.text, patch: sp.patch })));
      return;
    }
    this.insertTableText(text);
  }

  private applyTableFormat(id: string): void {
    const f = FORMAT[id];
    if (!f || !this.tableCaret) return;
    const sel = this.tableSelRange();
    if (!sel) {
      const cell = this.tableCellAt(this.tableCaret);
      const st = cell
        ? this.typingStyle(cell, this.tableCaret.offset) ??
          (this.tableCaret.row === 0 ? { weight: 700 } as SpanStyle : null)
        : null;
      const inherited = st ? f.has(st) : false;
      const next = !(this.pending?.[id] ?? inherited);
      const p = { ...this.pending };
      if (next === inherited) delete p[id]; else p[id] = next;
      this.pending = Object.keys(p).length ? p : null;
      this.tableAnchor = null;
      this.blinkT = 0;
      return;
    }
    this.mutate("format");
    const [a, b] = sel;
    const cell = this.tableCellAt(a);
    if (!cell) return;
    const patch = rangeHasStyle(cell, a.offset, b.offset, id) ? f.off : f.on;
    styleRange(cell, a.offset, b.offset, patch);
    this.inserted();
  }

  private mutate(kind: string): void {
    this.history.push(this.doc.blocks, this.caret, this.anchor, kind, this.titleText(), this.tableCaret, this.tableAnchor);
  }

  private inserted(): void {
    this.renumberLists();
    this.goalX = null;
    this.tableGoalX = null;
    this.caretBias = "prev";
    this.dirty = true;
    this.blinkT = 0;
    this.onChange?.();
  }

  /** Keep contiguous `number` runs sequential — items after an
   *  insert/delete/split pick up their predecessor's number + 1. */
  private renumberLists(): void {
    let prev: Block | null = null;
    this.doc.blocks.forEach(b => {
      if (b.kind === "number") {
        b.num = prev?.kind === "number" ? (prev.num ?? 0) + 1 : 1;
      }
      prev = b;
    });
  }

  // ── Page title ──────────────────────────────────────────────────────────
  // The title is a single-line plain-text field living in PageMeta (not a
  // doc block). Caret/anchor with block === TITLE_BLOCK address utf16
  // offsets into it; edits commit through renamePage → store → autosave.

  /** The active page's title as stored (untrimmed — mid-edit whitespace
   *  must round-trip or caret offsets drift). */
  private titleText(): string {
    const s = store.getState();
    const p = s.activePageId ? s.pages[s.activePageId] : null;
    return p?.title ?? "";
  }

  private commitTitle(text: string): void {
    const s = store.getState();
    if (s.activePageId && s.pages[s.activePageId]) renamePage(s.activePageId, text);
  }

  /** After a title mutation: repaint, restart the blink, pin a previewed
   *  page into the tab strip (same rule as body edits). */
  private titleMutated(): void {
    this.blinkT = 0;
    const id = store.getState().activePageId;
    if (id) pinTab(id);
    this.ctx.requestFrame();
  }

  /** Bottom edge of the fixed title strip — matches the render scissor. */
  private titleBandBottom(): number {
    return this.rect.y + PAD_TOP + TITLE_H - 12;
  }

  private inTitleBand(sy: number): boolean {
    return sy >= this.rect.y && sy < this.titleBandBottom();
  }

  private titleRun() {
    const text = this.titleText();
    return text ? this.cache.getRun(TITLE_FACE, TITLE_PX, text) : null;
  }

  /** Doc-column x of a title offset (same cluster-delta math as the body
   *  layouter — RTL runs descend, so distance is measured off the run low). */
  private titleXAt(offset: number): number {
    const n = this.titleText().length;
    const run = this.titleRun();
    if (!run || n === 0) return 0;
    const lo = Math.min(run.clusterOffsets[0] ?? 0, run.clusterOffsets[n] ?? 0);
    const i = clamp(offset, 0, n);
    return (run.clusterOffsets[i] ?? lo) - lo;
  }

  /** Title offset nearest a doc-column x (hit test for clicks/drags). */
  private titleOffsetAtX(px: number): number {
    const n = this.titleText().length;
    const run = this.titleRun();
    if (!run || n === 0) return 0;
    const lo = Math.min(run.clusterOffsets[0] ?? 0, run.clusterOffsets[n] ?? 0);
    let best = 0;
    let bestDist = Infinity;
    for (let i = 0; i <= n; i++) {
      const d = Math.abs(px - ((run.clusterOffsets[i] ?? lo) - lo));
      if (d < bestDist) { bestDist = d; best = i; }
    }
    return best;
  }

  /** Selections can't span the title/body seam — after a caret move that
   *  crossed it, an anchor stranded on the far side collapses. */
  private seamBarrier(): void {
    if (this.anchor !== null &&
      (this.anchor.block === TITLE_BLOCK) !== (this.caret.block === TITLE_BLOCK)) {
      this.anchor = null;
      this.hideToolbar();
    }
  }

  private insertTitleText(text: string, kind = "type"): void {
    if (!text) return;
    const s = store.getState();
    if (!s.activePageId || !s.pages[s.activePageId]) return;
    this.mutate(kind);
    if (this.anchor !== null) this.titleDeleteSelection(false);
    const t = this.titleText();
    const o = clamp(this.caret.offset, 0, t.length);
    this.commitTitle(t.slice(0, o) + text + t.slice(o));
    this.caret = { block: TITLE_BLOCK, offset: o + text.length };
    this.titleMutated();
  }

  private titleDeleteSelection(mutate = true): void {
    if (this.anchor === null || this.anchor.block !== TITLE_BLOCK) { this.anchor = null; return; }
    const lo = Math.min(this.anchor.offset, this.caret.offset);
    const hi = Math.max(this.anchor.offset, this.caret.offset);
    if (lo === hi) { this.anchor = null; return; }
    if (mutate) this.mutate("delete");
    const t = this.titleText();
    this.commitTitle(t.slice(0, lo) + t.slice(hi));
    this.caret = { block: TITLE_BLOCK, offset: lo };
    this.anchor = null;
    this.titleMutated();
  }

  private titleBackspace(): void {
    if (this.anchor !== null) { this.titleDeleteSelection(); return; }
    const t = this.titleText();
    const o = clamp(this.caret.offset, 0, t.length);
    if (o === 0) return; // nothing above the title
    this.mutate("delete");
    const n = o >= 2 && isLowSurrogate(t.charCodeAt(o - 1)) && isHighSurrogate(t.charCodeAt(o - 2)) ? 2 : 1;
    this.commitTitle(t.slice(0, o - n) + t.slice(o));
    this.caret = { block: TITLE_BLOCK, offset: o - n };
    this.titleMutated();
  }

  private titleForwardDelete(): void {
    if (this.anchor !== null) { this.titleDeleteSelection(); return; }
    const t = this.titleText();
    const o = clamp(this.caret.offset, 0, t.length);
    if (o >= t.length) return; // forward-delete never pulls body text up
    this.mutate("delete");
    const n = o + 1 < t.length && isHighSurrogate(t.charCodeAt(o)) && isLowSurrogate(t.charCodeAt(o + 1)) ? 2 : 1;
    this.commitTitle(t.slice(0, o) + t.slice(o + n));
    this.titleMutated();
  }

  /** Word-boundary offset within the title (mirrors wordBack/wordForward). */
  private titleWordOffset(dir: -1 | 1): number {
    const t = this.titleText();
    const i = clamp(this.caret.offset, 0, t.length);
    return dir < 0 ? wordStartOffset(t, i) : wordEndOffset(t, i);
  }

  private titleBackspaceWord(): void {
    if (this.anchor !== null) { this.titleDeleteSelection(); return; }
    const start = this.titleWordOffset(-1);
    if (start === this.caret.offset) return;
    this.mutate("delete");
    const t = this.titleText();
    this.commitTitle(t.slice(0, start) + t.slice(this.caret.offset));
    this.caret = { block: TITLE_BLOCK, offset: start };
    this.titleMutated();
  }

  private titleDeleteWordForward(): void {
    if (this.anchor !== null) { this.titleDeleteSelection(); return; }
    const end = this.titleWordOffset(1);
    if (end === this.caret.offset) return;
    this.mutate("delete");
    const t = this.titleText();
    this.commitTitle(t.slice(0, this.caret.offset) + t.slice(end));
    this.titleMutated();
  }

  private titleMoveCaret(dir: -1 | 1, shift: boolean): void {
    this.extendSelection(shift);
    const t = this.titleText();
    let o = this.caret.offset + dir;
    if (o > t.length) {
      // Right at the title's end descends into the body.
      this.caret = { block: 0, offset: 0 };
      this.seamBarrier();
      this.goalX = null;
      this.blinkT = 0;
      return;
    }
    o = Math.max(0, o);
    if (o > 0 && o < t.length && isLowSurrogate(t.charCodeAt(o)) && isHighSurrogate(t.charCodeAt(o - 1))) o += dir;
    this.caret = { block: TITLE_BLOCK, offset: o };
    this.goalX = null;
    this.blinkT = 0;
  }

  private titleMoveBoundary(dir: -1 | 1, shift: boolean): void {
    this.extendSelection(shift);
    this.caret = { block: TITLE_BLOCK, offset: dir < 0 ? 0 : this.titleText().length };
    this.blinkT = 0;
  }

  private titleMoveWord(dir: -1 | 1, shift: boolean): void {
    this.extendSelection(shift);
    this.caret = { block: TITLE_BLOCK, offset: this.titleWordOffset(dir) };
    this.goalX = null;
    this.blinkT = 0;
  }

  private titleSelectAll(): void {
    this.anchor = { block: TITLE_BLOCK, offset: 0 };
    this.caret = { block: TITLE_BLOCK, offset: this.titleText().length };
  }

  /** Double-click in the title — same char-class run as the body editor. */
  private titleSelectWordAt(off: number): void {
    const n = this.titleText().length;
    if (n === 0) { this.caret = { block: TITLE_BLOCK, offset: 0 }; this.anchor = null; return; }
    const [lo, hi] = this.wordBounds(this.titleText(), off);
    this.anchor = { block: TITLE_BLOCK, offset: lo };
    this.caret = { block: TITLE_BLOCK, offset: hi };
  }

  private titleCopy(cut: boolean): void {
    if (this.anchor === null || this.anchor.block !== TITLE_BLOCK) return;
    const lo = Math.min(this.anchor.offset, this.caret.offset);
    const hi = Math.max(this.anchor.offset, this.caret.offset);
    if (lo === hi) return;
    clipboardSet(this.titleText().slice(lo, hi));
    // Title text isn't block content — a stale internal clipboard must not
    // restore structure when it's pasted into the body.
    this.internalClip = null;
    if (cut) this.titleDeleteSelection();
  }

  private titlePaste(): void {
    const clip = clipboardGetRich();
    // oxlint-disable-next-line no-control-regex — intentional: strips control chars
    const text = clip.text.replace(/\r\n?/g, "\n").replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g, "");
    if (!text) return;
    // Titles are single-line — line breaks collapse to spaces.
    this.insertTitleText(text.replace(/\n+/g, " "), "paste");
  }

  /** Caret out of the title onto the body's first block (Enter/Tab/↓). */
  private focusDocStart(): void {
    this.anchor = null;
    this.slash = null;
    this.caret = { block: 0, offset: 0 };
    this.goalX = null;
    this.blinkT = 0;
  }

  /** Key handling while the caret is in the page title — a single-line
   *  plain-text field: no block ops, no slash menu, no inline formatting. */
  private handleTitleKey(e: KeyboardEvent): boolean {
    const k = e.key;
    if (e.ctrlKey || e.metaKey) {
      if (k === "Backspace") { this.titleBackspaceWord(); return true; }
      if (k === "Delete") { this.titleDeleteWordForward(); return true; }
      if (k === "ArrowLeft") { this.titleMoveWord(-1, e.shiftKey); return true; }
      if (k === "ArrowRight") { this.titleMoveWord(1, e.shiftKey); return true; }
      if (k === "Home") { this.moveDocBoundary(-1, e.shiftKey); return true; }
      if (k === "End") { this.moveDocBoundary(1, e.shiftKey); return true; }
      switch ((k ?? "").toLowerCase()) {
        case "a": this.titleSelectAll(); return true;
        case "c": this.titleCopy(false); return true;
        case "x": this.titleCopy(true); return true;
        case "v": this.titlePaste(); return true;
        case "z": if (e.shiftKey) this.redo(); else this.undo(); return true;
        case "y": this.redo(); return true;
        default: return false;
      }
    }
    switch (k) {
      case "Backspace": this.titleBackspace(); return true;
      case "Delete": this.titleForwardDelete(); return true;
      case "Enter": case "Tab": this.focusDocStart(); return true;
      case "Escape": this.anchor = null; this.hideToolbar(); this.pending = null; return true;
      case "ArrowLeft":
        if (e.altKey) this.titleMoveWord(-1, e.shiftKey); else this.titleMoveCaret(-1, e.shiftKey);
        return true;
      case "ArrowRight":
        if (e.altKey) this.titleMoveWord(1, e.shiftKey); else this.titleMoveCaret(1, e.shiftKey);
        return true;
      case "ArrowUp": return true; // nothing above the title
      case "ArrowDown": this.moveLine(1, e.shiftKey); return true;
      case "Home": this.titleMoveBoundary(-1, e.shiftKey); return true;
      case "End": this.titleMoveBoundary(1, e.shiftKey); return true;
      case "PageUp": return true;
      case "PageDown": this.pageMove(1, e.shiftKey); return true;
      default:
        // See handleKey — keydown chars only serve synthetic events.
        if (k && k.length === 1 && !this.textInputActive) {
          this.insertTitleText(k);
          return true;
        }
        return false;
    }
  }

  private insertText(text: string): void {
    // Normalize CR-style line breaks (IME commits, winit textinput) and drop
    // other control chars that would rasterize as tofu. Includes the C1 range
    // (U+0080–U+009F) — never printable, always a paste/encoding accident.
    // oxlint-disable-next-line no-control-regex — intentional: strips control chars
    const clean = text.replace(/\r\n?/g, "\n").replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g, "");
    if (this.tableCaret) {
      this.insertTableText(clean);
      return;
    }
    if (this.caret.block === TITLE_BLOCK) {
      // Titles are single-line — line breaks collapse to spaces.
      const flat = clean.replace(/\n+/g, " ");
      if (flat) this.insertTitleText(flat);
      return;
    }
    for (let ti = 0; ti < clean.length; ti++) {
      this.insertChar(clean[ti]!);
    }
  }

  private insertChar(ch: string): void {
    // Dividers can't hold text — spill into a fresh paragraph below.
    const db = this.blockOf(this.caret);
    if (db?.kind === "divider") {
      this.mutate("type");
      this.doc.blocks.splice(this.caret.block + 1, 0, { id: newBlockId(), kind: "paragraph", spans: [] });
      this.caret = { block: this.caret.block + 1, offset: 0 };
      if (ch === "\n") { this.inserted(); return; }
      // Fall through — `ch` is processed in the new paragraph.
    }

    // A structural table caret position is only a parking spot (Escape /
    // block navigation). Typing there re-enters the first cell instead of
    // treating the table as empty prose.
    if (!this.tableCaret && db?.kind === "table") {
      this.activateTable({ block: this.caret.block, row: 0, col: 0, offset: 0 });
      this.insertTableText(ch);
      return;
    }

    // Slash menu stays open while its filter query grows.
    if (this.slash) {
      if (ch === "\n") { this.applySlash(this.slash.index); return; }
      this.mutate("type");
      this.insertRaw(ch);
      this.updateSlashQuery();
      return;
    }

    // "/" starts the slash menu at a word boundary.
    if (ch === "/") {
      const b = this.blockOf(this.caret);
      const before = b ? blockText(b).slice(0, this.caret.offset) : "";
      if (b && (before === "" || /\s$/.test(before)) && b.kind !== "codeblock") {
        this.mutate("type");
        this.insertRaw(ch);
        this.openSlash(this.caret.block, this.caret.offset - 1);
        this.inserted();
        return;
      }
    }

    if (ch === "\n") { this.splitBlock(); return; }

    if (ch === " ") {
      // Block shortcut? (text before caret is the marker only)
      const b = this.blockOf(this.caret);
      if (b && b.kind !== "codeblock") {
        const before = blockText(b).slice(0, this.caret.offset);
        const m = matchBlockShortcut(before, b.kind);
        if (m && this.caret.offset === before.length) {
          this.mutate("format");
          stripBlockPrefix(b, m.strip);
          b.kind = m.kind;
          m.apply?.(b);
          this.caret = { block: this.caret.block, offset: 0 };
          if (this.animationsOn) this.flashAnim = { block: b.id, t0: this.time };
          this.inserted();
          return;
        }
      }
      this.mutate("type");
      this.insertRaw(ch);
      this.checkInlineMarkdown();
      this.inserted();
      return;
    }

    this.mutate("type");
    this.insertRaw(ch);
    if (/^[.,;:!?)]$/.test(ch)) this.checkInlineMarkdown();
    this.inserted();
  }

  /** Raw text insert at caret (no markdown/slash handling). */
  private insertRaw(text: string, styled = true): void {
    if (this.doc.blocks.length === 0) {
      this.doc.blocks.push({ id: newBlockId(), kind: "paragraph", spans: [] });
      this.caret = { block: 0, offset: 0 };
    }
    if (this.anchor !== null) this.deleteSelection(false);
    const b = this.blockOf(this.caret);
    if (!b) return;
    const applyPending = (start: number) => {
      const ps = styled ? this.pendingStyle() : null;
      if (ps) styleRange(b, start, start + text.length, ps);
    };
    if (b.spans.length === 0) {
      b.spans.push({ text, style: { ...FALLBACK_STYLE } });
      applyPending(0);
      this.caret = { block: this.caret.block, offset: text.length };
      return;
    }
    let off = 0;
    for (let i = 0; i < b.spans.length; i++) {
      const sp = b.spans[i]!;
      if (this.caret.offset <= off + sp.text.length || i === b.spans.length - 1) {
        const inner = clamp(this.caret.offset - off, 0, sp.text.length);
        sp.text = sp.text.slice(0, inner) + text + sp.text.slice(inner);
        applyPending(off + inner);
        this.caret = { block: this.caret.block, offset: off + inner + text.length };
        return;
      }
      off += sp.text.length;
    }
  }

  /** After a space/punct: wrap trailing `**x**`-style patterns into spans. */
  private checkInlineMarkdown(): void {
    const b = this.blockOf(this.caret);
    if (!b || b.kind === "codeblock") return;
    const text = blockText(b);
    // The trigger char sits just before the caret — the pattern ends before it.
    const scan = text.slice(0, this.caret.offset - 1);
    const m = matchInlineShortcut(scan);
    if (!m) return;
    const markerLen = inlineMarkerLen(scan);
    const innerStart = m.start + markerLen;
    const innerEnd = m.end - markerLen;
    if (innerStart >= innerEnd) return;
    spliceSpans(b, innerEnd, markerLen);
    spliceSpans(b, m.start, markerLen);
    styleRange(b, m.start, innerEnd - markerLen, m.style);
    this.caret = { block: this.caret.block, offset: this.caret.offset - markerLen * 2 };
  }

  private deleteSelection(mutate = true): void {
    if (this.anchor === null) return;
    if (docCompare(this.anchor, this.caret) === 0) { this.anchor = null; return; }
    if (mutate) this.mutate("delete");
    const a = docCompare(this.anchor, this.caret) <= 0 ? this.anchor : this.caret;
    const b = docCompare(this.anchor, this.caret) <= 0 ? this.caret : this.anchor;
    const ba = this.doc.blocks[a.block];
    if (!ba) { this.anchor = null; return; }
    if (a.block === b.block) {
      spliceSpans(ba, a.offset, b.offset - a.offset);
    } else {
      const tail = takeSpansFrom(this.doc.blocks[b.block]!, b.offset);
      spliceSpans(ba, a.offset, Infinity);
      ba.spans.push(...tail);
      this.doc.blocks.splice(a.block + 1, b.block - a.block);
    }
    this.caret = a;
    this.anchor = null;
    this.inserted();
  }

  private backspace(): void {
    if (this.anchor !== null) { this.deleteSelection(); return; }
    if (!this.tableCaret && this.blockOf(this.caret)?.kind === "table") {
      this.activateTableEnd(this.caret.block);
      return;
    }
    const beforeTable = this.caret.offset === 0 && this.caret.block > 0 &&
      this.doc.blocks[this.caret.block - 1]?.kind === "table";
    if (beforeTable) {
      const cur = this.doc.blocks[this.caret.block];
      const tableBlock = this.caret.block - 1;
      if (cur && blockText(cur).length === 0) {
        this.mutate("delete");
        this.doc.blocks.splice(this.caret.block, 1);
      }
      this.activateTableEnd(tableBlock);
      if (cur && blockText(cur).length === 0) this.inserted();
      return;
    }
    this.mutate("delete");
    if (this.caret.offset > 0) {
      const b = this.blockOf(this.caret);
      const t = blockText(b!);
      // Delete the whole codepoint — surrogate pairs go together.
      const n = this.caret.offset >= 2 && isLowSurrogate(t.charCodeAt(this.caret.offset - 1)) && isHighSurrogate(t.charCodeAt(this.caret.offset - 2)) ? 2 : 1;
      spliceSpans(b!, this.caret.offset - n, n);
      this.caret = { ...this.caret, offset: this.caret.offset - n };
    } else if (this.caret.block > 0) {
      const prev = this.doc.blocks[this.caret.block - 1]!;
      if (prev.kind !== "table") {
        const prevLen = blockText(prev).length;
        const cur = this.doc.blocks.splice(this.caret.block, 1)[0]!;
        if (cur.kind !== "paragraph" && cur.spans.length > 0) {
          // Keep structural blocks: convert to paragraph, then merge text.
          cur.kind = "paragraph";
          delete cur.table;
        }
        prev.spans.push(...cur.spans);
        this.caret = { block: this.caret.block - 1, offset: prevLen };
      }
    } else {
      const b = this.blockOf(this.caret);
      if (b?.kind === "divider") {
        // Backspace on the first block being a divider deletes it outright —
        // no previous block to merge into.
        this.doc.blocks.splice(this.caret.block, 1);
      } else if (b && b.kind !== "paragraph") {
        b.kind = "paragraph"; // backspace at start unstyles the block
        b.spans = [];
        delete b.table;
      } else {
        // Backspace at the body's start ascends into the title (the block
        // itself is untouched — Notion parity).
        this.caret = { block: TITLE_BLOCK, offset: this.titleText().length };
        this.slash = null;
      }
    }
    this.inserted();
  }

  /** Word-boundary scan helpers — skip whitespace, then same-class chars. */
  private wordBack(pos: DocPos): DocPos {
    return wordBackInDoc(this.doc.blocks, pos);
  }

  private wordForward(pos: DocPos): DocPos {
    return wordForwardInDoc(this.doc.blocks, pos);
  }

  private moveWord(dir: -1 | 1, shift: boolean): void {
    this.extendSelection(shift);
    this.caret = dir < 0 ? this.wordBack(this.caret) : this.wordForward(this.caret);
    this.caretBias = dir < 0 ? "next" : "prev";
    this.goalX = null;
    this.blinkT = 0;
  }

  private backspaceWord(): void {
    if (this.anchor !== null) { this.deleteSelection(); return; }
    const start = this.wordBack(this.caret);
    if (start.block !== this.caret.block) { this.backspace(); return; }
    this.mutate("delete");
    spliceSpans(this.blockOf(this.caret)!, start.offset, this.caret.offset - start.offset);
    this.caret = start;
    this.inserted();
  }

  private deleteWordForward(): void {
    if (this.anchor !== null) { this.deleteSelection(); return; }
    const end = this.wordForward(this.caret);
    if (end.block !== this.caret.block) { this.forwardDelete(); return; }
    this.mutate("delete");
    spliceSpans(this.blockOf(this.caret)!, this.caret.offset, end.offset - this.caret.offset);
    this.inserted();
  }

  private forwardDelete(): void {
    if (this.anchor !== null) { this.deleteSelection(); return; }
    if (!this.tableCaret && this.blockOf(this.caret)?.kind === "table") {
      this.activateTable({ block: this.caret.block, row: 0, col: 0, offset: 0 });
      return;
    }
    const beforeTable = this.caret.block + 1 < this.doc.blocks.length &&
      this.caret.offset === blockText(this.doc.blocks[this.caret.block]!).length &&
      this.doc.blocks[this.caret.block + 1]?.kind === "table";
    if (beforeTable) {
      this.activateTable({ block: this.caret.block + 1, row: 0, col: 0, offset: 0 });
      return;
    }
    this.mutate("delete");
    const b = this.blockOf(this.caret);
    const len = b ? blockText(b).length : 0;
    if (this.caret.offset < len) {
      const t = blockText(b!);
      const n = this.caret.offset + 1 < len && isHighSurrogate(t.charCodeAt(this.caret.offset)) && isLowSurrogate(t.charCodeAt(this.caret.offset + 1)) ? 2 : 1;
      spliceSpans(b!, this.caret.offset, n);
    } else if (this.caret.block + 1 < this.doc.blocks.length) {
      const next = this.doc.blocks.splice(this.caret.block + 1, 1)[0]!;
      b!.spans.push(...next.spans);
    }
    this.inserted();
  }

  private splitBlock(): void {
    // Snapshot BEFORE deleting the selection — otherwise undo restores the
    // post-delete state and the selected text is unrecoverable.
    this.mutate("split");
    if (this.anchor !== null) this.deleteSelection(false);
    const b = this.blockOf(this.caret);
    if (!b) return;
    // In codeblocks, Enter inserts a newline INSIDE the block — unless the
    // caret sits on a trailing empty line, where Enter exits the block into
    // a fresh paragraph (double-Enter-to-exit, Notion-style).
    if (b.kind === "codeblock") {
      const text = blockText(b);
      if (this.caret.offset === text.length && text.endsWith("\n")) {
        spliceSpans(b, text.length - 1, 1);
        this.doc.blocks.splice(this.caret.block + 1, 0, { id: newBlockId(), kind: "paragraph", spans: [] });
        this.caret = { block: this.caret.block + 1, offset: 0 };
      } else {
        this.insertRaw("\n");
      }
      this.inserted();
      return;
    }
    // Enter on a structural table (only reachable after leaving cell edit
    // mode) inserts a paragraph below rather than manufacturing an empty,
    // payload-less table block.
    if (b.kind === "table") {
      this.doc.blocks.splice(this.caret.block + 1, 0, { id: newBlockId(), kind: "paragraph", spans: [] });
      this.caret = { block: this.caret.block + 1, offset: 0 };
      this.inserted();
      return;
    }
    // Enter on a divider inserts a paragraph below — the rule survives.
    if (b.kind === "divider") {
      this.doc.blocks.splice(this.caret.block + 1, 0, { id: newBlockId(), kind: "paragraph", spans: [] });
      this.caret = { block: this.caret.block + 1, offset: 0 };
      this.inserted();
      return;
    }
    // In quotes, Enter inserts a newline INSIDE the block — same
    // double-Enter-to-exit escape hatch as codeblocks.
    if (b.kind === "quote") {
      const text = blockText(b);
      if (this.caret.offset === text.length && text.endsWith("\n")) {
        spliceSpans(b, text.length - 1, 1);
        this.doc.blocks.splice(this.caret.block + 1, 0, { id: newBlockId(), kind: "paragraph", spans: [] });
        this.caret = { block: this.caret.block + 1, offset: 0 };
      } else {
        this.insertRaw("\n");
      }
      this.inserted();
      return;
    }
    // Enter on an empty non-paragraph block converts it to a paragraph
    // (exits lists/headings/quotes — Notion behavior).
    if (blockText(b).length === 0 && b.kind !== "paragraph") {
      b.kind = "paragraph";
      this.caret = { block: this.caret.block, offset: 0 };
      this.inserted();
      return;
    }
    const tail = takeSpansFrom(b, this.caret.offset);
    let kind = b.kind;
    if (kind === "h1" || kind === "h2" || kind === "h3" || kind === "callout") {
      kind = "paragraph";
    }
    const nb: Block = { id: newBlockId(), kind, spans: tail };
    if (kind === "todo") nb.checked = false;
    if (kind === "number") nb.num = (b.num ?? 1) + 1;
    this.doc.blocks.splice(this.caret.block + 1, 0, nb);
    this.caret = { block: this.caret.block + 1, offset: 0 };
    this.inserted();
  }

  // ── Slash menu ────────────────────────────────────────────────────────────

  private openSlash(block: number, slashOffset: number): void {
    this.slash = { block, slashOffset, index: 0, items: SLASH_ITEMS, rect: null, t0: this.time };
  }

  private updateSlashQuery(): void {
    if (!this.slash) return;
    const b = this.blockOf({ block: this.slash.block, offset: 0 });
    if (!b || this.caret.block !== this.slash.block) { this.slash = null; return; }
    const q = blockText(b).slice(this.slash.slashOffset + 1, this.caret.offset);
    if (!/^[\w ]*$/.test(q) || q.length > 24) { this.slash = null; return; }
    const lq = q.toLowerCase();
    const items = SLASH_ITEMS.filter((i) =>
      i.label.toLowerCase().includes(lq) || i.kw.includes(lq) || i.kind.includes(lq));
    if (items.length === 0) { this.slash = null; return; }
    this.slash.items = items;
    this.slash.index = clamp(this.slash.index, 0, items.length - 1);
  }

  private applySlash(idx: number): void {
    if (!this.slash) return;
    const item = this.slash.items[clamp(idx, 0, this.slash.items.length - 1)]!;
    const slashOffset = this.slash.slashOffset;
    const b = this.doc.blocks[this.slash.block];
    this.slash = null;
    if (!b) return;
    this.mutate("format");
    spliceSpans(b, slashOffset, Math.max(0, this.caret.offset - slashOffset)); // remove "/query"
    if (item.kind === "table") {
      // Tables are structural, not a restyle of prose. An empty slash block is
      // reused; otherwise the grid inserts below the text that preceded it.
      if (blockText(b).length === 0) {
        b.kind = "table";
        b.spans = [];
        delete b.lang;
        delete b.checked;
        delete b.num;
        b.table = createTableData(3, 2);
        this.caret = { block: this.caret.block, offset: 0 };
        if (this.animationsOn) this.flashAnim = { block: b.id, t0: this.time };
        this.activateTable({ block: this.caret.block, row: 0, col: 0, offset: 0 });
      } else {
        const table = createTableBlock(3, 2);
        const at = this.caret.block + 1;
        this.doc.blocks.splice(at, 0, table);
        this.caret = { block: at, offset: 0 };
        if (this.animationsOn) this.flashAnim = { block: table.id, t0: this.time };
        this.activateTable({ block: at, row: 0, col: 0, offset: 0 });
      }
      this.inserted();
      return;
    }
    b.kind = item.kind;
    delete b.table;
    if (item.kind === "todo") b.checked = false;
    if (item.kind === "number") b.num = 1;
    if (item.kind === "codeblock") b.lang = "ts";
    this.caret = { block: this.caret.block, offset: 0 };
    if (this.animationsOn) this.flashAnim = { block: b.id, t0: this.time };
    this.inserted();
  }

  // ── Format toolbar ────────────────────────────────────────────────────────

  private hideToolbar(): void {
    this.toolbar = null;
    this.toolbarPop = null;
    this.toolbarPopRect = null;
    this.toolbarPopCells = [];
  }

  private showToolbar(): void {
    if (!this.layout || this.anchor === null || this.caret.block === TITLE_BLOCK) { this.hideToolbar(); return; }
    const [a, b] = docCompare(this.anchor, this.caret) <= 0
      ? [this.anchor, this.caret] : [this.caret, this.anchor];
    const rects = this.layouter.selectionRects(this.layout, a, b);
    // A selection covering only invisible content (block boundary, bare \n,
    // divider) paints only eol stubs — nothing for the toolbar to anchor to.
    const top = rects.find(r => !r.eol);
    if (!top) { this.hideToolbar(); return; }
    const w = formatBarWidth(TOOLBAR_BTNS);
    const x = clamp(this.rect.x + PAD_X + top.x, this.rect.x + 4, this.rect.x + this.rect.w - w - 4);
    const y = Math.max(this.rect.y + 4, this.rect.y + PAD_TOP + TITLE_H - this.scrollY + top.y - 38);
    const prev = this.toolbar;
    this.toolbar = {
      rect: { x, y, w, h: 32 },
      t0: prev?.t0 ?? this.time,
      forA: { ...a }, forB: { ...b },
    };
  }

  private showTableToolbar(): void {
    const sel = this.tableSelRange();
    if (!sel || !this.tableCaret) { this.hideToolbar(); return; }
    const [a, b] = sel;
    const found = this.tableCellLayout(a);
    if (!found) { this.hideToolbar(); return; }
    const rects = this.layouter.selectionRects(found.cell.layout,
      { block: 0, offset: a.offset }, { block: 0, offset: b.offset });
    const top = rects.find(r => !r.eol);
    if (!top) { this.hideToolbar(); return; }
    const w = formatBarWidth(TOOLBAR_BTNS);
    const docX = found.cell.x + TABLE_CELL_PAD_X + top.x;
    const docY = found.table.y + found.cell.y + TABLE_CELL_PAD_Y + top.y;
    const x = clamp(this.rect.x + PAD_X + docX, this.rect.x + 4, this.rect.x + this.rect.w - w - 4);
    const y = Math.max(this.rect.y + 4, this.rect.y + PAD_TOP + TITLE_H - this.scrollY + docY - 38);
    const prev = this.toolbar;
    this.toolbar = {
      rect: { x, y, w, h: 32 },
      t0: prev?.t0 ?? this.time,
      // Table positions are repositioned every frame; these regular-position
      // sentinels only satisfy the shared toolbar state shape.
      forA: { block: a.block, offset: 0 }, forB: { block: b.block, offset: 0 },
    };
  }

  private toolbarClick(mx: number): void {
    if (!this.toolbar) return;
    let x = this.toolbar.rect.x + 6;
    for (const btn of TOOLBAR_BTNS) {
      if (mx >= x && mx < x + btn.w) {
        if (btn.id === "color" || btn.id === "highlight") {
          const next = this.toolbarPop === btn.id ? null : btn.id as ToolbarTone;
          this.toolbarPop = next;
          if (!next) { this.toolbarPopRect = null; this.toolbarPopCells = []; }
        } else {
          this.toolbarPop = null;
          this.applyFormat(btn.id);
        }
        return;
      }
      x += btn.w;
    }
  }

  /** Format toggles armed with no selection — applied to subsequently typed
   *  text (standard Ctrl+B-then-type behavior). */
  private pending: Partial<Record<string, boolean>> | null = null;

  private pendingStyle(): Partial<TextStyle> | null {
    if (!this.pending) return null;
    const st: Partial<TextStyle> = {};
    Object.keys(this.pending).forEach((id) => {
      const f = FORMAT[id];
      if (f) Object.assign(st, this.pending![id] ? f.on : f.off);
    });
    return Object.keys(st).length ? st : null;
  }

  /** The style freshly typed text would inherit at `offset` — mirrors the
   *  span pick in insertRaw (first span whose end reaches the caret). */
  private typingStyle(b: { spans: Span[] }, offset: number): SpanStyle | null {
    let off = 0;
    for (let i = 0; i < b.spans.length; i++) {
      const sp = b.spans[i]!;
      if (offset <= off + sp.text.length || i === b.spans.length - 1) return sp.style;
      off += sp.text.length;
    }
    return null;
  }

  private applyFormat(id: string): void {
    if (this.tableCaret) { this.applyTableFormat(id); return; }
    const f = FORMAT[id];
    if (!f) return;
    const collapsed = this.anchor === null ||
      (this.anchor.block === this.caret.block && this.anchor.offset === this.caret.offset);
    if (collapsed) {
      // No selection — arm/disarm the typing style. The toggle is relative to
      // what the caret would inherit, so Ctrl+B inside a bold span means
      // "type plain from here" rather than re-arming bold forever.
      const b = this.blockOf(this.caret);
      const st = b ? this.typingStyle(b, this.caret.offset) : null;
      const inherited = st ? f.has(st) : false;
      const next = !(this.pending?.[id] ?? inherited);
      const p = { ...this.pending };
      if (next === inherited) delete p[id]; else p[id] = next;
      this.pending = Object.keys(p).length ? p : null;
      this.anchor = null;
      this.blinkT = 0;
      return;
    }
    this.mutate("format");
    const anchor = this.anchor!;
    const a = docCompare(anchor, this.caret) <= 0 ? anchor : this.caret;
    const b = docCompare(anchor, this.caret) <= 0 ? this.caret : anchor;
    // One decision for the whole selection — per-block toggling produced
    // inside-out results when blocks disagreed (one bold, one plain).
    let all = true, seen = false;
    for (let bi = a.block; bi <= b.block; bi++) {
      const blk = this.doc.blocks[bi]!;
      const s = bi === a.block ? a.offset : 0;
      const e = bi === b.block ? b.offset : blockText(blk).length;
      if (e > s) { seen = true; if (!rangeHasStyle(blk, s, e, id)) all = false; }
    }
    const patch = seen && all ? f.off : f.on;
    for (let bi = a.block; bi <= b.block; bi++) {
      const blk = this.doc.blocks[bi]!;
      const s = bi === a.block ? a.offset : 0;
      const e = bi === b.block ? b.offset : blockText(blk).length;
      if (e > s) styleRange(blk, s, e, patch);
    }
    this.inserted();
  }

  private applyTone(kind: ToolbarTone, value: Rgba | undefined): void {
    if (this.tableCaret) {
      const sel = this.tableSelRange();
      if (!sel) return;
      const cell = this.tableCellAt(sel[0]);
      if (!cell) return;
      this.mutate("format");
      const patch: Partial<TextStyle> = kind === "color" ? { color: value } : { highlight: value };
      styleRange(cell, sel[0].offset, sel[1].offset, patch);
      this.toolbarPop = null;
      this.toolbarPopRect = null;
      this.toolbarPopCells = [];
      this.inserted();
      return;
    }
    const sel = this.selRange();
    if (!sel) return;
    this.mutate("format");
    const patch: Partial<TextStyle> = kind === "color" ? { color: value } : { highlight: value };
    const [a, b] = sel;
    for (let bi = a.block; bi <= b.block; bi++) {
      const blk = this.doc.blocks[bi]!;
      const s = bi === a.block ? a.offset : 0;
      const e = bi === b.block ? b.offset : blockText(blk).length;
      if (e > s) styleRange(blk, s, e, patch);
    }
    this.toolbarPop = null;
    this.toolbarPopRect = null;
    this.toolbarPopCells = [];
    this.inserted();
  }

  private selectionTone(kind: ToolbarTone): { value: Rgba | undefined; mixed: boolean } {
    const none = { value: undefined as Rgba | undefined, mixed: false };
    if (this.tableCaret) {
      const sel = this.tableSelRange();
      if (!sel) return none;
      const cell = this.tableCellAt(sel[0]);
      if (!cell) return none;
      let value: Rgba | undefined;
      let seen = false;
      let mixed = false;
      let pos = 0;
      for (const sp of cell.spans) {
        const s0 = pos;
        const s1 = pos + sp.text.length;
        if (s1 > sel[0].offset && s0 < sel[1].offset) {
          const v = sp.style[kind];
          if (!seen) { value = v; seen = true; }
          else if (!rgbaSame(value, v)) mixed = true;
        }
        pos = s1;
      }
      return { value, mixed };
    }
    const sel = this.selRange();
    if (!sel) return none;
    const [a, b] = sel;
    let value: Rgba | undefined;
    let seen = false;
    let mixed = false;
    for (let bi = a.block; bi <= b.block; bi++) {
      const blk = this.doc.blocks[bi]!;
      const s = bi === a.block ? a.offset : 0;
      const e = bi === b.block ? b.offset : blockText(blk).length;
      if (e <= s) continue;
      let pos = 0;
      for (let si = 0; si < blk.spans.length; si++) {
        const sp = blk.spans[si]!;
        const s0 = pos;
        const s1 = pos + sp.text.length;
        if (s1 > s && s0 < e) {
          const v = sp.style[kind];
          if (!seen) { value = v; seen = true; }
          else if (!rgbaSame(value, v)) mixed = true;
        }
        pos = s1;
      }
    }
    return { value, mixed };
  }

  /** Ctrl+\ — strip every inline mark from the selection (Notion). With a
   *  collapsed caret it just disarms pending typing styles. */
  private clearFormat(): void {
    if (this.tableCaret) {
      const sel = this.tableSelRange();
      if (!sel) { this.pending = null; return; }
      const cell = this.tableCellAt(sel[0]);
      if (!cell) return;
      this.mutate("format");
      styleRange(cell, sel[0].offset, sel[1].offset, {
        weight: undefined, italic: false, underline: false, strikethrough: false,
        code: false, color: undefined, highlight: undefined,
      });
      this.inserted();
      return;
    }
    if (this.anchor === null) { this.pending = null; return; }
    const patch: Partial<TextStyle> = {
      weight: undefined, italic: false, underline: false, strikethrough: false,
      code: false, color: undefined, highlight: undefined,
    };
    this.mutate("format");
    const a = docCompare(this.anchor, this.caret) <= 0 ? this.anchor : this.caret;
    const b = docCompare(this.anchor, this.caret) <= 0 ? this.caret : this.anchor;
    for (let bi = a.block; bi <= b.block; bi++) {
      const blk = this.doc.blocks[bi]!;
      const s = bi === a.block ? a.offset : 0;
      const e = bi === b.block ? b.offset : blockText(blk).length;
      if (e > s) styleRange(blk, s, e, patch);
    }
    this.inserted();
  }

  // ── Unified export options dialog ─────────────────────────────────────────

  private exportControlDisabled(id: string, d: ExportDialogState | null = this.exportDialog): boolean {
    if (!d) return false;
    const png = d.format === "png";
    const archival = id === "toggle:links" || id === "toggle:source" || id === "toggle:assets";
    if (!png && id.startsWith("scale:")) return true;
    if (png && (id.startsWith("orientation:") || archival)) return true;
    return false;
  }

  private exportDialogLayout(): { panel: EditorRect; controls: ExportDialogControl[] } {
    const w = Math.min(EXPORT_DIALOG_W, Math.max(380, this.rect.w - 40));
    const h = Math.min(EXPORT_DIALOG_H, Math.max(380, this.rect.h - 32));
    const panel = {
      x: this.rect.x + (this.rect.w - w) / 2,
      y: this.rect.y + (this.rect.h - h) / 2,
      w, h,
    };
    const controls: ExportDialogControl[] = [];
    const rowY = [54, 83, 112, 141, 170];
    const controlX = panel.x + 106;
    const controlW = panel.x + panel.w - 16 - controlX;
    const addSegments = (row: number, y: number, entries: [string, string][]) => {
      const gap = 4;
      const cw = (controlW - gap * (entries.length - 1)) / entries.length;
      entries.forEach(([id, label], i) => {
        controls.push({
          id, label, row,
          disabled: this.exportControlDisabled(id),
          rect: { x: controlX + i * (cw + gap), y: panel.y + y, w: cw, h: 24 },
        });
      });
    };
    addSegments(0, rowY[0]!, [["format:pdf", "PDF"], ["format:png", "PNG"]]);
    addSegments(1, rowY[1]!, [["size:a4", "A4"], ["size:letter", "Letter"]]);
    addSegments(2, rowY[2]!, [["orientation:portrait", "Portrait"], ["orientation:landscape", "Landscape"]]);
    addSegments(3, rowY[3]!, [["margins:narrow", "Narrow"], ["margins:normal", "Normal"], ["margins:wide", "Wide"]]);
    addSegments(4, rowY[4]!, [["scale:1", "1×"], ["scale:2", "2×"], ["scale:3", "3×"]]);
    const toggles: [string, number][] = [
      ["toggle:title", 220], ["toggle:links", 247], ["toggle:source", 274], ["toggle:assets", 301],
    ];
    toggles.forEach(([id, y], row) => {
      controls.push({
        id, label: id, row: row + 5,
        disabled: this.exportControlDisabled(id),
        rect: { x: panel.x + panel.w - 62, y: panel.y + y, w: 46, h: 24 },
      });
    });
    const by = panel.y + panel.h - 42;
    controls.push({ id: "cancel", label: "Cancel", row: 10, rect: { x: panel.x + panel.w - 206, y: by, w: 62, h: 30 } });
    controls.push({ id: "copy", label: "Copy", row: 10, rect: { x: panel.x + panel.w - 138, y: by, w: 62, h: 30 } });
    controls.push({ id: "save", label: "Save", row: 10, rect: { x: panel.x + panel.w - 70, y: by, w: 54, h: 30 } });
    return { panel, controls };
  }

  private openExportDialog(): void {
    this.ctxMenu = null;
    this.slash = null;
    this.hideToolbar();
    this.exportDialog = {
      format: this.lastExportFormat,
      options: { ...this.lastExportOptions, mode: "vector" },
      selected: 0,
      t0: this.time,
    };
    this.exportDialog.selected = this.exportDialogLayout().controls.length - 1;
    this.dirty = true;
  }

  private closeExportDialog(): void {
    this.exportDialog = null;
    this.dirty = true;
  }

  private activateExportDialogControl(id: string): void {
    const d = this.exportDialog;
    if (!d) return;
    const opts = d.options;
    if (id === "cancel") { this.closeExportDialog(); return; }
    const control = this.exportDialogLayout().controls.find(c => c.id === id);
    if (control?.disabled) return;
    if (id === "copy" || id === "save") {
      const finalOpts: DocExportOptions = { ...opts };
      const fmt = d.format;
      this.lastExportOptions = { ...finalOpts };
      this.lastExportFormat = fmt;
      this.closeExportDialog();
      void this.exportDoc(fmt, id, finalOpts);
      return;
    }
    const [kind, value] = id.split(":");
    if (kind === "format") d.format = value as ExportDialogState["format"];
    else if (kind === "size") opts.pageSize = value as DocExportOptions["pageSize"];
    else if (kind === "orientation") opts.orientation = value as DocExportOptions["orientation"];
    else if (kind === "margins") opts.margins = value as DocExportOptions["margins"];
    else if (kind === "scale") opts.scale = Number(value) || 2;
    else if (id === "toggle:title") opts.includeTitle = !(opts.includeTitle ?? true);
    else if (id === "toggle:links") opts.includeLinks = !(opts.includeLinks ?? true);
    else if (id === "toggle:source") opts.includeSource = !(opts.includeSource ?? true);
    else if (id === "toggle:assets") opts.includeAssets = !(opts.includeAssets ?? true);
    const controls = this.exportDialogLayout().controls;
    if (controls[d.selected]?.disabled) d.selected = controls.length - 1;
    this.dirty = true;
  }

  private exportDialogHit(x: number, y: number): ExportDialogControl | null {
    if (!this.exportDialog) return null;
    const { controls } = this.exportDialogLayout();
    for (let i = 0; i < controls.length; i++) {
      const c = controls[i]!;
      if (inside(x, y, c.rect)) return c;
    }
    return null;
  }

  private handleExportDialogKey(e: KeyboardEvent): boolean {
    const d = this.exportDialog;
    if (!d) return false;
    const { controls } = this.exportDialogLayout();
    const k = e.key;
    if (k === "Escape") { this.closeExportDialog(); return true; }
    if ((e.ctrlKey || e.metaKey) && k === "Enter") { this.activateExportDialogControl("save"); return true; }
    if (k === "Tab" || k === "ArrowDown" || k === "ArrowRight" || k === "ArrowUp" || k === "ArrowLeft") {
      const dir = k === "ArrowUp" || k === "ArrowLeft" || (k === "Tab" && e.shiftKey) ? -1 : 1;
      for (let n = 1; n <= controls.length; n++) {
        const next = (d.selected + dir * n + controls.length) % controls.length;
        if (!controls[next]?.disabled) { d.selected = next; break; }
      }
      this.dirty = true;
      return true;
    }
    if (k === "Enter" || k === " ") {
      const c = controls[d.selected];
      if (c) this.activateExportDialogControl(c.id);
      return true;
    }
    return true;
  }

  private exportControlActive(c: ExportDialogControl, d: ExportDialogState): boolean {
    const opts = d.options;
    const [kind, value] = c.id.split(":");
    if (kind === "format") return d.format === value;
    if (kind === "size") return (opts.pageSize ?? "a4") === value;
    if (kind === "orientation") return (opts.orientation ?? "portrait") === value;
    if (kind === "margins") return (opts.margins ?? "normal") === value;
    if (kind === "scale") return String(opts.scale ?? 2) === value;
    return false;
  }

  /** Raster scale for surface-space UI/document text. Logical layout stays
   *  in CSS-like px; only glyph rasterization moves up to device pixels. */
  private textScale(): number {
    return Math.max(1, this.dpr);
  }

  private rasterChunk(face: string, size: number, text: string): ChunkBitmap | null {
    return this.cache.getChunk(face, size * this.textScale(), text);
  }

  private snapTextPx(v: number): number {
    const scale = this.textScale();
    return Math.round(v * scale) / scale;
  }

  private drawRasterChunk(p: GpuTextPass, chunk: ChunkBitmap,
    x: number, y: number, color: Rgba): void {
    drawTextChunk(p, this.atlas, chunk,
      this.snapTextPx(x), this.snapTextPx(y), color, this.textScale());
  }

  private uiText(p: GpuTextPass, text: string, x: number, y: number,
    size: number, color: Rgba, face = "inter:400:normal"): number {
    const chunk = this.rasterChunk(face, size, text);
    if (!chunk || !chunk.pieces.length) return 0;
    this.drawRasterChunk(p, chunk, x, y, color);
    return chunk.w / this.textScale();
  }

  private renderExportDialog(p: GpuTextPass, t: EditorTheme): void {
    const d = this.exportDialog;
    if (!d) return;
    const { panel, controls } = this.exportDialogLayout();
    const opts = d.options;
    p.rect(this.rect.x, this.rect.y, this.rect.w, this.rect.h, [0, 0, 0, 0.32]);
    const e = this.animationsOn ? easeOutCubic(clamp01((this.time - d.t0) / POP_DUR)) : 1;
    const dy = (1 - e) * 5;
    const alpha = (c: Rgba): Rgba => [c[0], c[1], c[2], c[3] * e];
    const mul = (c: Rgba, f: number): Rgba => [c[0], c[1], c[2], c[3] * f];
    const dark = t.toolbarBg[0] < 0.5;
    const panelBg: Rgba = dark ? [0x29 / 255, 0x29 / 255, 0x29 / 255, 0.99] : [1, 1, 1, 0.99];
    const hairline: Rgba = dark ? [0x38 / 255, 0x38 / 255, 0x38 / 255, 1] : [0xe1 / 255, 0xe1 / 255, 0xe1 / 255, 1];
    const inset: Rgba = dark ? [0x2c / 255, 0x2c / 255, 0x2c / 255, 1] : [0, 0, 0, 0.035];
    const activeFill: Rgba = dark ? [0x36 / 255, 0x36 / 255, 0x36 / 255, 1] : [0, 0, 0, 0.075];
    const focusFill: Rgba = [t.selection[0], t.selection[1], t.selection[2], 0.16];
    const accentFill: Rgba = [t.caret[0], t.caret[1], t.caret[2], 0.15];
    const x = panel.x, y = panel.y + dy, w = panel.w, h = panel.h;

    p.roundedRect(x + 2, y + 4, w, h, 9, alpha([0, 0, 0, dark ? 0.32 : 0.14]));
    p.roundedRect(x - 1, y - 1, w + 2, h + 2, 9, alpha(hairline));
    p.roundedRect(x, y, w, h, 8, alpha(panelBg));

    this.uiText(p, "Export document", x + 16, y + 14, 13, alpha(t.text), "inter:600:normal");
    p.rect(x + 12, y + 42, w - 24, 1, alpha(hairline));

    const labels = ["Format", "Page size", "Orientation", "Margins", "PNG scale"];
    const rowY = [54, 83, 112, 141, 170];
    labels.forEach((label, row) => {
      this.uiText(p, label, x + 16, y + rowY[row]! + 6, 12, alpha(t.textMuted), "inter:500:normal");
    });

    controls.forEach((c, index) => {
      if (c.id === "cancel" || c.id === "copy" || c.id === "save" || c.id.startsWith("toggle:")) return;
      const rx = c.rect.x;
      const ry = c.rect.y + dy;
      const selected = index === d.selected;
      const active = this.exportControlActive(c, d);
      if (selected) p.roundedRect(rx - 2, ry - 2, c.rect.w + 4, c.rect.h + 4, 7, alpha(focusFill));
      p.roundedRect(rx, ry, c.rect.w, c.rect.h, 5,
        alpha(c.disabled ? mul(inset, 0.45) : active ? activeFill : inset));
      const tw = this.cache.getRun("inter:500:normal", 12, c.label)?.advance ?? c.label.length * 7;
      const color = c.disabled ? mul(t.textMuted, 0.48) : active ? t.text : t.textMuted;
      this.uiText(p, c.label, rx + (c.rect.w - tw) / 2, ry + 6, 12, alpha(color), "inter:500:normal");
    });

    p.rect(x + 12, y + 208, w - 24, 1, alpha(hairline));
    controls.forEach((c, index) => {
      if (!c.id.startsWith("toggle:")) return;
      const rx = c.rect.x;
      const ry = c.rect.y + dy;
      const selected = index === d.selected;
      const on = c.id === "toggle:title" ? (opts.includeTitle ?? true)
        : c.id === "toggle:links" ? (opts.includeLinks ?? true)
        : c.id === "toggle:source" ? (opts.includeSource ?? true)
        : (opts.includeAssets ?? true);
      const label = c.id === "toggle:title" ? "Document title header"
        : c.id === "toggle:links" ? "Clickable links"
        : c.id === "toggle:source" ? "Embed source JSON"
        : "Embed image assets";
      if (selected) p.roundedRect(rx - 2, ry - 1, c.rect.w + 4, c.rect.h + 2, 6, alpha(focusFill));
      this.uiText(p, label, x + 16, ry + 6, 12,
        alpha(c.disabled ? mul(t.textMuted, 0.48) : t.text), "inter:500:normal");
      const bx = x + w - 62;
      p.roundedRect(bx, ry + 1, 46, 22, 5,
        alpha(c.disabled ? mul(inset, 0.45) : on ? activeFill : inset));
      const state = on ? "On" : "Off";
      const sw = this.cache.getRun("inter:500:normal", 11, state)?.advance ?? state.length * 6.5;
      this.uiText(p, state, bx + (46 - sw) / 2, ry + 6, 11,
        alpha(c.disabled ? mul(t.textMuted, 0.45) : on ? t.text : t.textMuted), "inter:500:normal");
    });

    p.rect(x + 12, y + h - 52, w - 24, 1, alpha(hairline));
    const buttons = controls.slice(-3);
    buttons.forEach((c) => {
      const rx = c.rect.x, ry = c.rect.y + dy;
      const index = controls.indexOf(c);
      const isSave = c.id === "save";
      if (index === d.selected) p.roundedRect(rx - 2, ry - 2, c.rect.w + 4, c.rect.h + 4, 7, alpha(focusFill));
      p.roundedRect(rx, ry, c.rect.w, c.rect.h, 5,
        alpha(isSave ? accentFill : inset));
      const tw = this.cache.getRun("inter:500:normal", 12, c.label)?.advance ?? c.label.length * 7;
      this.uiText(p, c.label, rx + (c.rect.w - tw) / 2, ry + 8, 12,
        alpha(isSave ? t.caret : t.textMuted), "inter:500:normal");
    });
  }

  // ── Export ────────────────────────────────────────────────────────────────

  private showToast(text: string): void {
    this.toast = { text, t: this.time };
    this.ctx.requestFrame();
  }

  private showExportProgress(progress: DocExportProgress): void {
    const label = progress.phase === "preparing" ? "Preparing PDF export"
      : progress.phase === "layout" ? "Laying out PDF"
      : progress.phase === "fonts" ? "Embedding PDF fonts"
      : progress.phase === "rendering" ? "Rendering PDF pages"
      : progress.phase === "embedding" ? "Embedding PDF attachments"
      : "Compressing PDF";
    const page = progress.page && progress.pages ? ` ${progress.page}/${progress.pages}` : "";
    const pct = Math.round(clamp01(progress.progress) * 100);
    this.toast = {
      text: `${label}${page} — ${pct}%`,
      t: this.time,
      progress: clamp01(progress.progress),
      sticky: true,
    };
    this.ctx.requestFrame();
  }

  private pdfExportClient(): DocPdfExportClient {
    if (!this.pdfExporter) this.pdfExporter = new DocPdfExportClient();
    return this.pdfExporter;
  }

  private async exportPdfBytesMain(title: string, opts: DocExportOptions | undefined,
    report: (progress: DocExportProgress) => void): Promise<Uint8Array> {
    if ((opts?.mode ?? "vector") === "raster" || process.env.SALTICUS_RASTER_PDF === "1") {
      return docPdfBytes(this.doc, this.cache, this.theme, title, opts, report);
    }
    try {
      return await docVectorPdfBytes(this.doc, this.cache, this.theme, title, opts, report);
    } catch (err) {
      log.warn("export", `vector PDF failed, using raster fallback: ${String(err)}`);
      return docPdfBytes(this.doc, this.cache, this.theme, title, opts, report);
    }
  }

  private async exportPdfBytes(title: string, opts: DocExportOptions | undefined): Promise<Uint8Array> {
    const report = (progress: DocExportProgress) => this.showExportProgress(progress);
    report({ phase: "preparing", progress: 0 });
    const forceRaster = (opts?.mode ?? "vector") === "raster" || process.env.SALTICUS_RASTER_PDF === "1";
    try {
      const result = await this.pdfExportClient().export({
        doc: this.doc,
        theme: this.theme,
        title,
        options: opts,
        forceRaster,
      }, report);
      if (result.fallbackError) {
        log.warn("export", `vector PDF failed in worker, using raster fallback: ${result.fallbackError}`);
      }
      return result.bytes;
    } catch (err) {
      if (this.disposed) throw err;
      log.warn("export", `PDF worker failed, using main-thread fallback: ${String(err)}`);
      return this.exportPdfBytesMain(title, opts, report);
    }
  }

  /** Software-render the whole document through the shared export geometry.
   *  PNG is a continuous image; PDF paginates the same layout at line
   *  boundaries. Saving writes to ~/Downloads; copying PNG places real image
   *  data on the clipboard, while PDF is copied as its exported file object. */
  private async exportDoc(fmt: "png" | "pdf", dest: "save" | "copy", opts?: DocExportOptions): Promise<void> {
    if (!this.cache.ready) { this.showToast("Export needs fonts to finish loading"); return; }
    const title = this.titleText() || "Untitled";
    const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-");
    const safe = title.trim().replace(/[\\/:*?"<>|]/g, "").replace(/\s+/g, "-").slice(0, 64) || "document";
    const path = join(downloadsDir(), `${safe}-${stamp}.${fmt}`);
    // PNG is a continuous image: orientation is meaningless because only the
    // page width participates in its layout, so ignore any PDF-only landscape
    // choice left over in the unified dialog.
    const effectiveOpts = fmt === "png" && opts ? { ...opts, orientation: "portrait" as const } : opts;
    try {
      if (dest === "copy" && fmt === "png") {
        const img = renderDocPngImage(this.doc, this.cache, this.theme, title, effectiveOpts);
        if (!clipboardSetImage(img.w, img.h, img.data)) {
          this.showToast("Copy failed: image clipboard unavailable");
          return;
        }
        this.showToast("Copied PNG");
        return;
      }
      let bytes: Uint8Array;
      if (fmt === "png") {
        bytes = docPngBytes(this.doc, this.cache, this.theme, title, effectiveOpts);
      } else {
        bytes = await this.exportPdfBytes(title, effectiveOpts);
      }
      writeFileSync(path, bytes);
      if (dest === "copy") {
        if (!clipboardSetFile(path)) {
          this.showToast("Copy failed: file clipboard unavailable");
          return;
        }
        this.showToast(`Copied ${fmt.toUpperCase()} file`);
      } else {
        this.showToast(`Saved ${path}`);
      }
    } catch (err) {
      this.showToast(`Export failed: ${String(err).slice(0, 80)}`);
    }
  }

  // ── Clipboard ─────────────────────────────────────────────────────────────

  /** Internal structured copy — lets paste restore block kinds + spans when
   *  the OS clipboard still holds the text we exported. */
  private internalClip: { text: string; blocks: Block[] } | null = null;

  /** Deep-copy of the selected block range — first/last blocks sliced at the
   *  anchor/caret offsets, middle blocks whole. */
  private sliceSelection(): Block[] {
    const a = docCompare(this.anchor!, this.caret) <= 0 ? this.anchor! : this.caret;
    const b = docCompare(this.anchor!, this.caret) <= 0 ? this.caret : this.anchor!;
    const out: Block[] = [];
    for (let bi = a.block; bi <= b.block; bi++) {
      const src = this.doc.blocks[bi]!;
      const s = bi === a.block ? a.offset : 0;
      const e = bi === b.block ? b.offset : blockText(src).length;
      const tmp = { spans: src.spans.map(sp => ({ text: sp.text, style: { ...sp.style } })) };
      spliceSpans(tmp, e, Infinity);
      spliceSpans(tmp, 0, s);
      const copy: Block = { id: newBlockId(), kind: src.kind, spans: tmp.spans };
      cloneBlockPayload(src, copy);
      out.push(copy);
    }
    return out;
  }

  private copy(cut: boolean): void {
    if (this.tableCaret) {
      const spans = this.sliceTableSelection();
      if (spans.length === 0) return;
      const text = serializeFragment(spans);
      clipboardSet(text);
      // Cell fragments are inline-only; don't let a stale whole-document
      // internal clipboard resurrect unrelated structure on paste.
      this.internalClip = null;
      if (cut && this.deleteTableSelection()) this.inserted();
      return;
    }
    if (this.anchor === null || docCompare(this.anchor, this.caret) === 0) return;
    const a = docCompare(this.anchor, this.caret) <= 0 ? this.anchor : this.caret;
    const b = docCompare(this.anchor, this.caret) <= 0 ? this.caret : this.anchor;
    const blocks = this.sliceSelection();
    // The OS clipboard is plain-text only, so rich content travels as
    // markdown (see clipmd.ts). Interior slices of a single block export
    // inline marks only — a copied phrase shouldn't carry its block's
    // list/heading marker.
    const whole = a.block !== b.block ||
      (a.offset === 0 && b.offset === blockText(this.doc.blocks[b.block]!).length);
    const text = whole ? serializeBlocks(blocks) : serializeFragment(blocks[0]!.spans);
    clipboardSet(text);
    this.internalClip = { text, blocks };
    if (cut) this.deleteSelection();
  }

  private paste(plain = false): void {
    if (this.caret.block === TITLE_BLOCK) { this.titlePaste(); return; }
    const clip = clipboardGetRich();
    // oxlint-disable-next-line no-control-regex — intentional: strips control chars
    const text = clip.text.replace(/\r\n?/g, "\n").replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g, "");
    if (!text && !clip.html) return;
    if (this.tableCaret) {
      this.pending = null;
      this.pasteTableClipboard(text, clip.html, plain);
      return;
    }
    this.pending = null;
    const parkedTable = this.blockOf(this.caret)?.kind === "table";
    if (parkedTable) {
      this.activateTableEnd(this.caret.block);
      this.pasteTableClipboard(text, clip.html, plain);
      return;
    }
    this.mutate("paste");
    if (this.anchor !== null) this.deleteSelection(false);
    const cur = this.blockOf(this.caret);

    // In a codeblock, pasted newlines stay inside the block.
    if (cur?.kind === "codeblock") {
      this.insertRaw(text, false);
      this.inserted();
      return;
    }

    if (!plain) {
      // Internal clipboard: the OS text still matches what we copied → restore
      // the full structure (block kinds + inline styles) instead of plaintext.
      const ic = this.internalClip;
      if (ic && ic.blocks.length > 0 && ic.text === text) {
        this.caret = mergeBlocksAtCaret(this.doc.blocks, this.caret, ic.blocks);
        if (this.doc.blocks[this.caret.block]?.kind === "table") this.activateTableEnd(this.caret.block);
        this.inserted();
        return;
      }

      // A text/html offer is authoritative rich content — convert to
      // markdown and parse it directly. Otherwise fall back to parsing
      // markdown-looking plain text (plain prose stays literal).
      const mdFromHtml = clip.html ? htmlToMarkdown(clip.html) : null;
      const items = mdFromHtml ? parseMarkdownBlocks(mdFromHtml)
        : text && cur ? markdownToItems(text) : null;
      if (items && items.length > 0) {
        const base: SpanStyle = {
          ...(cur ? this.typingStyle(cur, this.caret.offset) ?? FALLBACK_STYLE : FALLBACK_STYLE),
          code: undefined,
          underline: undefined,
          strikethrough: undefined,
        };
        this.caret = mergeBlocksAtCaret(this.doc.blocks, this.caret,
          items.map(it => itemToBlock(it, base)));
        if (this.doc.blocks[this.caret.block]?.kind === "table") this.activateTableEnd(this.caret.block);
        this.inserted();
        return;
      }
    }

    if (!text) return;
    const lines = text.split("\n");
    if (lines.length === 1) {
      this.insertRaw(lines[0]!, false);
    } else {
      // First line into current block; rest become new blocks.
      this.insertRaw(lines[0]!, false);
      const b = this.blockOf(this.caret)!;
      const tail = takeSpansFrom(b, this.caret.offset);
      const baseStyle = b.spans[0]?.style ?? tail[0]?.style ?? FALLBACK_STYLE;
      const newBlocks: Block[] = lines.slice(1).map((l) => ({
        id: newBlockId(),
        kind: "paragraph" as const,
        spans: l ? [{ text: l, style: { ...baseStyle } }] : [],
      }));
      // Last line gets the tail spans appended.
      const last = newBlocks[newBlocks.length - 1]!;
      last.spans.push(...tail);
      this.doc.blocks.splice(this.caret.block + 1, 0, ...newBlocks);
      this.caret = { block: this.caret.block + newBlocks.length, offset: lines[lines.length - 1]!.length };
    }
    this.inserted();
  }

  // ── Undo/redo ─────────────────────────────────────────────────────────────

  private undo(): void {
    const s = this.history.undo(this.doc.blocks, this.caret, this.anchor, this.titleText(),
      this.tableCaret, this.tableAnchor);
    if (!s) return;
    this.doc.blocks = s.blocks;
    this.caret = s.caret;
    this.anchor = s.anchor;
    this.tableCaret = s.tableCaret ? { ...s.tableCaret } : null;
    this.tableAnchor = s.tableAnchor ? { ...s.tableAnchor } : null;
    if (this.tableCaret) {
      const cp = this.clampTablePos(this.tableCaret);
      if (cp) this.tableCaret = cp;
      else this.clearTableEdit();
    }
    if (s.title !== this.titleText()) this.commitTitle(s.title);
    this.slash = null;
    this.hideToolbar();
    this.pending = null;
    this.inserted();
  }

  private redo(): void {
    const s = this.history.redo(this.doc.blocks, this.caret, this.anchor, this.titleText(),
      this.tableCaret, this.tableAnchor);
    if (!s) return;
    this.doc.blocks = s.blocks;
    this.caret = s.caret;
    this.anchor = s.anchor;
    this.tableCaret = s.tableCaret ? { ...s.tableCaret } : null;
    this.tableAnchor = s.tableAnchor ? { ...s.tableAnchor } : null;
    if (this.tableCaret) {
      const cp = this.clampTablePos(this.tableCaret);
      if (cp) this.tableCaret = cp;
      else this.clearTableEdit();
    }
    if (s.title !== this.titleText()) this.commitTitle(s.title);
    this.pending = null;
    this.inserted();
  }

  private moveTableWord(dir: -1 | 1, shift: boolean): void {
    if (!this.tableCaret) return;
    this.extendTableSelection(shift);
    const cell = this.tableCellAt(this.tableCaret);
    if (!cell) return;
    const text = spansText(cell.spans);
    const offset = dir < 0
      ? wordStartOffset(text, this.tableCaret.offset)
      : wordEndOffset(text, this.tableCaret.offset);
    if (offset === this.tableCaret.offset) {
      const next = this.stepTableCell(this.tableCaret, dir);
      if (next) {
        this.tableAnchor = null;
        this.tableCaret = next;
      } else {
        this.deactivateTable();
        this.moveWord(dir, shift);
      }
    } else {
      this.tableCaret = { ...this.tableCaret, offset };
    }
    this.tableCaretBias = dir < 0 ? "next" : "prev";
    this.tableGoalX = null;
    this.blinkT = 0;
  }

  private backspaceTableWord(): void {
    if (!this.tableCaret) return;
    if (this.deleteTableSelection()) { this.inserted(); return; }
    const cell = this.tableCellAt(this.tableCaret);
    if (!cell) { this.backspaceTable(); return; }
    const start = wordStartOffset(spansText(cell.spans), this.tableCaret.offset);
    if (start === this.tableCaret.offset) { this.backspaceTable(); return; }
    this.mutate("delete");
    spliceSpans(cell, start, this.tableCaret.offset - start);
    this.tableCaret = { ...this.tableCaret, offset: start };
    this.inserted();
  }

  private deleteTableWordForward(): void {
    if (!this.tableCaret) return;
    if (this.deleteTableSelection()) { this.inserted(); return; }
    const cell = this.tableCellAt(this.tableCaret);
    if (!cell) { this.forwardDeleteTable(); return; }
    const end = wordEndOffset(spansText(cell.spans), this.tableCaret.offset);
    if (end === this.tableCaret.offset) { this.forwardDeleteTable(); return; }
    this.mutate("delete");
    spliceSpans(cell, this.tableCaret.offset, end - this.tableCaret.offset);
    this.inserted();
  }

  private moveTableDocBoundary(dir: -1 | 1, shift: boolean): void {
    if (!this.tableCaret) return;
    this.extendTableSelection(shift);
    const shape = this.tableShape(this.tableCaret);
    if (!shape) return;
    const row = dir < 0 ? 0 : shape.rows - 1;
    const col = dir < 0 ? 0 : shape.cols - 1;
    const probe = this.clampTablePos({ ...this.tableCaret, row, col, offset: 0 });
    if (!probe) return;
    const cell = this.tableCellAt(probe);
    this.tableCaret = { ...probe, offset: dir < 0 ? 0 : cell ? cellLength(cell) : 0 };
    if (!this.sameTableCell(this.tableCaret, this.tableAnchor ?? this.tableCaret)) this.tableAnchor = null;
    this.tableCaretBias = dir < 0 ? "next" : "prev";
    this.tableGoalX = null;
    this.blinkT = 0;
  }

  private moveTableBlock(dir: -1 | 1): void {
    if (!this.tableCaret) return;
    const i = this.tableCaret.block;
    const j = i + dir;
    if (j < 0 || j >= this.doc.blocks.length) return;
    this.mutate("move");
    const [blk] = this.doc.blocks.splice(i, 1);
    this.doc.blocks.splice(j, 0, blk!);
    this.tableCaret = { ...this.tableCaret, block: j };
    if (this.tableAnchor?.block === i) this.tableAnchor = { ...this.tableAnchor, block: j };
    this.caret = { block: j, offset: 0 };
    this.anchor = null;
    this.inserted();
  }

  private tableTab(shift: boolean): void {
    if (!this.tableCaret) return;
    const pos = this.tableCaret;
    const shape = this.tableShape(pos);
    if (!shape) return;
    const atEnd = !shift && pos.row === shape.rows - 1 && pos.col === shape.cols - 1;
    if (atEnd) {
      this.mutate("table-row");
      const table = tableOf(this.doc.blocks[pos.block]);
      if (table) insertTableRow(table, table.rows.length);
      this.tableCaret = { block: pos.block, row: pos.row + 1, col: 0, offset: 0 };
      this.tableAnchor = null;
      this.inserted();
      return;
    }
    this.moveTableCellStep(shift ? -1 : 1, false);
    this.ctx.requestFrame();
  }

  /** Key handling while a table cell owns the edit session. Returns true for
   *  every key it consumes; unhandled chords fall through to global/chrome. */
  private handleTableKey(e: KeyboardEvent): boolean {
    if (!this.tableCaret) return false;
    const k = e.key;
    if (e.ctrlKey || e.metaKey) {
      if (k === "Backspace") { this.backspaceTableWord(); return true; }
      if (k === "Delete") { this.deleteTableWordForward(); return true; }
      if (k === "ArrowLeft") { this.moveTableWord(-1, e.shiftKey); return true; }
      if (k === "ArrowRight") { this.moveTableWord(1, e.shiftKey); return true; }
      if (k === "Home") { this.moveTableDocBoundary(-1, e.shiftKey); return true; }
      if (k === "End") { this.moveTableDocBoundary(1, e.shiftKey); return true; }
      if (e.shiftKey && k === "ArrowUp") { this.moveTableBlock(-1); return true; }
      if (e.shiftKey && k === "ArrowDown") { this.moveTableBlock(1); return true; }
      switch ((k ?? "").toLowerCase()) {
        case "a": this.selectTableCell(); return true;
        case "c": this.copy(false); return true;
        case "x":
          if (e.shiftKey) { this.applyFormat("strike"); return true; }
          this.copy(true);
          return true;
        case "v": this.paste(e.shiftKey); return true;
        case "z": if (e.shiftKey) this.redo(); else this.undo(); return true;
        case "y": this.redo(); return true;
        case "b": this.applyFormat("bold"); return true;
        case "i": this.applyFormat("italic"); return true;
        case "u": this.applyFormat("underline"); return true;
        case "e": this.applyFormat("code"); return true;
        case "s": if (e.shiftKey) { this.applyFormat("strike"); return true; } return false;
        case "\\": this.clearFormat(); return true;
        default: return false;
      }
    }
    switch (k) {
      case "Backspace": this.backspaceTable(); return true;
      case "Delete": this.forwardDeleteTable(); return true;
      case "Enter":
        this.tableEnter(true);
        this.inserted();
        return true;
      case "Escape": this.deactivateTable(); return true;
      case "ArrowLeft":
        if (e.altKey) this.moveTableWord(-1, e.shiftKey); else this.moveTableHorizontal(-1, e.shiftKey);
        return true;
      case "ArrowRight":
        if (e.altKey) this.moveTableWord(1, e.shiftKey); else this.moveTableHorizontal(1, e.shiftKey);
        return true;
      case "ArrowUp": this.moveTableVertical(-1, e.shiftKey); return true;
      case "ArrowDown": this.moveTableVertical(1, e.shiftKey); return true;
      case "Home": this.moveTableHomeEnd(-1, e.shiftKey); return true;
      case "End": this.moveTableHomeEnd(1, e.shiftKey); return true;
      case "Tab": this.tableTab(e.shiftKey); return true;
      default:
        if (k && k.length === 1 && !this.textInputActive) {
          this.insertTableText(k);
          return true;
        }
        return false;
    }
  }

  // ── Keys ──────────────────────────────────────────────────────────────────

  private handleKey(e: KeyboardEvent): boolean {
    const k = e.key;
    if (this.ctxMenu) {
      const m = this.ctxMenu;
      if (k === "Escape") { this.ctxMenu = null; return true; }
      if (m.subOpen) {
        const count = this.submenuEntries(m).length;
        if (count > 0) {
          if (k === "ArrowDown") { m.subIndex = (m.subIndex + 1) % count; return true; }
          if (k === "ArrowUp") { m.subIndex = (m.subIndex - 1 + count) % count; return true; }
        }
        if (k === "ArrowLeft") { m.subOpen = false; m.subKind = null; return true; }
        if (k === "Enter" || k === "Tab") { this.activateSubmenuEntry(m, m.subIndex); return true; }
        return true;
      }
      if (k === "ArrowDown" || k === "ArrowUp") {
        const dir = k === "ArrowDown" ? 1 : -1;
        for (let n = 1; n <= m.rows.length; n++) {
          const i = (m.index + dir * n + m.rows.length) % m.rows.length;
          const r = m.rows[i]!;
          if (!("sep" in r) && !r.disabled) { m.index = i; break; }
        }
        return true;
      }
      if (k === "ArrowRight" || k === "Enter" || k === "Tab") {
        const row = m.rows[m.index];
        if (row && !("sep" in row) && !row.disabled) {
          if (this.subKindForRow(row) !== null) this.openSubmenu(m, m.index);
          else if (k !== "ArrowRight") this.ctxAction(row.id);
        }
        return true;
      }
      return true; // swallow everything else while the menu is up
    }
    if (this.toolbarPop && k === "Escape") {
      this.toolbarPop = null;
      this.toolbarPopRect = null;
      this.toolbarPopCells = [];
      return true;
    }
    if (this.tableTonePop && k === "Escape") {
      this.tableTonePop = null;
      return true;
    }
    if (this.caret.block === TITLE_BLOCK) return this.handleTitleKey(e);
    if (this.tableCaret && this.handleTableKey(e)) return true;
    if (this.slash) {
      if (k === "Escape") { this.slash = null; return true; }
      if (k === "ArrowDown") { this.slash.index = (this.slash.index + 1) % this.slash.items.length; return true; }
      if (k === "ArrowUp") { this.slash.index = (this.slash.index - 1 + this.slash.items.length) % this.slash.items.length; return true; }
      if (k === "Enter" || k === "Tab") { this.applySlash(this.slash.index); return true; }
      if (k === "Backspace") {
        const b = this.blockOf({ block: this.slash.block, offset: 0 });
        if (!b || this.caret.offset <= this.slash.slashOffset) { this.slash = null; }
        this.backspace();
        this.updateSlashQuery();
        return true;
      }
      // Caret navigation dismisses the menu — the query would go stale.
      if (k === "ArrowLeft" || k === "ArrowRight" || k === "Home" || k === "End" ||
        k === "PageUp" || k === "PageDown") {
        this.slash = null;
      }
      // Fall through to typing.
    }
    if (e.ctrlKey || e.metaKey) {
      // Word-level nav/edit first — these keys aren't letters.
      if (k === "Backspace") { this.backspaceWord(); return true; }
      if (k === "Delete") { this.deleteWordForward(); return true; }
      if (k === "ArrowLeft") { this.moveWord(-1, e.shiftKey); return true; }
      if (k === "ArrowRight") { this.moveWord(1, e.shiftKey); return true; }
      if (k === "Home") { this.moveDocBoundary(-1, e.shiftKey); return true; }
      if (k === "End") { this.moveDocBoundary(1, e.shiftKey); return true; }
      if (k === "Enter") { this.toggleTodoAtCaret(); return true; }
      // Block reorder — Notion/AppFlowy parity.
      if (e.shiftKey && k === "ArrowUp") { this.moveBlock(-1); return true; }
      if (e.shiftKey && k === "ArrowDown") { this.moveBlock(1); return true; }
      switch ((k ?? "").toLowerCase()) {
        case "a": this.selectAll(); return true;
        case "c": this.copy(false); return true;
        case "x": if (e.shiftKey) { this.applyFormat("strike"); return true; } this.copy(true); return true;
        case "v": this.paste(e.shiftKey); return true;
        case "z": if (e.shiftKey) this.redo(); else this.undo(); return true;
        case "y": this.redo(); return true;
        case "b": this.applyFormat("bold"); return true;
        case "i": this.applyFormat("italic"); return true;
        case "u": this.applyFormat("underline"); return true;
        case "e": this.applyFormat("code"); return true;
        case "s": if (e.shiftKey) { this.applyFormat("strike"); return true; } return false;
        case "\\": this.clearFormat(); return true;
        default: return false;
      }
    }
    switch (k) {
      case "Backspace": this.backspace(); return true;
      case "Delete": this.forwardDelete(); return true;
      case "Enter":
        if (e.shiftKey) { this.mutate("type"); this.insertRaw("\n"); this.inserted(); }
        else this.splitBlock();
        return true;
      case "Escape": this.slash = null; this.hideToolbar(); this.anchor = null; this.pending = null; return true;
      case "ArrowLeft":
        if (e.altKey) this.moveWord(-1, e.shiftKey); else this.moveCaret(-1, e.shiftKey);
        return true;
      case "ArrowRight":
        if (e.altKey) this.moveWord(1, e.shiftKey); else this.moveCaret(1, e.shiftKey);
        return true;
      case "ArrowUp": this.moveLine(-1, e.shiftKey); return true;
      case "ArrowDown": this.moveLine(1, e.shiftKey); return true;
      case "Home": this.moveHome(e.shiftKey); return true;
      case "End": this.moveEnd(e.shiftKey); return true;
      case "PageUp": this.pageMove(-1, e.shiftKey); return true;
      case "PageDown": this.pageMove(1, e.shiftKey); return true;
      case "Tab": this.mutate("type"); this.insertRaw("  "); this.inserted(); return true;
      default:
        // With native text input active, printable chars (including space)
        // arrive via textinput — keydown chars only serve synthetic events.
        if (k && k.length === 1 && !this.textInputActive) {
          this.insertChar(k);
          return true;
        }
        return false;
    }
  }

  private selectAll(): void {
    if (this.doc.blocks.length === 0) return;
    this.pending = null;
    this.anchor = { block: 0, offset: 0 };
    const last = this.doc.blocks.length - 1;
    this.caret = { block: last, offset: blockText(this.doc.blocks[last]!).length };
    this.showToolbar();
  }

  private extendSelection(extend: boolean): void {
    // Any caret move drops armed typing styles (Notion parity).
    this.pending = null;
    if (extend) {
      if (this.anchor === null) this.anchor = { ...this.caret };
      this.showToolbar();
    } else {
      this.anchor = null;
      this.hideToolbar();
    }
  }

  private moveCaret(dir: -1 | 1, shift: boolean): void {
    this.extendSelection(shift);
    // Left at the body's start ascends into the title.
    if (dir < 0 && this.caret.block === 0 && this.caret.offset === 0) {
      this.caret = { block: TITLE_BLOCK, offset: this.titleText().length };
      this.slash = null;
      this.seamBarrier();
      this.goalX = null;
      this.blinkT = 0;
      return;
    }
    const b = this.blockOf(this.caret);
    const len = b ? blockText(b).length : 0;
    let { block, offset } = this.caret;
    offset += dir;
    if (offset < 0 && block > 0) {
      block--;
      offset = blockText(this.doc.blocks[block]!).length;
    } else if (offset > len && block + 1 < this.doc.blocks.length) {
      block++;
      offset = 0;
    }
    // Never park inside a surrogate pair — step over the whole codepoint.
    const nb = this.doc.blocks[block];
    const t = nb ? blockText(nb) : "";
    if (offset > 0 && offset < t.length && isLowSurrogate(t.charCodeAt(offset)) && isHighSurrogate(t.charCodeAt(offset - 1))) {
      offset += dir;
    }
    const landedBlock = clamp(block, 0, Math.max(0, this.doc.blocks.length - 1));
    if (this.caret.block !== block && this.doc.blocks[landedBlock]?.kind === "table" &&
      this.enterTableBlock(landedBlock, dir)) {
      return;
    }
    const endBlock = this.doc.blocks[landedBlock];
    this.caret = { block, offset: clamp(offset, 0, endBlock ? blockText(endBlock).length : 0) };
    this.caretBias = dir < 0 ? "next" : "prev";
    this.goalX = null;
    this.blinkT = 0;
  }

  private biasAtLineEdge(line: LaidLine, pos: DocPos): LineBias {
    return pos.offset === line.blockStart ? "next" : "prev";
  }

  private moveLine(dir: -1 | 1, shift: boolean): void {
    if (!this.layout) return;
    if (this.caret.block === TITLE_BLOCK) {
      if (dir < 0) return; // nothing above the title
      this.extendSelection(shift);
      const gx = this.goalX ?? this.titleXAt(this.caret.offset);
      const first = this.layout.lines[0];
      const off = first ? this.layouter.offsetNearX(first, gx) : 0;
      this.caret = first
        ? { block: first.block, offset: off }
        : { block: 0, offset: 0 };
      this.caretBias = first ? this.biasAtLineEdge(first, this.caret) : "prev";
      this.seamBarrier();
      this.goalX = gx;
      this.blinkT = 0;
      return;
    }
    this.extendSelection(shift);
    const li = this.layouter.lineIndexOf(this.layout, this.caret, this.caretBias);
    if (li < 0) return;
    // Up off the body's first line lands in the title, keeping goal-x.
    if (dir < 0 && li === 0) {
      const cr = this.layouter.caretRect(this.layout, this.caret, this.caretBias);
      const gx = this.goalX ?? cr.x;
      this.caret = { block: TITLE_BLOCK, offset: this.titleOffsetAtX(gx) };
      this.caretBias = "prev";
      this.seamBarrier();
      this.goalX = gx;
      this.blinkT = 0;
      return;
    }
    const atLastLine = dir > 0 && li === this.layout.lines.length - 1;
    const target = this.layout.lines[clamp(li + dir, 0, this.layout.lines.length - 1)]!;
    const cr = this.layouter.caretRect(this.layout, this.caret, this.caretBias);
    const gx = this.goalX ?? cr.x;
    const off = atLastLine ? target.blockEnd : this.layouter.offsetNearX(target, gx);
    if (this.doc.blocks[target.block]?.kind === "table" &&
      this.enterTableBlock(target.block, dir, gx)) {
      if (this.tableCaret) {
        const cell = this.tableCellLayout(this.tableCaret)?.cell;
        this.tableGoalX = cell ? gx - cell.x - TABLE_CELL_PAD_X : gx;
      }
      return;
    }
    this.caret = { block: target.block, offset: off };
    this.caretBias = this.biasAtLineEdge(target, this.caret);
    this.goalX = gx;
    this.blinkT = 0;
  }

  private moveHome(shift: boolean): void {
    if (!this.layout) return;
    this.extendSelection(shift);
    const li = this.layouter.lineIndexOf(this.layout, this.caret, this.caretBias);
    const line = this.layout.lines[Math.max(0, li)]!;
    this.caret = { block: line.block, offset: line.blockStart };
    this.caretBias = "next";
    this.goalX = null;
    this.blinkT = 0;
  }

  private moveEnd(shift: boolean): void {
    if (!this.layout) return;
    this.extendSelection(shift);
    const li = this.layouter.lineIndexOf(this.layout, this.caret, this.caretBias);
    const line = this.layout.lines[Math.max(0, li)]!;
    this.caret = { block: line.block, offset: line.blockEnd };
    this.caretBias = "prev";
    this.goalX = null;
    this.blinkT = 0;
  }

  /** Ctrl+Home / Ctrl+End — jump to the document boundary (the title is the
   *  document's first line, so Ctrl+Home lands at its start). */
  private moveDocBoundary(dir: -1 | 1, shift: boolean): void {
    this.extendSelection(shift);
    if (dir < 0) {
      this.caret = { block: TITLE_BLOCK, offset: 0 };
    } else {
      const last = this.doc.blocks.length - 1;
      this.caret = { block: Math.max(0, last), offset: last >= 0 ? blockText(this.doc.blocks[last]!).length : 0 };
    }
    this.seamBarrier();
    this.caretBias = "prev";
    this.goalX = null;
    this.blinkT = 0;
  }

  /** PageUp/PageDown — move the caret ~one viewport height, keeping goal-x. */
  private pageMove(dir: -1 | 1, shift: boolean): void {
    if (!this.layout) return;
    this.extendSelection(shift);
    const pageH = Math.max(80, this.rect.h - PAD_TOP - TITLE_H - 24);
    if (this.caret.block === TITLE_BLOCK) {
      if (dir < 0) return; // nothing above the title
      const gx = this.goalX ?? this.titleXAt(this.caret.offset);
      const hit = this.layouter.posAtWithBias(this.layout, gx, pageH);
      this.caret = hit.pos;
      this.caretBias = hit.bias;
      this.seamBarrier();
      this.goalX = gx;
      this.blinkT = 0;
      return;
    }
    const cr = this.layouter.caretRect(this.layout, this.caret, this.caretBias);
    const gx = this.goalX ?? cr.x;
    const dy = cr.y + dir * pageH;
    const hit = this.layouter.posAtWithBias(this.layout, gx, dy);
    this.caret = hit.pos;
    this.caretBias = hit.bias;
    this.goalX = gx;
    this.blinkT = 0;
  }

  /** Ctrl+Enter — toggle the todo checkbox under the caret. */
  private toggleTodoAtCaret(): void {
    const b = this.blockOf(this.caret);
    if (b?.kind !== "todo") return;
    this.mutate("toggle");
    b.checked = !b.checked;
    if (this.animationsOn) this.todoAnim = { block: b.id, checked: b.checked!, t0: this.time };
    this.inserted();
  }

  // ── Frame ────────────────────────────────────────────────────────────────

  tick(dt: number): void {
    // Wall-clock delta: the frame governor services an idle app with sparse
    // renderOnce() calls, and the engine caps passed dt at 0.1s — anim clocks
    // must track real elapsed or blink/fades crawl while asleep.
    const nowMs = performance.now();
    const rdt = this.lastTickMs > 0 ? Math.min(0.5, (nowMs - this.lastTickMs) / 1000) : dt;
    this.lastTickMs = nowMs;
    this.time += rdt;
    this.scrollY += (this.scrollTarget - this.scrollY) * Math.min(1, dt * SCROLL_LERP);
    if (Math.abs(this.scrollTarget - this.scrollY) < 0.1) this.scrollY = this.scrollTarget;
    if (Math.abs(this.scrollTarget - this.scrollY) > 0.5) this.scrollActiveT = this.time;
    this.blinkT += rdt;
    const on = this.blinkT % 1 < BLINK_DUTY;
    if (on !== this.blinkOn) {
      this.blinkOn = on;
      if (this.wantsBlink()) this.ctx.requestFrame();
    }

    if (this.flashAnim && this.time - this.flashAnim.t0 > FLASH_DUR) this.flashAnim = null;
    if (this.todoAnim && this.time - this.todoAnim.t0 > CHECK_DUR) this.todoAnim = null;

    // Drag auto-scroll near the top/bottom viewport edges (text-select and
    // block-drag alike — block drags re-derive the insertion slot instead).
    // A title-strip drag stays out: the title is fixed above the scissor,
    // and holding the button there would scroll the body away for nothing.
    if ((this.dragging && this.caret.block !== TITLE_BLOCK) || this.blockDrag) {
      const top = this.rect.y + PAD_TOP + TITLE_H;
      const bot = this.rect.y + this.rect.h - 8;
      let v = 0;
      if (this.dragY < top) v = -Math.min(1, (top - this.dragY) / 60) * 700;
      else if (this.dragY > bot) v = Math.min(1, (this.dragY - bot) / 60 + 0.15) * 700;
      if (v !== 0) {
        this.scrollTarget = clamp(this.scrollTarget + v * dt, 0, this.maxScroll());
        this.scrollActiveT = this.time;
        if (this.blockDrag) {
          this.blockDrag.insert = this.blockInsertIndex(this.docY(this.dragY));
          this.blockDrag.moved = true;
        } else {
          this.extendDragTo(this.dragX, this.dragY);
        }
      }
    }

    // Relayout BEFORE caret math — caretRect on a stale layout returns {0,0}
    // for positions in newly-created blocks, which snaps the scroll to top.
    if (this.dirty && this.rect.w > 0 && this.cache.ready) {
      this.layout = this.layouter.layout(this.doc, Math.max(80, this.rect.w - PAD_X * 2), this.theme);
      this.dirty = false;
    }

    if (this.layout) {
      // The title caret is measured off the title run, not the doc layout.
      const r = this.tableCaret
        ? this.tableCaretRect(this.tableCaret, this.tableCaretBias)
        : this.caret.block === TITLE_BLOCK
          ? { x: this.titleXAt(this.caret.offset), y: this.caretY, h: this.caretH }
          : this.doc.blocks[this.caret.block]?.kind === "table"
            ? this.structuralTableCaretRect(this.caret.block)
            : this.layouter.caretRect(this.layout, this.caret, this.caretBias);
      this.caretX = r.x; this.caretY = r.y; this.caretH = r.h;
      const snap = this.caretShownX === 0 && this.caretShownY === 0;
      const k = Math.min(1, dt * CARET_LERP);
      this.caretShownX += (this.caretX - this.caretShownX) * k;
      this.caretShownY += (this.caretY - this.caretShownY) * k;
      // Exponential lerp converges without ever landing — snap under half a
      // pixel so animating() can report the move finished.
      if (Math.abs(this.caretShownX - this.caretX) < 0.5) this.caretShownX = this.caretX;
      if (Math.abs(this.caretShownY - this.caretY) < 0.5) this.caretShownY = this.caretY;
      if (snap) { this.caretShownX = this.caretX; this.caretShownY = this.caretY; }
      // Keep the caret in view — but only after it actually moves, so opening
      // a doc (caret placed at end) doesn't yank the scroll position.
      const ck = this.tableCaret
        ? `t${this.tableCaret.block}:${this.tableCaret.row}:${this.tableCaret.col}:${this.tableCaret.offset}:${this.tableCaretBias}`
        : `${this.caret.block}:${this.caret.offset}:${this.caretBias}`;
      if (ck !== this.lastCaretKey) {
        this.lastCaretKey = ck;
        // The title strip is fixed and always in view — no scroll adjust.
        if (this.caret.block === TITLE_BLOCK) return;
        const cy = this.caretY + PAD_TOP + TITLE_H;
        const vis = this.rect.h - PAD_TOP;
        if (cy - this.scrollY > vis) this.scrollTarget = cy - vis + 8;
        if (cy - this.scrollY < PAD_TOP + TITLE_H) this.scrollTarget = Math.max(0, cy - PAD_TOP - TITLE_H - 8);
        this.scrollTarget = clamp(this.scrollTarget, 0, this.maxScroll());
      }
    }
  }

  hasContent(): boolean {
    return this.active && this.cache.ready && !this.disposed;
  }

  /** Engine damage-gate poll (damageOnly). Content mutations set `dirty`
   *  (relayout) — those double as frame marks; `animating()` covers
   *  time-driven visuals, and `lastAnim` lands the settle frame after an
   *  animation's final tick. Store/input/requestFrame-marked sources are
   *  handled by the engine + governor bridge. */
  takeDirty(): boolean {
    const a = this.animating();
    const d = this.dirty || a || this.lastAnim;
    this.lastAnim = a;
    return d;
  }

  /** Time-driven visuals in flight — the frame governor holds the render
   *  loop awake until this clears. Caret blink is deliberately excluded
   *  (wantsBlink() services it at the idle cadence). */
  animating(): boolean {
    if (!this.active || this.disposed) return false;
    if (this.scrollY !== this.scrollTarget) return true;
    if (this.caretShownX !== this.caretX || this.caretShownY !== this.caretY) return true;
    if (this.dragging || this.blockDrag || this.scrollDrag) return true;
    if (this.flashAnim || this.todoAnim) return true;
    if (this.slash && this.time - this.slash.t0 < POP_DUR) return true;
    if (this.toolbar && this.time - this.toolbar.t0 < POP_DUR) return true;
    if (this.ctxMenu && this.time - this.ctxMenu.t0 < POP_DUR) return true;
    if (this.exportDialog && this.time - this.exportDialog.t0 < POP_DUR) return true;
    if (this.toast && (this.toast.sticky || this.time - this.toast.t < 3)) return true;
    if (this.time - this.scrollActiveT < 1.3) return true; // scrollbar fadeout
    return false;
  }

  /** A blinking caret is visible — blink phase flips mark a frame via
   *  ctx.requestFrame() (see tick). */
  wantsBlink(): boolean {
    return this.active && this.focused && !this.disposed && !store.getState().paletteOpen;
  }

  render(pass: GPURenderPassEncoder, surfaceW: number, surfaceH: number): void {
    if (this.rect.w <= 0) return;
    const p = this.pass;
    const t = this.theme;
    p.begin();
    p.rect(this.rect.x, this.rect.y, this.rect.w, this.rect.h, t.bg);
    if (!this.layout) {
      p.render(pass, surfaceW, surfaceH, this.atlas, this.time, this.dpr);
      return;
    }

    const ox = this.rect.x + PAD_X;
    const oy = this.rect.y + PAD_TOP + TITLE_H - this.scrollY;
    const viewTop = this.rect.y;
    const viewBot = this.rect.y + this.rect.h;

    // Page title header — fixed (doesn't scroll), matches board/canvas views.
    this.drawTitle(p, t);
    this.drawPlaceholder(p, t, ox, oy);

    // Everything past this point is scrolling body content — scissor-clip it
    // below the title strip so it can't paint over the header.
    const bodyStart = p.quadCount;
    const clipY = this.rect.y + PAD_TOP + TITLE_H - 12;

    // Block-level decorations first (bg must not cover earlier lines' text).
    for (const lb of this.layout.blocks) {
      const by = oy + lb.y;
      if (by + lb.height < viewTop || by > viewBot) continue;
      const block = this.doc.blocks[lb.block]!;
      if (block.kind === "codeblock") {
        p.roundedRect(this.rect.x + 8, by - 4, this.rect.w - 16, lb.height + 8, 8, t.codeBg);
      } else if (block.kind === "callout") {
        p.roundedRect(this.rect.x + 8, by - 4, this.rect.w - 16, lb.height + 8, 8, t.calloutBg);
      } else if (block.kind === "quote") {
        p.roundedRect(ox + INDENT - 14, by + 4, 3, lb.height - 8, 1.5, t.quoteBar);
      }
      // Block drag — tint the source block so it reads as "picked up".
      if (this.blockDrag && this.blockDrag.src === lb.block) {
        p.roundedRect(this.rect.x + 8, by - 4, this.rect.w - 16, lb.height + 8, 8,
          [t.caret[0], t.caret[1], t.caret[2], 0.10]);
      }

      // Transform flash — a soft highlight that fades after a markdown
      // shortcut or slash command retypes the block.
      if (this.flashAnim && this.flashAnim.block === block.id) {
        const fade = 1 - clamp01((this.time - this.flashAnim.t0) / FLASH_DUR);
        if (fade > 0) {
          p.roundedRect(this.rect.x + 8, by - 4, this.rect.w - 16, lb.height + 8, 8,
            [t.caret[0], t.caret[1], t.caret[2], 0.16 * fade]);
        }
      }
    }

    // Selection — under the text. Anchor may trail the caret (backwards
    // selection) — normalize the ends before asking the layouter. A title
    // selection paints separately inside drawTitle (never spans the seam).
    if (this.anchor !== null && this.anchor.block !== TITLE_BLOCK && this.caret.block !== TITLE_BLOCK) {
      const [a, b] = docCompare(this.anchor, this.caret) <= 0
        ? [this.anchor, this.caret] : [this.caret, this.anchor];
      const rawRects = this.layouter.selectionRects(this.layout, a, b);
      const pixel = 1 / this.textScale();
      const rects: { x: number; y: number; w: number; h: number }[] = [];
      for (let i = 0; i < rawRects.length; i++) {
        const r = rawRects[i]!;
        const x0 = this.snapTextPx(ox + r.x);
        const x1 = this.snapTextPx(ox + r.x + Math.max(2, r.w));
        let y0 = this.snapTextPx(oy + r.y);
        let y1 = this.snapTextPx(oy + r.y + r.h);
        const prev = rects[i - 1], rawPrev = rawRects[i - 1];
        if (prev && rawPrev && Math.abs(rawPrev.y + rawPrev.h - r.y) < 0.01) {
          y0 = prev.y + prev.h;
        }
        if (y1 <= y0) y1 = y0 + pixel;
        rects.push({ x: x0, y: y0, w: Math.max(pixel, x1 - x0), h: y1 - y0 });
      }
      for (let i = 0; i < rects.length; i++) {
        const r = rects[i]!;
        // fragmentCorners squares off corners an abutting fragment covers —
        // translucent fills can't overlap, so seams share an edge instead
        // of bridging (a bridge double-blends into a darker stripe).
        p.roundedRect(r.x, r.y, r.w, r.h,
          Math.min(4.5, r.h * 0.22), t.selection, fragmentCorners(rects, i));
      }
    }

    // Inline highlight + code-span backgrounds — under the text.
    for (const line of this.layout.lines) {
      const ly = oy + line.y;
      if (ly + line.height < viewTop || ly > viewBot) continue;
      const isCodeblock = this.doc.blocks[line.block]!.kind === "codeblock";
      for (const seg of line.segments) {
        const segW = Math.abs((seg.run.clusterOffsets[seg.end] ?? 0) - (seg.run.clusterOffsets[seg.start] ?? 0));
        if (segW <= 0) continue;
        if (!isCodeblock && seg.style.code) {
          p.roundedRect(ox + seg.x - 4, ly + line.height * 0.1, segW + 8, line.height * 0.8, 5, t.codeBg);
        }
        if (seg.style.highlight) {
          p.rect(ox + seg.x, ly + line.height * 0.12, segW, line.height * 0.76, seg.style.highlight);
        }
      }
    }

    // Structured tables are outside the linear line stream (their structural
    // placeholder line has no segments), so paint their grid + cell text in
    // one dedicated pass.
    this.renderTables(p, ox, oy, viewTop, viewBot, t);

    // Visible lines.
    for (const line of this.layout.lines) {
      const ly = oy + line.y;
      if (ly + line.height < viewTop || ly > viewBot) continue;

      const block = this.doc.blocks[line.block]!;
      if (line.segments.length === 0 && block.kind !== "divider") continue;

      switch (block.kind) {
        case "divider":
          p.rect(ox, ly + line.height / 2 - 0.5, this.rect.w - PAD_X * 2, 1, t.divider);
          break;
        case "bullet":
          if (line.blockFirst) {
            let asc = 0;
            line.segments.forEach(s => { asc = Math.max(asc, s.run.ascent); });
            // Center on mid-x-height (same fraction as the strikethrough)
            // — centering on the baseline leaves the dot visibly low.
            p.roundedRect(ox + INDENT - 17, Math.round(line.baseline + oy - asc * 0.32 - 3), 6, 6, 3, t.bulletColor);
          }
          break;
        case "number":
          this.drawMarker(line.block, line, ox, oy, p);
          break;
        case "todo":
          this.drawCheckbox(block, line, ox, oy, p, t);
          break;
        default:
          break;
      }

      for (const seg of line.segments) {
        this.drawSegmentText(p, seg, block, line, ox, oy);
      }
    }

    // Caret — blink: 0.53s on / 0.47s off. The title caret draws in
    // drawTitle (it's outside the body scissor).
    if (this.focused && this.caret.block !== TITLE_BLOCK &&
      !store.getState().paletteOpen && this.blinkT % 1 < BLINK_DUTY) {
      p.roundedRect(ox + this.caretShownX - 1, oy + this.caretShownY, 2, this.caretH, 1, t.caret);
    }

    // Gutter drag grip + block drop indicator — body content (scissored).
    this.renderGrip(p, ox, oy, t);
    this.renderBlockDragIndicator(p, ox, oy, t);

    const bodyEnd = p.quadCount;

    // Slash menu + format toolbar + scrollbar overlays — unclipped.
    this.renderSlashMenu(p, ox, oy, t);
    this.renderToolbar(p, t);
    this.renderScrollbar(p, t);
    this.renderCtxMenu(p, t);
    this.renderTableTonePop(p, t);
    this.renderExportDialog(p, t);
    this.renderToast(p, t);

    p.renderRanges(pass, surfaceW, surfaceH, this.atlas, this.time, [
      { start: 0, end: bodyStart },
      { start: bodyStart, end: bodyEnd, scissor: [this.rect.x, clipY, this.rect.w, this.rect.y + this.rect.h - clipY] },
      { start: bodyEnd, end: p.quadCount },
    ], this.dpr);
  }

  /** Pin geometry for a frozen header in SCREEN space. The strip rides up
   *  with the table's bottom edge once fewer than a header's worth of rows
   *  remain — same end-of-stick behavior as position:sticky. */
  private pinnedHeaderRect(table: TableLayout): EditorRect | null {
    const data = this.doc.blocks[table.block]?.table;
    if (!data?.freezeHeader) return null;
    const headerH = table.rowHeights[0] ?? 0;
    if (headerH <= 0) return null;
    const oy = this.rect.y + PAD_TOP + TITLE_H - this.scrollY;
    const clipTop = this.rect.y + PAD_TOP + TITLE_H - 12;
    const natural = oy + table.y;
    const bottomLimit = oy + table.y + table.height - headerH;
    const pinY = Math.min(clipTop, bottomLimit);
    if (natural >= pinY - 0.5) return null;
    return { x: this.rect.x + PAD_X, y: pinY, w: table.width, h: headerH };
  }

  /** Edge add-buttons in SCREEN space: append-row centered on the bottom
   *  border, append-column centered on the right border. */
  private tableEdgeButtonRects(table: TableLayout, oy: number): { row: EditorRect; col: EditorRect } {
    const tx = this.rect.x + PAD_X;
    const ty = oy + table.y;
    const r = 9;
    return {
      row: { x: tx + table.width / 2 - r, y: ty + table.height - r, w: r * 2, h: r * 2 },
      col: { x: tx + table.width - r, y: ty + table.height / 2 - r, w: r * 2, h: r * 2 },
    };
  }

  /** Whether a table's edge chrome is hot: pointer near the grid, or an
   *  active cell caret inside it. Shared by rendering and hit-testing so a
   *  button is never clickable while invisible. */
  private tableEdgeHot(table: TableLayout, oy: number): boolean {
    if (this.tableCaret?.block === table.block) return true;
    if (this.pointerX < 0) return false;
    const tx = this.rect.x + PAD_X;
    const ty = oy + table.y;
    const inflate = 22;
    return this.pointerX >= tx - inflate && this.pointerX <= tx + table.width + inflate &&
      this.pointerY >= ty - inflate && this.pointerY <= ty + table.height + inflate;
  }

  /** Draw structured tables: fills (preset/custom/per-cell), hairline grid,
   *  cell selection, inline backgrounds, wrapped cell text — then the frozen
   *  pinned header and hover edge chrome on top. Cell layouts are in
   *  content-local coordinates; table/cell frames are document coordinates. */
  private renderTables(p: GpuTextPass, ox: number, oy: number,
    viewTop: number, viewBot: number, t: EditorTheme): void {
    if (!this.layout) return;
    for (const table of this.layout.tables) {
      const tx = ox;
      const ty = oy + table.y;
      if (ty + table.height < viewTop || ty > viewBot) continue;
      const data = this.doc.blocks[table.block]?.table;
      const colors = resolveTableColors(data, t);
      const visTop = Math.max(ty, viewTop);
      const visBot = Math.min(ty + table.height, viewBot);

      // Body-wide fill first — everything else layers over it.
      if (colors.bodyBg && visBot > visTop) {
        p.rect(tx, visTop, table.width, visBot - visTop, colors.bodyBg);
      }
      // Per-cell background overrides.
      for (const cell of table.cells) {
        const bg = data?.rows[cell.row]?.[cell.col]?.bg;
        if (!bg) continue;
        const cellTop = ty + cell.y;
        if (cellTop + cell.h < viewTop || cellTop > viewBot) continue;
        p.rect(tx + cell.x, cellTop, cell.w, cell.h, bg);
      }

      // Header surface.
      const headerH = table.rowHeights[0] ?? 0;
      if (colors.headerBg && headerH > 0) {
        p.rect(tx, ty, table.width, headerH, colors.headerBg);
      }

      // Inline code/highlight backgrounds inside cells.
      for (const cell of table.cells) {
        const cellTop = ty + cell.y;
        if (cellTop + cell.h < viewTop || cellTop > viewBot) continue;
        const cx = tx + cell.x + TABLE_CELL_PAD_X;
        const cy = ty + cell.y + TABLE_CELL_PAD_Y;
        for (const line of cell.layout.lines) {
          const ly = cy + line.y;
          for (const seg of line.segments) {
            const segW = Math.abs((seg.run.clusterOffsets[seg.end] ?? 0) - (seg.run.clusterOffsets[seg.start] ?? 0));
            if (segW <= 0) continue;
            if (seg.style.code) {
              p.roundedRect(cx + seg.x - 4, ly + line.height * 0.1, segW + 8, line.height * 0.8, 5, t.codeBg);
            }
            if (seg.style.highlight) {
              p.rect(cx + seg.x, ly + line.height * 0.12, segW, line.height * 0.76, seg.style.highlight);
            }
          }
        }
      }

      // Active in-cell selection. Selections never cross cells, so a single
      // cell layout answers all geometry.
      const sel = this.tableSelRange();
      if (sel && sel[0].block === table.block) {
        const cell = table.cells.find(c => c.row === sel[0].row && c.col === sel[0].col);
        if (cell) {
          const rects = this.layouter.selectionRects(cell.layout,
            { block: 0, offset: sel[0].offset }, { block: 0, offset: sel[1].offset });
          const cx = tx + cell.x + TABLE_CELL_PAD_X;
          const cy = ty + cell.y + TABLE_CELL_PAD_Y;
          rects.forEach(r => {
            p.roundedRect(cx + r.x, cy + r.y, Math.max(2, r.w), r.h,
              Math.min(4.5, r.h * 0.22), t.selection);
          });
        }
      }

      // Hairline grid. Clear style drops the verticals entirely (booktabs);
      // the header separator keeps its double-pixel presence either way.
      p.rect(tx, ty, table.width, 1, colors.border);
      p.rect(tx, ty + table.height - 1, table.width, 1, colors.border);
      if (colors.verticals) {
        let x = 0;
        for (let c = 0; c < table.colWidths.length; c++) {
          p.rect(tx + x, ty, 1, table.height, colors.border);
          x += table.colWidths[c]!;
        }
        p.rect(tx + x - 1, ty, 1, table.height, colors.border);
      }
      let y = 0;
      for (let r = 0; r < table.rowHeights.length; r++) {
        y += table.rowHeights[r]!;
        const strong = r === 0 ? 2 : 1;
        p.rect(tx, ty + y - (strong === 2 ? 1 : 0), table.width, strong, colors.border);
      }

      // Cell text.
      for (const cell of table.cells) {
        const cellTop = ty + cell.y;
        if (cellTop + cell.h < viewTop || cellTop > viewBot) continue;
        const block = this.doc.blocks[table.block]!;
        const cx = tx + cell.x + TABLE_CELL_PAD_X;
        const cy = ty + cell.y + TABLE_CELL_PAD_Y;
        for (const line of cell.layout.lines) {
          for (const seg of line.segments) {
            this.drawSegmentText(p, seg, block, line, cx, cy);
          }
        }
      }

      // Frozen pinned header — painted last within the table so it covers
      // body rows scrolling underneath. An opaque page-colored backing keeps
      // translucent fills from ghosting the rows below.
      const pin = this.pinnedHeaderRect(table);
      if (pin) {
        p.rect(pin.x, pin.y, pin.w, pin.h, t.bg);
        if (colors.headerBg) p.rect(pin.x, pin.y, pin.w, pin.h, colors.headerBg);
        const rowY = table.cells.find(c => c.row === 0)?.y ?? 0;
        const block = this.doc.blocks[table.block]!;
        for (const cell of table.cells) {
          if (cell.row !== 0) continue;
          const cx = pin.x + cell.x + TABLE_CELL_PAD_X;
          const cy = pin.y + (cell.y - rowY) + TABLE_CELL_PAD_Y;
          for (const line of cell.layout.lines) {
            for (const seg of line.segments) {
              this.drawSegmentText(p, seg, block, line, cx, cy);
            }
          }
        }
        // Bottom rule separates the floating strip from the rows beneath.
        p.rect(pin.x, pin.y + pin.h - 1, pin.w, 1, colors.border);
      }

      // Edge add-buttons — hover/active chrome. Row append centered on the
      // bottom border, column append centered on the right border.
      if (this.tableEdgeHot(table, oy)) {
        const btns = this.tableEdgeButtonRects(table, oy);
        const dim: Rgba = [t.textMuted[0], t.textMuted[1], t.textMuted[2], 0.55];
        for (const key of ["row", "col"] as const) {
          const r = btns[key];
          const hovered = this.pointerX >= r.x - 2 && this.pointerX <= r.x + r.w + 2 &&
            this.pointerY >= r.y - 2 && this.pointerY <= r.y + r.h + 2;
          const alpha = hovered ? 1 : 0.62;
          p.roundedRect(r.x - 1, r.y - 1, r.w + 2, r.h + 2, r.w / 2 + 1,
            [t.bg[0], t.bg[1], t.bg[2], 0.9 * alpha]);
          p.roundedRect(r.x, r.y, r.w, r.h, r.w / 2,
            [dim[0], dim[1], dim[2], (hovered ? 0.5 : 0.22) * alpha]);
          const cxm = r.x + r.w / 2;
          const cym = r.y + r.h / 2;
          const arm = hovered ? t.text : dim;
          p.rect(cxm - 4, cym - 0.75, 8, 1.5, [arm[0], arm[1], arm[2], 0.9 * alpha]);
          p.rect(cxm - 0.75, cym - 4, 1.5, 8, [arm[0], arm[1], arm[2], 0.9 * alpha]);
        }
      }
    }
  }

  /** Draw one laid segment's text slice plus its underline/strike marks. */
  private drawSegmentText(p: GpuTextPass, seg: LaidSegment, block: Block, line: LaidLine, ox: number, oy: number): void {
    const text = seg.runText.slice(seg.start, seg.end);
    if (!text) return;
    const t = this.theme;
    let color = seg.style.color ?? t.text;
    // Completed todos render dimmed.
    if (block.kind === "todo" && block.checked) color = [color[0], color[1], color[2], color[3] * 0.55];
    const baselineY = oy + line.baseline;
    const co = seg.run.clusterOffsets;
    const segW = Math.abs((co[seg.end] ?? 0) - (co[seg.start] ?? 0));

    const chunk = this.rasterChunk(seg.faceKey, seg.sizePx, text);
    if (chunk?.pieces.length) {
      // The bitmap is rasterized in device px but positioned in logical px;
      // drawRasterChunk snaps its origin through the same scale.
      const scale = this.textScale();
      this.drawRasterChunk(p, chunk, ox + seg.x,
        baselineY - chunk.baselineInBitmap / scale, color);
    }

    const penX = ox + seg.x;
    if (seg.style.underline) {
      p.rect(penX, baselineY + 2, segW, 1.5, color);
    }
    if (seg.style.strikethrough) {
      p.rect(penX, baselineY - seg.run.ascent * 0.32, segW, 1.5, color);
    }
  }

  /** Bottom-center status pill (export confirmations, etc.). */
  private renderToast(p: GpuTextPass, t: EditorTheme): void {
    if (!this.toast) return;
    const age = this.time - this.toast.t;
    const a = this.toast.sticky ? 1 : Math.max(0, Math.min(1, 3 - age / 0.9));
    if (a <= 0) return;
    const face = "inter:400:normal";
    const run = this.cache.getRun(face, 12, this.toast.text);
    const tw = run?.advance ?? this.toast.text.length * 7;
    const w = Math.min(this.rect.w - 24, tw + 26);
    const h = this.toast.progress === undefined ? 26 : 31;
    const x = this.rect.x + (this.rect.w - w) / 2;
    const y = this.rect.y + this.rect.h - 52;
    p.roundedRect(x, y, w, h, 13, [0, 0, 0, 0.55 * a]);
    const chunk = this.rasterChunk(face, 12, this.toast.text);
    if (chunk?.pieces.length) {
      this.drawRasterChunk(p, chunk, x + 13, y + 7, [1, 1, 1, 0.92 * a]);
    }
    if (this.toast.progress !== undefined) {
      const bw = w - 20;
      const fill = bw * clamp01(this.toast.progress);
      p.roundedRect(x + 10, y + h - 6, bw, 2, 1, [1, 1, 1, 0.16 * a]);
      p.roundedRect(x + 10, y + h - 6, fill, 2, 1, [t.caret[0], t.caret[1], t.caret[2], 0.85 * a]);
    }
  }

  /** Thin scrollbar on the right edge — fades in while scrolling, hides idle. */
  private renderScrollbar(p: GpuTextPass, t: EditorTheme): void {
    const max = this.maxScroll();
    if (max <= 0) return;
    const idle = this.time - this.scrollActiveT;
    const a = this.scrollDrag ? 1 : clamp01(1 - (idle - 0.9) / 0.35);
    if (a <= 0) return;
    const trackH = this.rect.h - 8;
    const total = (this.layout?.height ?? 0) + PAD_TOP + TITLE_H + PAD_BOTTOM;
    const thumbH = Math.max(28, trackH * (this.rect.h / Math.max(total, 1)));
    const ty = this.rect.y + 4 + (trackH - thumbH) * (this.scrollY / max);
    p.roundedRect(this.rect.x + this.rect.w - 5, ty, 3, thumbH, 1.5,
      [t.text[0], t.text[1], t.text[2], 0.4 * a]);
  }

  /** Fixed page title above the document column (Notion/AppFlowy style).
   *  Editable in place — draws its own selection + caret (unclipped, above
   *  the body scissor). */
  private drawTitle(p: GpuTextPass, t: EditorTheme): void {
    const title = this.titleText();
    const shown = title || "Untitled";
    const chunk = this.rasterChunk(TITLE_FACE, TITLE_PX, shown);
    const run = this.cache.getRun(TITLE_FACE, TITLE_PX, shown);
    const ascent = run?.ascent ?? 19;
    const textTop = this.rect.y + PAD_TOP - 8;
    const baseline = textTop + ascent;
    const color = title ? t.text : t.textMuted;
    if (chunk?.pieces.length) {
      const scale = this.textScale();
      this.drawRasterChunk(p, chunk, this.rect.x + PAD_X,
        baseline - chunk.baselineInBitmap / scale, color);
    }

    if (this.caret.block !== TITLE_BLOCK || !this.focused) return;
    const ox = this.rect.x + PAD_X;
    const h = ascent + (run?.descent ?? 5) + 4;
    const y = textTop - 2;
    // Title selection (title-local — the seam never holds a mixed one).
    if (this.anchor?.block === TITLE_BLOCK && this.anchor.offset !== this.caret.offset) {
      const xa = this.titleXAt(this.anchor.offset);
      const xc = this.titleXAt(this.caret.offset);
      p.roundedRect(ox + Math.min(xa, xc), y, Math.max(2, Math.abs(xc - xa)), h, 3, t.selection);
    }
    if (!store.getState().paletteOpen && this.blinkT % 1 < BLINK_DUTY) {
      p.roundedRect(ox + this.caretShownX - 1, y, 2, h, 1, t.caret);
    }
  }

  /** Ghost hint shown where the caret sits when the document is empty —
   *  keeps fresh pages from looking broken. */
  private drawPlaceholder(p: GpuTextPass, t: EditorTheme, ox: number, oy: number): void {
    const empty = this.doc.blocks.length === 0
      || this.doc.blocks.every((b) =>
        b.kind !== "table" && b.kind !== "divider" && b.kind !== "diagram" &&
        b.spans.every((sp) => !sp.text));
    if (!empty || !this.layout?.lines.length) return;
    const hint = "Type '/' for commands, or just start writing";
    const chunk = this.rasterChunk("inter:400:normal", 15, hint);
    if (!chunk || !chunk.pieces.length) return;
    const line = this.layout.lines[0]!;
    const baseline = oy + line.baseline;
    const scale = this.textScale();
    this.drawRasterChunk(p, chunk, ox,
      baseline - chunk.baselineInBitmap / scale, t.textMuted);
  }

  private drawMarker(blockIdx: number, line: { baseline: number; blockFirst: boolean }, ox: number, oy: number, p: GpuTextPass): void {
    if (!line.blockFirst) return; // marker on the block's first line only
    const block = this.doc.blocks[blockIdx]!;
    const label = `${block.num ?? 1}.`;
    const chunk = this.rasterChunk("inter:400:normal", 16, label);
    if (chunk?.pieces.length) {
      const scale = this.textScale();
      this.drawRasterChunk(p, chunk, ox + INDENT - 9 - chunk.w / scale,
        line.baseline + oy - chunk.baselineInBitmap / scale, this.theme.bulletColor);
    }
  }

  private drawCheckbox(block: Block, line: LaidLine,
    ox: number, oy: number, p: GpuTextPass, t: EditorTheme): void {
    if (!line.blockFirst) return;
    const s = 14;
    const x = ox + INDENT - 22;
    let asc = 0;
    line.segments.forEach(seg => { asc = Math.max(asc, seg.run.ascent); });
    // Box top at ~cap height: center on mid-x-height, not the baseline.
    const y = oy + line.baseline - asc * 0.32 - s / 2;
    // Fresh toggle → pop the box + scale the check in.
    const anim = this.animationsOn && this.todoAnim && this.todoAnim.block === block.id
      ? clamp01((this.time - this.todoAnim.t0) / CHECK_DUR) : 1;
    const pop = anim < 1 ? easeOutBack(anim) : 1;
    const boxS = s * (0.85 + 0.15 * pop);
    const bx = x + (s - boxS) / 2;
    const by = y + (s - boxS) / 2;
    // Border ring.
    p.roundedRect(bx, by, boxS, boxS, 4, block.checked ? t.caret : [t.bulletColor[0], t.bulletColor[1], t.bulletColor[2], 0.55]);
    // Inner fill — unchecked shows the page background through the ring.
    p.roundedRect(bx + 1.5, by + 1.5, boxS - 3, boxS - 3, 3,
      block.checked ? t.caret : t.bg);
    // Expanding pulse ring on toggle.
    if (anim < 1) {
      const ring = s * (0.6 + 0.8 * anim);
      p.roundedRect(x + (s - ring) / 2, y + (s - ring) / 2, ring, ring, ring / 2,
        [t.caret[0], t.caret[1], t.caret[2], 0.5 * (1 - anim)]);
    }
    if (block.checked) {
      const chk = this.rasterChunk("inter:700:normal", 12, "✓");
      if (chk?.region) {
        const scale = this.textScale();
        const cw = chk.w / scale * pop;
        const chh = chk.h / scale * pop;
        p.text(x + (s - cw) / 2, y + (s - chh) / 2 - 1, cw, chh,
          { region: chk.region, atlasSize: this.atlas.size }, [1, 1, 1, anim]);
      }
    }
  }

  private renderSlashMenu(p: GpuTextPass, ox: number, oy: number, t: EditorTheme): void {
    if (!this.slash || this.slash.items.length === 0) { if (this.slash) this.slash.rect = null; return; }
    const itemH = 30;
    const w = 260;
    const h = this.slash.items.length * itemH + 12;
    // Below the caret; flip above if near the bottom.
    const cx = ox + this.caretShownX;
    const cy = oy + this.caretShownY + this.caretH + 6;
    const x = clamp(cx, this.rect.x + 4, this.rect.x + this.rect.w - w - 4);
    const y = cy + h > this.rect.y + this.rect.h - 4 ? oy + this.caretShownY - h - 6 : cy;
    this.slash.rect = { x, y, w, h };

    // Rise-in animation: fade + small upward drift.
    const e = this.animationsOn ? easeOutCubic(clamp01((this.time - this.slash.t0) / POP_DUR)) : 1;
    const dy = (1 - e) * 5;
    const fade = (c: Rgba): Rgba => [c[0], c[1], c[2], c[3] * e];

    // Hairline border under the fill so light menus read against the page.
    if (t.toolbarBg[0] > 0.5) {
      p.roundedRect(x - 1, y + dy - 1, w + 2, h + 2, 9, fade(t.divider));
    }
    p.roundedRect(x, y + dy, w, h, 8, fade(t.toolbarBg));
    p.roundedRect(x, y + dy, w, 1, 0, fade(t.divider));
    for (let i = 0; i < this.slash.items.length; i++) {
      const item = this.slash.items[i]!;
      const iy = y + dy + 6 + i * itemH;
      if (i === this.slash.index) {
        p.roundedRect(x + 4, iy, w - 8, itemH, 6, fade([0.30, 0.42, 0.75, 0.35]));
      }
      const label = this.rasterChunk("inter:500:normal", 14, item.label);
      if (label?.pieces.length) {
        this.drawRasterChunk(p, label, x + 12, iy + 4, fade(t.text));
      }
      const hint = this.rasterChunk("inter:400:normal", 12, item.hint);
      if (hint?.pieces.length) {
        const scale = this.textScale();
        this.drawRasterChunk(p, hint, x + w - hint.w / scale - 12, iy + 9, fade(t.textMuted));
      }
    }
  }

  /** Whether the whole current selection already carries format `id`. */
  private selectionHas(id: string): boolean {
    if (this.tableCaret) {
      const sel = this.tableSelRange();
      if (!sel) return false;
      const cell = this.tableCellAt(sel[0]);
      return cell ? rangeHasStyle(cell, sel[0].offset, sel[1].offset, id) : false;
    }
    if (this.anchor === null) return false;
    const a = docCompare(this.anchor, this.caret) <= 0 ? this.anchor : this.caret;
    const b = docCompare(this.anchor, this.caret) <= 0 ? this.caret : this.anchor;
    for (let bi = a.block; bi <= b.block; bi++) {
      const blk = this.doc.blocks[bi]!;
      const s = bi === a.block ? a.offset : 0;
      const e = bi === b.block ? b.offset : blockText(blk).length;
      if (e > s && !rangeHasStyle(blk, s, e, id)) return false;
    }
    return true;
  }

  private renderToolbar(p: GpuTextPass, t: EditorTheme): void {
    this.toolbarPopRect = null;
    this.toolbarPopCells = [];
    if (this.tableCaret) {
      // Table selections are cell-local, so the regular anchor/caret checks
      // can't see them. Reposition every frame — cell layout can change as
      // the selection itself edits widths or wraps text.
      if (!this.tableSelRange()) {
        this.hideToolbar();
        return;
      }
      if (!this.ctxMenu) this.showTableToolbar();
      if (!this.toolbar) { this.toolbarPop = null; return; }
    } else {
      // Collapsed-with-anchor (shift-arrows/drag back to origin) still counts
      // as no selection — drop a stale toolbar, don't just stop repositioning.
      if (this.anchor === null || docCompare(this.anchor, this.caret) === 0) {
        this.hideToolbar();
        return;
      }
      // Lazily appear whenever a non-collapsed selection exists — covers
      // keyboard-made selections (shift+arrows/home/end) which never hit the
      // pointer-up showToolbar path. Suppressed while the context menu is up —
      // otherwise it re-pops on the same selection every frame.
      if (!this.ctxMenu && !this.toolbar) this.showToolbar();
      if (!this.toolbar) { this.toolbarPop = null; return; }
      // Keep the rect glued to the selection while it keeps changing (e.g.
      // holding shift+arrow grows the highlight under a keyboard user's hand).
      const [sa, sb] = docCompare(this.anchor, this.caret) <= 0
        ? [this.anchor, this.caret] : [this.caret, this.anchor];
      if (docCompare(sa, this.toolbar.forA) !== 0 || docCompare(sb, this.toolbar.forB) !== 0) {
        this.showToolbar();
      }
      if (!this.toolbar) { this.toolbarPop = null; return; }
    }
    const r = this.toolbar.rect;
    const e = this.animationsOn ? easeOutCubic(clamp01((this.time - this.toolbar.t0) / POP_DUR)) : 1;
    const dy = (1 - e) * 4;

    const specs = TOOLBAR_BTNS.map(btn => {
      const toneKind = btn.id === "color" || btn.id === "highlight" ? btn.id as ToolbarTone : null;
      const tone = toneKind ? this.selectionTone(toneKind) : null;
      const active = this.toolbarPop === btn.id ||
        (tone ? !tone.mixed && tone.value !== undefined : this.selectionHas(btn.id));
      const preview = toneKind === "highlight"
        ? tone!.mixed ? [t.caret[0], t.caret[1], t.caret[2], 0.32] as Rgba
          : tone!.value ?? INLINE_HIGHLIGHT_COLORS[0]!
        : toneKind === "color"
          ? tone!.mixed ? t.caret : tone!.value ?? t.text
          : undefined;
      return { ...btn, active, tone: preview };
    });
    const theme: FormatBarTheme = {
      bg: t.toolbarBg,
      border: t.divider,
      text: t.toolbarText,
      muted: t.textMuted,
      activeBg: [t.selection[0], t.selection[1], t.selection[2], 0.35],
    };
    const bar = renderFormatBar({
      pass: p, cache: this.cache, atlas: this.atlas,
      x: r.x, y: r.y + dy, buttons: specs, theme, alpha: e, pixelScale: this.dpr,
    });

    const popKind = this.toolbarPop;
    if (!popKind) return;
    const popBtn = TOOLBAR_BTNS.findIndex(b => b.id === popKind);
    const anchor = bar.buttons[popBtn]?.r;
    if (popBtn < 0 || !anchor) { this.toolbarPop = null; return; }
    const colors = popKind === "color" ? INLINE_TEXT_COLORS : INLINE_HIGHLIGHT_COLORS;
    const cur = this.selectionTone(popKind);
    const pop = renderTonePopover<Rgba>({
      pass: p,
      choices: [{ value: undefined }, ...colors.map(color => ({ value: color, color }))],
      current: cur.value,
      mixed: cur.mixed,
      equals: rgbaSame,
      anchorX: anchor.x,
      anchorW: anchor.w,
      bar: bar.rect,
      bounds: this.rect,
      theme,
      alpha: e,
    });
    this.toolbarPopRect = pop.rect;
    this.toolbarPopCells = pop.cells.map(c => ({ value: c.value, r: c.r }));
  }

  /** Six-dot drag grip in the left gutter for the hovered (or dragged)
   *  block — AppFlowy/Notion block handle. */
  private renderGrip(p: GpuTextPass, ox: number, oy: number, t: EditorTheme): void {
    this.gripRect = null;
    const hb = this.blockDrag ? this.blockDrag.src : this.hoverBlock;
    if (hb < 0 || !this.layout) return;
    const lb = this.layout.blocks[hb];
    if (!lb) return;
    // Center the grip on the block's first line.
    const first = this.layout.lines.find(l => l.block === hb);
    const cy = oy + lb.y + (first ? first.height : lb.height) / 2;
    const gx = ox - 46;
    this.gripRect = { x: gx, y: cy - 11, w: 24, h: 22 };
    const hot = this.gripHot || this.blockDrag !== null;
    if (hot) {
      p.roundedRect(gx, cy - 11, 24, 22, 5, [t.text[0], t.text[1], t.text[2], 0.09]);
    }
    const a = hot ? 0.8 : 0.45;
    const c: Rgba = [t.textMuted[0], t.textMuted[1], t.textMuted[2], a];
    for (let r = 0; r < 3; r++) {
      for (let cIdx = 0; cIdx < 2; cIdx++) {
        p.roundedRect(gx + 6 + cIdx * 8, cy - 7 + r * 6, 3.4, 3.4, 1.7, c);
      }
    }
  }

  /** Horizontal drop line + leading nub at the block insertion slot. */
  private renderBlockDragIndicator(p: GpuTextPass, ox: number, oy: number, t: EditorTheme): void {
    if (!this.blockDrag || !this.blockDrag.moved) return;
    const iy = oy + this.insertLineY(this.blockDrag.insert);
    p.roundedRect(ox - 6, iy - 1.5, this.rect.w - PAD_X * 2 + 6, 3, 1.5, t.caret);
    p.roundedRect(ox - 12, iy - 4.5, 8, 8, 4, t.caret);
  }

  /** Right-click / block-action menu with the "Turn into" type submenu. */
  /** Apply a color pick to a table target; undefined clears back to the
   *  preset/theme default. */
  private applyTableTone(target: "headerBg" | "bodyBg" | "cellBg" | "border", value: Rgba | undefined): void {
    const pop = this.tableTonePop;
    this.tableTonePop = null;
    if (!pop) return;
    const table = tableOf(this.doc.blocks[pop.tablePos.block]);
    if (!table) return;
    this.mutate("table-style");
    if (target === "cellBg") {
      const cell = table.rows[pop.tablePos.row]?.[pop.tablePos.col];
      if (cell) {
        if (value) cell.bg = [...value] as Rgba;
        else delete cell.bg;
      }
    } else if (target === "border") {
      if (value) table.borderColor = [...value] as Rgba;
      else delete table.borderColor;
    } else {
      if (value) table[target] = [...value] as Rgba;
      else delete table[target];
    }
    this.inserted();
  }

  /** The color grid opened from table ctx-menu rows — same chrome as the
   *  inline-format tone popover, anchored at the menu's click point. */
  private renderTableTonePop(p: GpuTextPass, t: EditorTheme): void {
    const pop = this.tableTonePop;
    if (!pop) return;
    const table = tableOf(this.doc.blocks[pop.tablePos.block]);
    if (!table) { this.tableTonePop = null; return; }
    const current = pop.target === "cellBg"
      ? table.rows[pop.tablePos.row]?.[pop.tablePos.col]?.bg
      : pop.target === "border" ? table.borderColor
      : table[pop.target];
    // Thin lines need solid swatches; fills use the translucent set.
    const colors = pop.target === "border" ? INLINE_TEXT_COLORS : INLINE_HIGHLIGHT_COLORS;
    const theme: FormatBarTheme = {
      bg: t.toolbarBg,
      border: t.divider,
      text: t.toolbarText,
      muted: t.textMuted,
      activeBg: [t.selection[0], t.selection[1], t.selection[2], 0.35],
    };
    const e = this.animationsOn ? easeOutCubic(clamp01((this.time - pop.t0) / POP_DUR)) : 1;
    // Fabricated anchor bar at the menu invocation point — the popover opens
    // below it (flipping up near the window bottom).
    const bar = { x: pop.x - 40, y: pop.y - 18, w: 80, h: 30 };
    const out = renderTonePopover<Rgba>({
      pass: p,
      choices: [{ value: undefined }, ...colors.map(color => ({ value: color, color }))],
      current,
      equals: rgbaSame,
      anchorX: bar.x,
      anchorW: bar.w,
      bar,
      bounds: this.rect,
      theme,
      alpha: e,
    });
    pop.rect = out.rect;
    pop.cells = out.cells.map(c => ({ value: c.value, r: c.r }));
  }

  private renderCtxMenu(p: GpuTextPass, t: EditorTheme): void {
    const m = this.ctxMenu;
    if (!m) return;
    const rowH = MENU_ROW_H;
    const h = m.rows.reduce((n, r) => n + ("sep" in r ? MENU_SEP_H : rowH), 0) + MENU_PAD * 2;
    const w = MENU_W;
    const x = clamp(m.x, this.rect.x + 4, Math.max(this.rect.x + 4, this.rect.x + this.rect.w - w - 4));
    const y = m.y + h > this.rect.y + this.rect.h - 4 ? Math.max(this.rect.y + 4, this.rect.y + this.rect.h - h - 4) : m.y;
    m.rect = { x, y, w, h };

    const e = this.animationsOn ? easeOutCubic(clamp01((this.time - m.t0) / POP_DUR)) : 1;
    const dy = (1 - e) * 4;
    const fade = (c: Rgba): Rgba => [c[0], c[1], c[2], c[3] * e];
    if (t.toolbarBg[0] > 0.5) {
      p.roundedRect(x - 1, y + dy - 1, w + 2, h + 2, 9, fade(t.divider));
    }
    p.roundedRect(x, y + dy, w, h, 8, fade(t.toolbarBg));

    let ry = y + dy + MENU_PAD;
    for (let i = 0; i < m.rows.length; i++) {
      const row = m.rows[i]!;
      if ("sep" in row) {
        p.rect(x + 10, ry + 4, w - 20, 1, fade(t.divider));
        ry += MENU_SEP_H;
        continue;
      }
      if (i === m.index && !row.disabled) {
        p.roundedRect(x + 4, ry, w - 8, rowH, 5,
          fade([t.selection[0], t.selection[1], t.selection[2], 0.35]));
      }
      const color: Rgba = row.disabled
        ? [t.textMuted[0], t.textMuted[1], t.textMuted[2], 0.45 * e]
        : fade(t.text);
      const label = this.rasterChunk("inter:400:normal", 13, row.label);
      if (label?.pieces.length) {
        const scale = this.textScale();
        this.drawRasterChunk(p, label, x + 12, ry + (rowH - label.h / scale) / 2 + 1, color);
      }
      if (row.hint) {
        const hint = this.rasterChunk("inter:400:normal", 11, row.hint);
        if (hint?.pieces.length) {
          const scale = this.textScale();
          this.drawRasterChunk(p, hint, x + w - hint.w / scale - 12,
            ry + (rowH - hint.h / scale) / 2 + 1, fade(t.textMuted));
        }
      }
      ry += rowH;
    }

    // Cascading submenu — block types, table row/column ops, style presets.
    if (!m.subOpen) { m.subRect = null; return; }
    const parentIdx = m.index;
    const items = this.submenuEntries(m);
    if (items.length === 0) { m.subRect = null; return; }
    const sw = SUB_W;
    const sh = items.length * rowH + MENU_PAD * 2;
    const sx = x + w + 2 + sw > this.rect.x + this.rect.w - 4 ? x - sw - 2 : x + w + 2;
    const sy = clamp(this.menuRowTop(m, Math.max(0, parentIdx)) + dy - 2,
      this.rect.y + 4, Math.max(this.rect.y + 4, this.rect.y + this.rect.h - sh - 4));
    m.subRect = { x: sx, y: sy, w: sw, h: sh };
    if (t.toolbarBg[0] > 0.5) {
      p.roundedRect(sx - 1, sy - 1, sw + 2, sh + 2, 9, fade(t.divider));
    }
    p.roundedRect(sx, sy, sw, sh, 8, fade(t.toolbarBg));
    for (let i = 0; i < items.length; i++) {
      const item = items[i]!;
      const iy = sy + MENU_PAD + i * rowH;
      if (i === m.subIndex && !item.disabled) {
        p.roundedRect(sx + 4, iy, sw - 8, rowH, 5,
          fade([t.selection[0], t.selection[1], t.selection[2], 0.35]));
      }
      const color: Rgba = item.disabled
        ? [t.textMuted[0], t.textMuted[1], t.textMuted[2], 0.45 * e]
        : fade(t.text);
      let lx = sx + 12;
      // Preset chip — a small rounded swatch previewing the style's tint.
      if (item.chip) {
        // Hairline backing reads as a border once the fill covers its center.
        p.roundedRect(sx + 9, iy + rowH / 2 - 7, 14, 14, 5,
          [t.divider[0], t.divider[1], t.divider[2], 0.6 * e]);
        p.roundedRect(sx + 10, iy + rowH / 2 - 6, 12, 12, 4, fade(item.chip));
        lx = sx + 28;
      }
      const label = this.rasterChunk("inter:400:normal", 13, item.label);
      if (label?.pieces.length) {
        const scale = this.textScale();
        this.drawRasterChunk(p, label, lx,
          iy + (rowH - label.h / scale) / 2 + 1, color);
      }
      // Dot marks the active entry (current kind/alignment/preset).
      if (item.dot) {
        p.roundedRect(sx + sw - 18, iy + rowH / 2 - 3, 6, 6, 3, fade(t.caret));
      }
    }
  }

  dispose(): void {
    this.disposed = true;
    this.androidImeWanted = false;
    this.focused = false;
    this.syncAndroidTextInput();
    this.pdfExporter?.terminate();
    this.pdfExporter = null;
    this.unsubs.forEach((u) => u());
    this.unsubs = [];
    this.textInputUnsub?.();
    if (this.ownsCache) {
      this.cache.dispose();
      this.atlas.destroy();
    }
    this.pass.destroy();
  }
}

// ── Helpers ──────────────────────────────────────────────────────────────────

/** Plain-span style — empty delta, inherits whatever block base applies. */
const FALLBACK_STYLE: SpanStyle = {};

interface FormatDef {
  has: (s: SpanStyle) => boolean;
  on: Partial<TextStyle>;
  off: Partial<TextStyle>;
}

const FORMAT: Record<string, FormatDef> = {
  bold:      { has: (s) => (s.weight ?? 400) >= 700, on: { weight: 700 }, off: { weight: 400 } },
  italic:    { has: (s) => !!s.italic, on: { italic: true }, off: { italic: false } },
  underline: { has: (s) => !!s.underline, on: { underline: true }, off: { underline: false } },
  strike:    { has: (s) => !!s.strikethrough, on: { strikethrough: true }, off: { strikethrough: false } },
  code:      { has: (s) => !!s.code, on: { code: true }, off: { code: false } },
};

function rangeHasStyle(b: { spans: Span[] }, start: number, end: number, id: string): boolean {
  const f = FORMAT[id];
  if (!f) return false;
  let pos = 0;
  let all = true;
  let seen = false;
  for (const sp of b.spans) {
    const s0 = pos;
    const s1 = pos + sp.text.length;
    if (s1 > start && s0 < end) {
      seen = true;
      if (!f.has(sp.style)) all = false;
    }
    pos = s1;
  }
  return seen && all;
}

function inside(x: number, y: number, r: { x: number; y: number; w: number; h: number }): boolean {
  return x >= r.x && x <= r.x + r.w && y >= r.y && y <= r.y + r.h;
}

function isHighSurrogate(c: number): boolean { return c >= 0xD800 && c <= 0xDBFF; }
function isLowSurrogate(c: number): boolean { return c >= 0xDC00 && c <= 0xDFFF; }

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

function easeOutCubic(t: number): number {
  return 1 - Math.pow(1 - t, 3);
}

function easeOutBack(t: number): number {
  const c = 1.70158;
  return 1 + (c + 1) * Math.pow(t - 1, 3) + c * Math.pow(t - 1, 2);
}

export function darkTheme(): EditorTheme {
  return {
    bg: [0x1b / 255, 0x1b / 255, 0x1b / 255, 1],
    text: [0.86, 0.86, 0.86, 1],
    textMuted: [0.59, 0.59, 0.59, 1],
    caret: [0.37, 0.90, 0.66, 1],
    selection: [0.18, 0.62, 0.45, 0.35],
    codeBg: [0.15, 0.15, 0.15, 1],
    codeText: [0.85, 0.85, 0.85, 1],
    calloutBg: [0.16, 0.16, 0.16, 1],
    quoteBar: [0.37, 0.90, 0.66, 0.9],
    divider: [0.31, 0.31, 0.31, 1],
    bulletColor: [0.59, 0.59, 0.59, 1],
    toolbarBg: [0.18, 0.18, 0.18, 0.98],
    toolbarText: [0.92, 0.92, 0.92, 1],
    link: [0.49, 0.95, 0.76, 1],
    syntax: darkSyntax,
  };
}

export function lightTheme(): EditorTheme {
  return {
    bg: [1, 1, 1, 1],
    text: [0.18, 0.18, 0.18, 1],
    textMuted: [0.48, 0.48, 0.48, 1],
    caret: [0.12, 0.63, 0.43, 1],
    selection: [0.12, 0.63, 0.43, 0.25],
    codeBg: [0.94, 0.94, 0.94, 1],
    codeText: [0.25, 0.25, 0.25, 1],
    calloutBg: [0.93, 0.93, 0.93, 1],
    quoteBar: [0.12, 0.63, 0.43, 0.9],
    divider: [0.84, 0.84, 0.84, 1],
    bulletColor: [0.48, 0.48, 0.48, 1],
    toolbarBg: [1, 1, 1, 0.98],
    toolbarText: [0.18, 0.18, 0.18, 1],
    link: [0.10, 0.55, 0.35, 1],
    syntax: lightSyntax,
  };
}
