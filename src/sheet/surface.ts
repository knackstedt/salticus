import type { RendererModuleContext, ScreenUiCompositor } from "@downdraft/engine/module/renderer-module";
import { GpuTextPass, drawTextChunk, type Rgba } from "../text/gpu-text";
import { RunCache } from "../text/run-cache";
import { TextAtlas } from "../text/atlas";
import { tokens } from "../app/theme";
import { store } from "../app/store";
import { IS_ANDROID, textInputWindow } from "../app/ime";
import { hex } from "../text/color";
import { clipboardGet, clipboardSet } from "../app/clipboard";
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
  insertCols, insertRows, pasteMatrix, rangeName, setCellInput, sortRange, styleSelection, translateFormulaRefs,
  type ClipboardMatrix, type Sheet, type SheetCellStyle, type SheetChart, type SheetRange,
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

const ROWHEAD_W = 46;
const COLHEAD_H = 24;
const TOP_H = 82;
const TAB_H = 30;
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

interface EditState {
  row: number;
  col: number;
  text: string;
  pos: number;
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

interface ToolButton {
  id: string;
  label: string;
  x: number;
  y: number;
  w: number;
  h: number;
  active?: boolean;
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
    }
    this.syncAndroidTextInput();
    this.framePending = true;
  }

  setMode(mode: "sheet" | "chart"): void {
    if (this.mode === mode) return;
    this.mode = mode;
    this.editing = null;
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
      editing: this.editing,
      freezeRows: sheet.freezeRows,
      freezeCols: sheet.freezeCols,
      sheets: this.book.sheets.map(s => ({ id: s.id, name: s.name, rows: s.rowCount, cols: s.colCount, charts: s.charts.length })),
      cells: Object.fromEntries(Object.entries(sheet.cells).map(([key, cell]) => {
        const comma = key.indexOf(",");
        const row = Number(key.slice(0, comma));
        const col = Number(key.slice(comma + 1));
        const memo = new Map<string, SheetValue>();
        return [a1(row, col), {
          v: cell.v ?? "",
          display: formatCellDisplay(evaluateCell({ ...this.evalCtx(memo), memo }, row, col), cell.style),
          style: cell.style,
        }];
      })),
      charts: sheet.charts.map(c => ({ ...c })),
      chartDoc: this.mode === "chart" ? this.effectiveChartDoc() : null,
      undoDepth: this.undoStack.length,
      redoDepth: this.redoStack.length,
      scrollX: this.scrollX,
      scrollY: this.scrollY,
      status: this.status,
      buttons: this.buttons.map(b => ({ id: b.id, x: b.x, y: b.y, w: b.w, h: b.h })),
    };
  }

  /** MCP text insertion for the active cell edit (bypasses OS text input). */
  insertEditTextPublic(s: string): void {
    if (!this.active || this.mode !== "sheet") return;
    if (!this.editing) this.startEdit("");
    if (this.editing) {
      this.editing.text = this.editing.text.slice(0, this.editing.pos) + s + this.editing.text.slice(this.editing.pos);
      this.editing.pos += s.length;
      this.repaint();
    }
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
          else sheet.cells[`${r},${c}`] = { v: value, style: src?.style ? { ...src.style } : old?.style ? { ...old.style } : undefined };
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
          else sheet.cells[`${r},${c}`] = { v: value, style: src?.style ? { ...src.style } : old?.style ? { ...old.style } : undefined };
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
      if (x >= r.x + r.w - 23 && x <= r.x + r.w - 5 && y >= r.y + 5 && y <= r.y + 21) return { chart, action: "delete" };
      if (x >= r.x + r.w - 82 && x <= r.x + r.w - 28 && y >= r.y + 5 && y <= r.y + 21) return { chart, action: "type" };
      if (x >= r.x + r.w - 16 && y >= r.y + r.h - 16) return { chart, action: "resize" };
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

  private hitTab(x: number, y: number): { index: number; plus: boolean } | null {
    const top = this.rect.y + this.rect.h - TAB_H;
    if (y < top || y > this.rect.y + this.rect.h) return null;
    let tx = this.rect.x + 12;
    for (let i = 0; i < this.book.sheets.length; i++) {
      const w = Math.max(76, this.measure("inter:500:normal", 11, this.book.sheets[i]!.name) + 28);
      if (x >= tx && x <= tx + w) return { index: i, plus: false };
      tx += w + 6;
    }
    if (x >= tx && x <= tx + 34) return { index: this.book.sheets.length, plus: true };
    return null;
  }

  private hitButton(x: number, y: number): ToolButton | null {
    for (let i = 0; i < this.buttons.length; i++) {
      const b = this.buttons[i]!;
      if (x >= b.x && x <= b.x + b.w && y >= b.y && y <= b.y + b.h) return b;
    }
    return null;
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

  private positionEditCaret(x: number): void {
    const edit = this.editing;
    if (!edit) return;
    const g = this.geom();
    const cx = this.colX(g, edit.col);
    const w = g.widths[edit.col] ?? 96;
    const style = getCell(this.sheet(), edit.row, edit.col)?.style;
    const size = style?.fontSize ?? DEFAULT_FONT;
    const face = this.faceFor(style);
    const pad = 6;
    const firstLine = edit.text.split("\n")[0] ?? "";
    let tx = cx + pad;
    const tw = this.measure(face, size, firstLine);
    if (style?.align === "center") tx = cx + Math.max(pad, (w - tw) / 2);
    else if (style?.align === "right") tx = cx + w - tw - pad;
    let best = 0;
    let bestDist = Infinity;
    for (let i = 0; i <= firstLine.length; i++) {
      const px = tx + this.measure(face, size, firstLine.slice(0, i));
      const d = Math.abs(px - x);
      if (d < bestDist) { best = i; bestDist = d; }
    }
    edit.pos = best;
  }

  private startEdit(initial?: string): void {
    const cell = getCell(this.sheet(), this.caret.row, this.caret.col);
    const text = initial ?? (cell?.v ?? "");
    this.editing = {
      row: this.caret.row,
      col: this.caret.col,
      text,
      pos: text.length,
    };
    this.syncAndroidTextInput();
    this.repaint();
  }

  private commitEdit(move?: { dr: number; dc: number }): void {
    const e = this.editing;
    if (!e) return;
    this.editing = null;
    this.syncAndroidTextInput();
    const old = getCell(this.sheet(), e.row, e.col)?.v ?? "";
    if (e.text !== old) {
      this.pushUndo();
      setCellInput(this.sheet(), e.row, e.col, e.text);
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
    const idx = cur ? TEXT_COLORS.findIndex(c => c && Math.abs(c[0] - cur[0]) < 0.02 && Math.abs(c[1] - cur[1]) < 0.02 && Math.abs(c[2] - cur[2]) < 0.02) : -1;
    this.styleSelection({ color: TEXT_COLORS[(idx + 1 + TEXT_COLORS.length) % TEXT_COLORS.length] });
  }

  private cycleFillColor(): void {
    const cur = this.currentStyle().bg;
    const idx = cur ? FILL_COLORS.findIndex(c => c && Math.abs(c[0] - cur[0]) < 0.02 && Math.abs(c[1] - cur[1]) < 0.02 && Math.abs(c[2] - cur[2]) < 0.02) : -1;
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

  private activateButton(id: string): void {
    const st = this.currentStyle();
    if (id === "bold") this.styleSelection({ bold: !st.bold });
    else if (id === "italic") this.styleSelection({ italic: !st.italic });
    else if (id === "underline") this.styleSelection({ underline: !st.underline });
    else if (id === "strike") this.styleSelection({ strike: !st.strike });
    else if (id === "align-left") this.styleSelection({ align: "left" });
    else if (id === "align-center") this.styleSelection({ align: "center" });
    else if (id === "align-right") this.styleSelection({ align: "right" });
    else if (id === "fmt-auto") this.styleSelection({ format: "auto" });
    else if (id === "fmt-number") this.styleSelection({ format: "number" });
    else if (id === "fmt-currency") this.styleSelection({ format: "currency" });
    else if (id === "fmt-percent") this.styleSelection({ format: "percent" });
    else if (id === "text-color") this.cycleTextColor();
    else if (id === "fill-color") this.cycleFillColor();
    else if (id === "font-size") this.cycleFontSize();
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
      const button = this.hitButton(x, y);
      if (button) {
        this.commitEdit();
        if (this.rangeEdit && button.id !== "chart-range") this.commitRangeEdit();
        this.activateButton(button.id);
        return;
      }
      if (this.rangeEdit) this.commitRangeEdit();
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
          this.positionEditCaret(x);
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
      if (!this.active || (this.mode !== "sheet" && !this.rangeEdit)) return;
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
      if (!s) return;
      const clean = s.replace(/\r/g, "");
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
      if (this.editing) {
        this.editing.text = this.editing.text.slice(0, this.editing.pos) + clean + this.editing.text.slice(this.editing.pos);
        this.editing.pos += clean.length;
        this.repaint();
      }
    };
    window.addEventListener("textinput", onText);
    this.unsubs.push(() => window.removeEventListener("textinput", onText));
  }

  private handleKey(e: KeyboardEvent): boolean {
    const key = e.key;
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
      if ((e.ctrlKey || e.metaKey) && (key ?? "").toLowerCase() === "v") {
        const clip = clipboardGet().replace(/\r\n/g, "\n").replace(/\r/g, "\n");
        this.editing.text = this.editing.text.slice(0, this.editing.pos) + clip + this.editing.text.slice(this.editing.pos);
        this.editing.pos += clip.length;
        this.repaint();
        return true;
      }
      if ((e.ctrlKey || e.metaKey) && (key ?? "").toLowerCase() === "c") {
        clipboardSet(this.editing.text);
        return true;
      }
      if (key === "Enter" && e.altKey) {
        this.editing.text = this.editing.text.slice(0, this.editing.pos) + "\n" + this.editing.text.slice(this.editing.pos);
        this.editing.pos++;
        this.repaint();
        return true;
      }
      if (key === "Enter") { this.commitEdit({ dr: e.shiftKey ? -1 : 1, dc: 0 }); return true; }
      if (key === "Tab") { this.commitEdit({ dr: 0, dc: e.shiftKey ? -1 : 1 }); return true; }
      if (key === "Escape") { this.cancelEdit(); return true; }
      if (key === "Backspace") {
        if (this.editing.pos > 0) {
          this.editing.text = this.editing.text.slice(0, this.editing.pos - 1) + this.editing.text.slice(this.editing.pos);
          this.editing.pos--;
        }
        this.repaint();
        return true;
      }
      if (key === "Delete") {
        this.editing.text = this.editing.text.slice(0, this.editing.pos) + this.editing.text.slice(this.editing.pos + 1);
        this.repaint();
        return true;
      }
      if (key === "ArrowLeft") { this.editing.pos = Math.max(0, this.editing.pos - 1); this.repaint(); return true; }
      if (key === "ArrowRight") { this.editing.pos = Math.min(this.editing.text.length, this.editing.pos + 1); this.repaint(); return true; }
      if (key === "Home") { this.editing.pos = 0; this.repaint(); return true; }
      if (key === "End") { this.editing.pos = this.editing.text.length; this.repaint(); return true; }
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
    return this.cache.getRun(face, size, str)?.advance ?? str.length * size * 0.52;
  }

  private text(x: number, y: number, face: string, size: number, str: string, color: Rgba): number {
    const scale = Math.max(1, this.dpr);
    const chunk = this.cache.getChunk(face, size * scale, str);
    if (!chunk || !chunk.pieces.length) return 0;
    const run = this.cache.getRun(face, size, str);
    const baseline = y + (run?.ascent ?? size * 0.8);
    const imgX = Math.round(x * scale) / scale;
    const imgY = Math.round((baseline - chunk.baselineInBitmap / scale) * scale) / scale;
    drawTextChunk(this.pass, this.atlas, chunk, imgX, imgY, color, scale);
    return run?.advance ?? chunk.w / scale;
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
    if (this.mode === "chart") {
      const labels: Array<[string, string]> = [
        ["chart-type:bar", "Bar"], ["chart-type:line", "Line"], ["chart-type:area", "Area"],
        ["chart-type:pie", "Pie"], ["chart-type:scatter", "Scatter"], ["chart-source", "Source"], ["chart-range", this.rangeEdit?.text ?? this.chartDoc.source.range ?? "Range"], ["chart-metric", this.chartDoc.source.metric ?? "Metric"], ["chart-png", "PNG"],
      ];
      const out: ToolButton[] = [];
      let x = this.rect.x + 16;
      const y = this.rect.y + 36;
      labels.forEach(([id, label]) => {
        const w = this.measure("inter:500:normal", 11, label) + 20;
        out.push({ id, label, x, y, w, h: 22, active: id === `chart-type:${this.chartDoc.type}` });
        x += w + 6;
      });
      return out;
    }
    const st = this.currentStyle();
    const spec: Array<[string, string, boolean?]> = [
      ["bold", "B", !!st.bold], ["italic", "I", !!st.italic], ["underline", "U", !!st.underline], ["strike", "S", !!st.strike],
      ["align-left", "L", st.align === "left"], ["align-center", "C", st.align === "center"], ["align-right", "R", st.align === "right"],
      ["fmt-auto", "Auto", (st.format ?? "auto") === "auto"], ["fmt-number", "123", st.format === "number"],
      ["fmt-currency", "$", st.format === "currency"], ["fmt-percent", "%", st.format === "percent"],
      ["text-color", "A•", false], ["fill-color", "Fill", false], ["font-size", `${st.fontSize ?? DEFAULT_FONT}px`, false],
      ["row-add", "R+", false], ["row-del", "R−", false], ["col-add", "C+", false], ["col-del", "C−", false],
      ["sort-asc", "AZ", false], ["sort-desc", "ZA", false],
      ["freeze-row", `FR ${this.sheet().freezeRows}`, false], ["freeze-col", `FC ${this.sheet().freezeCols}`, false],
      ["insert-chart", "Chart", false], ["import-board", "Kanban", false],
      ["export-xlsx", "XLSX", false], ["export-pdf", "PDF", false],
    ];
    const out: ToolButton[] = [];
    let x = this.rect.x + 12;
    const y = this.rect.y + 36;
    spec.forEach(([id, label, active]) => {
      const face = id === "bold" ? "inter:700:normal" : id === "italic" ? "inter:400:italic" : "inter:500:normal";
      const w = Math.max(24, this.measure(face, 11, label) + (label.length <= 2 ? 16 : 20));
      out.push({ id, label, x, y, w, h: 22, active });
      x += w + 5;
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
    const title = this.pageTitle();
    this.text(this.rect.x + 16, this.rect.y + 7, "inter:600:normal", 18, title, hex(t.text));
    const subtitle = this.mode === "chart"
      ? `Native ECharts · ${this.chartSourceSummary()}`
      : `${this.book.sheets.length} sheet${this.book.sheets.length === 1 ? "" : "s"} · ${this.sheet().freezeRows} frozen rows · ${this.sheet().freezeCols} frozen columns`;
    this.text(this.rect.x + 18 + this.measure("inter:600:normal", 18, title), this.rect.y + 11,
      "inter:400:normal", 11, subtitle, hex(t.textFaint));
    this.buttons = this.layoutButtons();
    this.buttons.forEach((b) => {
      p.roundedRect(b.x, b.y, b.w, b.h, 5, hex(b.active ? t.accentSoft : t.bgHover));
      const face = b.id === "bold" ? "inter:700:normal" : b.id === "italic" ? "inter:400:italic" : "inter:500:normal";
      this.text(b.x + 8, b.y + 4, face, 11, b.label, hex(b.active ? t.accentText : t.textDim));
      if (b.id === "chart-range" && this.rangeEdit && this.blinkOn) {
        const beforeCaret = this.rangeEdit.text.slice(0, this.rangeEdit.pos);
        p.rect(b.x + 8 + this.measure(face, 11, beforeCaret) + 1, b.y + 4, 1.5, 14, hex(t.accent));
      }
    });
    if (this.mode === "sheet") {
      const cell = getCell(this.sheet(), this.caret.row, this.caret.col);
      const raw = this.editing?.text ?? cell?.v ?? "";
      const fy = this.rect.y + 63;
      this.text(this.rect.x + 14, fy + 2, "inter:600:normal", 11, a1(this.caret.row, this.caret.col), hex(t.accentText));
      p.roundedRect(this.rect.x + 62, fy - 1, this.rect.w - 78, 17, 4, hex(t.bgElev));
      const shown = this.fitText("inter:400:normal", 11, raw, this.rect.w - 94);
      this.text(this.rect.x + 68, fy + 2, "inter:400:normal", 11, shown, hex(raw.startsWith("=") ? t.accentText : t.textDim));
    }
    if (this.status && this.time - this.statusT < 7) {
      const w = Math.min(this.rect.w - 30, this.measure("inter:400:normal", 10, this.status) + 16);
      p.roundedRect(this.rect.x + this.rect.w - w - 14, this.rect.y + 8, w, 18, 9, hex(t.accentSoft));
      this.text(this.rect.x + this.rect.w - w - 6, this.rect.y + 12, "inter:400:normal", 10,
        this.fitText("inter:400:normal", 10, this.status, w - 16), hex(t.accentText));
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
        const cell = getCell(sheet, r, c);
        const style = cell?.style;
        if (style?.bg) p.rect(x, y, w, h, style.bg);
        if (selected) p.rect(x, y, w, h, hex(t.selSoft));
        p.rect(x + w - 0.5, y, 1, h, hex(t.lineSoft));
        p.rect(x, y + h - 0.5, w, 1, hex(t.lineSoft));
        const editingThis = this.editing?.row === r && this.editing.col === c;
        const raw = editingThis ? this.editing!.text : cell?.v;
        if (!raw && !editingThis) continue;
        let shown = editingThis ? this.editing!.text : "";
        if (!editingThis) {
          const value = evaluateCell({ ...this.evalCtx(memo), memo }, r, c);
          shown = formatCellDisplay(value, style);
        }
        const face = this.faceFor(style);
        const size = style?.fontSize ?? DEFAULT_FONT;
        const color = style?.color ?? hex((raw ?? "").startsWith("=") && !editingThis ? t.accentText : t.text);
        const pad = 5;
        let tx = x + pad;
        const fitted = this.fitText(face, size, shown, w - pad * 2);
        const tw = this.measure(face, size, fitted);
        if (style?.align === "center") tx = x + Math.max(pad, (w - tw) / 2);
        else if (style?.align === "right" || (!style?.align && /^-?[\d$%,.]+$/.test(shown))) tx = x + w - tw - pad;
        const lineH = size * 1.22;
        const lines = fitted.split("\n");
        const maxLines = Math.max(1, Math.floor((h - 4) / lineH));
        const shownLines = lines.slice(0, maxLines);
        if (lines.length > maxLines && shownLines.length) {
          shownLines[shownLines.length - 1] = shownLines[shownLines.length - 1]!.replace(/.$/, "…");
        }
        const ty = y + Math.max(2, (h - shownLines.length * lineH) / 2);
        shownLines.forEach((lineText, li) => {
          const ly = ty + li * lineH;
          const lw = this.measure(face, size, lineText);
          let lx = tx;
          if (style?.align === "center") lx = x + Math.max(pad, (w - lw) / 2);
          else if (style?.align === "right" || (!style?.align && /^-?[\d$%,.]+$/.test(lineText))) lx = x + w - lw - pad;
          this.text(lx, ly, face, size, lineText, color);
          if (style?.underline) p.rect(lx, ly + size + 2, lw, 1, color);
          if (style?.strike) p.rect(lx, ly + size * 0.58, lw, 1, color);
          if (editingThis && li === shownLines.length - 1 && this.blinkT % 1 < BLINK_DUTY) {
            const upto = this.editing!.text.slice(0, this.editing!.pos);
            const caretLine = upto.split("\n").length - 1;
            if (caretLine === li) {
              const beforeCaret = upto.split("\n").pop() ?? "";
              const cw = this.measure(face, size, beforeCaret);
              p.rect(lx + cw + 1, ly - 1, 1.5, size + 4, hex(t.accent));
            }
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
      p.roundedRect(x + chart.w - 82, y + 5, 54, 16, 8, hex(t.bgHover));
      this.text(x + chart.w - 75, y + 8, "inter:500:normal", 9, chart.type.toUpperCase(), hex(t.textDim));
      p.roundedRect(x + chart.w - 23, y + 5, 18, 16, 8, hex(t.bgHover));
      this.text(x + chart.w - 17, y + 7, "inter:500:normal", 10, "×", hex(t.textDim));
      if (this.selectedChart === chart.id) {
        const border = hex(t.accent);
        p.rect(x, y, chart.w, 1.5, border);
        p.rect(x, y + chart.h - 1.5, chart.w, 1.5, border);
        p.rect(x, y, 1.5, chart.h, border);
        p.rect(x + chart.w - 1.5, y, 1.5, chart.h, border);
        p.roundedRect(x + chart.w - 10, y + chart.h - 10, 8, 8, 2, border);
      }
    });
  }

  private drawChartDocument(): void {
    const p = this.pass;
    const t = tokens(store.getState().theme);
    const doc = this.effectiveChartDoc();
    const x = this.rect.x + 28;
    const y = this.rect.y + 72;
    const w = Math.max(240, this.rect.w - 56);
    const h = Math.max(180, this.rect.h - 108);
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

  private drawTabs(): void {
    const p = this.pass;
    const t = tokens(store.getState().theme);
    const y = this.rect.y + this.rect.h - TAB_H;
    p.rect(this.rect.x, y, this.rect.w, TAB_H, hex(t.bgPanel));
    p.rect(this.rect.x, y, this.rect.w, 1, hex(t.lineSoft));
    let x = this.rect.x + 12;
    this.book.sheets.forEach((sheet, i) => {
      const active = i === this.book.activeSheet;
      const editing = this.tabEdit?.index === i ? this.tabEdit.text : null;
      const shown = this.fitText("inter:500:normal", 11, editing ?? sheet.name, 150);
      const w = Math.max(76, this.measure("inter:500:normal", 11, editing ?? sheet.name) + 28);
      p.roundedRect(x, y + 4, w, 22, 6, hex(active ? t.bgElev : t.bgHover));
      this.text(x + 10, y + 9, active ? "inter:600:normal" : "inter:500:normal", 11, shown, hex(active ? t.text : t.textDim));
      if (editing !== null && this.blinkOn) {
        const beforeCaret = editing.slice(0, this.tabEdit!.pos);
        p.rect(x + 10 + this.measure("inter:600:normal", 11, beforeCaret) + 1, y + 9, 1.5, 14, hex(t.accent));
      }
      x += w + 6;
    });
    p.roundedRect(x, y + 4, 34, 22, 6, hex(t.bgHover));
    this.text(x + 11, y + 8, "inter:500:normal", 13, "+", hex(t.textDim));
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
