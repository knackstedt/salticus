import type { RendererModuleContext, ScreenUiCompositor } from "@downdraft/engine/module/renderer-module";
import { GpuTextPass, type Rgba } from "../text/gpu-text";
import { RunCache } from "../text/run-cache";
import { TextAtlas } from "../text/atlas";
import { tokens } from "../app/theme";
import { store } from "../app/store";
import { IS_ANDROID, textInputWindow } from "../app/ime";
import { hex } from "../text/color";
import { clipboardGet, clipboardGetRich, clipboardSet } from "../app/clipboard";
import { downloadsDir } from "../app/downloads";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { encodePNG } from "@downdraft/platform-native";
import { loadPageContent } from "../app/workspace";
import { openPageByTitle } from "../app/actions";
import type { BoardContent } from "../board/model";
import { boardToSpreadsheet } from "./kanban";
import {
  activeSheet, a1, clearRange, cloneSpreadsheet, colName, copyRange, deleteCols, deleteRows, emptySpreadsheet,
  getCell, matrixToTsv, newSheet, normalizeRange, normalizeSpreadsheet, parseRange, parseTsvMatrix,
  insertCols, insertRows, pasteMatrix, rangeName, setCellInput, setCellRich, sortRange, styleSelection, translateFormulaRefs,
  cloneCellSpans, type ClipboardMatrix, type Sheet, type SheetCell, type SheetCellStyle, type SheetChart, type SheetRange,
  type SpreadsheetContent,
} from "./model";
import { evaluateCell, formatCellDisplay, type SheetValue } from "./formula";
import { exportSpreadsheetPdf, exportSpreadsheetXlsx } from "./export";
import { resolveBoardPage, resolveSpreadsheetPage } from "./links";
import { buildChartOption, chartDataFromSource } from "../charts/build";
import { NativeEChart, renderNativeChart } from "../charts/native-render";
import type { ChartImage } from "../charts/native-canvas";
import type { AtlasRegion } from "../text/atlas";
import { emptyChartDocument, normalizeChartDocument, type ChartDocument } from "../chartdoc/model";
import {
  drawRichLine, drawTextTop, fitRichSpans, layoutRichLine, measureRichSpans, measureTextWidth,
  plainRichText, splitRichLines, type RichInlineBaseStyle,
} from "../text/rich-text";
import {
  InlineRichTextEditor, cleanRichStyle, cloneRichSpans, richLineRanges, richOffsetAtX,
  richSpansEqual, richSpansText, richStyleAt, richStyleEquals, sliceRichSpans, type RichInlineSpan, type RichTextFormat,
} from "../text/rich-edit";
import { sheetDisplayRichSpans, sheetRichSpans } from "./richtext";
import { parseInline, serializeInline } from "../editor/clipmd";
import { htmlToMarkdown } from "../editor/htmlmd";

const ROWHEAD_W = 46;
const COLHEAD_H = 24;
const TOP_H = 98;
const RIBBON_H = 58;
const TAB_H = 34;
const DEFAULT_FONT = 12;
const BLINK_DUTY = 0.53;
const TEXT_COLORS: Array<Rgba | undefined> = [
  undefined, [0.96, 0.62, 0.55, 1], [0.98, 0.75, 0.30, 1],
  [0.46, 0.78, 0.48, 1], [0.35, 0.68, 0.95, 1], [0.70, 0.56, 0.98, 1],
];
const FILL_COLORS: Array<Rgba | undefined> = [
  undefined, [0.96, 0.62, 0.55, 0.22], [0.98, 0.75, 0.30, 0.24],
  [0.46, 0.78, 0.48, 0.22], [0.35, 0.68, 0.95, 0.22], [0.70, 0.56, 0.98, 0.24],
];
const FONT_SIZES = [10, 12, 14, 16, 18];

interface CellPos {
  row: number;
  col: number;
}

interface EditSnapshot {
  spans: RichInlineSpan[];
  caret: number;
  anchor: number;
  pending: RichInlineSpan["style"] | null;
}

interface EditState {
  row: number;
  col: number;
  editor: InlineRichTextEditor;
  undoText: EditSnapshot[];
  redoText: EditSnapshot[];
  histKind: string;
  histTime: number;
  typePos: number | null;
}

interface TabEditState {
  index: number;
  text: string;
  pos: number;
  allSelected: boolean;
}

interface ResizeState {
  kind: "col" | "row";
  index: number;
  start: number;
  base: number;
}

interface FillDragState {
  origin: SheetRange;
}

interface ChartDragState {
  id: string;
  mode: "move" | "resize";
  startX: number;
  startY: number;
  x: number;
  y: number;
  w: number;
  h: number;
  undoPushed?: boolean;
}

type ToolIcon =
  | "bold" | "italic" | "underline" | "strike"
  | "align-left" | "align-center" | "align-right"
  | "text-color" | "fill-color" | "number" | "cells"
  | "sort-asc" | "sort-desc" | "freeze" | "insert" | "export"
  | "chart-bar" | "chart-line" | "chart-area" | "chart-pie" | "chart-scatter"
  | "source" | "range" | "metric";

interface ToolButton {
  id: string;
  label: string;
  title: string;
  group: string;
  x: number;
  y: number;
  w: number;
  h: number;
  active?: boolean;
  icon?: ToolIcon;
  menu?: boolean;
  compact?: boolean;
}

interface ToolSpec {
  id: string;
  label: string;
  title: string;
  group: string;
  active?: boolean;
  priority: number;
  icon?: ToolIcon;
  menu?: boolean;
}

type SheetMenuRow = {
  type: "item";
  label: string;
  key?: string;
  enabled: boolean;
  danger?: boolean;
  action?: () => void;
} | { type: "sep" };

interface SheetMenuState {
  x: number;
  y: number;
  rows: SheetMenuRow[];
  hover: number;
}

interface GridGeom {
  ox: number;
  oy: number;
  bottom: number;
  right: number;
  frozenW: number;
  frozenH: number;
  widths: number[];
  heights: number[];
  px: number[];
  py: number[];
  totalW: number;
  totalH: number;
}

interface ChartVisual {
  key: string;
  chart: NativeEChart;
  image: ChartImage;
  region: AtlasRegion | null;
}

let internalClip: ClipboardMatrix | null = null;
let internalClipText = "";
let internalCut = false;
let internalInlineClip: { text: string; spans: RichInlineSpan[] } | null = null;

function rgbaSameColor(a: Rgba | undefined, b: Rgba | undefined): boolean {
  if (!a || !b) return a === b;
  return a[0] === b[0] && a[1] === b[1] && a[2] === b[2] && a[3] === b[3];
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

export class SheetSurface implements ScreenUiCompositor {
  order = -10;
  private pass: GpuTextPass;
  private cache: RunCache;
  private atlas: TextAtlas;
  private chartAtlas: TextAtlas;
  private rect = { x: 0, y: 0, w: 0, h: 0 };
  private dpr = 1;
  private unsubs: (() => void)[] = [];
  private disposed = false;
  private active = false;
  private mode: "sheet" | "chart" = "sheet";
  private book: SpreadsheetContent = emptySpreadsheet();
  private chartDoc: ChartDocument = emptyChartDocument();
  private caret: CellPos = { row: 0, col: 0 };
  private anchor: CellPos | null = null;
  private selecting = false;
  private editSelecting = false;
  private lastEditClickMs = 0;
  private resizing: ResizeState | null = null;
  private editing: EditState | null = null;
  private tabEdit: TabEditState | null = null;
  private rangeEdit: { text: string; pos: number; allSelected: boolean } | null = null;
  private lastTabClick: { index: number; t: number } | null = null;
  private scrollX = 0;
  private scrollY = 0;
  private blinkT = 0;
  private blinkOn = true;
  private time = 0;
  private lastTickMs = 0;
  private framePending = true;
  private version = 0;
  private status = "";
  private statusT = 0;
  private lastClickCell: CellPos | null = null;
  private lastClickMs = 0;
  private textInputActive = false;
  private fillDrag: FillDragState | null = null;
  private selectedChart: string | null = null;
  private chartDrag: ChartDragState | null = null;
  private undoStack: SpreadsheetContent[] = [];
  private redoStack: SpreadsheetContent[] = [];
  private visuals = new Map<string, ChartVisual>();
  private buttons: ToolButton[] = [];
  private hoverButtonId: string | null = null;
  private menu: SheetMenuState | null = null;
  onChange: (() => void) | null = null;

  constructor(private ctx: RendererModuleContext, sharedCache?: RunCache) {
    const device = ctx.getDevice();
    this.pass = new GpuTextPass(device, ctx.getFormat());
    this.cache = sharedCache ?? new RunCache(new TextAtlas(device, 2048));
    this.atlas = this.cache.atlas!;
    this.chartAtlas = new TextAtlas(device, 2048);
    this.installInput();
  }

  setActive(a: boolean): void {
    if (this.active === a) return;
    this.active = a;
    if (!a) {
      this.commitEdit();
      this.selecting = false;
      this.editSelecting = false;
      this.menu = null;
      this.hoverButtonId = null;
    }
    this.syncAndroidTextInput();
    this.framePending = true;
  }

  setMode(mode: "sheet" | "chart"): void {
    if (this.mode === mode) return;
    this.commitEdit();
    this.mode = mode;
    this.rangeEdit = null;
    this.framePending = true;
  }

  getMode(): "sheet" | "chart" {
    return this.mode;
  }

  setRect(r: { x: number; y: number; w: number; h: number }, dpr = 1): void {
    this.dpr = dpr;
    this.rect = { x: r.x / dpr, y: r.y / dpr, w: r.w / dpr, h: r.h / dpr };
    this.framePending = true;
  }

  private loc<E extends object>(e: E): E {
    const d = this.dpr;
    if (d === 1) return e;
    const c = { ...(e as Record<string, unknown>) };
    ["clientX", "clientY", "deltaX", "deltaY", "dx", "dy"].forEach((k) => {
      if (typeof c[k] === "number") c[k] = (c[k] as number) / d;
    });
    return c as E;
  }

  setSheet(content: SpreadsheetContent | null): void {
    this.book = content ? normalizeSpreadsheet(content) : emptySpreadsheet();
    this.mode = "sheet";
    this.caret = { row: 0, col: 0 };
    this.anchor = null;
    this.editing = null;
    this.rangeEdit = null;
    this.undoStack = [];
    this.redoStack = [];
    this.selectedChart = null;
    this.chartDrag = null;
    this.scrollX = 0;
    this.scrollY = 0;
    this.status = "";
    this.disposeVisuals();
    this.framePending = true;
  }

  getSheet(): SpreadsheetContent {
    return this.book;
  }

  setChartDoc(content: ChartDocument | null): void {
    this.chartDoc = content ? normalizeChartDocument(content) : emptyChartDocument();
    this.mode = "chart";
    this.editing = null;
    this.rangeEdit = null;
    this.undoStack = [];
    this.redoStack = [];
    this.status = "";
    this.framePending = true;
  }

  getChartDoc(): ChartDocument {
    return this.chartDoc;
  }

  debugState(): Record<string, unknown> {
    const sheet = activeSheet(this.book);
    return {
      active: this.active,
      mode: this.mode,
      caret: this.caret,
      selection: this.selectionRange(),
      freezeRows: sheet.freezeRows,
      freezeCols: sheet.freezeCols,
      sheets: this.book.sheets.map(s => ({ id: s.id, name: s.name, rows: s.rowCount, cols: s.colCount, charts: s.charts.length })),
      cells: Object.fromEntries(Object.entries(sheet.cells).map(([key, cell]) => {
        const comma = key.indexOf(",");
        const row = Number(key.slice(0, comma));
        const col = Number(key.slice(comma + 1));
        const memo = new Map<string, SheetValue>();
        const display = formatCellDisplay(evaluateCell({ ...this.evalCtx(memo), memo }, row, col), cell.style);
        const richSpans = this.displaySpans(cell, display);
        const richText = plainRichText(richSpans);
        const hasInlineStyle = richSpans.some(span => span.style && Object.values(span.style).some(v => v !== undefined));
        return [a1(row, col), {
          v: cell.v ?? "",
          display,
          rich: hasInlineStyle || richText !== display ? {
            text: richText,
            spans: richSpans.map(span => ({
              text: span.text,
              bold: (span.style?.weight ?? 400) >= 600,
              italic: !!span.style?.italic,
              code: !!span.style?.code,
              underline: !!span.style?.underline,
              strike: !!span.style?.strikethrough,
            })),
          } : undefined,
          style: cell.style,
        }];
      })),
      editing: this.editing ? {
        row: this.editing.row,
        col: this.editing.col,
        text: this.editing.editor.text,
        caret: this.editing.editor.caret,
        anchor: this.editing.editor.anchor,
        spans: this.editing.editor.spans.map(span => ({
          text: span.text,
          bold: (span.style?.weight ?? 400) >= 600,
          italic: !!span.style?.italic,
          code: !!span.style?.code,
          underline: !!span.style?.underline,
          strike: !!span.style?.strikethrough,
        })),
      } : null,
      charts: sheet.charts.map(c => ({ ...c })),
      chartControls: sheet.charts.map(c => {
        const r = this.chartScreenRect(c);
        return {
          id: c.id,
          type: { x: r.x + r.w - 112, y: r.y + 4, w: 68, h: 32 },
          close: { x: r.x + r.w - 38, y: r.y + 4, w: 32, h: 32 },
        };
      }),
      chartDoc: this.mode === "chart" ? this.effectiveChartDoc() : null,
      undoDepth: this.undoStack.length,
      redoDepth: this.redoStack.length,
      scrollX: this.scrollX,
      scrollY: this.scrollY,
      status: this.status,
      buttons: this.buttons.map(b => ({ id: b.id, x: b.x, y: b.y, w: b.w, h: b.h, title: b.title, group: b.group, active: !!b.active })),
      menu: this.menu ? {
        ...this.menuRect(),
        hover: this.menu.hover,
        rows: this.menu.rows.map(row => row.type === "sep" ? { type: "sep" } : {
          type: "item", label: row.label, enabled: row.enabled, danger: !!row.danger,
        }),
      } : null,
    };
  }

  /** MCP text insertion for the active cell edit (bypasses OS text input). */
  insertEditTextPublic(s: string): void {
    if (!this.active || this.mode !== "sheet") return;
    if (!this.editing) this.startEdit("");
    if (this.editing) this.insertEditText(s);
  }

  /** Direct automation hook for seeding sheet fixtures; input-level tests use
   *  clicks/typing instead. */
  setCellPublic(row: number, col: number, value: string): void {
    if (this.mode !== "sheet") return;
    this.pushUndo();
    setCellInput(this.sheet(), row, col, value);
    this.dirty();
  }

  enableTextInput(): void {
    const nw = textInputWindow();
    if (!IS_ANDROID && nw?.startTextInput && !this.textInputActive) {
      nw.startTextInput();
      this.textInputActive = true;
    }
  }

  private syncAndroidTextInput(): void {
    if (!IS_ANDROID) return;
    const nw = textInputWindow();
    const want = this.active && (this.editing !== null || this.tabEdit !== null || this.rangeEdit !== null);
    if (want) {
      if (!this.textInputActive && nw?.startTextInput) {
        nw.startTextInput();
        this.textInputActive = true;
      } else {
        nw?.requestTextInput?.();
      }
    } else if (this.textInputActive && nw?.stopTextInput) {
      nw.stopTextInput();
      this.textInputActive = false;
    }
  }

  private sheet(): Sheet {
    return activeSheet(this.book);
  }

  private pushUndo(): void {
    this.undoStack.push(cloneSpreadsheet(this.book));
    if (this.undoStack.length > 100) this.undoStack.shift();
    this.redoStack = [];
  }

  private undo(): void {
    const prev = this.undoStack.pop();
    if (!prev) return;
    this.redoStack.push(cloneSpreadsheet(this.book));
    this.book = prev;
    const sheet = this.sheet();
    this.caret.row = clamp(this.caret.row, 0, sheet.rowCount - 1);
    this.caret.col = clamp(this.caret.col, 0, sheet.colCount - 1);
    this.editing = null;
    this.tabEdit = null;
    this.selectedChart = null;
    this.chartDrag = null;
    this.dirty();
  }

  private redo(): void {
    const next = this.redoStack.pop();
    if (!next) return;
    this.undoStack.push(cloneSpreadsheet(this.book));
    this.book = next;
    const sheet = this.sheet();
    this.caret.row = clamp(this.caret.row, 0, sheet.rowCount - 1);
    this.caret.col = clamp(this.caret.col, 0, sheet.colCount - 1);
    this.editing = null;
    this.tabEdit = null;
    this.selectedChart = null;
    this.chartDrag = null;
    this.dirty();
  }

  private dirty(notify = true): void {
    this.version++;
    this.framePending = true;
    if (notify) this.onChange?.();
  }

  private repaint(): void {
    this.framePending = true;
  }

  private geom(sheet = this.sheet()): GridGeom {
    const ox = this.rect.x + ROWHEAD_W;
    const oy = this.rect.y + TOP_H + COLHEAD_H;
    const right = this.rect.x + this.rect.w;
    const bottom = this.rect.y + this.rect.h - TAB_H;
    const widths: number[] = [];
    const heights: number[] = [];
    const px: number[] = [0];
    const py: number[] = [0];
    for (let c = 0; c < sheet.colCount; c++) {
      widths[c] = sheet.cols?.[c]?.hidden ? 0 : (sheet.cols?.[c]?.width ?? 96);
      px[c + 1] = px[c]! + widths[c]!;
    }
    for (let r = 0; r < sheet.rowCount; r++) {
      heights[r] = sheet.rows?.[r]?.hidden ? 0 : (sheet.rows?.[r]?.height ?? 26);
      py[r + 1] = py[r]! + heights[r]!;
    }
    return {
      ox, oy, right, bottom,
      frozenW: px[Math.min(sheet.freezeCols, sheet.colCount)] ?? 0,
      frozenH: py[Math.min(sheet.freezeRows, sheet.rowCount)] ?? 0,
      widths, heights, px, py,
      totalW: px[sheet.colCount] ?? 0,
      totalH: py[sheet.rowCount] ?? 0,
    };
  }

  private colX(g: GridGeom, col: number): number {
    const sheet = this.sheet();
    if (col < sheet.freezeCols) return g.ox + g.px[col]!;
    return g.ox + g.frozenW + g.px[col]! - (g.px[sheet.freezeCols] ?? 0) - this.scrollX;
  }

  private rowY(g: GridGeom, row: number): number {
    const sheet = this.sheet();
    if (row < sheet.freezeRows) return g.oy + g.py[row]!;
    return g.oy + g.frozenH + g.py[row]! - (g.py[sheet.freezeRows] ?? 0) - this.scrollY;
  }

  private maxScrollX(g: GridGeom): number {
    const sheet = this.sheet();
    const scrollW = g.totalW - (g.px[sheet.freezeCols] ?? 0);
    return Math.max(0, scrollW - (g.right - g.ox - g.frozenW) + 80);
  }

  private maxScrollY(g: GridGeom): number {
    const sheet = this.sheet();
    const scrollH = g.totalH - (g.py[sheet.freezeRows] ?? 0);
    return Math.max(0, scrollH - (g.bottom - g.oy - g.frozenH) + 80);
  }

  private clampScroll(): void {
    const g = this.geom();
    this.scrollX = clamp(this.scrollX, 0, this.maxScrollX(g));
    this.scrollY = clamp(this.scrollY, 0, this.maxScrollY(g));
  }

  private hitCell(x: number, y: number): CellPos | null {
    const sheet = this.sheet();
    const g = this.geom(sheet);
    if (x < g.ox || y < g.oy || x > g.right || y > g.bottom) return null;
    for (let c = 0; c < sheet.colCount; c++) {
      const cx = this.colX(g, c);
      const cw = g.widths[c]!;
      if (cw <= 0) continue;
      if (x >= cx && x < cx + cw) {
        for (let r = 0; r < sheet.rowCount; r++) {
          const cy = this.rowY(g, r);
          const ch = g.heights[r]!;
          if (ch <= 0) continue;
          if (y >= cy && y < cy + ch) return { row: r, col: c };
        }
        return null;
      }
    }
    return null;
  }

  private hitResizeHandle(x: number, y: number): ResizeState | null {
    const sheet = this.sheet();
    const g = this.geom(sheet);
    const headerY = this.rect.y + TOP_H;
    if (y >= headerY && y <= g.oy && x >= g.ox && x <= g.right) {
      for (let c = 0; c < sheet.colCount; c++) {
        const cx = this.colX(g, c);
        const edge = cx + g.widths[c]!;
        if (g.widths[c]! > 0 && Math.abs(x - edge) <= 4) {
          return { kind: "col", index: c, start: x, base: sheet.cols?.[c]?.width ?? 96 };
        }
      }
    }
    if (x >= this.rect.x && x <= g.ox && y >= g.oy && y <= g.bottom) {
      for (let r = 0; r < sheet.rowCount; r++) {
        const cy = this.rowY(g, r);
        const edge = cy + g.heights[r]!;
        if (g.heights[r]! > 0 && Math.abs(y - edge) <= 4) {
          return { kind: "row", index: r, start: y, base: sheet.rows?.[r]?.height ?? 26 };
        }
      }
    }
    return null;
  }

  private chartScreenRect(chart: SheetChart, g = this.geom()): { x: number; y: number; w: number; h: number } {
    return {
      x: g.ox + g.frozenW + chart.x - this.scrollX,
      y: g.oy + g.frozenH + chart.y - this.scrollY,
      w: chart.w,
      h: chart.h,
    };
  }

  private selectionScreenBounds(g: GridGeom): { x0: number; y0: number; x1: number; y1: number } | null {
    const sheet = this.sheet();
    const sel = this.selectionRange();
    let x0 = Infinity;
    let x1 = -Infinity;
    let y0 = Infinity;
    let y1 = -Infinity;
    for (let c = sel.c0; c <= sel.c1; c++) {
      const w = g.widths[c] ?? 0;
      if (w <= 0) continue;
      const x = this.colX(g, c);
      const clipL = c < sheet.freezeCols ? g.ox : g.ox + g.frozenW;
      const clipR = c < sheet.freezeCols ? g.ox + g.frozenW : g.right;
      const vx0 = Math.max(x, clipL);
      const vx1 = Math.min(x + w, clipR);
      if (vx1 <= vx0) continue;
      x0 = Math.min(x0, vx0);
      x1 = Math.max(x1, vx1);
    }
    for (let r = sel.r0; r <= sel.r1; r++) {
      const h = g.heights[r] ?? 0;
      if (h <= 0) continue;
      const y = this.rowY(g, r);
      const clipT = r < sheet.freezeRows ? g.oy : g.oy + g.frozenH;
      const clipB = r < sheet.freezeRows ? g.oy + g.frozenH : g.bottom;
      const vy0 = Math.max(y, clipT);
      const vy1 = Math.min(y + h, clipB);
      if (vy1 <= vy0) continue;
      y0 = Math.min(y0, vy0);
      y1 = Math.max(y1, vy1);
    }
    return Number.isFinite(x0) && Number.isFinite(y0) ? { x0, y0, x1, y1 } : null;
  }

  private hitFillHandle(x: number, y: number): boolean {
    const g = this.geom();
    const b = this.selectionScreenBounds(g);
    if (!b) return false;
    return Math.abs(x - (b.x1 - 3)) <= 6 && Math.abs(y - (b.y1 - 3)) <= 6;
  }

  private numericFill(values: string[], count: number, backwards: boolean): string[] | null {
    if (!values.length || values.some(v => v.trim() === "" || !Number.isFinite(Number(v)))) return null;
    if (values.length === 1) return null;
    const nums = values.map(Number);
    const step = (nums[nums.length - 1]! - nums[0]!) / (nums.length - 1);
    const out: string[] = [];
    for (let i = 0; i < count; i++) {
      const n = backwards ? nums[0]! - step * (count - i) : nums[nums.length - 1]! + step * (i + 1);
      out.push(String(Math.round(n * 1e10) / 1e10));
    }
    return out;
  }

  private performFill(target: CellPos): void {
    const drag = this.fillDrag;
    if (!drag) return;
    const sheet = this.sheet();
    const origin = normalizeRange(drag.origin);
    let dest = normalizeRange({ r0: origin.r0, c0: origin.c0, r1: target.row, c1: target.col });
    const down = target.row > origin.r1 && target.col >= origin.c0 && target.col <= origin.c1;
    const right = target.col > origin.c1 && target.row >= origin.r0 && target.row <= origin.r1;
    const up = target.row < origin.r0 && target.col >= origin.c0 && target.col <= origin.c1;
    const left = target.col < origin.c0 && target.row >= origin.r0 && target.row <= origin.r1;
    if (!down && !right && !up && !left) return;
    if (down) dest = { ...origin, r1: target.row };
    else if (up) dest = { ...origin, r0: target.row };
    else if (right) dest = { ...origin, c1: target.col };
    else dest = { ...origin, c0: target.col };
    this.pushUndo();
    if (down || up) {
      for (let c = origin.c0; c <= origin.c1; c++) {
        const sourceRows: number[] = [];
        for (let r = origin.r0; r <= origin.r1; r++) sourceRows.push(r);
        const vals = sourceRows.map(r => getCell(sheet, r, c)?.v ?? "");
        const count = down ? target.row - origin.r1 : origin.r0 - target.row;
        const series = this.numericFill(vals, count, up);
        for (let i = 0; i < count; i++) {
          const r = down ? origin.r1 + 1 + i : origin.r0 - 1 - i;
          const srcRow = sourceRows[i % sourceRows.length]!;
          const src = getCell(sheet, srcRow, c);
          const copied = src?.v?.startsWith("=") ? translateFormulaRefs(src.v, r - srcRow, 0) : (src?.v ?? "");
          const value = series ? series[up ? count - 1 - i : i]! : copied;
          const keyPos = { row: r, col: c };
          const old = getCell(sheet, keyPos.row, keyPos.col);
          if (!value && !src?.style && !old?.style) delete sheet.cells[`${r},${c}`];
          else {
            const spans = !series && src?.spans && value === src.v && !value.startsWith("=") ? cloneCellSpans(src.spans) : undefined;
            sheet.cells[`${r},${c}`] = {
              v: value,
              spans,
              style: src?.style ? { ...src.style } : old?.style ? { ...old.style } : undefined,
            };
          }
        }
      }
    } else {
      for (let r = origin.r0; r <= origin.r1; r++) {
        const sourceCols: number[] = [];
        for (let c = origin.c0; c <= origin.c1; c++) sourceCols.push(c);
        const vals = sourceCols.map(c => getCell(sheet, r, c)?.v ?? "");
        const count = right ? target.col - origin.c1 : origin.c0 - target.col;
        const series = this.numericFill(vals, count, left);
        for (let i = 0; i < count; i++) {
          const c = right ? origin.c1 + 1 + i : origin.c0 - 1 - i;
          const srcCol = sourceCols[i % sourceCols.length]!;
          const src = getCell(sheet, r, srcCol);
          const copied = src?.v?.startsWith("=") ? translateFormulaRefs(src.v, 0, c - srcCol) : (src?.v ?? "");
          const value = series ? series[left ? count - 1 - i : i]! : copied;
          const old = getCell(sheet, r, c);
          if (!value && !src?.style && !old?.style) delete sheet.cells[`${r},${c}`];
          else {
            const spans = !series && src?.spans && value === src.v && !value.startsWith("=") ? cloneCellSpans(src.spans) : undefined;
            sheet.cells[`${r},${c}`] = {
              v: value,
              spans,
              style: src?.style ? { ...src.style } : old?.style ? { ...old.style } : undefined,
            };
          }
        }
      }
    }
    this.anchor = { row: dest.r0, col: dest.c0 };
    this.caret = { row: dest.r1, col: dest.c1 };
    this.dirty();
  }

  private hitChart(x: number, y: number): { chart: SheetChart; action: "move" | "resize" | "delete" | "type" } | null {
    if (this.mode !== "sheet") return null;
    const sheet = this.sheet();
    const g = this.geom(sheet);
    for (let i = sheet.charts.length - 1; i >= 0; i--) {
      const chart = sheet.charts[i]!;
      const r = this.chartScreenRect(chart, g);
      if (x < r.x || x > r.x + r.w || y < r.y || y > r.y + r.h) continue;
      if (x >= r.x + r.w - 38 && x <= r.x + r.w - 6 && y >= r.y + 4 && y <= r.y + 36) return { chart, action: "delete" };
      if (x >= r.x + r.w - 112 && x <= r.x + r.w - 44 && y >= r.y + 4 && y <= r.y + 36) return { chart, action: "type" };
      if (x >= r.x + r.w - 24 && y >= r.y + r.h - 24) return { chart, action: "resize" };
      return { chart, action: "move" };
    }
    return null;
  }

  private cycleEmbeddedChartType(chart: SheetChart): void {
    const types: SheetChart["type"][] = ["bar", "line", "area", "pie", "scatter"];
    chart.type = types[(types.indexOf(chart.type) + 1) % types.length]!;
    this.dirty();
  }

  private hitHeader(x: number, y: number): { kind: "corner" | "col" | "row"; index: number } | null {
    const sheet = this.sheet();
    const g = this.geom(sheet);
    const headerY = this.rect.y + TOP_H;
    if (x >= this.rect.x && x < g.ox && y >= headerY && y < g.oy) return { kind: "corner", index: -1 };
    if (y >= headerY && y < g.oy && x >= g.ox && x <= g.right) {
      for (let c = 0; c < sheet.colCount; c++) {
        const cx = this.colX(g, c);
        if (x >= cx && x < cx + g.widths[c]!) return { kind: "col", index: c };
      }
    }
    if (x >= this.rect.x && x < g.ox && y >= g.oy && y <= g.bottom) {
      for (let r = 0; r < sheet.rowCount; r++) {
        const cy = this.rowY(g, r);
        if (y >= cy && y < cy + g.heights[r]!) return { kind: "row", index: r };
      }
    }
    return null;
  }

  private tabLayouts(): Array<{ x: number; y: number; w: number; h: number; index: number; plus: boolean }> {
    const stripY = this.rect.y + this.rect.h - TAB_H;
    const y = stripY + 5;
    const h = TAB_H - 9;
    let x = this.rect.x + 12;
    const out: Array<{ x: number; y: number; w: number; h: number; index: number; plus: boolean }> = [];
    this.book.sheets.forEach((sheet, i) => {
      const text = this.tabEdit?.index === i ? this.tabEdit.text : sheet.name;
      const w = clamp(this.measure("inter:500:normal", 11, text || "Sheet") + 28, 72, this.tabEdit?.index === i ? 170 : 148);
      out.push({ x, y, w, h, index: i, plus: false });
      x += w + 6;
    });
    out.push({ x, y, w: h, h, index: this.book.sheets.length, plus: true });
    return out;
  }

  private hitTab(x: number, y: number): { index: number; plus: boolean } | null {
    const top = this.rect.y + this.rect.h - TAB_H;
    if (y < top || y > this.rect.y + this.rect.h) return null;
    const tabs = this.tabLayouts();
    for (let i = 0; i < tabs.length; i++) {
      const tab = tabs[i]!;
      if (x >= tab.x && x <= tab.x + tab.w) return { index: tab.index, plus: tab.plus };
    }
    return null;
  }

  private hitButton(x: number, y: number): ToolButton | null {
    for (let i = 0; i < this.buttons.length; i++) {
      const b = this.buttons[i]!;
      if (x >= b.x && x <= b.x + b.w && y >= b.y && y <= b.y + b.h) return b;
    }
    return null;
  }

  private menuMetrics(rows: SheetMenuRow[]): { w: number; h: number } {
    let width = 190;
    let height = 12;
    rows.forEach((row) => {
      if (row.type === "sep") {
        height += 9;
        return;
      }
      const labelW = this.measure("inter:500:normal", 11, row.label);
      const keyW = row.key ? this.measure("inter:400:normal", 10, row.key) + 18 : 0;
      width = Math.max(width, labelW + keyW + 34);
      height += 26;
    });
    return { w: clamp(width, 190, 280), h: height };
  }

  private menuRect(): { x: number; y: number; w: number; h: number } | null {
    const menu = this.menu;
    if (!menu) return null;
    const m = this.menuMetrics(menu.rows);
    return {
      x: clamp(menu.x, this.rect.x + 5, Math.max(this.rect.x + 5, this.rect.x + this.rect.w - m.w - 5)),
      y: clamp(menu.y, this.rect.y + 5, Math.max(this.rect.y + 5, this.rect.y + this.rect.h - m.h - 5)),
      w: m.w,
      h: m.h,
    };
  }

  private menuIndexAt(x: number, y: number): number {
    const menu = this.menu;
    const r = this.menuRect();
    if (!menu || !r || x < r.x || x > r.x + r.w || y < r.y || y > r.y + r.h) return -1;
    let cy = r.y + 6;
    for (let i = 0; i < menu.rows.length; i++) {
      const row = menu.rows[i]!;
      const rh = row.type === "sep" ? 9 : 26;
      if (y >= cy && y < cy + rh) return row.type === "item" ? i : -1;
      cy += rh;
    }
    return -1;
  }

  private menuActionAt(x: number, y: number): (() => void) | null {
    const menu = this.menu;
    if (!menu) return null;
    const idx = this.menuIndexAt(x, y);
    const row = idx >= 0 ? menu.rows[idx] : null;
    return row?.type === "item" && row.enabled ? row.action ?? null : null;
  }

  private sortSelection(descending: boolean): void {
    this.pushUndo();
    sortRange(this.sheet(), this.selectionRange(), descending);
    this.dirty();
  }

  private clearSelectionContents(): void {
    this.pushUndo();
    clearRange(this.sheet(), this.selectionRange(), false);
    this.dirty();
  }

  private clearSelectionFormatting(): void {
    this.pushUndo();
    const range = normalizeRange(this.selectionRange());
    styleSelection(this.sheet(), range, {
      bold: undefined,
      italic: undefined,
      underline: undefined,
      strike: undefined,
      color: undefined,
      bg: undefined,
      align: undefined,
      format: undefined,
      fontSize: undefined,
    });
    // Clear Formats means both cell-level formatting and inline rich-text
    // spans; concatenated cell text/formulas stay untouched.
    for (let row = range.r0; row <= range.r1; row++) {
      for (let col = range.c0; col <= range.c1; col++) {
        const cell = getCell(this.sheet(), row, col);
        if (cell) delete cell.spans;
      }
    }
    this.dirty();
  }

  private insertRowsAt(index: number, count: number): void {
    const sheet = this.sheet();
    this.pushUndo();
    insertRows(sheet, index, count);
    this.caret.row = clamp(this.caret.row, 0, sheet.rowCount - 1);
    this.dirty();
  }

  private deleteRowsAt(index: number, count: number): void {
    const sheet = this.sheet();
    this.pushUndo();
    deleteRows(sheet, index, count);
    this.caret.row = clamp(this.caret.row, 0, sheet.rowCount - 1);
    this.anchor = null;
    this.dirty();
  }

  private insertColsAt(index: number, count: number): void {
    const sheet = this.sheet();
    this.pushUndo();
    insertCols(sheet, index, count);
    this.caret.col = clamp(this.caret.col, 0, sheet.colCount - 1);
    this.dirty();
  }

  private deleteColsAt(index: number, count: number): void {
    const sheet = this.sheet();
    this.pushUndo();
    deleteCols(sheet, index, count);
    this.caret.col = clamp(this.caret.col, 0, sheet.colCount - 1);
    this.anchor = null;
    this.dirty();
  }

  private selectedRowCount(index: number): number {
    const sheet = this.sheet();
    const sel = this.selectionRange();
    const wholeRows = sel.c0 === 0 && sel.c1 >= sheet.colCount - 1;
    return wholeRows && index >= sel.r0 && index <= sel.r1 ? sel.r1 - sel.r0 + 1 : 1;
  }

  private selectedColCount(index: number): number {
    const sheet = this.sheet();
    const sel = this.selectionRange();
    const wholeCols = sel.r0 === 0 && sel.r1 >= sheet.rowCount - 1;
    return wholeCols && index >= sel.c0 && index <= sel.c1 ? sel.c1 - sel.c0 + 1 : 1;
  }

  private toggleFreezeRowsThrough(index: number): void {
    const sheet = this.sheet();
    this.pushUndo();
    sheet.freezeRows = sheet.freezeRows === index + 1 ? 0 : index + 1;
    this.dirty();
  }

  private toggleFreezeColsThrough(index: number): void {
    const sheet = this.sheet();
    this.pushUndo();
    sheet.freezeCols = sheet.freezeCols === index + 1 ? 0 : index + 1;
    this.dirty();
  }

  private autoFitColumn(index: number): void {
    const sheet = this.sheet();
    this.pushUndo();
    const memo = new Map<string, SheetValue>();
    let width = this.measure("inter:500:normal", 10, colName(index)) + 18;
    const limit = Math.min(sheet.rowCount, 250);
    for (let r = 0; r < limit; r++) {
      const cell = getCell(sheet, r, index);
      if (!cell?.v) continue;
      const display = formatCellDisplay(evaluateCell({ ...this.evalCtx(memo), memo }, r, index), cell.style);
      const rich = this.displaySpans(cell, display);
      const plain = splitRichLines(rich).map(line => plainRichText(line));
      plain.forEach((line) => {
        width = Math.max(width, this.measure(this.faceFor(cell.style), cell.style?.fontSize ?? DEFAULT_FONT, line) + 14);
      });
    }
    sheet.cols = { ...sheet.cols, [index]: { ...sheet.cols?.[index], width: clamp(width, 42, 320) } };
    this.status = `Auto-fit column ${colName(index)}`;
    this.statusT = this.time;
    this.dirty();
  }

  private autoFitRow(index: number): void {
    const sheet = this.sheet();
    this.pushUndo();
    let lines = 1;
    let size = DEFAULT_FONT;
    for (let c = 0; c < Math.min(sheet.colCount, 100); c++) {
      const cell = getCell(sheet, index, c);
      if (!cell?.v) continue;
      lines = Math.max(lines, cell.v.split("\n").length);
      size = Math.max(size, cell.style?.fontSize ?? DEFAULT_FONT);
    }
    sheet.rows = { ...sheet.rows, [index]: { ...sheet.rows?.[index], height: clamp(lines * size * 1.22 + 8, 22, 180) } };
    this.status = `Auto-fit row ${index + 1}`;
    this.statusT = this.time;
    this.dirty();
  }

  private openSheetContextMenu(x: number, y: number): void {
    const sheet = this.sheet();
    const header = this.hitHeader(x, y);
    const cell = header ? null : this.hitCell(x, y);
    const pasteText = clipboardGet();
    const pasteEnabled = !!internalClip || pasteText.length > 0;
    let rows: SheetMenuRow[] = [];

    if (header?.kind === "col") {
      const c = header.index;
      const sel = this.selectionRange();
      if (!(sel.r0 === 0 && sel.r1 >= sheet.rowCount - 1 && c >= sel.c0 && c <= sel.c1)) {
        this.anchor = { row: 0, col: c };
        this.caret = { row: sheet.rowCount - 1, col: c };
      }
      const count = this.selectedColCount(c);
      rows = [
        { type: "item", label: `Insert column${count > 1 ? "s" : ""} left`, enabled: true, action: () => this.insertColsAt(c, count) },
        { type: "item", label: `Insert column${count > 1 ? "s" : ""} right`, enabled: true, action: () => this.insertColsAt(c + count, count) },
        { type: "item", label: `Delete column${count > 1 ? "s" : ""}`, enabled: sheet.colCount > count, danger: true, action: () => this.deleteColsAt(c, count) },
        { type: "sep" },
        { type: "item", label: "Sort ascending", enabled: true, action: () => this.sortSelection(false) },
        { type: "item", label: "Sort descending", enabled: true, action: () => this.sortSelection(true) },
        { type: "sep" },
        { type: "item", label: sheet.freezeCols === c + 1 ? "Unfreeze columns" : `Freeze columns through ${colName(c)}`, enabled: true, action: () => this.toggleFreezeColsThrough(c) },
        { type: "item", label: "Auto-fit width", enabled: true, action: () => this.autoFitColumn(c) },
        { type: "sep" },
        { type: "item", label: "Clear contents", enabled: true, danger: true, action: () => this.clearSelectionContents() },
      ];
    } else if (header?.kind === "row") {
      const r = header.index;
      const sel = this.selectionRange();
      if (!(sel.c0 === 0 && sel.c1 >= sheet.colCount - 1 && r >= sel.r0 && r <= sel.r1)) {
        this.anchor = { row: r, col: 0 };
        this.caret = { row: r, col: sheet.colCount - 1 };
      }
      const count = this.selectedRowCount(r);
      rows = [
        { type: "item", label: `Insert row${count > 1 ? "s" : ""} above`, enabled: true, action: () => this.insertRowsAt(r, count) },
        { type: "item", label: `Insert row${count > 1 ? "s" : ""} below`, enabled: true, action: () => this.insertRowsAt(r + count, count) },
        { type: "item", label: `Delete row${count > 1 ? "s" : ""}`, enabled: sheet.rowCount > count, danger: true, action: () => this.deleteRowsAt(r, count) },
        { type: "sep" },
        { type: "item", label: "Sort ascending", enabled: true, action: () => this.sortSelection(false) },
        { type: "item", label: "Sort descending", enabled: true, action: () => this.sortSelection(true) },
        { type: "sep" },
        { type: "item", label: sheet.freezeRows === r + 1 ? "Unfreeze rows" : `Freeze rows through row ${r + 1}`, enabled: true, action: () => this.toggleFreezeRowsThrough(r) },
        { type: "item", label: "Auto-fit height", enabled: true, action: () => this.autoFitRow(r) },
        { type: "sep" },
        { type: "item", label: "Clear contents", enabled: true, danger: true, action: () => this.clearSelectionContents() },
      ];
    } else if (header?.kind === "corner") {
      rows = [
        { type: "item", label: "Select used range", key: "Ctrl+A", enabled: true, action: () => this.selectAllUsed() },
        { type: "sep" },
        { type: "item", label: "Clear contents", enabled: true, danger: true, action: () => { this.selectAllUsed(); this.clearSelectionContents(); } },
      ];
    } else if (cell) {
      const sel = this.selectionRange();
      const inside = cell.row >= sel.r0 && cell.row <= sel.r1 && cell.col >= sel.c0 && cell.col <= sel.c1;
      if (!inside) {
        this.caret = cell;
        this.anchor = null;
      }
      rows = [
        { type: "item", label: "Cut", key: "Ctrl+X", enabled: true, action: () => this.copySelection(true) },
        { type: "item", label: "Copy", key: "Ctrl+C", enabled: true, action: () => this.copySelection(false) },
        { type: "item", label: "Paste", key: "Ctrl+V", enabled: pasteEnabled, action: () => this.pasteClipboard() },
        { type: "sep" },
        { type: "item", label: "Insert chart from selection", enabled: true, action: () => this.insertChartFromSelection() },
        { type: "sep" },
        { type: "item", label: "Sort ascending", enabled: true, action: () => this.sortSelection(false) },
        { type: "item", label: "Sort descending", enabled: true, action: () => this.sortSelection(true) },
        { type: "sep" },
        { type: "item", label: "Clear contents", key: "Del", enabled: true, danger: true, action: () => this.clearSelectionContents() },
        { type: "item", label: "Clear formatting", enabled: true, action: () => this.clearSelectionFormatting() },
      ];
    }
    if (!rows.length) return;
    this.menu = { x, y, rows, hover: -1 };
    this.repaint();
  }

  private selectionRange(): SheetRange {
    const a = this.anchor ?? this.caret;
    return normalizeRange({ r0: a.row, c0: a.col, r1: this.caret.row, c1: this.caret.col });
  }

  private evalCtx(memo?: Map<string, SheetValue>) {
    return {
      book: this.book,
      sheet: this.sheet(),
      memo,
      resolveExternal: (ref: string) => resolveSpreadsheetPage(ref, {
        pageId: store.getState().activePageId,
        book: this.book,
      }),
    };
  }

  private startTabEdit(index: number): void {
    this.commitEdit();
    const name = this.book.sheets[index]?.name ?? "";
    this.tabEdit = { index, text: name, pos: name.length, allSelected: true };
    this.repaint();
  }

  private commitTabEdit(cancel = false): void {
    const edit = this.tabEdit;
    if (!edit) return;
    const sheet = this.book.sheets[edit.index];
    const name = edit.text.trim();
    this.tabEdit = null;
    if (!cancel && sheet && name && name !== sheet.name) {
      this.pushUndo();
      sheet.name = name;
      this.dirty();
    }
    this.repaint();
  }

  private richCellLineLayouts(lines: ReturnType<typeof richLineRanges>, base: RichInlineBaseStyle, scale: number) {
    let y = 0;
    return lines.map((line) => {
      const layout = layoutRichLine(this.cache, line.spans, base, scale);
      const h = Math.max(base.sizePx * 1.22, layout.height);
      const out = { line, layout, y, h };
      y += h;
      return out;
    });
  }

  private positionEditCaret(x: number, y: number, extend = false): number | null {
    const edit = this.editing;
    if (!edit) return null;
    const g = this.geom();
    const cx = this.colX(g, edit.col);
    const cy = this.rowY(g, edit.row);
    const w = g.widths[edit.col] ?? 96;
    const h = g.heights[edit.row] ?? 26;
    const cell = getCell(this.sheet(), edit.row, edit.col);
    const style = cell?.style;
    const size = style?.fontSize ?? DEFAULT_FONT;
    const t = tokens(store.getState().theme);
    const base = this.richBase(style, size, hex(t.text), hex(t.accentText));
    const pad = 5;
    const lineH = size * 1.22;
    const maxLines = Math.max(1, Math.floor((h - 4) / lineH));
    const ranges = richLineRanges(edit.editor.spans).slice(0, maxLines);
    if (!ranges.length) return null;
    const scale = Math.max(1, this.dpr);
    const metrics = this.richCellLineLayouts(ranges, base, scale);
    const totalH = metrics.reduce((sum, line) => sum + line.h, 0);
    const ty = cy + Math.max(2, (h - totalH) / 2);
    const relY = y - ty;
    let metric = metrics[metrics.length - 1]!;
    for (let i = 0; i < metrics.length; i++) {
      const m = metrics[i]!;
      if (relY >= m.y && relY < m.y + m.h) {
        metric = m;
        break;
      }
    }
    const line = metric.line;
    const layout = metric.layout;
    const plain = plainRichText(line.spans).trim();
    const numeric = /^-?[\d$%,.]+$/.test(plain);
    let lx = cx + pad;
    if (style?.align === "center") lx = cx + Math.max(pad, (w - layout.width) / 2);
    else if (style?.align === "right" || (!style?.align && numeric)) lx = cx + w - layout.width - pad;
    const local = richOffsetAtX(this.cache, line.spans, base, x - lx, scale);
    const off = Math.min(line.end, line.start + local);
    edit.editor.setCaret(off, extend);
    return off;
  }

  private editIsFormula(): boolean {
    return !!this.editing?.editor.text.startsWith("=");
  }

  private editSnapshot(): EditSnapshot | null {
    const ed = this.editing?.editor;
    if (!ed) return null;
    return {
      spans: cloneRichSpans(ed.spans),
      caret: ed.caret,
      anchor: ed.anchor,
      pending: ed.pending ? cleanRichStyle(ed.pending) ?? null : null,
    };
  }

  private restoreEditSnapshot(snapshot: EditSnapshot): void {
    const ed = this.editing?.editor;
    if (!ed) return;
    ed.spans = cloneRichSpans(snapshot.spans);
    ed.caret = Math.max(0, Math.min(ed.text.length, snapshot.caret));
    ed.anchor = Math.max(0, Math.min(ed.text.length, snapshot.anchor));
    ed.pending = snapshot.pending ? cleanRichStyle(snapshot.pending) ?? null : null;
    this.blinkT = 0;
    this.repaint();
  }

  private pushEditSnapshot(snapshot: EditSnapshot, kind: string): void {
    const edit = this.editing;
    if (!edit) return;
    const now = performance.now();
    const coalesce = kind === "type" && edit.histKind === "type" &&
      edit.typePos === snapshot.caret && snapshot.caret === snapshot.anchor &&
      now - edit.histTime < 900;
    if (!coalesce) {
      edit.undoText.push(snapshot);
      if (edit.undoText.length > 200) edit.undoText.shift();
      edit.redoText.length = 0;
    }
    edit.histKind = kind;
    edit.histTime = now;
    edit.typePos = kind === "type" ? edit.editor.caret : null;
  }

  /** Insert typed text through the same local undo path. Formula text is
   *  never markdown-autoformatted: underscores and asterisks are meaningful
   *  in names/expressions and must remain literal. */
  private insertEditText(text: string, kind = "type"): boolean {
    const ed = this.editing?.editor;
    if (!ed) return false;
    const formula = this.editIsFormula() || (!ed.text && text.startsWith("="));
    return this.mutateEdit(kind, () => ed.insertText(text, { autoformat: !formula }));
  }

  /** Run one rich-edit mutation as a local undo transaction. Workbook undo
   *  remains the commit-boundary history; this mirrors the whiteboard's
   *  text-local undo while the cell editor is open. */
  private mutateEdit(kind: string, mutate: () => void): boolean {
    const edit = this.editing;
    if (!edit) return false;
    const before = this.editSnapshot();
    if (!before) return false;
    mutate();
    const ed = edit.editor;
    const changed = !richSpansEqual(before.spans, ed.spans) ||
      !richStyleEquals(before.pending ?? undefined, ed.pending ?? undefined);
    if (!changed) return false;
    this.pushEditSnapshot(before, kind);
    this.blinkT = 0;
    this.repaint();
    return true;
  }

  private undoEdit(): boolean {
    const edit = this.editing;
    if (!edit) return false;
    const snapshot = edit.undoText.pop();
    if (!snapshot) return false;
    const current = this.editSnapshot();
    if (current) edit.redoText.push(current);
    this.restoreEditSnapshot(snapshot);
    edit.histKind = "";
    edit.typePos = null;
    return true;
  }

  private redoEdit(): boolean {
    const edit = this.editing;
    if (!edit) return false;
    const snapshot = edit.redoText.pop();
    if (!snapshot) return false;
    const current = this.editSnapshot();
    if (current) edit.undoText.push(current);
    this.restoreEditSnapshot(snapshot);
    edit.histKind = "";
    edit.typePos = null;
    return true;
  }

  private copyInlineSelection(cut: boolean): void {
    const ed = this.editing?.editor;
    if (!ed) return;
    const selected = ed.copySelection();
    const spans = selected.length ? selected : cloneRichSpans(ed.spans);
    const clipText = serializeInline(spans.map(span => ({ text: span.text, style: span.style ?? {} })));
    clipboardSet(clipText);
    internalInlineClip = { text: clipText, spans: cloneRichSpans(spans) };
    const sel = ed.selectionRange();
    if (cut && sel) this.mutateEdit("cut", () => ed.deleteRange(sel.lo, sel.hi));
    else this.repaint();
  }

  private pasteInlineClipboard(): void {
    const ed = this.editing?.editor;
    if (!ed) return;
    // Native textinput can carry control bytes for named keys; paste must not
    // turn those into visible replacement glyphs either.
    const clip = clipboardGetRich();
    // oxlint-disable-next-line no-control-regex — intentional input sanitizer
    const text = clip.text.replace(/\r\n?/g, "\n").replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g, "");
    if (!text) return;
    const internal = internalInlineClip;
    const formulaPaste = this.editIsFormula() || (!ed.text && text.startsWith("="));
    this.mutateEdit("paste", () => {
      if (formulaPaste) {
        ed.insertText(text, { autoformat: false });
      } else if (internal?.text === text) {
        ed.insertSpans(internal.spans);
      } else {
        // Cross-editor rich clipboard text travels as markdown; HTML clipboard
        // offers are first reduced through the document editor's shared HTML→md
        // path. This keeps pasted bold/italic/code WYSIWYG instead of showing
        // delimiter characters in the cell editor.
        const source = clip.html ? (htmlToMarkdown(clip.html) ?? text) : text;
        ed.insertSpans(parseInline(source).map(span => ({ text: span.text, style: span.patch })));
      }
    });
  }

  private editFormatActive(id: RichTextFormat): boolean {
    const ed = this.editing?.editor;
    return !!ed && !this.editIsFormula() && ed.formatActive(id);
  }

  private cycleEditFontSize(): void {
    const ed = this.editing?.editor;
    if (!ed || this.editIsFormula()) return;
    const sel = ed.selectionRange();
    const at = sel?.lo ?? ed.caret;
    const cur = richStyleAt(ed.spans, at).sizePx ?? getCell(this.sheet(), this.editing!.row, this.editing!.col)?.style?.fontSize ?? DEFAULT_FONT;
    const idx = FONT_SIZES.indexOf(cur);
    const next = FONT_SIZES[(idx + 1 + FONT_SIZES.length) % FONT_SIZES.length]!;
    this.applyEditStylePatch({ sizePx: next });
  }

  private cycleEditTextColor(): void {
    const ed = this.editing?.editor;
    if (!ed || this.editIsFormula()) return;
    const sel = ed.selectionRange();
    const at = sel?.lo ?? ed.caret;
    const cur = richStyleAt(ed.spans, at).color ?? getCell(this.sheet(), this.editing!.row, this.editing!.col)?.style?.color;
    const found = TEXT_COLORS.findIndex(c => rgbaSameColor(c, cur));
    const idx = cur ? found : 0;
    this.applyEditStylePatch({ color: TEXT_COLORS[(idx + 1 + TEXT_COLORS.length) % TEXT_COLORS.length] });
  }

  private applyEditFormat(id: RichTextFormat): void {
    const ed = this.editing?.editor;
    if (!ed || this.editIsFormula()) return;
    this.mutateEdit("format", () => ed.toggleFormat(id));
  }

  private clearEditFormat(): void {
    const ed = this.editing?.editor;
    if (!ed || this.editIsFormula()) return;
    this.mutateEdit("clear-format", () => ed.clearFormatting());
  }

  private applyEditStylePatch(patch: Parameters<InlineRichTextEditor["applyStylePatch"]>[0]): void {
    const ed = this.editing?.editor;
    if (!ed || this.editIsFormula()) return;
    this.mutateEdit("format", () => ed.applyStylePatch(patch));
  }

  private editLineRange(): { start: number; end: number; index: number; lines: ReturnType<typeof richLineRanges> } | null {
    const ed = this.editing?.editor;
    if (!ed) return null;
    const lines = richLineRanges(ed.spans);
    let index = lines.length - 1;
    for (let i = 0; i < lines.length; i++) {
      if (ed.caret <= lines[i]!.end || i === lines.length - 1) {
        index = i;
        break;
      }
    }
    const line = lines[index]!;
    return { start: line.start, end: line.end, index, lines };
  }

  private moveEditLine(dir: -1 | 1, extend: boolean): void {
    const ed = this.editing?.editor;
    const cur = this.editLineRange();
    if (!ed || !cur) return;
    const target = cur.lines[clamp(cur.index + dir, 0, cur.lines.length - 1)]!;
    const column = ed.caret - cur.lines[cur.index]!.start;
    ed.setCaret(Math.min(target.end, target.start + column), extend);
    this.repaint();
  }

  private startEdit(initial?: string): void {
    const cell = getCell(this.sheet(), this.caret.row, this.caret.col);
    const raw = initial ?? (cell?.v ?? "");
    let spans: RichInlineSpan[];
    if (initial !== undefined || raw.startsWith("=")) {
      // Typed replacement starts empty and the first key is inserted through
      // the local undo pipeline below, so Ctrl+Z can restore the empty state.
      spans = [{ text: initial !== undefined ? "" : raw }];
    } else if (cell?.spans && richSpansText(cell.spans) === raw) {
      spans = cloneCellSpans(cell.spans) ?? [{ text: raw }];
    } else {
      // Pre-WYSIWYG saves used markdown-ish source as the display encoding.
      // Opening the editor converts it once into real spans; after commit the
      // markers are gone rather than remaining as a separate editing language.
      spans = sheetRichSpans(raw);
    }
    const cellBase: RichInlineSpan["style"] = {
      weight: cell?.style?.bold ? 700 : 400,
      italic: !!cell?.style?.italic,
      underline: !!cell?.style?.underline,
      strikethrough: !!cell?.style?.strike,
      sizePx: cell?.style?.fontSize,
      color: cell?.style?.color,
    };
    this.editing = {
      row: this.caret.row,
      col: this.caret.col,
      editor: new InlineRichTextEditor(spans, undefined, cellBase),
      undoText: [],
      redoText: [],
      histKind: "",
      histTime: 0,
      typePos: null,
    };
    if (initial) this.insertEditText(initial);
    this.syncAndroidTextInput();
    this.repaint();
  }

  private commitEdit(move?: { dr: number; dc: number }): void {
    const e = this.editing;
    if (!e) return;
    this.editing = null;
    this.editSelecting = false;
    this.syncAndroidTextInput();
    const oldCell = getCell(this.sheet(), e.row, e.col);
    const oldText = oldCell?.v ?? "";
    const nextSpans = cloneRichSpans(e.editor.spans);
    const nextText = richSpansText(nextSpans);
    const spansChanged = nextText !== oldText ||
      !richSpansEqual(nextSpans, oldCell?.spans ?? [{ text: oldText }]);
    if (spansChanged) {
      this.pushUndo();
      setCellRich(this.sheet(), e.row, e.col, nextSpans);
      this.dirty();
    }
    if (move) this.moveCaret(move.dr, move.dc, false);
    this.repaint();
  }

  private cancelEdit(): void {
    if (!this.editing) return;
    this.editing = null;
    this.syncAndroidTextInput();
    this.repaint();
  }

  private moveCaret(dr: number, dc: number, extend: boolean): void {
    const sheet = this.sheet();
    if (extend && !this.anchor) this.anchor = { ...this.caret };
    if (!extend) this.anchor = null;
    this.caret = {
      row: clamp(this.caret.row + dr, 0, sheet.rowCount - 1),
      col: clamp(this.caret.col + dc, 0, sheet.colCount - 1),
    };
    this.ensureVisible(this.caret.row, this.caret.col);
    this.repaint();
  }

  private ensureVisible(row: number, col: number): void {
    const sheet = this.sheet();
    const g = this.geom(sheet);
    if (col >= sheet.freezeCols) {
      const x = this.colX(g, col);
      const w = g.widths[col]!;
      const left = g.ox + g.frozenW;
      const right = g.right - 12;
      if (x < left) this.scrollX = Math.max(0, this.scrollX - (left - x));
      else if (x + w > right) this.scrollX += x + w - right;
    }
    if (row >= sheet.freezeRows) {
      const y = this.rowY(g, row);
      const h = g.heights[row]!;
      const top = g.oy + g.frozenH;
      const bottom = g.bottom - 8;
      if (y < top) this.scrollY = Math.max(0, this.scrollY - (top - y));
      else if (y + h > bottom) this.scrollY += y + h - bottom;
    }
    this.clampScroll();
  }

  private selectAllUsed(): void {
    const sheet = this.sheet();
    let maxR = Math.max(0, sheet.freezeRows);
    let maxC = Math.max(0, sheet.freezeCols);
    Object.keys(sheet.cells).forEach((key) => {
      const comma = key.indexOf(",");
      maxR = Math.max(maxR, Number(key.slice(0, comma)));
      maxC = Math.max(maxC, Number(key.slice(comma + 1)));
    });
    this.anchor = { row: 0, col: 0 };
    this.caret = { row: maxR, col: maxC };
    this.repaint();
  }

  private copySelection(cut: boolean): void {
    const range = this.selectionRange();
    const matrix = copyRange(this.sheet(), range, cut);
    const memo = new Map<string, SheetValue>();
    const display = matrix.cells.map((row, ri) => row.map((cell, ci) =>
      formatCellDisplay(evaluateCell({ ...this.evalCtx(memo), memo }, range.r0 + ri, range.c0 + ci), cell.style)));
    internalClip = matrix;
    internalClipText = matrixToTsv(display);
    internalCut = cut;
    clipboardSet(internalClipText);
    if (cut) {
      this.pushUndo();
      clearRange(this.sheet(), this.selectionRange(), false);
      this.dirty();
    }
    this.status = cut ? "Cut selection" : "Copied selection";
    this.statusT = this.time;
    this.repaint();
  }

  private pasteClipboard(): void {
    this.commitEdit();
    const text = clipboardGet();
    const matrix = internalClip && text === internalClipText ? internalClip : parseTsvMatrix(text);
    if (!matrix || (Array.isArray(matrix) && !matrix.length)) return;
    this.pushUndo();
    pasteMatrix(this.sheet(), this.caret.row, this.caret.col, matrix);
    if (!Array.isArray(matrix)) {
      const rows = matrix.cells.length;
      const cols = Math.max(...matrix.cells.map(r => r.length), 1);
      this.anchor = { ...this.caret };
      this.caret = {
        row: clamp(this.caret.row + rows - 1, 0, this.sheet().rowCount - 1),
        col: clamp(this.caret.col + cols - 1, 0, this.sheet().colCount - 1),
      };
      if (matrix.cut && internalCut) {
        internalClip = null;
        internalCut = false;
      }
    }
    this.dirty();
  }

  private styleSelection(patch: SheetCellStyle): void {
    this.pushUndo();
    styleSelection(this.sheet(), this.selectionRange(), patch);
    this.dirty();
  }

  private currentStyle(): SheetCellStyle {
    return getCell(this.sheet(), this.caret.row, this.caret.col)?.style ?? {};
  }

  private insertChartFromSelection(): void {
    const sheet = this.sheet();
    const range = rangeName(this.selectionRange());
    const chart: SheetChart = {
      id: `chart-${Date.now().toString(36)}-${Math.floor(Math.random() * 9999)}`,
      type: "bar",
      title: `${range} chart`,
      x: this.scrollX + 72 + sheet.charts.length * 28,
      y: this.scrollY + 72 + sheet.charts.length * 28,
      w: 460,
      h: 300,
      source: { kind: "range", range },
    };
    this.pushUndo();
    sheet.charts.push(chart);
    this.selectedChart = chart.id;
    this.status = "Chart inserted";
    this.statusT = this.time;
    this.dirty();
  }

  private async exportBook(kind: "xlsx" | "pdf"): Promise<void> {
    const title = this.pageTitle();
    this.status = `Exporting ${kind.toUpperCase()}…`;
    this.statusT = this.time;
    this.repaint();
    try {
      const path = kind === "xlsx"
        ? await exportSpreadsheetXlsx(this.book, title)
        : await exportSpreadsheetPdf(this.book, title, store.getState().theme, this.cache);
      this.status = `Exported ${path}`;
    } catch (e) {
      this.status = `Export failed: ${e instanceof Error ? e.message : e}`;
    }
    this.statusT = this.time;
    this.repaint();
  }

  private importFirstBoard(): void {
    const page = Object.values(store.getState().pages).find(p => !p.deleted && p.type === "board");
    if (!page) {
      this.status = "No kanban board found";
      this.statusT = this.time;
      this.repaint();
      return;
    }
    const content = loadPageContent(page.id);
    if (content?.type !== "board") return;
    const imported = boardToSpreadsheet(content.data as BoardContent);
    const source = imported.sheets[0]!;
    source.name = page.title || "Board";
    this.pushUndo();
    this.book.sheets.push(source);
    this.book.activeSheet = this.book.sheets.length - 1;
    this.status = `Imported board “${page.title}”`;
    this.statusT = this.time;
    this.dirty();
  }

  private cycleTextColor(): void {
    const cur = this.currentStyle().color;
    const idx = cur ? TEXT_COLORS.findIndex(c => c && Math.abs(c[0] - cur[0]) < 0.02 && Math.abs(c[1] - cur[1]) < 0.02 && Math.abs(c[2] - cur[2]) < 0.02) : 0;
    this.styleSelection({ color: TEXT_COLORS[(idx + 1 + TEXT_COLORS.length) % TEXT_COLORS.length] });
  }

  private cycleFillColor(): void {
    const cur = this.currentStyle().bg;
    const idx = cur ? FILL_COLORS.findIndex(c => c && Math.abs(c[0] - cur[0]) < 0.02 && Math.abs(c[1] - cur[1]) < 0.02 && Math.abs(c[2] - cur[2]) < 0.02) : 0;
    this.styleSelection({ bg: FILL_COLORS[(idx + 1 + FILL_COLORS.length) % FILL_COLORS.length] });
  }

  private cycleFontSize(): void {
    const cur = this.currentStyle().fontSize ?? DEFAULT_FONT;
    const idx = FONT_SIZES.findIndex(v => v === cur);
    this.styleSelection({ fontSize: FONT_SIZES[(idx + 1 + FONT_SIZES.length) % FONT_SIZES.length] });
  }

  private insertRowCol(kind: "row" | "col", delta: 1 | -1): void {
    this.pushUndo();
    const sheet = this.sheet();
    const sel = this.selectionRange();
    if (kind === "row") {
      if (delta > 0) insertRows(sheet, sel.r0, Math.max(1, sel.r1 - sel.r0 + 1));
      else deleteRows(sheet, sel.r0, Math.max(1, sel.r1 - sel.r0 + 1));
    } else {
      if (delta > 0) insertCols(sheet, sel.c0, Math.max(1, sel.c1 - sel.c0 + 1));
      else deleteCols(sheet, sel.c0, Math.max(1, sel.c1 - sel.c0 + 1));
    }
    this.caret.row = clamp(this.caret.row, 0, sheet.rowCount - 1);
    this.caret.col = clamp(this.caret.col, 0, sheet.colCount - 1);
    this.dirty();
  }

  private exportChartPng(): void {
    const doc = this.effectiveChartDoc();
    const option = buildChartOption({
      type: doc.type,
      title: doc.title,
      source: doc.source,
      resolveBook: ref => this.resolveBook(ref),
      resolveBoard: ref => this.resolveBoard(ref),
      theme: store.getState().theme,
    });
    if (!option) {
      this.status = "No chart data to export";
      this.statusT = this.time;
      this.repaint();
      return;
    }
    const image = renderNativeChart(option, 1200, 760, 2, this.cache);
    if (!image) {
      this.status = "Chart render failed";
      this.statusT = this.time;
      this.repaint();
      return;
    }
    const safe = (doc.title || "chart").replace(/[\\/:*?"<>|]+/g, "-").replace(/\s+/g, "-") || "chart";
    const path = join(downloadsDir(), `${safe}-${Date.now()}.png`);
    writeFileSync(path, encodePNG(image.width, image.height, image.data));
    this.status = `Exported ${path}`;
    this.statusT = this.time;
    this.repaint();
  }

  private startRangeEdit(): void {
    if (this.chartDoc.source.kind !== "range") {
      this.status = "Switch Source to a spreadsheet first";
      this.statusT = this.time;
      this.repaint();
      return;
    }
    const text = this.chartDoc.source.range ?? "A1:B8";
    this.rangeEdit = { text, pos: text.length, allSelected: true };
    this.repaint();
  }

  private commitRangeEdit(cancel = false): void {
    const edit = this.rangeEdit;
    if (!edit) return;
    this.rangeEdit = null;
    const text = edit.text.trim().toUpperCase();
    if (!cancel && this.chartDoc.source.kind === "range" && text && text !== this.chartDoc.source.range) {
      if (!parseRange(text)) {
        this.status = "Use a range like A1:B12";
      } else {
        this.chartDoc.source.range = text;
        this.status = `Range ${text}`;
        this.dirty();
      }
      this.statusT = this.time;
    }
    this.repaint();
  }

  private openRibbonMenu(id: string, anchor: ToolButton): void {
    let rows: SheetMenuRow[] = [];
    if (id === "format-menu") {
      const cur = this.currentStyle().format ?? "auto";
      const item = (format: "auto" | "number" | "currency" | "percent", label: string): SheetMenuRow => ({
        type: "item", label, key: cur === format ? "✓" : undefined, enabled: true,
        action: () => this.styleSelection({ format }),
      });
      rows = [
        item("auto", "Automatic"),
        item("number", "Number"),
        item("currency", "Currency"),
        item("percent", "Percent"),
      ];
    } else if (id === "cells-menu") {
      const sheet = this.sheet();
      const sel = this.selectionRange();
      const rowCount = Math.max(1, sel.r1 - sel.r0 + 1);
      const colCount = Math.max(1, sel.c1 - sel.c0 + 1);
      rows = [
        { type: "item", label: rowCount > 1 ? `Insert ${rowCount} rows above` : "Insert row above", enabled: true, action: () => this.insertRowsAt(sel.r0, rowCount) },
        { type: "item", label: rowCount > 1 ? `Insert ${rowCount} rows below` : "Insert row below", enabled: true, action: () => this.insertRowsAt(sel.r1 + 1, rowCount) },
        { type: "item", label: rowCount > 1 ? `Delete ${rowCount} rows` : "Delete row", enabled: sheet.rowCount > rowCount, danger: true, action: () => this.deleteRowsAt(sel.r0, rowCount) },
        { type: "sep" },
        { type: "item", label: colCount > 1 ? `Insert ${colCount} columns left` : "Insert column left", enabled: true, action: () => this.insertColsAt(sel.c0, colCount) },
        { type: "item", label: colCount > 1 ? `Insert ${colCount} columns right` : "Insert column right", enabled: true, action: () => this.insertColsAt(sel.c1 + 1, colCount) },
        { type: "item", label: colCount > 1 ? `Delete ${colCount} columns` : "Delete column", enabled: sheet.colCount > colCount, danger: true, action: () => this.deleteColsAt(sel.c0, colCount) },
      ];
    } else if (id === "freeze-menu") {
      const sheet = this.sheet();
      rows = [
        {
          type: "item",
          label: sheet.freezeRows === this.caret.row + 1 ? "Unfreeze rows" : `Freeze rows through row ${this.caret.row + 1}`,
          enabled: true,
          action: () => this.toggleFreezeRowsThrough(this.caret.row),
        },
        {
          type: "item",
          label: sheet.freezeCols === this.caret.col + 1 ? "Unfreeze columns" : `Freeze columns through ${colName(this.caret.col)}`,
          enabled: true,
          action: () => this.toggleFreezeColsThrough(this.caret.col),
        },
        { type: "sep" },
        {
          type: "item", label: "Unfreeze all", enabled: sheet.freezeRows > 0 || sheet.freezeCols > 0,
          action: () => {
            this.pushUndo();
            sheet.freezeRows = 0;
            sheet.freezeCols = 0;
            this.dirty();
          },
        },
      ];
    } else if (id === "insert-menu") {
      rows = [
        { type: "item", label: "Chart from selection", enabled: true, action: () => this.insertChartFromSelection() },
        { type: "item", label: "Kanban board data", enabled: true, action: () => this.importFirstBoard() },
      ];
    } else if (id === "export-menu") {
      rows = [
        { type: "item", label: "Excel workbook (.xlsx)", enabled: true, action: () => void this.exportBook("xlsx") },
        { type: "item", label: "PDF document (.pdf)", enabled: true, action: () => void this.exportBook("pdf") },
      ];
    } else if (id === "chart-source-menu") {
      const sources = this.chartSources();
      const cur = this.chartDoc.source.sheet ?? this.chartDoc.source.pageId ?? "";
      rows = sources.length ? sources.map(src => ({
        type: "item" as const,
        label: src.label,
        key: src.id === cur ? "✓" : undefined,
        enabled: true,
        action: () => {
          src.apply();
          this.status = this.chartSourceSummary();
          this.statusT = this.time;
          this.dirty();
        },
      })) : [{ type: "item", label: "Create a sheet or board first", enabled: false }];
    } else if (id === "chart-metric-menu") {
      const cur = this.chartDoc.source.metric ?? "cards";
      const item = (metric: "cards" | "completed" | "tags", label: string): SheetMenuRow => ({
        type: "item", label, key: cur === metric ? "✓" : undefined,
        enabled: this.chartDoc.source.kind === "kanban",
        action: () => {
          if (this.chartDoc.source.kind === "kanban") {
            this.chartDoc.source.metric = metric;
            this.dirty();
          }
        },
      });
      rows = [item("cards", "Cards"), item("completed", "Completed"), item("tags", "Tags")];
    } else if (id === "chart-export-menu") {
      rows = [{ type: "item", label: "PNG image", enabled: true, action: () => this.exportChartPng() }];
    }
    if (!rows.length) return;
    this.menu = { x: anchor.x, y: this.rect.y + RIBBON_H + 9, rows, hover: -1 };
    this.repaint();
  }

  private activateButton(id: string): void {
    if (id.endsWith("-menu")) {
      const button = this.buttons.find(b => b.id === id);
      if (button) this.openRibbonMenu(id, button);
      return;
    }
    const st = this.currentStyle();
    if (id === "bold") {
      if (this.editing) this.applyEditFormat("bold");
      else this.styleSelection({ bold: !st.bold });
    }
    else if (id === "italic") {
      if (this.editing) this.applyEditFormat("italic");
      else this.styleSelection({ italic: !st.italic });
    }
    else if (id === "underline") {
      if (this.editing) this.applyEditFormat("underline");
      else this.styleSelection({ underline: !st.underline });
    }
    else if (id === "strike") {
      if (this.editing) this.applyEditFormat("strike");
      else this.styleSelection({ strike: !st.strike });
    }
    else if (id === "align-left") this.styleSelection({ align: "left" });
    else if (id === "align-center") this.styleSelection({ align: "center" });
    else if (id === "align-right") this.styleSelection({ align: "right" });
    else if (id === "fmt-auto") this.styleSelection({ format: "auto" });
    else if (id === "fmt-number") this.styleSelection({ format: "number" });
    else if (id === "fmt-currency") this.styleSelection({ format: "currency" });
    else if (id === "fmt-percent") this.styleSelection({ format: "percent" });
    else if (id === "text-color") {
      if (this.editing) this.cycleEditTextColor();
      else this.cycleTextColor();
    }
    else if (id === "fill-color") this.cycleFillColor();
    else if (id === "font-size") {
      if (this.editing) this.cycleEditFontSize();
      else this.cycleFontSize();
    }
    else if (id === "row-add") this.insertRowCol("row", 1);
    else if (id === "row-del") this.insertRowCol("row", -1);
    else if (id === "col-add") this.insertRowCol("col", 1);
    else if (id === "col-del") this.insertRowCol("col", -1);
    else if (id === "sort-asc" || id === "sort-desc") {
      this.pushUndo();
      sortRange(this.sheet(), this.selectionRange(), id === "sort-desc");
      this.dirty();
    }
    else if (id === "freeze-row") {
      const s = this.sheet();
      this.pushUndo();
      s.freezeRows = s.freezeRows === this.caret.row + 1 ? 0 : this.caret.row + 1;
      this.dirty();
    } else if (id === "freeze-col") {
      const s = this.sheet();
      this.pushUndo();
      s.freezeCols = s.freezeCols === this.caret.col + 1 ? 0 : this.caret.col + 1;
      this.dirty();
    } else if (id === "insert-chart") this.insertChartFromSelection();
    else if (id === "import-board") this.importFirstBoard();
    else if (id === "export-xlsx") void this.exportBook("xlsx");
    else if (id === "export-pdf") void this.exportBook("pdf");
    else if (id.startsWith("chart-type:")) {
      this.chartDoc.type = id.slice("chart-type:".length) as ChartDocument["type"];
      this.dirty();
    } else if (id === "chart-range") {
      if (this.rangeEdit) this.commitRangeEdit();
      else this.startRangeEdit();
    } else if (id === "chart-metric") {
      if (this.chartDoc.source.kind === "kanban") {
        const metrics = ["cards", "completed", "tags"] as const;
        const cur = this.chartDoc.source.metric ?? "cards";
        this.chartDoc.source.metric = metrics[(metrics.indexOf(cur) + 1) % metrics.length];
        this.dirty();
      }
    } else if (id === "chart-png") {
      this.exportChartPng();
    } else if (id === "chart-source") {
      this.cycleChartSource();
    }
  }

  private chartSources(): { id: string; label: string; apply: () => void }[] {
    const out: { id: string; label: string; apply: () => void }[] = [];
    Object.values(store.getState().pages).forEach((p) => {
      if (p.deleted) return;
      if (p.type === "sheet") {
        out.push({
          id: p.id,
          label: `Sheet: ${p.title || p.id}`,
          apply: () => { this.chartDoc.source = { kind: "range", sheet: p.id, range: "A1:B12" }; },
        });
      } else if (p.type === "board") {
        out.push({
          id: p.id,
          label: `Board: ${p.title || p.id}`,
          apply: () => { this.chartDoc.source = { kind: "kanban", pageId: p.id, metric: "cards" }; },
        });
      }
    });
    return out;
  }

  private cycleChartSource(): void {
    const sources = this.chartSources();
    if (!sources.length) {
      this.status = "Create a sheet or board first";
      this.statusT = this.time;
      this.repaint();
      return;
    }
    const cur = this.chartDoc.source.sheet ?? this.chartDoc.source.pageId ?? "";
    const idx = sources.findIndex(src => src.id === cur);
    sources[(idx + 1 + sources.length) % sources.length]!.apply();
    this.status = this.chartSourceSummary();
    this.statusT = this.time;
    this.dirty();
  }

  private installInput(): void {
    const bus = this.ctx.getInputBus();
    const inRect = (x: number, y: number) =>
      this.active && x >= this.rect.x && y >= this.rect.y &&
      x <= this.rect.x + this.rect.w && y <= this.rect.y + this.rect.h;

    this.unsubs.push(bus.onPointerDown((e, ctrl) => {
      e = this.loc(e);
      if (!inRect(e.clientX, e.clientY)) return;
      ctrl.stopPropagation();
      const x = e.clientX;
      const y = e.clientY;
      if (this.menu) {
        const action = this.menuActionAt(x, y);
        this.menu = null;
        this.repaint();
        action?.();
        return;
      }
      const button = this.hitButton(x, y);
      if (button) {
        if (e.button === 0) {
          const inlineEditControl = this.editing !== null &&
            ["bold", "italic", "underline", "strike", "font-size", "text-color"].includes(button.id);
          if (!inlineEditControl) this.commitEdit();
          if (this.rangeEdit && button.id !== "chart-range") this.commitRangeEdit();
          this.activateButton(button.id);
        }
        return;
      }
      if (this.rangeEdit) this.commitRangeEdit();
      if (e.button === 2) {
        if (this.mode === "sheet") {
          this.commitEdit();
          this.openSheetContextMenu(x, y);
        }
        return;
      }
      if (this.mode === "chart") return;
      if (this.hitFillHandle(x, y)) {
        this.commitEdit();
        this.fillDrag = { origin: this.selectionRange() };
        return;
      }
      const resize = this.hitResizeHandle(x, y);
      if (resize) {
        this.commitEdit();
        this.pushUndo();
        this.resizing = resize;
        return;
      }
      const chartHit = this.hitChart(x, y);
      if (chartHit) {
        this.commitEdit();
        const { chart, action } = chartHit;
        if (action === "delete") {
          this.pushUndo();
          const sheet = this.sheet();
          sheet.charts = sheet.charts.filter(c => c.id !== chart.id);
          if (this.selectedChart === chart.id) this.selectedChart = null;
          this.visuals.get(chart.id)?.chart.dispose();
          this.visuals.delete(chart.id);
          this.dirty();
        } else if (action === "type") {
          this.pushUndo();
          this.cycleEmbeddedChartType(chart);
        } else {
          const r = this.chartScreenRect(chart);
          this.selectedChart = chart.id;
          this.chartDrag = {
            id: chart.id,
            mode: action === "resize" ? "resize" : "move",
            startX: x,
            startY: y,
            x: chart.x,
            y: chart.y,
            w: r.w,
            h: r.h,
          };
        }
        this.repaint();
        return;
      }
      this.selectedChart = null;
      const tab = this.hitTab(x, y);
      if (tab) {
        this.commitEdit();
        const now = performance.now();
        const doubleClick = !tab.plus && this.lastTabClick?.index === tab.index && now - this.lastTabClick.t < 450;
        this.lastTabClick = { index: tab.index, t: now };
        if (tab.plus) {
          this.pushUndo();
          this.book.sheets.push(newSheet(`Sheet${this.book.sheets.length + 1}`));
          this.book.activeSheet = this.book.sheets.length - 1;
          this.dirty();
        } else if (this.book.activeSheet !== tab.index) {
          this.book.activeSheet = tab.index;
          this.caret = { row: 0, col: 0 };
          this.anchor = null;
          this.scrollX = 0;
          this.scrollY = 0;
          this.dirty(false);
          this.repaint();
        } else if (doubleClick) {
          this.startTabEdit(tab.index);
        }
        return;
      }
      if (this.tabEdit) this.commitTabEdit();
      const header = this.hitHeader(x, y);
      if (header) {
        this.commitEdit();
        if (header.kind === "corner") this.selectAllUsed();
        else if (header.kind === "col") {
          this.anchor = { row: 0, col: header.index };
          this.caret = { row: this.sheet().rowCount - 1, col: header.index };
        } else {
          this.anchor = { row: header.index, col: 0 };
          this.caret = { row: header.index, col: this.sheet().colCount - 1 };
        }
        this.repaint();
        return;
      }
      const cell = this.hitCell(x, y);
      if (cell) {
        if (this.editing && this.editing.row === cell.row && this.editing.col === cell.col) {
          const now = performance.now();
          const doubleClick = now - this.lastEditClickMs < 420;
          this.lastEditClickMs = now;
          this.positionEditCaret(x, y, e.shiftKey);
          if (doubleClick && !e.shiftKey) this.editing.editor.selectWord();
          else this.editSelecting = true;
          this.repaint();
          return;
        }
        const linkText = getCell(this.sheet(), cell.row, cell.col)?.v ?? "";
        const wiki = /^\s*\[\[([^\]]+)\]\]\s*$/.exec(linkText);
        if (wiki && (e.ctrlKey || e.metaKey)) {
          openPageByTitle(wiki[1]!, { pin: true });
          return;
        }
        const now = performance.now();
        const same = this.lastClickCell?.row === cell.row && this.lastClickCell.col === cell.col;
        const dbl = same && now - this.lastClickMs < 420;
        this.lastClickCell = cell;
        this.lastClickMs = now;
        if (this.editing && (this.editing.row !== cell.row || this.editing.col !== cell.col)) this.commitEdit();
        if (e.shiftKey) {
          if (!this.anchor) this.anchor = { ...this.caret };
          this.caret = cell;
        } else {
          this.caret = cell;
          if (!e.shiftKey) this.anchor = null;
          this.selecting = true;
        }
        if (dbl && !this.editing) this.startEdit();
        this.ensureVisible(cell.row, cell.col);
        this.repaint();
      } else if (this.editing) {
        this.commitEdit();
      }
    }, 55));

    this.unsubs.push(bus.onPointerMove((e) => {
      e = this.loc(e);
      if (!this.active) return;
      if (this.menu) {
        const idx = this.menuIndexAt(e.clientX, e.clientY);
        if (idx !== this.menu.hover) {
          this.menu.hover = idx;
          this.repaint();
        }
        return;
      }
      const hover = this.hitButton(e.clientX, e.clientY)?.id ?? null;
      if (hover !== this.hoverButtonId) {
        this.hoverButtonId = hover;
        this.repaint();
      }
      if (this.mode !== "sheet" && !this.rangeEdit) return;
      if (this.fillDrag) {
        const cell = this.hitCell(e.clientX, e.clientY);
        if (cell) {
          const o = normalizeRange(this.fillDrag.origin);
          const horizontal = Math.abs(cell.col - o.c1) > Math.abs(cell.row - o.r1);
          if (!this.anchor) this.anchor = { row: o.r0, col: o.c0 };
          this.caret = horizontal
            ? { row: clamp(cell.row, o.r0, o.r1), col: cell.col }
            : { row: cell.row, col: clamp(cell.col, o.c0, o.c1) };
          this.repaint();
        }
        return;
      }
      if (this.resizing) {
        const rz = this.resizing;
        const sheet = this.sheet();
        if (rz.kind === "col") {
          const width = clamp(rz.base + (e.clientX - rz.start), 28, 520);
          sheet.cols = { ...sheet.cols, [rz.index]: { ...sheet.cols?.[rz.index], width } };
        } else {
          const height = clamp(rz.base + (e.clientY - rz.start), 18, 160);
          sheet.rows = { ...sheet.rows, [rz.index]: { ...sheet.rows?.[rz.index], height } };
        }
        this.dirty();
        return;
      }
      if (this.editSelecting && this.editing) {
        this.positionEditCaret(e.clientX, e.clientY, true);
        this.repaint();
        return;
      }
      if (this.chartDrag) {
        const drag = this.chartDrag;
        const chart = this.sheet().charts.find(c => c.id === drag.id);
        if (!chart) { this.chartDrag = null; return; }
        if (!drag.undoPushed) {
          this.pushUndo();
          drag.undoPushed = true;
        }
        if (drag.mode === "move") {
          chart.x = clamp(drag.x + (e.clientX - drag.startX), -80, 10000);
          chart.y = clamp(drag.y + (e.clientY - drag.startY), -60, 10000);
        } else {
          chart.w = clamp(drag.w + (e.clientX - drag.startX), 220, 1200);
          chart.h = clamp(drag.h + (e.clientY - drag.startY), 160, 900);
        }
        this.dirty();
        return;
      }
      if (!this.selecting) return;
      const cell = this.hitCell(e.clientX, e.clientY);
      if (!cell) return;
      if (!this.anchor) this.anchor = { ...this.caret };
      this.caret = cell;
      this.repaint();
    }));

    this.unsubs.push(bus.onPointerUp((e) => {
      e = this.loc(e);
      this.selecting = false;
      if (this.fillDrag) {
        const cell = this.hitCell(e.clientX, e.clientY);
        if (cell) this.performFill(cell);
        this.fillDrag = null;
      }
      if (this.resizing) this.resizing = null;
      if (this.chartDrag) this.chartDrag = null;
    }, -20));

    this.unsubs.push(bus.onWheel((e, ctrl) => {
      e = this.loc(e);
      if (!inRect(e.clientX, e.clientY) || this.mode !== "sheet") return;
      ctrl.stopPropagation();
      const g = this.geom();
      if (e.shiftKey) {
        this.scrollX = clamp(this.scrollX + e.deltaY + e.deltaX, 0, this.maxScrollX(g));
      } else {
        this.scrollY = clamp(this.scrollY + e.deltaY, 0, this.maxScrollY(g));
        this.scrollX = clamp(this.scrollX + e.deltaX, 0, this.maxScrollX(g));
      }
      this.repaint();
    }, 55));

    this.unsubs.push(bus.onKeyDown((e, ctrl) => {
      if (!this.active) return;
      if (this.handleKey(e)) ctrl.stopPropagation();
    }, 60));

    const onText = (ev: Event) => {
      if (!this.active || (this.mode !== "sheet" && !this.rangeEdit)) return;
      const anyEv = ev as Event & { data?: string; text?: string };
      const s = anyEv.data ?? anyEv.text ?? "";
      if (!s || /^[\r\n]+$/.test(s)) return;
      // Native textinput also delivers control characters for named keys
      // (\x08 Backspace, \x7f Delete, tab). Keydown already performed the
      // edit action; those bytes are not cell text and otherwise render as tofu.
      // oxlint-disable-next-line no-control-regex — intentional input sanitizer
      const sanitized = s.replace(/\r\n?/g, "\n").replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, "");
      if (!sanitized) return;
      const clean = (this.rangeEdit || this.tabEdit) ? sanitized.replace(/\n+/g, " ") : sanitized;
      if (this.rangeEdit) {
        if (this.rangeEdit.allSelected) {
          this.rangeEdit.text = clean;
          this.rangeEdit.pos = clean.length;
          this.rangeEdit.allSelected = false;
        } else {
          this.rangeEdit.text = this.rangeEdit.text.slice(0, this.rangeEdit.pos) + clean + this.rangeEdit.text.slice(this.rangeEdit.pos);
          this.rangeEdit.pos += clean.length;
        }
        this.repaint();
        return;
      }
      if (this.tabEdit) {
        if (this.tabEdit.allSelected) {
          this.tabEdit.text = clean;
          this.tabEdit.pos = clean.length;
          this.tabEdit.allSelected = false;
        } else {
          this.tabEdit.text = this.tabEdit.text.slice(0, this.tabEdit.pos) + clean + this.tabEdit.text.slice(this.tabEdit.pos);
          this.tabEdit.pos += clean.length;
        }
        this.repaint();
        return;
      }
      if (!this.editing) this.startEdit("");
      if (this.editing) this.insertEditText(clean);
    };
    window.addEventListener("textinput", onText);
    this.unsubs.push(() => window.removeEventListener("textinput", onText));
  }

  private handleKey(e: KeyboardEvent): boolean {
    const key = e.key;
    if (this.menu) {
      const menu = this.menu;
      if (key === "Escape") {
        this.menu = null;
        this.repaint();
        return true;
      }
      if (key === "ArrowDown" || key === "ArrowUp") {
        const dir = key === "ArrowDown" ? 1 : -1;
        let idx = menu.hover >= 0 ? menu.hover : dir > 0 ? -1 : 0;
        for (let step = 0; step < menu.rows.length; step++) {
          idx = (idx + dir + menu.rows.length) % menu.rows.length;
          const row = menu.rows[idx]!;
          if (row.type === "item" && row.enabled) break;
        }
        menu.hover = idx;
        this.repaint();
        return true;
      }
      if (key === "Enter") {
        let idx = menu.hover;
        if (idx < 0 || menu.rows[idx]?.type !== "item" || !(menu.rows[idx] as { enabled?: boolean }).enabled) {
          idx = menu.rows.findIndex(row => row.type === "item" && row.enabled);
        }
        const row = idx >= 0 ? menu.rows[idx] : null;
        this.menu = null;
        this.repaint();
        if (row?.type === "item" && row.enabled) row.action?.();
        return true;
      }
      return true;
    }
    if (this.rangeEdit) {
      if (key === "Enter") { this.commitRangeEdit(); return true; }
      if (key === "Escape") { this.commitRangeEdit(true); return true; }
      if ((e.ctrlKey || e.metaKey) && (key ?? "").toLowerCase() === "a") {
        this.rangeEdit.pos = this.rangeEdit.text.length;
        this.rangeEdit.allSelected = true;
        this.repaint();
        return true;
      }
      if (key === "Backspace") {
        if (this.rangeEdit.allSelected) {
          this.rangeEdit.text = "";
          this.rangeEdit.pos = 0;
          this.rangeEdit.allSelected = false;
        } else if (this.rangeEdit.pos > 0) {
          this.rangeEdit.text = this.rangeEdit.text.slice(0, this.rangeEdit.pos - 1) + this.rangeEdit.text.slice(this.rangeEdit.pos);
          this.rangeEdit.pos--;
        }
        this.repaint();
        return true;
      }
      if (key === "Delete") {
        if (this.rangeEdit.allSelected) {
          this.rangeEdit.text = "";
          this.rangeEdit.pos = 0;
          this.rangeEdit.allSelected = false;
        } else {
          this.rangeEdit.text = this.rangeEdit.text.slice(0, this.rangeEdit.pos) + this.rangeEdit.text.slice(this.rangeEdit.pos + 1);
        }
        this.repaint();
        return true;
      }
      if (key === "ArrowLeft") { this.rangeEdit.pos = Math.max(0, this.rangeEdit.pos - 1); this.rangeEdit.allSelected = false; this.repaint(); return true; }
      if (key === "ArrowRight") { this.rangeEdit.pos = Math.min(this.rangeEdit.text.length, this.rangeEdit.pos + 1); this.rangeEdit.allSelected = false; this.repaint(); return true; }
      if (key === "Home") { this.rangeEdit.pos = 0; this.rangeEdit.allSelected = false; this.repaint(); return true; }
      if (key === "End") { this.rangeEdit.pos = this.rangeEdit.text.length; this.rangeEdit.allSelected = false; this.repaint(); return true; }
      return true;
    }
    if (this.mode === "chart") {
      if (e.key === "Escape") return true;
      return false;
    }
    if (this.tabEdit) {
      if (key === "Enter") { this.commitTabEdit(); return true; }
      if (key === "Escape") { this.commitTabEdit(true); return true; }
      if ((e.ctrlKey || e.metaKey) && (key ?? "").toLowerCase() === "a") {
        this.tabEdit.pos = this.tabEdit.text.length;
        this.tabEdit.allSelected = true;
        this.repaint();
        return true;
      }
      if (key === "Backspace") {
        if (this.tabEdit.allSelected) {
          this.tabEdit.text = "";
          this.tabEdit.pos = 0;
          this.tabEdit.allSelected = false;
        } else if (this.tabEdit.pos > 0) {
          this.tabEdit.text = this.tabEdit.text.slice(0, this.tabEdit.pos - 1) + this.tabEdit.text.slice(this.tabEdit.pos);
          this.tabEdit.pos--;
        }
        this.repaint();
        return true;
      }
      if (key === "Delete") {
        if (this.tabEdit.allSelected) {
          this.tabEdit.text = "";
          this.tabEdit.pos = 0;
          this.tabEdit.allSelected = false;
        } else {
          this.tabEdit.text = this.tabEdit.text.slice(0, this.tabEdit.pos) + this.tabEdit.text.slice(this.tabEdit.pos + 1);
        }
        this.repaint();
        return true;
      }
      if (key === "ArrowLeft") { this.tabEdit.pos = Math.max(0, this.tabEdit.pos - 1); this.tabEdit.allSelected = false; this.repaint(); return true; }
      if (key === "ArrowRight") { this.tabEdit.pos = Math.min(this.tabEdit.text.length, this.tabEdit.pos + 1); this.tabEdit.allSelected = false; this.repaint(); return true; }
      if (key === "Home") { this.tabEdit.pos = 0; this.tabEdit.allSelected = false; this.repaint(); return true; }
      if (key === "End") { this.tabEdit.pos = this.tabEdit.text.length; this.tabEdit.allSelected = false; this.repaint(); return true; }
      return true;
    }
    if (this.editing) {
      const ed = this.editing.editor;
      const ctrl = e.ctrlKey || e.metaKey;
      if (ctrl) {
        switch ((key ?? "").toLowerCase()) {
          case "a": ed.selectAll(); this.repaint(); return true;
          case "z": if (e.shiftKey) this.redoEdit(); else this.undoEdit(); return true;
          case "y": this.redoEdit(); return true;
          case "c": this.copyInlineSelection(false); return true;
          case "x":
            if (e.shiftKey) this.applyEditFormat("strike");
            else this.copyInlineSelection(true);
            return true;
          case "v": this.pasteInlineClipboard(); return true;
          case "b": this.applyEditFormat("bold"); return true;
          case "i": this.applyEditFormat("italic"); return true;
          case "u": this.applyEditFormat("underline"); return true;
          case "e": this.applyEditFormat("code"); return true;
          case "s": if (e.shiftKey) this.applyEditFormat("strike"); return true;
          case "\\": this.clearEditFormat(); return true;
          case "arrowleft": ed.moveLeft(e.shiftKey, true); this.repaint(); return true;
          case "arrowright": ed.moveRight(e.shiftKey, true); this.repaint(); return true;
          case "home": ed.setCaret(0, e.shiftKey); this.repaint(); return true;
          case "end": ed.setCaret(ed.text.length, e.shiftKey); this.repaint(); return true;
          default: return true;
        }
      }
      if (key === "Enter" && e.altKey) {
        this.insertEditText("\n");
        return true;
      }
      if (key === "Enter") { this.commitEdit({ dr: e.shiftKey ? -1 : 1, dc: 0 }); return true; }
      if (key === "Tab") { this.commitEdit({ dr: 0, dc: e.shiftKey ? -1 : 1 }); return true; }
      if (key === "Escape") { this.cancelEdit(); return true; }
      if (key === "Backspace") {
        this.mutateEdit("delete", () => ed.deleteBackward());
        return true;
      }
      if (key === "Delete") {
        this.mutateEdit("delete", () => ed.deleteForward());
        return true;
      }
      if (key === "ArrowLeft") { ed.moveLeft(e.shiftKey, ctrl); this.repaint(); return true; }
      if (key === "ArrowRight") { ed.moveRight(e.shiftKey, ctrl); this.repaint(); return true; }
      if (key === "ArrowUp") { this.moveEditLine(-1, e.shiftKey); return true; }
      if (key === "ArrowDown") { this.moveEditLine(1, e.shiftKey); return true; }
      if (key === "Home") {
        const line = this.editLineRange();
        if (line) ed.setCaret(ctrl ? 0 : line.start, e.shiftKey);
        this.repaint();
        return true;
      }
      if (key === "End") {
        const line = this.editLineRange();
        if (line) ed.setCaret(ctrl ? ed.text.length : line.end, e.shiftKey);
        this.repaint();
        return true;
      }
      if (key && key.length === 1 && !this.textInputActive) {
        this.insertEditText(key);
      }
      return true;
    }
    if (e.ctrlKey || e.metaKey) {
      switch ((key ?? "").toLowerCase()) {
        case "a": this.selectAllUsed(); return true;
        case "c": this.copySelection(false); return true;
        case "x": this.copySelection(true); return true;
        case "v": this.pasteClipboard(); return true;
        case "z": if (e.shiftKey) this.redo(); else this.undo(); return true;
        case "y": this.redo(); return true;
        case "b": this.styleSelection({ bold: !this.currentStyle().bold }); return true;
        case "i": this.styleSelection({ italic: !this.currentStyle().italic }); return true;
        case "u": this.styleSelection({ underline: !this.currentStyle().underline }); return true;
        case "arrowup": this.moveCaret(-5, 0, e.shiftKey); return true;
        case "arrowdown": this.moveCaret(5, 0, e.shiftKey); return true;
        case "arrowleft": this.moveCaret(0, -5, e.shiftKey); return true;
        case "arrowright": this.moveCaret(0, 5, e.shiftKey); return true;
        default: return false;
      }
    }
    switch (key) {
      case "ArrowUp": this.moveCaret(-1, 0, e.shiftKey); return true;
      case "ArrowDown": this.moveCaret(1, 0, e.shiftKey); return true;
      case "ArrowLeft": this.moveCaret(0, -1, e.shiftKey); return true;
      case "ArrowRight": this.moveCaret(0, 1, e.shiftKey); return true;
      case "PageUp": this.moveCaret(-20, 0, e.shiftKey); return true;
      case "PageDown": this.moveCaret(20, 0, e.shiftKey); return true;
      case "Home": this.moveCaret(0, -this.caret.col, e.shiftKey); return true;
      case "End": this.moveCaret(0, this.sheet().colCount - 1 - this.caret.col, e.shiftKey); return true;
      case "Enter": this.startEdit(); return true;
      case "F2": this.startEdit(); return true;
      case "Tab": this.moveCaret(0, e.shiftKey ? -1 : 1, false); return true;
      case "Backspace":
      case "Delete":
        this.pushUndo();
        clearRange(this.sheet(), this.selectionRange(), false);
        this.dirty();
        return true;
      case "Escape":
        this.anchor = null;
        this.repaint();
        return true;
      default:
        if (key && key.length === 1 && !this.textInputActive) {
          this.startEdit(key);
          return true;
        }
        if (key && key.length === 1) {
          this.startEdit("");
          return true;
        }
        return false;
    }
  }

  private measure(face: string, size: number, str: string): number {
    return measureTextWidth(this.cache, face, size, str, Math.max(1, this.dpr)) ?? str.length * size * 0.52;
  }

  private text(x: number, y: number, face: string, size: number, str: string, color: Rgba): number {
    if (!str) return 0;
    return drawTextTop(this.pass, this.cache, this.atlas, x, y, face, size, str, color, Math.max(1, this.dpr));
  }

  /** Rich spans for a committed cell display string. Real WYSIWYG spans win;
   *  markdown parsing is only the compatibility path for pre-WYSIWYG saves. */
  private displaySpans(cell: SheetCell | undefined, display: string): RichInlineSpan[] {
    return sheetDisplayRichSpans(cell, display);
  }

  private richBase(style: SheetCellStyle | undefined, size: number, color: Rgba, codeColor: Rgba): RichInlineBaseStyle {
    return {
      family: "inter",
      weight: style?.bold ? 700 : 400,
      italic: !!style?.italic,
      sizePx: size,
      color,
      codeColor,
      underline: !!style?.underline,
      strikethrough: !!style?.strike,
    };
  }

  private fitText(face: string, size: number, str: string, width: number): string {
    if (this.measure(face, size, str) <= width) return str;
    if (width < 12) return "";
    let lo = 0;
    let hi = str.length;
    for (; lo < hi;) {
      const mid = Math.ceil((lo + hi) / 2);
      if (this.measure(face, size, str.slice(0, mid) + "…") <= width) lo = mid;
      else hi = mid - 1;
    }
    return lo > 0 ? str.slice(0, lo) + "…" : "";
  }

  private faceFor(style?: SheetCellStyle): string {
    const weight = style?.bold ? 700 : 400;
    return `inter:${weight}:${style?.italic ? "italic" : "normal"}`;
  }

  private iconGlyph(glyph: string, face: string, x: number, y: number, color: Rgba, size = 11): void {
    const tw = this.measure(face, size, glyph);
    this.text(x + (14 - tw) / 2, y + 1, face, size, glyph, color);
  }

  private drawChevronDown(cx: number, cy: number, color: Rgba): void {
    this.pass.capsule(cx - 3.2, cy - 1.2, cx, cy + 1.7, 0.75, color);
    this.pass.capsule(cx, cy + 1.7, cx + 3.2, cy - 1.2, 0.75, color);
  }

  private drawToolIcon(icon: ToolIcon | undefined, x: number, y: number, color: Rgba, accent: Rgba): void {
    if (!icon) return;
    const p = this.pass;
    const line = (x0: number, y0: number, x1: number, y1: number, r = 0.85, c = color) => p.capsule(x + x0, y + y0, x + x1, y + y1, r, c);
    switch (icon) {
      case "bold":
        this.iconGlyph("B", "inter:700:normal", x, y, color, 12);
        return;
      case "italic":
        this.iconGlyph("I", "inter:600:italic", x, y, color, 12);
        return;
      case "underline":
        this.iconGlyph("U", "inter:600:normal", x, y - 1, color, 11);
        line(3.4, 12.2, 10.6, 12.2, 0.8);
        return;
      case "strike":
        this.iconGlyph("S", "inter:600:normal", x, y, color, 11);
        line(2.8, 7.2, 11.2, 7.2, 0.75);
        return;
      case "align-left":
      case "align-center":
      case "align-right": {
        const widths = [10, 6.8, 8.8];
        widths.forEach((w, i) => {
          const xx = icon === "align-left" ? 2 : icon === "align-right" ? 12 - w : 7 - w / 2;
          line(xx, 3.2 + i * 4, xx + w, 3.2 + i * 4, 0.8);
        });
        return;
      }
      case "text-color":
        this.iconGlyph("A", "inter:700:normal", x, y - 1, color, 11);
        line(3, 12.1, 11, 12.1, 1.4, accent);
        return;
      case "fill-color":
        line(3.4, 4.7, 6.4, 1.7, 0.9);
        line(6.4, 1.7, 10.4, 5.7, 0.9);
        line(10.4, 5.7, 7.4, 8.7, 0.9);
        line(7.4, 8.7, 3.4, 4.7, 0.9);
        p.ellipse(x + 9.7, y + 9.4, 2.5, 3.1, accent);
        return;
      case "number":
        this.iconGlyph("#", "inter:600:normal", x, y, color, 12);
        return;
      case "cells":
        p.rect(x + 2.2, y + 2.2, 9.6, 1, color);
        p.rect(x + 2.2, y + 11.8, 9.6, 1, color);
        p.rect(x + 2.2, y + 2.2, 1, 9.6, color);
        p.rect(x + 11.8, y + 2.2, 1, 9.6, color);
        p.rect(x + 6.6, y + 3.2, 0.8, 8.6, color);
        p.rect(x + 3.2, y + 6.6, 8.6, 0.8, color);
        return;
      case "sort-asc":
      case "sort-desc": {
        const widths = icon === "sort-asc" ? [5, 8, 11] : [11, 8, 5];
        widths.forEach((w, i) => line(2, 3.3 + i * 4, 2 + w, 3.3 + i * 4, 0.9));
        return;
      }
      case "freeze":
        line(7, 2, 7, 12, 0.75);
        line(2.6, 7, 11.4, 7, 0.75);
        line(3.9, 3.9, 10.1, 10.1, 0.65);
        line(10.1, 3.9, 3.9, 10.1, 0.65);
        return;
      case "insert":
        p.ellipseStroke(x + 2, y + 2, 10, 10, 0.65, color);
        line(7, 4, 7, 10, 0.9);
        line(4, 7, 10, 7, 0.9);
        return;
      case "export":
        line(3, 8.5, 3, 12, 0.8);
        line(3, 12, 11, 12, 0.8);
        line(11, 12, 11, 8.5, 0.8);
        line(7, 10.2, 7, 2.2, 0.85);
        line(7, 2.2, 4.2, 5, 0.8);
        line(7, 2.2, 9.8, 5, 0.8);
        return;
      case "chart-bar":
        line(2.2, 2, 2.2, 12, 0.7);
        line(2.2, 12, 12.2, 12, 0.7);
        p.rect(x + 4, y + 7, 1.8, 5, color);
        p.rect(x + 7, y + 4.5, 1.8, 7.5, color);
        p.rect(x + 10, y + 6, 1.8, 6, color);
        return;
      case "chart-line":
        line(2.2, 2, 2.2, 12, 0.7);
        line(2.2, 12, 12.2, 12, 0.7);
        p.stroke([x + 3.4, y + 9.5, x + 6, y + 6.2, x + 8.5, y + 7.8, x + 11.4, y + 3.6], 0.85, color);
        return;
      case "chart-area":
        line(2.2, 2, 2.2, 12, 0.7);
        line(2.2, 12, 12.2, 12, 0.7);
        p.rect(x + 3.4, y + 8.8, 8, 3.2, [accent[0], accent[1], accent[2], accent[3] * 0.35]);
        p.stroke([x + 3.4, y + 8.8, x + 6, y + 5.8, x + 8.5, y + 7.2, x + 11.4, y + 4], 0.85, color);
        return;
      case "chart-pie":
        p.ellipseStroke(x + 2.2, y + 2.2, 9.6, 9.6, 0.75, color);
        line(7, 7, 7, 2.4, 0.7);
        line(7, 7, 11.1, 9.2, 0.7);
        return;
      case "chart-scatter":
        line(2.2, 2, 2.2, 12, 0.7);
        line(2.2, 12, 12.2, 12, 0.7);
        [[4.2, 8.7], [6.4, 5.2], [8.8, 7.1], [10.8, 3.9]].forEach(pt => p.ellipse(x + pt[0]! - 1, y + pt[1]! - 1, 2, 2, color));
        return;
      case "source":
        p.ellipseStroke(x + 3, y + 2.2, 8, 3.6, 0.65, color);
        line(3, 4, 3, 10.2, 0.7);
        line(11, 4, 11, 10.2, 0.7);
        p.ellipseStroke(x + 3, y + 8.2, 8, 3.6, 0.65, color);
        return;
      case "range":
        p.rect(x + 2.2, y + 2.2, 9.6, 1, color);
        p.rect(x + 2.2, y + 11.8, 9.6, 1, color);
        p.rect(x + 2.2, y + 2.2, 1, 9.6, color);
        p.rect(x + 11.8, y + 2.2, 1, 9.6, color);
        p.rect(x + 6.6, y + 3.2, 0.8, 8.6, color);
        p.rect(x + 3.2, y + 6.6, 8.6, 0.8, color);
        p.rect(x + 7.3, y + 7.3, 4.5, 4.5, [accent[0], accent[1], accent[2], accent[3] * 0.45]);
        return;
      case "metric":
        this.iconGlyph("#", "inter:600:normal", x, y, color, 12);
        return;
    }
  }

  private pageTitle(): string {
    const s = store.getState();
    const p = s.activePageId ? s.pages[s.activePageId] : null;
    return (p?.title || (this.mode === "chart" ? "Chart" : "Spreadsheet")).trim();
  }

  update(dt: number): void {
    const nowMs = performance.now();
    const rdt = this.lastTickMs > 0 ? Math.min(0.5, (nowMs - this.lastTickMs) / 1000) : dt;
    this.lastTickMs = nowMs;
    this.time += rdt;
    this.blinkT += rdt;
    const on = this.blinkT % 1 < BLINK_DUTY;
    if (on !== this.blinkOn) {
      this.blinkOn = on;
      if (this.wantsBlink()) this.ctx.requestFrame();
    }
  }

  hasContent(): boolean {
    return this.active && this.cache.ready && !this.disposed;
  }

  takeDirty(): boolean {
    const d = this.framePending || this.animating();
    this.framePending = false;
    return d;
  }

  animating(): boolean {
    return false;
  }

  wantsBlink(): boolean {
    return this.active && (this.editing !== null || this.tabEdit !== null || this.rangeEdit !== null) && !this.disposed;
  }

  private layoutButtons(): ToolButton[] {
    let specs: ToolSpec[];
    if (this.mode === "chart") {
      specs = [
        { id: "chart-type:bar", label: "", title: "Bar chart", group: "Type", active: this.chartDoc.type === "bar", priority: 15, icon: "chart-bar" },
        { id: "chart-type:line", label: "", title: "Line chart", group: "Type", active: this.chartDoc.type === "line", priority: 15, icon: "chart-line" },
        { id: "chart-type:area", label: "", title: "Area chart", group: "Type", active: this.chartDoc.type === "area", priority: 13, icon: "chart-area" },
        { id: "chart-type:pie", label: "", title: "Pie chart", group: "Type", active: this.chartDoc.type === "pie", priority: 13, icon: "chart-pie" },
        { id: "chart-type:scatter", label: "", title: "Scatter chart", group: "Type", active: this.chartDoc.type === "scatter", priority: 11, icon: "chart-scatter" },
        { id: "chart-source-menu", label: "Source", title: "Choose spreadsheet or board source", group: "Data", priority: 14, icon: "source", menu: true },
        { id: "chart-range", label: this.rangeEdit?.text ?? this.chartDoc.source.range ?? "A1:B8", title: "Edit chart source range", group: "Data", priority: 12, icon: "range" },
      ];
      if (this.chartDoc.source.kind === "kanban") {
        specs.push({ id: "chart-metric-menu", label: this.chartDoc.source.metric ?? "cards", title: "Choose board metric", group: "Data", priority: 10, icon: "metric", menu: true });
      }
      specs.push({ id: "chart-export-menu", label: "Export", title: "Export chart", group: "Export", priority: 14, icon: "export", menu: true });
    } else {
      const st = this.currentStyle();
      const formatLabel = st.format === "currency" ? "$" : st.format === "percent" ? "%" : st.format === "number" ? "123" : "Auto";
      specs = [
        { id: "bold", label: "", title: "Bold (Ctrl+B)", group: "Font", active: this.editing ? this.editFormatActive("bold") : !!st.bold, priority: 15, icon: "bold" },
        { id: "italic", label: "", title: "Italic (Ctrl+I)", group: "Font", active: this.editing ? this.editFormatActive("italic") : !!st.italic, priority: 15, icon: "italic" },
        { id: "underline", label: "", title: "Underline (Ctrl+U)", group: "Font", active: this.editing ? this.editFormatActive("underline") : !!st.underline, priority: 11, icon: "underline" },
        { id: "strike", label: "", title: "Strikethrough", group: "Font", active: this.editing ? this.editFormatActive("strike") : !!st.strike, priority: 8, icon: "strike" },
        { id: "font-size", label: `${st.fontSize ?? DEFAULT_FONT}`, title: "Cycle font size", group: "Font", priority: 7 },
        { id: "text-color", label: "", title: "Cycle text color", group: "Font", priority: 6, icon: "text-color" },
        { id: "fill-color", label: "", title: "Cycle fill color", group: "Font", priority: 6, icon: "fill-color" },
        { id: "align-left", label: "", title: "Align left", group: "Alignment", active: st.align === "left", priority: 12, icon: "align-left" },
        { id: "align-center", label: "", title: "Align center", group: "Alignment", active: st.align === "center", priority: 12, icon: "align-center" },
        { id: "align-right", label: "", title: "Align right", group: "Alignment", active: st.align === "right", priority: 10, icon: "align-right" },
        { id: "format-menu", label: formatLabel, title: "Number format", group: "Number", priority: 13, icon: "number", menu: true },
        { id: "cells-menu", label: "Cells", title: "Insert or delete rows and columns", group: "Cells", priority: 13, icon: "cells", menu: true },
        { id: "sort-asc", label: "", title: "Sort selection ascending", group: "Data", priority: 9, icon: "sort-asc" },
        { id: "sort-desc", label: "", title: "Sort selection descending", group: "Data", priority: 5, icon: "sort-desc" },
        { id: "freeze-menu", label: "Freeze", title: "Freeze rows and columns", group: "Data", priority: 12, icon: "freeze", menu: true },
        { id: "insert-menu", label: "Insert", title: "Insert charts or linked board data", group: "Insert", priority: 12, icon: "insert", menu: true },
        { id: "export-menu", label: "Export", title: "Export workbook", group: "Export", priority: 15, icon: "export", menu: true },
      ];
    }

    const roomy = this.rect.w >= 840;
    const widthOf = (spec: ToolSpec) => {
      const face = "inter:500:normal";
      const labelW = spec.label ? this.measure(face, 10.5, spec.label) : 0;
      if (spec.menu) return roomy ? clamp(Math.ceil(labelW + 48), 68, 104) : 34;
      if (spec.icon && spec.label) return clamp(Math.ceil(labelW + 29), 48, spec.id === "chart-range" ? 92 : 72);
      if (spec.icon) return 24;
      return clamp(Math.ceil(labelW + 13), 30, 48);
    };
    const totalWidth = (list: ToolSpec[]) => {
      let total = 0;
      let prev = "";
      list.forEach((spec) => {
        total += widthOf(spec);
        total += spec.group === prev ? 2 : prev ? 9 : 0;
        prev = spec.group;
      });
      return total;
    };
    const available = Math.max(120, this.rect.w - 40);
    for (; specs.length > 1 && totalWidth(specs) > available;) {
      let drop = 0;
      let lowest = Infinity;
      specs.forEach((spec, i) => {
        if (spec.priority <= lowest) {
          lowest = spec.priority;
          drop = i;
        }
      });
      specs.splice(drop, 1);
    }

    const out: ToolButton[] = [];
    let x = this.rect.x + 18;
    const y = this.rect.y + 12;
    let prev = "";
    specs.forEach((spec) => {
      x += spec.group === prev ? 2 : prev ? 9 : 0;
      const w = widthOf(spec);
      out.push({ ...spec, x, y, w, h: 26, compact: spec.menu && !roomy });
      x += w;
      prev = spec.group;
    });
    return out;
  }

  private chartSourceSummary(doc = this.effectiveChartDoc()): string {
    if (doc.source.kind === "kanban") {
      const page = Object.values(store.getState().pages).find(p => p.id === doc.source.pageId);
      return `board ${page?.title || doc.source.pageId || "—"} · ${doc.source.metric ?? "cards"}`;
    }
    const page = Object.values(store.getState().pages).find(p => p.id === doc.source.sheet);
    return `sheet ${page?.title || doc.source.sheet || "—"} · ${doc.source.range ?? "A1:B8"}`;
  }

  private drawChrome(): void {
    const p = this.pass;
    const t = tokens(store.getState().theme);
    const stripX = this.rect.x + 8;
    const stripY = this.rect.y + 5;
    const stripW = this.rect.w - 16;
    p.roundedRect(stripX, stripY, stripW, RIBBON_H, 10, hex(t.bgPanel));
    p.rect(stripX + 8, stripY + RIBBON_H - 1, stripW - 16, 1, hex(t.lineSoft));
    this.buttons = this.layoutButtons();

    for (let i = 0; i < this.buttons.length;) {
      let end = i + 1;
      for (; end < this.buttons.length && this.buttons[end]!.group === this.buttons[i]!.group; end++);
      const first = this.buttons[i]!;
      const last = this.buttons[end - 1]!;
      if (i > 0) {
        p.capsule(first.x - 6, stripY + 10, first.x - 6, stripY + 34, 0.55, hex(t.line));
      }
      const caption = first.group;
      const cw = this.measure("inter:500:normal", 9, caption);
      const cx = clamp(first.x + (last.x + last.w - first.x - cw) / 2, first.x - 2, last.x + last.w - cw + 2);
      this.text(cx, stripY + 41, "inter:500:normal", 9, caption, hex(t.textFaint));
      i = end;
    }

    const style = this.currentStyle();
    this.buttons.forEach((b) => {
      const hovered = this.hoverButtonId === b.id;
      if (b.active || hovered) {
        p.roundedRect(b.x, b.y, b.w, b.h, 6, hex(b.active ? t.accentSoft : t.bgHover));
      }
      const color = hex(b.active ? t.accentText : hovered ? t.text : t.textDim);
      const face = "inter:500:normal";
      const iconAccent = b.id === "text-color" && style.color ? style.color : b.id === "fill-color" && style.bg ? style.bg : hex(t.accent);
      if (b.icon && (!b.label || b.compact)) {
        const ix = b.compact ? b.x + 4 : b.x + (b.w - 14) / 2;
        this.drawToolIcon(b.icon, ix, b.y + 6, color, iconAccent);
        if (b.compact) this.drawChevronDown(b.x + b.w - 8, b.y + 13, color);
      } else if (b.icon) {
        this.drawToolIcon(b.icon, b.x + 6, b.y + 6, color, iconAccent);
        const labelX = b.x + 23;
        const chevronW = b.menu ? 11 : 0;
        const label = this.fitText(face, 10.5, b.label, b.w - 28 - chevronW);
        this.text(labelX, b.y + 6.5, face, 10.5, label, color);
        if (b.menu) this.drawChevronDown(b.x + b.w - 8, b.y + 13, color);
      } else {
        const label = this.fitText(face, 10.5, b.label, b.w - 8);
        const tw = this.measure(face, 10.5, label);
        this.text(b.x + Math.max(4, (b.w - tw) / 2), b.y + 6.5, face, 10.5, label, color);
      }
      if (b.id === "chart-range" && this.rangeEdit && this.blinkOn) {
        const beforeCaret = this.rangeEdit.text.slice(0, this.rangeEdit.pos);
        const tx = b.x + 23;
        p.rect(tx + this.measure(face, 10.5, beforeCaret) + 1, b.y + 5, 1.5, 15, hex(t.accent));
      }
    });

    if (this.mode === "sheet") {
      const cell = getCell(this.sheet(), this.caret.row, this.caret.col);
      const raw = this.editing?.editor.text ?? cell?.v ?? "";
      const fy = this.rect.y + 69;
      const refX = this.rect.x + 12;
      const refW = 50;
      p.roundedRect(refX, fy, refW, 23, 7, hex(t.bgPanel));
      const ref = a1(this.caret.row, this.caret.col);
      const refWText = this.measure("inter:600:normal", 11, ref);
      this.text(refX + (refW - refWText) / 2, fy + 5.5, "inter:600:normal", 11, ref, hex(t.accentText));
      const inputX = refX + refW + 7;
      const inputW = Math.max(80, this.rect.x + this.rect.w - inputX - 12);
      p.roundedRect(inputX, fy, inputW, 23, 7, hex(t.bgElev));
      this.text(inputX + 10, fy + 5.5, "inter:500:italic", 11, "fx", hex(t.textFaint));
      const shown = this.fitText("inter:400:normal", 11, raw, inputW - 42);
      this.text(inputX + 32, fy + 5.5, "inter:400:normal", 11, shown, hex(raw.startsWith("=") ? t.accentText : t.textDim));
    } else if (this.status && this.time - this.statusT < 7) {
      const w = Math.min(this.rect.w - 30, this.measure("inter:400:normal", 10, this.status) + 18);
      const x = this.rect.x + this.rect.w - w - 14;
      const y = this.rect.y + 69;
      p.roundedRect(x, y, w, 22, 11, hex(t.accentSoft));
      this.text(x + 9, y + 5.5, "inter:400:normal", 10,
        this.fitText("inter:400:normal", 10, this.status, w - 18), hex(t.accentText));
    }
  }

  private drawHeaderBase(g: GridGeom): void {
    const p = this.pass;
    const t = tokens(store.getState().theme);
    const hy = this.rect.y + TOP_H;
    p.rect(this.rect.x, hy, this.rect.w, COLHEAD_H, hex(t.bgPanel));
    p.rect(this.rect.x, g.oy, ROWHEAD_W, g.bottom - g.oy, hex(t.bgPanel));
    p.rect(this.rect.x, hy, ROWHEAD_W, COLHEAD_H, hex(t.bgHover));
    p.rect(g.ox - 1, hy, 1, g.bottom - hy, hex(t.line));
    p.rect(this.rect.x, g.oy - 1, this.rect.w, 1, hex(t.line));
  }

  private drawColHeaders(g: GridGeom, c0: number, c1: number): void {
    const p = this.pass;
    const t = tokens(store.getState().theme);
    const sheet = this.sheet();
    const hy = this.rect.y + TOP_H;
    const sel = this.selectionRange();
    for (let c = Math.max(0, c0); c <= Math.min(sheet.colCount - 1, c1); c++) {
      const x = this.colX(g, c);
      const w = g.widths[c]!;
      if (w <= 0 || x + w < g.ox || x > g.right) continue;
      const inSel = c >= sel.c0 && c <= sel.c1;
      if (inSel) p.rect(x, hy, w, COLHEAD_H, hex(t.accentSoft));
      this.text(x + 5, hy + 5, "inter:500:normal", 10, colName(c), hex(inSel ? t.accentText : t.textDim));
      p.rect(x + w - 0.5, hy, 1, COLHEAD_H, hex(t.lineSoft));
    }
  }

  private drawRowHeaders(g: GridGeom, r0: number, r1: number): void {
    const p = this.pass;
    const t = tokens(store.getState().theme);
    const sheet = this.sheet();
    const sel = this.selectionRange();
    for (let r = Math.max(0, r0); r <= Math.min(sheet.rowCount - 1, r1); r++) {
      const y = this.rowY(g, r);
      const h = g.heights[r]!;
      if (h <= 0 || y + h < g.oy || y > g.bottom) continue;
      const inSel = r >= sel.r0 && r <= sel.r1;
      if (inSel) p.rect(this.rect.x, y, ROWHEAD_W, h, hex(t.accentSoft));
      const label = `${r + 1}`;
      const tw = this.measure("inter:500:normal", 10, label);
      this.text(this.rect.x + ROWHEAD_W - tw - 7, y + Math.max(2, (h - 11) / 2), "inter:500:normal", 10, label,
        hex(inSel ? t.accentText : t.textDim));
      p.rect(this.rect.x, y + h - 0.5, ROWHEAD_W, 1, hex(t.lineSoft));
    }
  }

  private drawPane(g: GridGeom, rowMin: number, rowMax: number, colMin: number, colMax: number,
    memo: Map<string, SheetValue>): void {
    const p = this.pass;
    const t = tokens(store.getState().theme);
    const sheet = this.sheet();
    const sel = this.selectionRange();
    for (let r = Math.max(0, rowMin); r <= Math.min(sheet.rowCount - 1, rowMax); r++) {
      const y = this.rowY(g, r);
      const h = g.heights[r]!;
      if (h <= 0 || y + h < g.oy || y > g.bottom) continue;
      for (let c = Math.max(0, colMin); c <= Math.min(sheet.colCount - 1, colMax); c++) {
        const x = this.colX(g, c);
        const w = g.widths[c]!;
        if (w <= 0 || x + w < g.ox || x > g.right) continue;
        const selected = r >= sel.r0 && r <= sel.r1 && c >= sel.c0 && c <= sel.c1;
        const editingThis = this.editing?.row === r && this.editing.col === c;
        const cell = getCell(sheet, r, c);
        const style = cell?.style;
        if (style?.bg) p.rect(x, y, w, h, style.bg);
        if (selected && !editingThis) p.rect(x, y, w, h, hex(t.selSoft));
        p.rect(x + w - 0.5, y, 1, h, hex(t.lineSoft));
        p.rect(x, y + h - 0.5, w, 1, hex(t.lineSoft));
        const edit = editingThis ? this.editing!.editor : null;
        const raw = edit ? edit.text : cell?.v;
        if (!raw && !editingThis) continue;
        let shown = edit ? edit.text : "";
        if (!editingThis) {
          const value = evaluateCell({ ...this.evalCtx(memo), memo }, r, c);
          shown = formatCellDisplay(value, style);
        }
        const size = style?.fontSize ?? DEFAULT_FONT;
        const color = style?.color ?? hex((raw ?? "").startsWith("=") && !editingThis ? t.accentText : t.text);
        const pad = 5;
        const availW = Math.max(0, w - pad * 2);
        const lineH = size * 1.22;
        const maxLines = Math.max(1, Math.floor((h - 4) / lineH));
        const sourceSpans = edit ? edit.spans : this.displaySpans(cell, shown);
        const richLines = richLineRanges(sourceSpans);
        const verticalOverflow = richLines.length > maxLines;
        const shownLines = richLines.slice(0, maxLines);
        const base = this.richBase(style, size, color, hex(t.accentText));
        const scale = Math.max(1, this.dpr);
        const metrics = this.richCellLineLayouts(shownLines, base, scale);
        const totalH = metrics.reduce((sum, line) => sum + line.h, 0);
        const ty = y + Math.max(2, (h - totalH) / 2);
        metrics.forEach((metric, li) => {
          const line = metric.line;
          const lineSpans = line.spans;
          const lineH = metric.h;
          let renderSpans = lineSpans;
          if (verticalOverflow && li === metrics.length - 1) {
            const ellipsisW = measureRichSpans(this.cache, [{ text: "…" }], base, scale);
            if (measureRichSpans(this.cache, lineSpans, base, scale) + ellipsisW <= availW) {
              renderSpans = [...lineSpans, { text: "…" }];
            }
          }
          const fittedSpans = fitRichSpans(this.cache, renderSpans, base, availW, scale);
          const layout = layoutRichLine(this.cache, fittedSpans, base, scale);
          const plain = plainRichText(lineSpans).trim();
          const numeric = /^-?[\d$%,.]+$/.test(plain);
          let lx = x + pad;
          if (style?.align === "center") lx = x + Math.max(pad, (w - layout.width) / 2);
          else if (style?.align === "right" || (!style?.align && numeric)) lx = x + w - layout.width - pad;
          const ly = ty + metric.y;

          if (edit) {
            const sel = edit.selectionRange();
            if (sel) {
              const lo = Math.max(sel.lo, line.start);
              const hi = Math.min(sel.hi, line.end);
              const coversBreak = sel.lo <= line.end && sel.hi > line.end;
              if (lo < hi || coversBreak) {
                const a = Math.max(0, lo - line.start);
                const b = Math.max(a, hi - line.start);
                const x1 = Math.min(availW, measureRichSpans(this.cache, sliceRichSpans(lineSpans, 0, a), base, scale));
                const x2 = Math.min(availW, measureRichSpans(this.cache, sliceRichSpans(lineSpans, 0, b), base, scale));
                const sw = Math.max(x2 - x1, coversBreak ? 5 : 0);
                if (sw > 0) p.rect(lx + x1, ly - 1, sw, lineH + 2, hex(t.selSoft));
              }
            }
          }

          drawRichLine(p, this.cache, this.atlas, layout, lx, ly, { codeBg: hex(t.codeBg), scale });

          if (edit && this.blinkT % 1 < BLINK_DUTY &&
              edit.caret >= line.start && edit.caret <= line.end) {
            const local = edit.caret - line.start;
            const cw = measureRichSpans(this.cache, sliceRichSpans(lineSpans, 0, local), base, scale);
            p.rect(lx + Math.min(availW, cw) + 1, ly - 1, 1.5, lineH + 2, hex(t.accent));
          }
        });
      }
    }
  }

  private drawSelectionBorder(g: GridGeom): void {
    const p = this.pass;
    const t = tokens(store.getState().theme);
    const b = this.selectionScreenBounds(g);
    if (!b) return;
    const { x0, y0, x1, y1 } = b;
    p.rect(x0 - 1, y0 - 1, x1 - x0 + 2, 1.5, hex(t.accent));
    p.rect(x0 - 1, y1 - 0.5, x1 - x0 + 2, 1.5, hex(t.accent));
    p.rect(x0 - 1, y0 - 1, 1.5, y1 - y0 + 2, hex(t.accent));
    p.rect(x1 - 0.5, y0 - 1, 1.5, y1 - y0 + 2, hex(t.accent));
    p.rect(x1 - 6, y1 - 6, 5, 5, hex(t.accent));
  }

  private drawFreezeRules(g: GridGeom): void {
    const p = this.pass;
    const t = tokens(store.getState().theme);
    const sheet = this.sheet();
    if (sheet.freezeCols > 0) {
      const x = g.ox + g.frozenW;
      p.rect(x - 1, g.oy - COLHEAD_H, 2, g.bottom - g.oy + COLHEAD_H, hex(t.accent));
    }
    if (sheet.freezeRows > 0) {
      const y = g.oy + g.frozenH;
      p.rect(this.rect.x, y - 1, this.rect.w, 2, hex(t.accent));
    }
  }

  private resolveBook(ref: string): SpreadsheetContent | null {
    return resolveSpreadsheetPage(ref, { pageId: store.getState().activePageId, book: this.book });
  }

  private resolveBoard(ref: string): BoardContent | null {
    return resolveBoardPage(ref)?.board ?? null;
  }

  private chartVisual(id: string, type: SheetChart["type"], title: string, source: SheetChart["source"],
    sheet: Sheet | undefined, w: number, h: number): ChartVisual | null {
    const theme = store.getState().theme;
    const data = chartDataFromSource({
      type, title, source,
      currentBook: this.mode === "sheet" ? this.book : undefined,
      currentSheet: sheet,
      resolveBook: ref => this.resolveBook(ref),
      resolveBoard: ref => this.resolveBoard(ref),
      theme,
    });
    if (!data) return null;
    const renderDpr = Math.max(1, Math.min(this.dpr, 1500 / Math.max(1, w), 1100 / Math.max(1, h)));
    const key = JSON.stringify({ type, title, data, w: Math.round(w), h: Math.round(h), dpr: renderDpr, theme });
    let visual = this.visuals.get(id);
    if (!visual || visual.key !== key) {
      visual?.chart.dispose();
      const chart = new NativeEChart(w, h, renderDpr, this.cache);
      const option = buildChartOption({
        type, title, source,
        currentBook: this.mode === "sheet" ? this.book : undefined,
        currentSheet: sheet,
        resolveBook: ref => this.resolveBook(ref),
        resolveBoard: ref => this.resolveBoard(ref),
        theme,
      });
      if (!option) return null;
      chart.setOption(option);
      const image = chart.image();
      if (!image) return null;
      visual = { key, chart, image, region: null };
      this.visuals.set(id, visual);
    }
    if (!visual.region || visual.region.generation !== this.chartAtlas.generation) {
      let region = this.chartAtlas.alloc(visual.image.width, visual.image.height);
      if (!region) {
        this.chartAtlas.reset();
        this.visuals.forEach(v => { v.region = null; });
        region = this.chartAtlas.alloc(visual.image.width, visual.image.height);
      }
      if (!region) return null;
      const premul = new Uint8Array(visual.image.data);
      for (let i = 0; i < premul.length; i += 4) {
        const a = premul[i + 3]!;
        premul[i] = Math.round(premul[i]! * a / 255);
        premul[i + 1] = Math.round(premul[i + 1]! * a / 255);
        premul[i + 2] = Math.round(premul[i + 2]! * a / 255);
      }
      this.chartAtlas.upload(region, premul, visual.image.width);
      visual.region = region;
    }
    return visual;
  }

  private drawChartImage(visual: ChartVisual, x: number, y: number, w: number, h: number): void {
    if (!visual.region) return;
    this.pass.text(x, y, w, h, {
      region: visual.region,
      atlasSize: this.chartAtlas.size,
      color: true,
      tex: this.chartAtlas,
    }, [1, 1, 1, 1]);
  }

  private drawEmbeddedCharts(g: GridGeom): void {
    const p = this.pass;
    const t = tokens(store.getState().theme);
    const sheet = this.sheet();
    sheet.charts.forEach((chart) => {
      const x = g.ox + g.frozenW + chart.x - this.scrollX;
      const y = g.oy + g.frozenH + chart.y - this.scrollY;
      if (x + chart.w < this.rect.x || x > this.rect.x + this.rect.w || y + chart.h < g.oy || y > g.bottom) return;
      p.roundedRect(x + 3, y + 5, chart.w, chart.h, 10, [0, 0, 0, store.getState().theme === "dark" ? 0.35 : 0.12]);
      p.roundedRect(x, y, chart.w, chart.h, 10, hex(t.bgElev));
      const visual = this.chartVisual(chart.id, chart.type, chart.title, chart.source, sheet, chart.w - 8, chart.h - 8);
      if (visual) this.drawChartImage(visual, x + 4, y + 4, chart.w - 8, chart.h - 8);
      else {
        this.text(x + 18, y + 18, "inter:500:normal", 12, "No chart data in source range", hex(t.textDim));
      }
      const typeX = x + chart.w - 108;
      const typeY = y + 7;
      p.roundedRect(typeX, typeY, 60, 24, 12, hex(t.bgPanel));
      p.rect(typeX + 8, typeY, 44, 1, hex(t.lineSoft));
      const typeIcon = `chart-${chart.type}` as ToolIcon;
      this.drawToolIcon(typeIcon, typeX + 6, typeY + 5, hex(t.textDim), hex(t.accent));
      this.text(typeX + 24, typeY + 6, "inter:600:normal", 9, chart.type.toUpperCase(), hex(t.textDim));
      const closeX = x + chart.w - 36;
      const closeY = y + 5;
      p.roundedRect(closeX, closeY, 28, 28, 14, hex(t.bgPanel));
      p.rect(closeX + 7, closeY, 14, 1, hex(t.lineSoft));
      const xc = closeX + 14;
      const yc = closeY + 14;
      const cross = hex(t.textDim);
      p.capsule(xc - 4.5, yc - 4.5, xc + 4.5, yc + 4.5, 1.05, cross);
      p.capsule(xc + 4.5, yc - 4.5, xc - 4.5, yc + 4.5, 1.05, cross);
      if (this.selectedChart === chart.id) {
        const border = hex(t.accent);
        p.rect(x, y, chart.w, 1.5, border);
        p.rect(x, y + chart.h - 1.5, chart.w, 1.5, border);
        p.rect(x, y, 1.5, chart.h, border);
        p.rect(x + chart.w - 1.5, y, 1.5, chart.h, border);
        p.roundedRect(x + chart.w - 14, y + chart.h - 14, 12, 12, 3, border);
      }
    });
  }

  private drawChartDocument(): void {
    const p = this.pass;
    const t = tokens(store.getState().theme);
    const doc = this.effectiveChartDoc();
    const x = this.rect.x + 28;
    const y = this.rect.y + 75;
    const w = Math.max(240, this.rect.w - 56);
    const h = Math.max(180, this.rect.h - 111);
    p.roundedRect(x, y, w, h, 12, hex(t.bgElev));
    const visual = this.chartVisual("document", doc.type, doc.title, doc.source, undefined, w - 12, h - 12);
    if (visual) this.drawChartImage(visual, x + 6, y + 6, w - 12, h - 12);
    else this.text(x + 22, y + 22, "inter:500:normal", 13, "No chartable data — choose Source after creating a sheet or board.", hex(t.textDim));
  }

  private effectiveChartDoc(): ChartDocument {
    const base = this.chartDoc;
    const doc: ChartDocument = base.title === "Chart" ? { ...base, title: this.pageTitle() } : base;
    if (doc.source.kind === "range" && !doc.source.sheet) {
      const first = Object.values(store.getState().pages).find(p => !p.deleted && p.type === "sheet");
      if (first) return { ...doc, source: { ...doc.source, sheet: first.id } };
    }
    if (doc.source.kind === "kanban" && !doc.source.pageId) {
      const first = Object.values(store.getState().pages).find(p => !p.deleted && p.type === "board");
      if (first) return { ...doc, source: { ...doc.source, pageId: first.id } };
    }
    return doc;
  }

  private drawMenu(): void {
    const menu = this.menu;
    const r = this.menuRect();
    if (!menu || !r) return;
    const p = this.pass;
    const t = tokens(store.getState().theme);
    p.roundedRect(r.x + 2, r.y + 4, r.w, r.h, 9, [0, 0, 0, store.getState().theme === "dark" ? 0.34 : 0.12]);
    p.roundedRect(r.x, r.y, r.w, r.h, 8, hex(t.bgElev));
    p.rect(r.x, r.y, r.w, 1, hex(t.lineSoft));
    let y = r.y + 6;
    menu.rows.forEach((row, i) => {
      if (row.type === "sep") {
        p.rect(r.x + 9, y + 4, r.w - 18, 1, hex(t.lineSoft));
        y += 9;
        return;
      }
      if (menu.hover === i && row.enabled) p.roundedRect(r.x + 4, y, r.w - 8, 26, 5, hex(t.bgHover));
      const color = !row.enabled ? hex(t.textFaint) : row.danger ? hex(t.danger) : hex(t.text);
      this.text(r.x + 12, y + 6, "inter:500:normal", 11, row.label, color);
      if (row.key) {
        const kw = this.measure("inter:400:normal", 10, row.key);
        this.text(r.x + r.w - kw - 12, y + 7, "inter:400:normal", 10, row.key, hex(t.textFaint));
      }
      y += 26;
    });
  }

  private drawTooltip(): void {
    if (!this.hoverButtonId || this.menu) return;
    const b = this.buttons.find(btn => btn.id === this.hoverButtonId);
    if (!b?.title) return;
    const p = this.pass;
    const t = tokens(store.getState().theme);
    const w = this.measure("inter:400:normal", 10, b.title) + 16;
    const h = 22;
    const x = clamp(b.x + b.w / 2 - w / 2, this.rect.x + 6, this.rect.x + this.rect.w - w - 6);
    const y = Math.min(b.y + b.h + 7, this.rect.y + this.rect.h - h - 6);
    p.roundedRect(x + 1, y + 2, w, h, 6, [0, 0, 0, store.getState().theme === "dark" ? 0.3 : 0.1]);
    p.roundedRect(x, y, w, h, 6, hex(t.bgElev));
    this.text(x + 8, y + 5, "inter:400:normal", 10, b.title, hex(t.text));
  }

  private drawTabs(): void {
    const p = this.pass;
    const t = tokens(store.getState().theme);
    const stripY = this.rect.y + this.rect.h - TAB_H;
    p.rect(this.rect.x, stripY, this.rect.w, TAB_H, hex(t.bgPanel));
    p.rect(this.rect.x, stripY, this.rect.w, 1, hex(t.lineSoft));
    this.tabLayouts().forEach((tab) => {
      if (tab.plus) {
        p.roundedRect(tab.x, tab.y, tab.w, tab.h, 7, hex(t.bgHover));
        const cx = tab.x + tab.w / 2;
        const cy = tab.y + tab.h / 2;
        const c = hex(t.textDim);
        p.rect(cx - 4.5, cy - 0.7, 9, 1.4, c);
        p.rect(cx - 0.7, cy - 4.5, 1.4, 9, c);
        return;
      }
      const sheet = this.book.sheets[tab.index]!;
      const active = tab.index === this.book.activeSheet;
      const editing = this.tabEdit?.index === tab.index ? this.tabEdit.text : null;
      if (active) {
        p.roundedRect(tab.x, tab.y, tab.w, tab.h, 7, hex(t.bgElev));
        p.roundedRect(tab.x + 7, tab.y + tab.h - 3, tab.w - 14, 2, 1, hex(t.accent));
      }
      const face = active ? "inter:600:normal" : "inter:500:normal";
      const shown = this.fitText(face, 11, editing ?? sheet.name, tab.w - 18);
      const tx = tab.x + 11;
      const ty = tab.y + Math.max(3, (tab.h - 12) / 2);
      this.text(tx, ty, face, 11, shown, hex(active ? t.text : t.textDim));
      if (editing !== null && this.blinkOn) {
        const beforeCaret = editing.slice(0, this.tabEdit!.pos);
        p.rect(tx + this.measure(face, 11, beforeCaret) + 1, ty - 1, 1.5, 14, hex(t.accent));
      }
    });
    if (this.status && this.time - this.statusT < 7) {
      const maxW = Math.max(120, this.rect.w * 0.42);
      const w = Math.min(maxW, this.measure("inter:400:normal", 10, this.status) + 18);
      const x = this.rect.x + this.rect.w - w - 12;
      p.roundedRect(x, stripY + 7, w, 20, 10, hex(t.accentSoft));
      this.text(x + 9, stripY + 11, "inter:400:normal", 10,
        this.fitText("inter:400:normal", 10, this.status, w - 18), hex(t.accentText));
    }
  }

  render(pass: GPURenderPassEncoder, surfaceW: number, surfaceH: number): void {
    if (this.rect.w <= 0) return;
    this.clampScroll();
    const p = this.pass;
    const t = tokens(store.getState().theme);
    p.begin();
    const ranges: { start: number; end: number; scissor?: [number, number, number, number] }[] = [{ start: 0, end: -1 }];
    const closeRange = () => { ranges[ranges.length - 1]!.end = p.quadCount; };
    const openRange = (scissor?: [number, number, number, number]) => {
      closeRange();
      ranges.push({ start: p.quadCount, end: -1, scissor });
    };

    p.rect(this.rect.x, this.rect.y, this.rect.w, this.rect.h, hex(t.bg));
    this.drawChrome();
    closeRange();

    if (this.mode === "chart") {
      openRange();
      this.drawChartDocument();
      closeRange();
      openRange();
      this.drawMenu();
      this.drawTooltip();
      closeRange();
    } else {
      const sheet = this.sheet();
      const g = this.geom(sheet);
      const memo = new Map<string, SheetValue>();
      this.drawHeaderBase(g);
      const hy = this.rect.y + TOP_H;
      const colMainX = g.ox + g.frozenW;
      const rowMainY = g.oy + g.frozenH;
      openRange([colMainX, hy, Math.max(0, g.right - colMainX), COLHEAD_H]);
      this.drawColHeaders(g, sheet.freezeCols, sheet.colCount - 1);
      openRange([g.ox, hy, g.frozenW, COLHEAD_H]);
      this.drawColHeaders(g, 0, sheet.freezeCols - 1);
      openRange([this.rect.x, rowMainY, ROWHEAD_W, Math.max(0, g.bottom - rowMainY)]);
      this.drawRowHeaders(g, sheet.freezeRows, sheet.rowCount - 1);
      openRange([this.rect.x, g.oy, ROWHEAD_W, g.frozenH]);
      this.drawRowHeaders(g, 0, sheet.freezeRows - 1);
      const mainX = g.ox + g.frozenW;
      const mainY = g.oy + g.frozenH;
      const clipMain: [number, number, number, number] = [mainX, mainY, Math.max(0, g.right - mainX), Math.max(0, g.bottom - mainY)];
      const clipTop: [number, number, number, number] = [mainX, g.oy, Math.max(0, g.right - mainX), Math.max(0, g.frozenH)];
      const clipLeft: [number, number, number, number] = [g.ox, mainY, Math.max(0, g.frozenW), Math.max(0, g.bottom - mainY)];
      const clipCorner: [number, number, number, number] = [g.ox, g.oy, Math.max(0, g.frozenW), Math.max(0, g.frozenH)];
      openRange(clipMain);
      this.drawPane(g, sheet.freezeRows, sheet.rowCount - 1, sheet.freezeCols, sheet.colCount - 1, memo);
      openRange(clipTop);
      this.drawPane(g, 0, sheet.freezeRows - 1, sheet.freezeCols, sheet.colCount - 1, memo);
      openRange(clipLeft);
      this.drawPane(g, sheet.freezeRows, sheet.rowCount - 1, 0, sheet.freezeCols - 1, memo);
      openRange(clipCorner);
      this.drawPane(g, 0, sheet.freezeRows - 1, 0, sheet.freezeCols - 1, memo);
      openRange();
      this.drawFreezeRules(g);
      this.drawSelectionBorder(g);
      this.drawEmbeddedCharts(g);
      this.drawTabs();
      this.drawMenu();
      this.drawTooltip();
      closeRange();
    }
    for (let i = 0; i < ranges.length; i++) if (ranges[i]!.end < 0) ranges[i]!.end = p.quadCount;
    p.renderRanges(pass, surfaceW, surfaceH, this.atlas, this.time, ranges, this.dpr);
  }

  private disposeVisuals(): void {
    this.visuals.forEach(v => v.chart.dispose());
    this.visuals.clear();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.editing = null;
    this.syncAndroidTextInput();
    this.disposeVisuals();
    for (let i = 0; i < this.unsubs.length; i++) this.unsubs[i]!();
    this.pass.destroy();
    this.chartAtlas.destroy();
  }
}
