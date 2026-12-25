// ============================================================================
// wb/surface.ts — infinite-canvas whiteboard, custom GPU surface.
//
// Excalidraw-class feature set:
//   tools: select, hand, pen, rect, diamond, ellipse, arrow, line, text,
//          sticky, eraser — with a lock toggle and one-shot tool return
//   selection: click, shift-click, marquee; groups act as one
//   manipulation: move (with snap guides), 8-handle resize, rotate, nudge
//   editing: bound labels on shapes, full caret/selection text editing
//   style: stroke/bg colors, solid/hachure/cross fills, dashed/dotted,
//          sloppiness, rounded edges, opacity — via the left props panel
//   lines/arrows: multi-point click-drawn segments, arrowheads both ends,
//          endpoint binding to shapes that tracks on move
//   history/clipboard: undo/redo, copy/cut/paste/duplicate, z-order
//   canvas: dot grid toggle, pan/zoom, zoom-to-fit, right-click menu
// ============================================================================

import type { ScreenUiCompositor, RendererModuleContext } from "@downdraft/engine/module/renderer-module";
import { GpuTextPass, type Rgba } from "../text/gpu-text";
import { RunCache } from "../text/run-cache";
import { TextAtlas } from "../text/atlas";
import { tokens } from "../app/theme";
import { newId, store } from "../app/store";
import {
  emptyWhiteboard, newWbItem, normalizeLinear, normalizeStroke, normalizeWbContent,
  normalizeWbItem, wbFontSize,
  type WbArrowhead, type WbConnectorRoute, type WbContent, type WbFont, type WbItem, type WbItemKind,
  type WbSpan, type WbSpanStyle,
} from "./model";
import {
  combineAABBs, frameOf, frameCenter, hitItem, eraserHits,
  resolvedPoints, rot, snapDelta, textFrame, unrot, faceFor,
  connectorBasePoints, pointAtPolylineFraction,
  type Frame,
} from "./geometry";
import {
  WbPainter, STROKE_COLORS, FILL_COLORS, PALETTE_ROWS, BASE_SWATCHES,
  hex, withAlpha,
} from "./draw";
import {
  commitSpans, connectorTextLayout, lineAtY, lineBaseX, lineForOff,
  offsetAtX, rangeAllHave, rangeAttr, richLayout, sliceSpans, spansOf,
  richSpansToWb, richStyleToWbPatch, textStartY,
  wbPatchToRichStyle, wbSpansToRich, xInLine,
  type SpanField,
} from "./richtext";
import { InlineRichTextEditor, type RichInlineStyle, type RichTextFormat } from "../text/rich-edit";
import { wbSvg, wbBounds } from "./svg";
import { WbImageCache, loadAsset, loadAssetBase64, saveImageAsset, saveAsset } from "./assets";
import { captureWebshot, normalizeWebUrl, webshotAvailable } from "./webshot";
import type { WebUiContext, WebUiViewHandle } from "@downdraft/engine/modules/webui";
import { wbVectorPdfBytes } from "./pdf";
import { cropRgba, pdfFromRgba } from "./raster";
import { clipboardGet, clipboardGetRich, clipboardSet, clipboardSetFile, clipboardSetImage } from "../app/clipboard";
import {
  INLINE_HIGHLIGHT_COLORS, INLINE_TEXT_COLORS, formatBarWidth,
  renderChoicePopover, renderFormatBar, renderTonePopover,
  type FormatBarTheme, type FormatButtonSpec,
} from "../text/format-toolbar";
import { encodePNG } from "@downdraft/platform-native";
import { getNativeHost } from "@downdraft/engine";
import { downdraft } from "@downdraft/engine/app/main";
import { openPageByTitle } from "../app/actions";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { downloadsDir } from "../app/downloads";
import { IS_ANDROID, textInputWindow } from "../app/ime";
import { parseInline, serializeInline } from "../editor/clipmd";
import { htmlToMarkdown } from "../editor/htmlmd";

// ── constants ────────────────────────────────────────────────────────────────

type Tool = "select" | "hand" | "pen" | "rect" | "diamond" | "ellipse" | "arrow" | "line" | "text" | "sticky" | "eraser" | "frame" | "web";

const TOOLS: { id: Tool; num: string }[] = [
  { id: "select", num: "1" },
  { id: "hand", num: "2" },
  { id: "rect", num: "3" },
  { id: "diamond", num: "4" },
  { id: "ellipse", num: "5" },
  { id: "arrow", num: "6" },
  { id: "line", num: "7" },
  { id: "pen", num: "8" },
  { id: "text", num: "9" },
  { id: "sticky", num: "0" },
  { id: "frame", num: "" },
  { id: "web", num: "" },
  { id: "eraser", num: "-" },
];

const TOOL_TIPS: Record<string, string> = {
  lock: "Lock tool",
  select: "Select (V)", hand: "Pan (H)", rect: "Rectangle (R)",
  diamond: "Diamond (D)", ellipse: "Ellipse (O)", arrow: "Arrow (A)",
  line: "Line (L)", pen: "Pen (P)", text: "Text (T)", sticky: "Sticky note (S)",
  eraser: "Eraser (E)", undo: "Undo (Ctrl+Z)", redo: "Redo (Ctrl+Shift+Z)",
  frame: "Frame (F) — group items into a clipped container",
  web: "Web embed (W) — webpage screenshot / live page",
  image: "Insert image (Ctrl+I)",
  grid: "Toggle grid", zout: "Zoom out", zin: "Zoom in",
  zlabel: "Reset zoom", zfit: "Zoom to fit",
};

const FONT_SIZES = [15, 20, 28, 38];
type FmtPopKind = "color" | "highlight" | "font" | "size";
type FmtValue = number | WbFont | undefined;
type WbMark = "b" | "i" | "u" | "s" | "m";
const LINK_EDIT_FS = 13;
const LINK_EDIT_H = 30;
const LINK_ICON_W = 18;
const CLOSED_KINDS: WbItemKind[] = ["rect", "diamond", "ellipse", "sticky"];
const LINEAR_KINDS: WbItemKind[] = ["line", "arrow"];
const GRID_SIZES = [10, 14, 22, 32, 48, 72, 110, 160];
/** Caret on-fraction of each 1s blink cycle — update() marks frames on the
 *  same transition render() draws, or an OFF window can go unpresented. */
const BLINK_DUTY = 0.55;

const isHighSurrogate = (c: number) => c >= 0xd800 && c <= 0xdbff;
const isLowSurrogate = (c: number) => c >= 0xdc00 && c <= 0xdfff;
/** Caret offsets are UTF-16 indices, but user-visible movement/deletion must
 *  keep astral codepoints atomic. */
function codepointLeft(text: string, off: number): number {
  const i = Math.max(0, Math.min(text.length, off));
  return i >= 2 && isLowSurrogate(text.charCodeAt(i - 1)) && isHighSurrogate(text.charCodeAt(i - 2)) ? i - 2 : Math.max(0, i - 1);
}
function codepointRight(text: string, off: number): number {
  const i = Math.max(0, Math.min(text.length, off));
  return i + 1 < text.length && isHighSurrogate(text.charCodeAt(i)) && isLowSurrogate(text.charCodeAt(i + 1)) ? i + 2 : Math.min(text.length, i + 1);
}

// ── drafts / edits ───────────────────────────────────────────────────────────

interface DraftState {
  kind: "pen" | "shape" | "linear" | "move" | "resize" | "rotate" | "marquee" | "pan" | "erase" | "slider" | "vertex" | "textsel";
  item?: WbItem;
  items0?: WbItem[];            // pre-drag snapshot (undo)
  startWX: number; startWY: number;
  sx0: number; sy0: number;
  moved: boolean;
  camStart?: { x: number; y: number };
  handle?: string;              // resize handle id
  resizeItems?: { it: WbItem; f: Frame }[];
  box0?: Frame;                 // pre-drag selection box (move/resize/rotate)
  angle0?: number;              // pointer angle at rotate start
  itemsAngle0?: number[];       // per-item angles for multi-rotate
  marqueeAdd?: boolean;
  eraseSet?: Set<string>;
  linearDragged?: boolean;
  vIdx?: number;                // dragged vertex index (vertex drafts)
  sliderId?: string;
  shift0?: boolean;
  moveBase?: Map<string, { x: number; y: number }>;
  /** textsel only — double/triple-click drags extend by words/lines, and
   *  selBase holds the initial multi-click range the drag unions against. */
  selMode?: "word" | "line";
  selBase?: { lo: number; hi: number };
}

interface WbEditSnap {
  text: string;
  spans?: WbSpan[];
  caret: number;
  anchor: number;
  pending: Partial<WbSpanStyle> | null;
}

interface WbEdit {
  itemId: string;
  field: "text" | "boundText" | "link";
  caret: number;
  anchor: number;
  isNew: boolean;
  /** Serialized text+spans at session start — the undo-diff baseline. */
  orig: string;
  /** Armed typing-style overrides (collapsed-caret format toggles). */
  pending: Partial<WbSpanStyle> | null;
  snapshot: WbItem[];
  undoText: WbEditSnap[];
  redoText: WbEditSnap[];
  histKind: string;
  histTime: number;
  typePos: number | null;
}

interface MenuEntry {
  label: string;
  key?: string;
  enabled: boolean;
  action?: () => void;
  submenu?: (MenuEntry | "sep")[];
}

type MenuRow = MenuEntry | "sep";

interface WbStyleSnapshot {
  color: number; fill: number; fillStyle: WbItem["fillStyle"];
  strokeStyle: WbItem["strokeStyle"]; roughness: number; round: boolean;
  rectCornerRadius: number; size: number; fontSize: number; opacity: number;
  font: WbItem["font"]; startArrow?: WbArrowhead; endArrow?: WbArrowhead;
  arrowRoute: WbConnectorRoute; cornerRadius: number; edgeJumps: boolean; flow: boolean;
}

interface UiRect { x: number; y: number; w: number; h: number }

// ── surface ──────────────────────────────────────────────────────────────────

export class WhiteboardSurface implements ScreenUiCompositor {
  order = -10;
  private pass: GpuTextPass;
  private cache: RunCache;
  private atlas: TextAtlas;
  private imgAtlas: TextAtlas;
  private imgCache: WbImageCache;
  private rect = { x: 0, y: 0, w: 0, h: 0 };
  private wb: WbContent = emptyWhiteboard();
  private unsubs: (() => void)[] = [];
  private disposed = false;
  private active = false;
  private imeArmed = false;

  private tool: Tool = "select";
  private toolLocked = false;
  private selected = new Set<string>();
  private draft: DraftState | null = null;
  private editing: WbEdit | null = null;
  private undoStack: WbItem[][] = [];
  private redoStack: WbItem[][] = [];
  private clipboard: WbItem[] = [];
  private spaceHeld = false;
  private menu: {
    x: number; y: number; entries: MenuRow[]; hover: number;
    /** Open cascading row index, or -1. */
    openSub: number;
    subHover: number;
  } | null = null;
  private snapGuide: { gx: number | null; gy: number | null } | null = null;
  private cursor = { x: 0, y: 0 };
  private lastClick = { t: 0, x: 0, y: 0 };
  /** Consecutive clicks near the same spot — 2 = word, 3+ = line select. */
  private clickN = 0;
  private pointerHeld = false;
  /** Deferred double-click: set on a select-tool pointerdown that lands within
   *  the dbl window; consumed on pointerup only if the press never dragged —
   *  so a quick click-then-drag always moves/marquees instead of editing. */
  private pendingDbl: { wx: number; wy: number } | null = null;
  private blinkT = 0;
  private time = 0;
  private lastTickMs = 0;
  private pendingChars: { ch: string; t: number }[] = [];
  /** While exporting: suppress chrome (toolbar/panels/selection/ports/grid)
   *  so a captured frame contains only the board contents. */
  private exportClean = false;
  /** Optional item-id subset for selection-only raster exports. */
  private exportIds: Set<string> | null = null;
  /** Frame-capture exports share the live camera/canvas; serialize them. */
  private exportBusy = false;
  private toast: { text: string; t: number } | null = null;
  /** Engine damage-gate mark for mutations that don't ride a store/input
   *  wake — set in dirty() and the setters below. */
  private framePending = true;
  private blinkOn = true;
  private lastAnim = false;

  /** Defaults applied to newly drawn items (updated by the props panel). */
  private style = {
    color: 0, fill: -1, fillStyle: "hachure" as WbItem["fillStyle"],
    strokeStyle: "solid" as WbItem["strokeStyle"], roughness: 1,
    round: false, rectCornerRadius: 10, size: 2.5, fontSize: 20, opacity: 1,
    font: "hand" as WbItem["font"], endArrow: "arrow" as WbArrowhead,
    arrowRoute: "bezier" as WbConnectorRoute, cornerRadius: 14,
    edgeJumps: true, flow: false,
  };
  /** In-memory object style copied with Ctrl+Alt+C (Excalidraw-style). */
  private copiedStyle: WbStyleSnapshot | null = null;

  // ── frames + web embeds ──
  /** Live (interactive) web embed — at most one at a time, Excalidraw-style.
   *  The browser panel composites screen-space above the canvas; while it
   *  exists the static snapshot under it is suppressed in drawItem. */
  private liveWeb: { itemId: string; handle: WebUiViewHandle; rectKey: string } | null = null;
  /** Web embeds with a capture in flight — shows the placeholder until the
   *  snapshot asset lands. Keys are item ids. */
  private webCapturing = new Map<string, number>();
  /** Engine webui context (null when no browser backend is staged). */
  private webui: WebUiContext | null = null;

  // Clickable UI regions rebuilt per frame.
  private toolRects: { id: string; r: UiRect }[] = [];
  private propRects: { id: string; value: string; r: UiRect }[] = [];
  private zoomRects: { id: string; r: UiRect }[] = [];
  private menuRect: UiRect | null = null;
  private subMenuRect: UiRect | null = null;
  private linkEditRect: UiRect | null = null;
  /** In-text format toolbar (over a text selection while editing). */
  private fmtBar: UiRect | null = null;
  private fmtBtns: { id: string; r: UiRect }[] = [];
  private fmtPopKind: FmtPopKind | null = null;
  private fmtPop: { kind: FmtPopKind; rect: UiRect;
    cells: { v: FmtValue; r: UiRect }[] } | null = null;
  /** Last in-edit copy/cut — repasting its text restores the span styles. */
  private lastTextClip: { text: string; spans: WbSpan[] } | null = null;
  private panelRect: UiRect | null = null;
  private handleRects: { id: string; x: number; y: number }[] = [];
  private toolbarRect: UiRect | null = null;
  /** Expanded color palette popover opened from a props-panel swatch row —
   *  anchorY is the source row's y so the grid sits beside it. */
  private palettePop: { kind: "stroke" | "fill"; anchorY: number } | null = null;
  private paletteSwatches: { idx: number; r: UiRect }[] = [];

  onChange: ((c: WbContent) => void) | null = null;

  constructor(private ctx: RendererModuleContext, sharedCache?: RunCache, webui?: WebUiContext | null) {
    this.webui = webui ?? null;
    const device = ctx.getDevice();
    this.pass = new GpuTextPass(device, ctx.getFormat());
    this.cache = sharedCache ?? new RunCache(new TextAtlas(device, 2048));
    this.atlas = this.cache.atlas!;
    // Images get their own (larger) atlas so photos don't evict glyph runs.
    const imgSize = Math.min(4096, device.limits?.maxTextureDimension2D ?? 4096);
    this.imgAtlas = new TextAtlas(device, imgSize);
    this.imgCache = new WbImageCache(this.imgAtlas);
    this.installInput();
  }

  private syncAndroidTextInput(reRequest = false): void {
    if (!IS_ANDROID) return;
    const nw = textInputWindow();
    const want = this.active && this.editing !== null;
    if (want) {
      if (!this.imeArmed && nw?.startTextInput) {
        nw.startTextInput();
        this.imeArmed = true;
      } else if (reRequest) {
        nw?.requestTextInput?.();
      }
    } else if (this.imeArmed && nw?.stopTextInput) {
      nw.stopTextInput();
      this.imeArmed = false;
    }
  }

  setActive(a: boolean): void {
    if (this.active === a) return;
    this.active = a;
    if (!a) {
      this.commitEdit();
      this.draft = null;
      this.menu = null;
      this.palettePop = null;
      void this.deactivateWeb();
    }
    this.syncAndroidTextInput();
    this.framePending = true;
  }

  /** Buffer px per logical px — set by setRect; converts input + projection. */
  private dpr = 1;

  setRect(r: { x: number; y: number; w: number; h: number }, dpr = 1): void {
    this.dpr = dpr;
    // All surface math is logical px; the caller's rect is buffer px.
    this.rect = { x: r.x / dpr, y: r.y / dpr, w: r.w / dpr, h: r.h / dpr };
    this.framePending = true;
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

  setContent(c: WbContent | null): void {
    void this.deactivateWeb();
    this.webCapturing.clear();
    this.wb = normalizeWbContent(c) ?? emptyWhiteboard();
    this.editing = null;
    this.syncAndroidTextInput();
    this.draft = null;
    this.menu = null;
    this.selected.clear();
    this.undoStack = [];
    this.redoStack = [];
  }

  getContent(): WbContent {
    return this.wb;
  }

  /** Introspection for the MCP harness. */
  debugState(): Record<string, unknown> {
    return {
      items: this.wb.items.length,
      kinds: this.wb.items.map((i) => i.kind),
      detail: this.wb.items.map((i) => ({
        id: i.id, kind: i.kind,
        x: Math.round(i.x), y: Math.round(i.y),
        w: Math.round(i.w), h: Math.round(i.h),
        angle: +i.angle.toFixed(3),
        fill: i.fill, fillStyle: i.fillStyle, strokeStyle: i.strokeStyle,
        roughness: i.roughness, opacity: i.opacity, size: i.size,
        startArrow: i.startArrow, endArrow: i.endArrow,
        arrowRoute: i.arrowRoute, cornerRadius: i.cornerRadius,
        edgeJumps: i.edgeJumps, flow: i.flow, rectCornerRadius: i.rectCornerRadius,
        font: i.font, fontSize: i.fontSize, nPoints: i.points ? i.points.length / 2 : undefined,
        points: i.points?.map((v) => +v.toFixed(2)),
        text: i.text, boundText: i.boundText, group: i.group, frameId: i.frameId, asset: i.asset,
        bindStart: i.bindStart, bindEnd: i.bindEnd, link: i.link,
        spans: i.spans, boundSpans: i.boundSpans,
      })),
      cam: this.wb.cam,
      active: this.active,
      tool: this.tool,
      draft: this.draft?.kind ?? null,
      held: this.pointerHeld,
      selMode: this.draft?.selMode ?? null,
      handles: this.handleRects.map((h) => ({ id: h.id, x: Math.round(h.x), y: Math.round(h.y) })),
      vertexHandles: this.vertexHandles().map((v) => ({ idx: v.idx, x: Math.round(v.x), y: Math.round(v.y), mid: v.mid })),
      ports: (() => {
        const host = this.portHostAtCursor();
        return host ? this.portsOf(host).map((p) => ({ x: Math.round(this.w2sX(p.x)), y: Math.round(this.w2sY(p.y)) })) : [];
      })(),
      selected: [...this.selected],
      editing: this.editing ? { itemId: this.editing.itemId, field: this.editing.field,
        caret: this.editing.caret, anchor: this.editing.anchor,
        pending: this.editing.pending ?? null,
        undoText: this.editing.undoText.length, redoText: this.editing.redoText.length } : null,
      undoDepth: this.undoStack.length,
      redoDepth: this.redoStack.length,
      grid: this.wbGrid,
      gridSize: this.gridSize,
      ui: {
        toolbar: this.toolbarRect,
        tools: this.toolRects,
        panel: this.panelRect,
        props: this.propRects,
        zoom: this.zoomRects,
        fmtBar: this.fmtBar,
      },
      menu: this.menu ? {
        hover: this.menu.hover, openSub: this.menu.openSub, subHover: this.menu.subHover,
        rect: this.menuRect, subRect: this.subMenuRect,
        entries: this.menu.entries.map(e => e === "sep" ? "sep" : ({
          label: e.label, key: e.key, enabled: e.enabled,
          submenu: e.submenu?.map(s => s === "sep" ? "sep" : ({ label: s.label, key: s.key, enabled: s.enabled })),
        })),
      } : null,
    };
  }

  private dirty(): void {
    this.framePending = true;
    this.onChange?.(this.wb);
  }

  // ── transforms ────────────────────────────────────────────────────────────

  private w2sX(wx: number): number {
    return this.rect.x + (wx - this.wb.cam.x) * this.wb.cam.zoom;
  }
  private w2sY(wy: number): number {
    return this.rect.y + (wy - this.wb.cam.y) * this.wb.cam.zoom;
  }
  private s2wX(sx: number): number {
    return (sx - this.rect.x) / this.wb.cam.zoom + this.wb.cam.x;
  }
  private s2wY(sy: number): number {
    return (sy - this.rect.y) / this.wb.cam.zoom + this.wb.cam.y;
  }
  private painter(): WbPainter {
    const z = this.wb.cam.zoom;
    return new WbPainter({
      pass: this.pass, cache: this.cache, atlas: this.atlas,
      theme: tokens(store.getState().theme),
      images: (a) => this.imgCache?.getRegion(a) ?? null,
      w2sX: (x) => this.w2sX(x), w2sY: (y) => this.w2sY(y), zoom: z,
      pixelScale: this.dpr,
      time: this.time,
      // Visible world rect (+ the same 40px margin as the item cull) — lets
      // hachure bound its sweep to on-screen lines.
      view: { x: this.wb.cam.x - 40, y: this.wb.cam.y - 40,
        w: this.rect.w / z + 80, h: this.rect.h / z + 80 },
    });
  }
  private get measure() {
    const p = this.painter();
    return p.measure;
  }
  private get wbGrid(): boolean {
    return this.wb.grid !== false;
  }
  /** Grid spacing in world px — drives both the dot grid and snapping. */
  private get gridSize(): number {
    const g = this.wb.gridSize;
    return g && g >= 4 && g <= 512 ? g : 22;
  }

  // ── history ────────────────────────────────────────────────────────────────

  private cloneItems(): WbItem[] {
    return JSON.parse(JSON.stringify(this.wb.items)) as WbItem[];
  }

  /** Push a snapshot of the CURRENT items before mutating. Pass an explicit
   *  pre-state when the mutation already happened over a drag. */
  private pushUndo(pre?: WbItem[]): void {
    this.undoStack.push(pre ? JSON.parse(JSON.stringify(pre)) as WbItem[] : this.cloneItems());
    if (this.undoStack.length > 200) this.undoStack.shift();
    this.redoStack.length = 0;
  }

  private undo(): void {
    this.commitEdit();
    const s = this.undoStack.pop();
    if (!s) return;
    this.redoStack.push(this.cloneItems());
    this.wb.items = s;
    this.pruneSelection();
    this.dirty();
  }

  private redo(): void {
    this.commitEdit();
    const s = this.redoStack.pop();
    if (!s) return;
    this.undoStack.push(this.cloneItems());
    this.wb.items = s;
    this.pruneSelection();
    this.dirty();
  }

  // ── selection helpers ───────────────────────────────────────────────────────

  private pruneSelection(): void {
    const ids = new Set(this.wb.items.map((i) => i.id));
    this.selected.forEach(id => { if (!ids.has(id)) this.selected.delete(id); });
    this.wb.items.forEach(it => {
      if (it.frameId && !ids.has(it.frameId)) it.frameId = undefined;
    });
    if (this.liveWeb && !ids.has(this.liveWeb.itemId)) void this.deactivateWeb();
  }

  /** Selected items, expanded to include group-mates and frame children. */
  private selectionItems(): WbItem[] {
    if (this.selected.size === 0) return [];
    const groups = new Set<string>();
    const frames = new Set<string>();
    this.wb.items.forEach(it => {
      if (!this.selected.has(it.id)) return;
      if (it.group) groups.add(it.group!);
      if (it.kind === "frame") frames.add(it.id);
    });
    return this.wb.items.filter((i) => this.selected.has(i.id) ||
      (i.group && groups.has(i.group)) ||
      (i.frameId && frames.has(i.frameId)));
  }

  private hitAt(wx: number, wy: number, tol = 6): WbItem | null {
    for (let i = this.wb.items.length - 1; i >= 0; i--) {
      const it = this.wb.items[i]!;
      // Frame children can't be hit outside their frame's clip region
      // (they aren't painted there either). Connectors cross freely.
      if (it.frameId && it.kind !== "line" && it.kind !== "arrow") {
        const host = this.frameHostOf(it);
        if (host) {
          const hf = frameOf(host, this.measure);
          if (wx < hf.x || wx > hf.x + hf.w || wy < hf.y || wy > hf.y + hf.h) continue;
        }
      }
      if (it.kind === "frame") {
        if (this.frameHitAt(it, wx, wy, tol)) return it;
        continue;
      }
      const pickTol = it.kind === "ellipse" && it.fill < 0 ? 2 : tol;
      if ((it.kind === "line" || it.kind === "arrow") && it.boundText) {
        const lf = connectorTextLayout(it, this.wb.items, this.measure, this.wb.cam.zoom).frame;
        const f0 = frameOf(it, this.measure);
        const c0 = frameCenter(f0);
        const p = it.angle ? unrot(wx, wy, c0.x, c0.y, it.angle) : { x: wx, y: wy };
        if (p.x >= lf.x && p.x <= lf.x + lf.w && p.y >= lf.y && p.y <= lf.y + lf.h) return it;
      }
      if (hitItem(it, wx, wy, pickTol / this.wb.cam.zoom, this.measure, this.wb.items, this.wb.cam.zoom)) return it;
    }
    return null;
  }

  /** Geometric interior test for bindable containers — used by double-click
   *  text binding, where Excalidraw binds even inside unfilled shapes that a
   *  stroke-hit would miss. */
  private containerAt(wx: number, wy: number): WbItem | null {
    for (let i = this.wb.items.length - 1; i >= 0; i--) {
      const it = this.wb.items[i]!;
      if (it.kind !== "rect" && it.kind !== "ellipse" && it.kind !== "diamond") continue;
      const f = frameOf(it, this.measure);
      const c = frameCenter(f);
      const p = it.angle ? unrot(wx, wy, c.x, c.y, it.angle) : { x: wx, y: wy };
      if (it.kind === "ellipse") {
        const nx = (p.x - c.x) / Math.max(1, f.w / 2), ny = (p.y - c.y) / Math.max(1, f.h / 2);
        if (nx * nx + ny * ny <= 1) return it;
      } else if (p.x >= f.x && p.x <= f.x + f.w && p.y >= f.y && p.y <= f.y + f.h) return it;
    }
    return null;
  }

  /** Selection box: single item → its (possibly rotated) frame; multi →
   *  combined axis-aligned bounds. */
  private selectionBox(): { f: Frame; angle: number } | null {
    let sel = this.selectionItems();
    if (sel.length === 0) return null;
    // A lone selected frame manipulates as itself — resizing a frame must not
    // scale its children, and the handles belong on the frame's own rect.
    if (this.selected.size === 1) {
      const only = this.wb.items.find((i) => this.selected.has(i.id));
      if (only?.kind === "frame") sel = [only];
    }
    if (sel.length === 1) return { f: this.localFrame(sel[0]!), angle: sel[0]!.angle };
    // Multi-select box is axis-aligned — aabbOf already resolves bound
    // connector endpoints and applies rotation.
    return { f: combineAABBs(sel.map((i) => this.aabbOf(i))), angle: 0 };
  }

  // ── input ──────────────────────────────────────────────────────────────────

  private installInput(): void {
    const bus = this.ctx.getInputBus();
    const inCanvas = (x: number, y: number) =>
      this.active && x >= this.rect.x && y >= this.rect.y &&
      x <= this.rect.x + this.rect.w && y <= this.rect.y + this.rect.h;
    const hit = (r: UiRect | null, x: number, y: number) =>
      !!r && x >= r.x && x <= r.x + r.w && y >= r.y && y <= r.y + r.h;

    this.unsubs.push(bus.onPointerDown((e, ctrl) => {
      e = this.loc(e);
      this.pointerHeld = true;
      if (!this.active) return;
      if (!inCanvas(e.clientX, e.clientY)) return;

      // Context menu first — clicks inside pick an entry, outside dismiss.
      if (this.menu) {
        ctrl.stopPropagation();
        const m = this.menu;
        const activate = (ent: MenuRow | null): void => {
          if (!ent || ent === "sep" || !ent.enabled) return;
          ent.action?.();
        };
        if (hit(this.subMenuRect, e.clientX, e.clientY)) {
          const parent = m.openSub >= 0 ? m.entries[m.openSub] : null;
          const rows = parent && parent !== "sep" ? parent.submenu : undefined;
          const idx = rows ? this.menuIndexAt(rows, this.subMenuRect, e.clientY) : -1;
          activate(rows && idx >= 0 ? rows[idx]! : null);
        } else if (hit(this.menuRect, e.clientX, e.clientY)) {
          const idx = this.menuIndexAt(m.entries, this.menuRect, e.clientY);
          const ent = idx >= 0 ? m.entries[idx]! : null;
          if (ent && ent !== "sep" && ent.enabled && ent.submenu) {
            m.openSub = idx;
            m.hover = idx;
            m.subHover = -1;
            return;
          }
          activate(ent);
        }
        this.menu = null;
        this.subMenuRect = null;
        return;
      }

      // Palette popover — a swatch click applies it; anything else dismisses.
      if (this.palettePop) {
        ctrl.stopPropagation();
        const sw = this.paletteSwatches.find(s => hit(s.r, e.clientX, e.clientY));
        if (sw) this.applyProp(this.palettePop.kind, String(sw.idx));
        this.palettePop = null;
        return;
      }

      // Format toolbar — applying a mark must not move the caret/commit.
      if (this.fmtPop && hit(this.fmtPop.rect, e.clientX, e.clientY)) {
        ctrl.stopPropagation();
        const pop = this.fmtPop;
        const cell = pop.cells.find(c => hit(c.r, e.clientX, e.clientY));
        if (cell) {
          this.applySpanAttr(
            pop.kind === "color" ? "c" : pop.kind === "highlight" ? "h" : pop.kind === "font" ? "f" : "px",
            cell.v);
          this.fmtPopKind = null;
        }
        return;
      }
      if (this.fmtPop) this.fmtPopKind = null;
      if (this.fmtBar && hit(this.fmtBar, e.clientX, e.clientY)) {
        ctrl.stopPropagation();
        const b = this.fmtBtns.find(b => hit(b.r, e.clientX, e.clientY));
        if (b) this.onFmtBtn(b.id);
        return;
      }

      // Floating UI islands.
      if (hit(this.toolbarRect, e.clientX, e.clientY)) {
        ctrl.stopPropagation();
        const t = this.toolRects.find(t => hit(t.r, e.clientX, e.clientY));
        if (t) this.onToolbarClick(t.id);
        return;
      }
      if (this.panelRect && hit(this.panelRect, e.clientX, e.clientY)) {
        ctrl.stopPropagation();
        const pr = this.propRects.find(pr => hit(pr.r, e.clientX, e.clientY));
        if (pr) this.onPropClick(pr.id, pr.value, pr.r, e.clientX);
        return;
      }
      const zr = this.zoomRects.find(zr => hit(zr.r, e.clientX, e.clientY));
      if (zr) {
        ctrl.stopPropagation();
        this.onZoomClick(zr.id);
        return;
      }

      // Editing session — click away commits; click inside keeps editing.
      if (this.editing) {
        const it = this.wb.items.find((i) => i.id === this.editing!.itemId);
        const wx0 = this.s2wX(e.clientX), wy0 = this.s2wY(e.clientY);
        let inside = false;
        if (it && e.button === 0) {
          if (this.editing!.field === "link") {
            inside = hit(this.linkEditRect, e.clientX, e.clientY);
          } else if (this.editing!.field === "boundText") {
            const f = frameOf(it, this.measure);
            const c = frameCenter(f);
            const p = it.angle ? unrot(wx0, wy0, c.x, c.y, it.angle) : { x: wx0, y: wy0 };
            inside = p.x >= f.x - 8 && p.x <= f.x + f.w + 8 && p.y >= f.y - 8 && p.y <= f.y + f.h + 8;
          } else {
            inside = hitItem(it, wx0, wy0, 8 / this.wb.cam.zoom, this.measure, this.wb.items, this.wb.cam.zoom);
          }
        }
        if (inside) {
          this.syncAndroidTextInput(true);
          const now = performance.now();
          const near = Math.hypot(e.clientX - this.lastClick.x, e.clientY - this.lastClick.y) < 8;
          this.clickN = near && now - this.lastClick.t < 400 ? this.clickN + 1 : 1;
          this.lastClick = { t: now, x: e.clientX, y: e.clientY };
          const ed = this.editing!;
          if (ed.field === "link") this.linkClickToCaret(e.clientX, e.shiftKey);
          else this.clickToCaret(it!, e.clientX, e.clientY, e.shiftKey);
          // Multi-click: 2 = word, 3+ = whole line. The drag that follows
          // keeps the same granularity (browser-style word/line select).
          let selMode: DraftState["selMode"];
          if (this.clickN >= 2 && !e.shiftKey) {
            if (this.clickN === 2) {
              this.selectEditWord();
              if (ed.field !== "link") selMode = "word";
            } else if (ed.field === "link") {
              ed.anchor = 0; ed.caret = this.editText().length;
            } else {
              this.selectEditLine(it!);
              selMode = "line";
            }
          }
          // Drag-to-select: pointermove extends the anchor→caret range.
          this.draft = {
            kind: "textsel", startWX: wx0, startWY: wy0, sx0: e.clientX, sy0: e.clientY, moved: false,
            selMode,
            selBase: selMode ? { lo: Math.min(ed.anchor, ed.caret), hi: Math.max(ed.anchor, ed.caret) } : undefined,
          };
          ctrl.stopPropagation();
          return;
        }
        this.commitEdit();
      }

      const wx = this.s2wX(e.clientX);
      const wy = this.s2wY(e.clientY);
      // Live web embed active: clicks over its panel are consumed by the
      // webui module upstream, so reaching this handler means the press
      // landed outside — the Excalidraw deactivation gesture.
      if (this.liveWeb) void this.deactivateWeb();
      // Middle button always pans; right button opens the context menu.
      if (e.button === 1 || this.spaceHeld || this.tool === "hand") {
        if (e.button !== 2) {
          ctrl.stopPropagation();
          this.draft = { kind: "pan", startWX: wx, startWY: wy, sx0: e.clientX, sy0: e.clientY, moved: false, camStart: { x: this.wb.cam.x, y: this.wb.cam.y } };
          return;
        }
      }
      if (e.button === 2) {
        ctrl.stopPropagation();
        this.openMenu(e.clientX, e.clientY, wx, wy);
        return;
      }

      ctrl.stopPropagation();
      // Double-click detection.
      const now = performance.now();
      const near = Math.hypot(e.clientX - this.lastClick.x, e.clientY - this.lastClick.y) < 8;
      this.clickN = near && now - this.lastClick.t < 400 ? this.clickN + 1 : 1;
      const dbl = this.clickN >= 2;
      this.lastClick = { t: now, x: e.clientX, y: e.clientY };
      this.pendingDbl = null;
      if (dbl && this.draft?.kind === "linear") { this.finishLinear(); return; }

      switch (this.tool) {
        case "pen": {
          const item = this.newItem("stroke", wx, wy);
          item.points = [0, 0];
          this.draft = { kind: "pen", item, startWX: wx, startWY: wy, sx0: e.clientX, sy0: e.clientY, moved: false };
          break;
        }
        case "rect":
        case "diamond":
        case "ellipse":
        case "frame":
        case "web": {
          let ax = wx, ay = wy;
          if (this.wbGrid && !e.altKey) {
            const g = this.gridSize;
            ax = Math.round(ax / g) * g;
            ay = Math.round(ay / g) * g;
          }
          const item = this.newItem(this.tool, ax, ay);
          if (this.tool === "frame") {
            item.fill = -1;
            item.roughness = 0;
            item.text = `Frame ${this.wb.items.filter((i) => i.kind === "frame").length + 1}`;
          } else if (this.tool === "web") {
            item.fill = -1;
            item.roughness = 0;
          }
          this.draft = { kind: "shape", item, startWX: ax, startWY: ay, sx0: e.clientX, sy0: e.clientY, moved: false, shift0: e.shiftKey };
          break;
        }
        case "arrow":
        case "line": {
          // Connection port under the cursor → drag out a bound connector.
          if (!this.draft) {
            const port = this.portAt(wx, wy);
            if (port) { this.startConnector(port, wx, wy, e); return; }
          }
          if (this.draft?.kind === "linear" && this.draft.item) {
            // Extend the multi-point element with another vertex.
            const p = this.linearPoint(wx, wy, e.shiftKey);
            this.draft.item.points!.push(p.x - this.draft.item.x, p.y - this.draft.item.y);
            normalizeLinear(this.draft.item);
            return;
          }
          const item = this.newItem(this.tool, wx, wy);
          item.points = [0, 0];
          this.draft = { kind: "linear", item, startWX: wx, startWY: wy, sx0: e.clientX, sy0: e.clientY, moved: false, linearDragged: false };
          break;
        }
        case "text": {
          const it = this.hitAt(wx, wy, 4);
          if (it && (it.kind === "text" || it.kind === "sticky")) this.openEditFor(it);
          else {
            // Click inside a container binds the text to it (Excalidraw).
            const host = this.containerAt(wx, wy);
            if (host) this.openEditFor(host);
            else this.spawnText(wx, wy);
          }
          break;
        }
        case "sticky": {
          const snapshot = this.cloneItems();
          const item = this.newItem("sticky", wx - 105, wy - 100);
          item.w = 210; item.h = 200; item.text = ""; item.font = "inter";
          this.wb.items.push(item);
          this.syncFrameMembership();
          this.openEdit(item, "text", 0, true, snapshot);
          this.toolAfterDraw();
          this.dirty();
          break;
        }
        case "eraser": {
          this.draft = { kind: "erase", items0: this.cloneItems(), startWX: wx, startWY: wy, sx0: e.clientX, sy0: e.clientY, moved: false, eraseSet: new Set() };
          this.eraseAt(wx, wy);
          break;
        }
        case "select":
        default: {
          // Vertex handles on a selected line/arrow — drag to reshape or
          // re-bind an endpoint onto another shape.
          const vi = this.vertexAt(e.clientX, e.clientY);
          if (vi >= 0) {
            const it = this.selectionItems()[0]!;
            this.startVertexDrag(it, vi, e);
            return;
          }
          // Handles of the current selection win over item picking.
          const h = this.handleAt(e.clientX, e.clientY);
          if (h) {
            let sel = this.selectionItems();
            if (this.selected.size === 1) {
              const only = this.wb.items.find((i) => this.selected.has(i.id));
              if (only?.kind === "frame") sel = [only];
            }
            const box = this.selectionBox();
            if (!box) break;
            if (h === "rot") {
              const c = frameCenter(box.f);
              this.draft = {
                kind: "rotate", items0: this.cloneItems(), box0: box.f,
                angle0: Math.atan2(wy - c.y, wx - c.x),
                itemsAngle0: sel.map((i) => i.angle),
                resizeItems: sel.map((it) => ({ it, f: frameOf(it, this.measure) })),
                startWX: wx, startWY: wy, sx0: e.clientX, sy0: e.clientY, moved: false,
              };
            } else {
              this.draft = {
                kind: "resize", items0: this.cloneItems(), handle: h, box0: box.f,
                resizeItems: sel.map((it) => ({ it, f: frameOf(it, this.measure) })),
                startWX: wx, startWY: wy, sx0: e.clientX, sy0: e.clientY, moved: false, shift0: e.shiftKey,
              };
            }
            return;
          }
          // Drawio-style ports win over plain selection — they're visible on
          // hover, so a press on a port means "connect", not "select".
          const port = this.portAt(wx, wy);
          if (port) { this.startConnector(port, wx, wy, e); return; }
          const it = this.hitAt(wx, wy);
          // Ctrl/Cmd+click a linked item follows the link instead of moving it.
          if (it && it.link && (e.ctrlKey || e.metaKey)) { this.followLink(it.link); return; }
          if (it) {
            // Click selects (shift toggles); groups come along.
            const mates = new Set(it.group
              ? this.wb.items.filter((g) => g.group === it.group).map((g) => g.id)
              : [it.id]);
            if (e.shiftKey) {
              const allIn = [...mates].every((id) => this.selected.has(id));
              mates.forEach(id => {
                if (allIn) this.selected.delete(id);
                else this.selected.add(id);
              });
            } else if (!this.selected.has(it.id) || this.selectionItems().length > 1) {
              this.selected = mates;
            }
            this.draft = {
              kind: "move", items0: this.cloneItems(), startWX: wx, startWY: wy,
              sx0: e.clientX, sy0: e.clientY, moved: false,
            };
            this.pendingDbl = dbl ? { wx, wy } : null;
          } else {
            if (!e.shiftKey) this.selected.clear();
            this.draft = {
              kind: "marquee", marqueeAdd: e.shiftKey, startWX: wx, startWY: wy,
              sx0: e.clientX, sy0: e.clientY, moved: false,
            };
            this.pendingDbl = dbl ? { wx, wy } : null;
          }
          break;
        }
      }
    }, 55));

    this.unsubs.push(bus.onPointerMove((e) => {
      e = this.loc(e);
      this.cursor = { x: e.clientX, y: e.clientY };
      if (!this.active) return;
      if (this.menu) {
        const m = this.menu;
        if (hit(this.subMenuRect, e.clientX, e.clientY)) {
          const parent = m.openSub >= 0 ? m.entries[m.openSub] : null;
          const rows = parent && parent !== "sep" ? parent.submenu : undefined;
          m.subHover = rows ? this.menuIndexAt(rows, this.subMenuRect, e.clientY) : -1;
        } else if (hit(this.menuRect, e.clientX, e.clientY)) {
          const idx = this.menuIndexAt(m.entries, this.menuRect, e.clientY);
          const ent = idx >= 0 ? m.entries[idx]! : null;
          m.hover = idx;
          m.subHover = -1;
          m.openSub = ent && ent !== "sep" && ent.enabled && ent.submenu ? idx : -1;
        } else {
          m.hover = -1;
          m.subHover = -1;
        }
      }
      const d = this.draft;
      if (!d) return;
      // Hover moves (pointer up) only feed the cursor/ghost — they must not
      // advance a draft, or a click-mode multi-point line counts the move to
      // the next vertex as a "drag" and finishes early. (Track held state
      // ourselves: synthetic harness moves report buttons=0 mid-drag.)
      if (!this.pointerHeld) return;
      const wx = this.s2wX(e.clientX);
      const wy = this.s2wY(e.clientY);
      const z = this.wb.cam.zoom;
      if (Math.hypot(e.clientX - d.sx0, e.clientY - d.sy0) > 3) d.moved = true;

      switch (d.kind) {
        case "pen": {
          const pts = d.item!.points!;
          const lx = d.item!.x + pts[pts.length - 2]!;
          const ly = d.item!.y + pts[pts.length - 1]!;
          if (Math.hypot(wx - lx, wy - ly) > 1.2 / z) pts.push(wx - d.item!.x, wy - d.item!.y);
          break;
        }
        case "shape": {
          const it = d.item!;
          let px = wx, py = wy;
          if (this.wbGrid && !e.altKey) {
            const g = this.gridSize;
            px = Math.round(px / g) * g;
            py = Math.round(py / g) * g;
          }
          let w = px - d.startWX, h = py - d.startWY;
          if (e.shiftKey) {
            const m = Math.max(Math.abs(w), Math.abs(h));
            w = Math.sign(w || 1) * m; h = Math.sign(h || 1) * m;
          }
          it.w = w; it.h = h;
          break;
        }
        case "linear": {
          if (d.moved) d.linearDragged = true;
          break;
        }
        case "move": {
          if (!d.moved) break;
          const sel = this.selectionItems();
          // Pin base positions + the pre-drag box once. Snapping must be
          // measured against the unmoved box — recomputing it from the
          // already-moved items feeds prior deltas back into the snap and
          // the dragged item oscillates between snap points.
          if (!d.moveBase) {
            d.moveBase = new Map(sel.map((i) => [i.id, { x: i.x, y: i.y }]));
            const b = this.selectionBox();
            d.box0 = b ? { ...b.f } : undefined;
          }
          let dx = wx - d.startWX, dy = wy - d.startWY;
          if (sel.length && !e.altKey && d.box0) {
            const f0 = d.box0;
            if (this.wbGrid) {
              // Grid on → snap the dragged box's origin to grid lines.
              const g = this.gridSize;
              dx += Math.round((f0.x + dx) / g) * g - (f0.x + dx);
              dy += Math.round((f0.y + dy) / g) * g - (f0.y + dy);
              this.snapGuide = null;
            } else {
              const drag = { x: f0.x + dx, y: f0.y + dy, w: f0.w, h: f0.h };
              const others = this.wb.items.filter((i) => !sel.includes(i))
                .map((i) => this.aabbOf(i));
              const s = snapDelta(drag, others, 6 / z);
              dx += s.dx; dy += s.dy;
              this.snapGuide = (s.gx !== null || s.gy !== null) ? { gx: s.gx, gy: s.gy } : null;
            }
          }
          sel.forEach(it => {
            const b = d.moveBase!.get(it.id)!;
            it.x = b.x + dx;
            it.y = b.y + dy;
          });
          break;
        }
        case "resize": this.resizeMove(wx, wy, e.shiftKey, e.altKey); break;
        case "rotate": this.rotateMove(wx, wy, e.shiftKey); break;
        case "vertex": {
          const it = d.item!;
          const pts = it.points!;
          const f = frameOf(it, this.measure);
          const c = frameCenter(f);
          const l = it.angle ? unrot(wx, wy, c.x, c.y, it.angle) : { x: wx, y: wy };
          if (this.wbGrid && !it.angle && !e.altKey) {
            const g = this.gridSize;
            l.x = Math.round(l.x / g) * g;
            l.y = Math.round(l.y / g) * g;
          }
          pts[d.vIdx! * 2] = l.x - it.x;
          pts[d.vIdx! * 2 + 1] = l.y - it.y;
          break;
        }
        case "marquee": break;
        case "textsel": {
          const it = this.editItem();
          if (!this.editing || !it) break;
          if (this.editing.field === "link") this.linkClickToCaret(e.clientX, true);
          else this.dragSelTo(it, e.clientX, e.clientY, d);
          this.dirty();
          break;
        }
        case "pan": {
          this.wb.cam.x = d.camStart!.x - (e.clientX - d.sx0) / z;
          this.wb.cam.y = d.camStart!.y - (e.clientY - d.sy0) / z;
          break;
        }
        case "erase": this.eraseAt(wx, wy); break;
        case "slider": this.sliderMove(e.clientX); break;
      }
    }));

    this.unsubs.push(bus.onPointerUp((e) => {
      e = this.loc(e);
      this.pointerHeld = false;
      const d = this.draft;
      // Deferred double-click: a second press that never dragged edits the
      // item's text (or spawns text on empty canvas), Excalidraw-style.
      const pd = this.pendingDbl;
      this.pendingDbl = null;
      if (pd && d && !d.moved) {
        this.draft = null;
        const it = this.hitAt(pd.wx, pd.wy) ?? this.containerAt(pd.wx, pd.wy);
        if (it?.kind === "web") {
          // Hybrid activation: static by default, live on double-click.
          void this.activateWeb(it);
        } else if (it?.kind === "frame") {
          this.openFrameRename(it);
        } else if (it) {
          this.openEditFor(it);
        } else {
          this.spawnText(pd.wx, pd.wy);
        }
        return;
      }
      if (!d) return;
      this.snapGuide = null;
      switch (d.kind) {
        case "pen": {
          this.draft = null;
          const pts = d.item!.points ?? [];
          if (pts.length >= 4) {
            this.pushUndo();
            normalizeStroke(d.item!);
            this.wb.items.push(d.item!);
            this.syncFrameMembership();
            this.dirty();
          }
          break;
        }
        case "shape": {
          this.draft = null;
          const it = d.item!;
          if (Math.abs(it.w) > 3 || Math.abs(it.h) > 3) {
            this.pushUndo();
            // Normalize negative extents into the frame.
            if (it.w < 0) { it.x += it.w; it.w = -it.w; }
            if (it.h < 0) { it.y += it.h; it.h = -it.h; }
            this.wb.items.push(it);
            this.selected = new Set([it.id]);
            this.syncFrameMembership();
            this.toolAfterDraw();
            this.dirty();
            if (it.kind === "web") {
              // Prompt for the URL immediately — committing the link editor
              // kicks off the snapshot capture (see commitEdit).
              this.openEdit(it, "link", 0, true);
            }
          }
          break;
        }
        case "linear": {
          if (d.linearDragged) {
            // Dragged out a segment — finish as a single line.
            this.finishLinear();
            break;
          }
          // Click-mode: stay in the draft — each subsequent pointerdown
          // commits another vertex; Enter / Escape / double-click finish.
          return;
        }
        case "move": {
          this.draft = null;
          if (d.moved) {
            this.pushUndo(d.items0);
            this.syncFrameMembership();
            this.dirty();
          }
          break;
        }
        case "resize":
        case "rotate": {
          this.draft = null;
          if (d.moved) {
            this.selectionItems().forEach(it => {
              if (it.points) {
                if (it.kind === "stroke") normalizeStroke(it);
                else normalizeLinear(it);
              }
              if (it.kind === "text") {
                const f = textFrame(it, this.measure);
                it.w = f.w; it.h = f.h;
              }
            });
            this.pushUndo(d.items0);
            this.syncFrameMembership();
            this.dirty();
          }
          break;
        }
        case "vertex": {
          this.draft = null;
          const it = d.item!;
          if (!d.moved) {
            // A click without a drag must not silently detach a bound endpoint
            // or insert a midpoint — those mutations only exist to make the
            // drag continuous. Restore the exact pre-press state.
            this.wb.items = JSON.parse(JSON.stringify(d.items0 ?? this.wb.items)) as WbItem[];
            this.dirty();
            break;
          }
          {
            const pts = it.points!;
            const n = pts.length / 2;
            if (d.vIdx === 0 || d.vIdx === n - 1) {
              const key = d.vIdx === 0 ? "bindStart" : "bindEnd";
              // Drop point in true world space (item-local → unrotated world
              // → rotated about the item frame center).
              const ux = it.x + pts[d.vIdx! * 2]!, uy = it.y + pts[d.vIdx! * 2 + 1]!;
              const f = frameOf(it, this.measure);
              const c = frameCenter(f);
              const w = it.angle ? rot(ux, uy, c.x, c.y, it.angle) : { x: ux, y: uy };
              const host = this.bindableHostAt(w.x, w.y, it);
              it[key] = host ? this.bindingAt(host, w.x, w.y) : undefined;
            }
            normalizeLinear(it);
            this.pushUndo(d.items0);
            this.dirty();
          }
          break;
        }
        case "textsel": {
          this.draft = null;
          break;
        }
        case "marquee": {
          this.draft = null;
          if (d.moved) {
            const x0 = Math.min(this.s2wX(d.sx0), this.s2wX(e.clientX));
            const x1 = Math.max(this.s2wX(d.sx0), this.s2wX(e.clientX));
            const y0 = Math.min(this.s2wY(d.sy0), this.s2wY(e.clientY));
            const y1 = Math.max(this.s2wY(d.sy0), this.s2wY(e.clientY));
            const picked = new Set(d.marqueeAdd ? this.selected : []);
            this.wb.items.forEach(it => {
              const a = this.aabbOf(it);
              if (a.x < x1 && a.x + a.w > x0 && a.y < y1 && a.y + a.h > y0) {
                picked.add(it.id);
                if (it.group) {
                  this.wb.items.forEach(g => { if (g.group === it.group) picked.add(g.id); });
                }
              }
            });
            this.selected = picked;
          }
          break;
        }
        case "pan": {
          this.draft = null;
          if (d.moved) this.dirty();
          break;
        }
        case "erase": {
          this.draft = null;
          if (d.eraseSet && d.eraseSet.size > 0) {
            this.pushUndo(d.items0);
            this.dirty();
          }
          break;
        }
        case "slider": {
          this.draft = null;
          if (d.moved) this.pushUndo(d.items0);
          break;
        }
      }
    }, -20));

    this.unsubs.push(bus.onWheel((e, ctrl) => {
      e = this.loc(e);
      if (!inCanvas(e.clientX, e.clientY)) return;
      ctrl.stopPropagation();
      const z = this.wb.cam.zoom;
      if (e.ctrlKey || e.metaKey) {
        const wx = this.s2wX(e.clientX), wy = this.s2wY(e.clientY);
        const nz = Math.max(0.1, Math.min(10, z * Math.exp(-e.deltaY * 0.0015)));
        this.wb.cam.x = wx - (e.clientX - this.rect.x) / nz;
        this.wb.cam.y = wy - (e.clientY - this.rect.y) / nz;
        this.wb.cam.zoom = nz;
      } else if (e.shiftKey) {
        this.wb.cam.x += (e.deltaX + e.deltaY) / z;
      } else {
        this.wb.cam.x += e.deltaX / z;
        this.wb.cam.y += e.deltaY / z;
      }
      this.dirty();
    }, 55));

    this.unsubs.push(bus.onKeyDown((e, ctrl) => {
      if (!this.active) return;
      if (this.handleKey(e)) ctrl.stopPropagation();
    }, 60));

    this.unsubs.push(bus.onKeyUp((e) => {
      if (e.key === " ") this.spaceHeld = false;
    }, 60));

    // Native text input (real typing / IME). Dedupe against keydown chars —
    // synthetic dispatch_key events only produce keydown, real keys produce
    // both, so chars inserted via keydown are remembered briefly.
    const onText = (ev: Event) => {
      if (!this.active || !this.editing) return;
      const s = (ev as { text?: string; data?: string }).text ?? (ev as { data?: string }).data;
      if (!s || /^[\r\n]+$/.test(s)) return;
      const now = performance.now();
      let rest = "";
      Array.from(s).forEach(ch => {
        const idx = this.pendingChars.findIndex((p) => p.ch === ch && now - p.t < 120);
        if (idx >= 0) this.pendingChars.splice(idx, 1);
        else rest += ch;
      });
      if (rest) this.insertEditText(rest);
    };
    window.addEventListener("textinput", onText);
    this.unsubs.push(() => window.removeEventListener("textinput", onText));

    // OS file drops insert image assets at the current cursor position. The
    // native drop event carries only a path, not final drop coordinates.
    const onDropFile = (ev: Event) => {
      if (!this.active) return;
      const path = (ev as { path?: string }).path;
      if (typeof path === "string" && path) this.insertImageFiles([path]);
    };
    window.addEventListener("dropfile", onDropFile);
    this.unsubs.push(() => window.removeEventListener("dropfile", onDropFile));
  }

  private newItem(kind: WbItemKind, x: number, y: number): WbItem {
    const it = newWbItem(kind, x, y, this.style.color,
      kind === "text" || kind === "sticky" ? this.style.fontSize : this.style.size);
    it.fill = this.style.fill;
    it.fillStyle = this.style.fillStyle;
    it.strokeStyle = this.style.strokeStyle;
    it.roughness = this.style.roughness;
    it.round = this.style.round;
    if (kind === "rect") it.rectCornerRadius = this.style.rectCornerRadius;
    it.opacity = this.style.opacity;
    it.font = this.style.font;
    if (kind === "line" || kind === "arrow") {
      it.arrowRoute = this.style.arrowRoute;
      it.cornerRadius = this.style.cornerRadius;
      it.edgeJumps = this.style.edgeJumps;
      it.flow = this.style.flow;
    }
    if (kind === "arrow") it.endArrow = this.style.endArrow;
    else if (kind === "line") it.endArrow = "none";
    return it;
  }

  /** Excalidraw returns to the selection tool after a draw unless locked. */
  private toolAfterDraw(): void {
    if (!this.toolLocked) this.tool = "select";
  }

  // ── structural frames ─────────────────────────────────────────────────────

  /** Full containment test — an item belongs to a frame when its whole AABB
   *  sits inside the frame rect (Excalidraw semantics). */
  private frameHostOf(it: WbItem): WbItem | null {
    if (!it.frameId) return null;
    const host = this.wb.items.find((i) => i.id === it.frameId && i.kind === "frame");
    return host ?? null;
  }

  /** Recompute frame membership geometrically. Runs at drag/commit
   *  boundaries (not per mousemove): items fully enclosed by a frame become
   *  its children; children dragged outside drop out. Frames never nest and
   *  connectors participate (they move with the frame) but are never
   *  render-clipped, matching Excalidraw's arrow exception. */
  private syncFrameMembership(): void {
    const items = this.wb.items;
    const frames = items.filter((i) => i.kind === "frame");
    items.forEach(it => {
      if (it.frameId && !frames.some((f) => f.id === it.frameId)) it.frameId = undefined;
    });
    if (!frames.length) return;
    items.forEach(it => {
      if (it.kind === "frame") { it.frameId = undefined; return; }
      const a = this.aabbOf(it);
      let host: WbItem | null = null;
      // Topmost frame wins when frames overlap.
      for (let i = items.length - 1; i >= 0; i--) {
        const fr = items[i]!;
        if (fr.kind !== "frame") continue;
        const ff = frameOf(fr, this.measure);
        if (a.x >= ff.x + 0.5 && a.y >= ff.y + 0.5 &&
            a.x + a.w <= ff.x + ff.w - 0.5 && a.y + a.h <= ff.y + ff.h - 0.5) { host = fr; break; }
      }
      it.frameId = host?.id;
    });
  }

  /** Frames hit-test as chrome, not surfaces: the border band, the name
   *  label, or anywhere inside when the frame is still empty. Interior
   *  clicks fall through to the framed content (or the canvas). */
  private frameHitAt(it: WbItem, wx: number, wy: number, tol: number): boolean {
    const f = frameOf(it, this.measure);
    const z = this.wb.cam.zoom;
    const band = Math.max(6, tol * 2) / z;
    const inX = wx >= f.x - band && wx <= f.x + f.w + band;
    const inY = wy >= f.y - band && wy <= f.y + f.h + band;
    if (!inX || !inY) {
      // Name label above the top edge.
      const lh = 20 / z, lw = Math.max(70, (it.text?.length ?? 5) * 8) / z * z;
      return wx >= f.x - 2 && wx <= f.x + Math.max(70, lw) &&
        wy >= f.y - lh - 2 && wy <= f.y + 1;
    }
    const inner = wx >= f.x + band && wx <= f.x + f.w - band &&
      wy >= f.y + band && wy <= f.y + f.h - band;
    if (!inner) return true;
    const hasChildren = this.wb.items.some((c) => c.frameId === it.id);
    return !hasChildren;
  }

  /** Screen-space (logical px) scissor for a frame child — intersection of
   *  the host frame's rect with the canvas. Null = use the plain canvas
   *  scissor. Connectors are never clipped (Excalidraw's arrow exception). */
  private frameClipScissor(it: WbItem): [number, number, number, number] | null {
    if (!it.frameId || it.kind === "line" || it.kind === "arrow") return null;
    const host = this.frameHostOf(it);
    if (!host) return null;
    const f = frameOf(host, this.measure);
    const x0 = Math.max(this.rect.x, this.w2sX(f.x));
    const y0 = Math.max(this.rect.y, this.w2sY(f.y));
    const x1 = Math.min(this.rect.x + this.rect.w, this.w2sX(f.x + f.w));
    const y1 = Math.min(this.rect.y + this.rect.h, this.w2sY(f.y + f.h));
    if (x1 - x0 < 1 || y1 - y0 < 1) return [0, 0, 0, 0];
    return [x0, y0, x1 - x0, y1 - y0];
  }

  // ── web embeds ────────────────────────────────────────────────────────────

  /** Buffer-px screen rect of a web item — the webui panel/input space. */
  private webScreenRectBuf(it: WbItem): { x: number; y: number; w: number; h: number } {
    const f = frameOf(it, this.measure);
    const d = this.dpr;
    return {
      x: this.w2sX(f.x) * d, y: this.w2sY(f.y) * d,
      w: Math.max(8, f.w * this.wb.cam.zoom * d), h: Math.max(8, f.h * this.wb.cam.zoom * d),
    };
  }

  /** Capture-in-flight probe for the MCP/perf harness. */
  webCapturePending(id: string): boolean {
    return this.webCapturing.has(id);
  }

  /** Web-embed introspection for the MCP harness + perf measurements. */
  webDebugState(): Record<string, unknown> {
    const captures: Record<string, number> = {};
    this.webCapturing.forEach((t, id) => { captures[id] = Math.round(performance.now() - t); });
    return {
      webuiAvailable: !!this.webui?.available,
      webuiBackend: this.webui?.backend ?? null,
      liveWeb: this.liveWeb ? {
        itemId: this.liveWeb.itemId,
        rect: this.liveWeb.handle.rect,
        status: this.liveWeb.handle.status,
      } : null,
      capturing: captures,
      webItems: this.wb.items.filter((i) => i.kind === "web").map((i) => ({
        id: i.id, url: i.link, asset: i.asset ?? null,
      })),
    };
  }

  /** Insert a web embed at world coords and kick off the URL prompt. */
  insertWebAt(wx: number, wy: number, url?: string): WbItem {
    const snapshot = this.cloneItems();
    const it = this.newItem("web", wx, wy);
    it.w = 560; it.h = 340;
    it.roughness = 0;
    it.fill = -1;
    if (url) this.pushUndo(snapshot);
    this.wb.items.push(it);
    this.selected = new Set([it.id]);
    if (url) {
      const norm = normalizeWebUrl(url);
      if (norm) {
        it.link = norm;
        this.refreshWebSnapshot(it);
      }
    } else {
      // Like sticky/text creation: the edit session owns the undo baseline —
      // an empty commit removes the item with no history noise.
      this.openEdit(it, "link", 0, true, snapshot);
    }
    this.syncFrameMembership();
    this.dirty();
    return it;
  }

  /** Capture (or re-capture) the static snapshot for a web item. Serialized
   *  through captureWebshot; the result lands as a regular image asset so
   *  static embeds render through the atlas at zero per-frame cost. */
  refreshWebSnapshot(it: WbItem): void {
    const url = it.link ? normalizeWebUrl(it.link) : null;
    if (!url) return;
    if (!webshotAvailable()) {
      this.showToast("Web capture unavailable — no browser backend staged");
      return;
    }
    if (this.webCapturing.has(it.id)) return;
    // Capture at the item's CSS size, capped — the asset downscales to the
    // atlas ceiling anyway, and huge rasters waste browser memory.
    const cw = Math.min(1024, Math.max(320, it.w));
    const ch = Math.min(1024, Math.max(240, it.h));
    const t0 = performance.now();
    this.webCapturing.set(it.id, t0);
    this.dirty();
    void captureWebshot(url, cw, ch).then((res) => {
      this.webCapturing.delete(it.id);
      const cur = this.wb.items.find((i) => i.id === it.id);
      if (!cur || cur.link !== it.link) return;
      if (res) {
        cur.asset = saveAsset(res.png);
        this.dirty();
      } else {
        this.showToast("Webpage capture failed");
        this.dirty();
      }
    }).catch(() => {
      this.webCapturing.delete(it.id);
      this.dirty();
    });
  }

  /** Activate live/interactive mode for a web embed. The panel mounts through
   *  the engine webui module: input over it is consumed at UI priority (-10)
   *  before the whiteboard bus handlers, so canvas gestures can't leak
   *  through — and any click that DOES reach the canvas is outside the panel,
   *  which is the deactivation signal (see pointerdown). */
  async activateWeb(it: WbItem): Promise<void> {
    if (this.liveWeb?.itemId === it.id) return;
    await this.deactivateWeb();
    if (!it.link) { this.openLinkEdit(it); return; }
    if (!this.webui?.available) {
      this.showToast("Live webpages unavailable — no browser backend staged");
      return;
    }
    const rect = this.webScreenRectBuf(it);
    const handle = await this.webui.mount({
      rect, url: normalizeWebUrl(it.link) ?? it.link,
      interactive: true,
    });
    if (!handle) {
      this.showToast("Live webpage failed to start");
      return;
    }
    this.liveWeb = { itemId: it.id, handle, rectKey: "" };
    this.selected = new Set([it.id]);
    this.dirty();
  }

  async deactivateWeb(): Promise<void> {
    const lw = this.liveWeb;
    if (!lw) return;
    this.liveWeb = null;
    // Best-effort: refresh the static snapshot from the live session's last
    // raster would require pulling through the module's own pipeline, so the
    // prior capture stays. (The user can refresh explicitly.)
    try { await lw.handle.destroy(); } catch { /* view already gone */ }
    this.dirty();
  }

  /** Per-frame panel rect sync — the browser view lives in screen space, so
   *  pan/zoom/resize must re-project it. Rect changes smaller than a pixel
   *  are ignored; the browser only re-lays-out when the SIZE changes
   *  (positions are cheap moves). */
  private syncLiveWeb(): void {
    const lw = this.liveWeb;
    if (!lw) return;
    const it = this.wb.items.find((i) => i.id === lw.itemId && i.kind === "web");
    if (!it || !this.active) {
      void this.deactivateWeb();
      return;
    }
    const r = this.webScreenRectBuf(it);
    // Fully offscreen → park the panel just beyond the canvas edge (keeps
    // the session alive; input can't reach it there).
    const bufW = (this.rect.x + this.rect.w) * this.dpr;
    const bufH = (this.rect.y + this.rect.h) * this.dpr;
    let x = r.x, y = r.y;
    if (x + r.w < 0 || y + r.h < 0 || x > bufW + 2000 || y > bufH + 2000 ||
        x + r.w < this.rect.x * this.dpr || y + r.h < this.rect.y * this.dpr ||
        x > bufW || y > bufH) {
      x = -4000; y = -4000;
    }
    const key = `${x | 0},${y | 0},${r.w | 0},${r.h | 0}`;
    if (key === lw.rectKey) return;
    lw.rectKey = key;
    lw.handle.setRect({ x, y, w: r.w, h: r.h });
  }

  // ── keys ────────────────────────────────────────────────────────────────────

  private handleKey(e: KeyboardEvent): boolean {
    const k = e.key;
    const ctrl = e.ctrlKey || e.metaKey;
    if (this.editing) return this.editKey(e);

    if (k === " " && !ctrl) {
      this.spaceHeld = true;
      return true;
    }
    if (k === "Escape") {
      if (this.liveWeb) { void this.deactivateWeb(); return true; }
      if (this.draft?.kind === "linear") { this.cancelLinear(); return true; }
      if (this.palettePop) { this.palettePop = null; return true; }
      if (this.menu) { this.menu = null; return true; }
      if (this.selected.size) { this.selected.clear(); return true; }
      if (this.tool !== "select") { this.tool = "select"; return true; }
      return false;
    }
    if (k === "Enter") {
      if (this.draft?.kind === "linear") { this.finishLinear(); return true; }
      const sel = this.selectionItems();
      if (sel.length === 1) { this.openEditFor(sel[0]!); return true; }
      return false;
    }

    if (ctrl) {
      if (e.altKey && k.toLowerCase() === "c") { this.copyStyle(); return true; }
      if (e.altKey && k.toLowerCase() === "v") { this.pasteStyle(); return true; }
      switch (k.toLowerCase()) {
        case "z": if (e.shiftKey) this.redo(); else this.undo(); return true;
        case "y": this.redo(); return true;
        case "a": this.selected = new Set(this.wb.items.map((i) => i.id)); return true;
        case "c": this.copySelection(false); return true;
        case "x": this.copySelection(true); return true;
        case "v": this.paste(); return true;
        case "d": this.duplicate(); return true;
        case "i": void this.insertImageDialog(); return true;
        case "g": if (e.shiftKey) this.ungroup(); else this.group(); return true;
        case "]": this.reorder(e.shiftKey ? "front" : "fwd"); return true;
        case "[": this.reorder(e.shiftKey ? "back" : "bwd"); return true;
        case "0": this.zoomReset(); return true;
        case "1": if (e.shiftKey) { this.zoomToFit(); return true; } break;
        case "2": if (e.shiftKey) { this.zoomToSelection(); return true; } break;
        case "'": this.wb.grid = !this.wbGrid; this.dirty(); return true;
      }
      return false;
    }

    if (k === "Delete" || k === "Backspace") {
      if (this.selected.size) { this.deleteSelection(); return true; }
      return false;
    }
    if (k === "1" && e.shiftKey) { this.zoomToFit(); return true; }
    if (k === "!" ) { this.zoomToFit(); return true; }
    if (k === "2" && e.shiftKey) { this.zoomToSelection(); return true; }
    if (k === "@" ) { this.zoomToSelection(); return true; }
    if (k === "=" || k === "+") { this.zoomStep(1.25); return true; }
    if (k === "-") { this.zoomStep(1 / 1.25); return true; }

    if (k.startsWith("Arrow")) {
      const sel = this.selectionItems();
      if (!sel.length) return false;
      this.pushUndo();
      const d = e.shiftKey ? 10 : 1;
      const dx = k === "ArrowLeft" ? -d : k === "ArrowRight" ? d : 0;
      const dy = k === "ArrowUp" ? -d : k === "ArrowDown" ? d : 0;
      sel.forEach(it => { it.x += dx; it.y += dy; });
      this.dirty();
      return true;
    }

    // Tool shortcuts — digits mirror the toolbar, letters match Excalidraw.
    const digit = TOOLS.find((t) => t.num === k);
    if (digit) { this.tool = digit.id; return true; }
    const toolKeys: Record<string, Tool> = {
      v: "select", h: "hand", r: "rect", d: "diamond", o: "ellipse",
      a: "arrow", l: "line", p: "pen", t: "text", s: "sticky", e: "eraser",
      f: "frame", w: "web",
    };
    const tk = toolKeys[k.toLowerCase()];
    if (tk) { this.tool = tk; return true; }
    return false;
  }

  // ── eraser ──────────────────────────────────────────────────────────────────

  private eraseAt(wx: number, wy: number): void {
    const d = this.draft;
    if (!d || d.kind !== "erase") return;
    const r = 10 / this.wb.cam.zoom;
    const doomed: string[] = [];
    this.wb.items.forEach(it => {
      if (d.eraseSet!.has(it.id)) return;
      if (eraserHits(it, wx, wy, r, this.measure, this.wb.items, this.wb.cam.zoom)) doomed.push(it.id);
    });
    if (doomed.length) {
      const drop = new Set(doomed);
      // Also erase arrows bound to a deleted shape.
      this.wb.items.forEach(it => {
        if (it.bindStart && drop.has(it.bindStart.id)) drop.add(it.id);
        if (it.bindEnd && drop.has(it.bindEnd.id)) drop.add(it.id);
      });
      this.wb.items = this.wb.items.filter((i) => !drop.has(i.id));
      drop.forEach(id => { d.eraseSet!.add(id); this.selected.delete(id); });
    }
  }

  // ── linear elements ──────────────────────────────────────────────────────────

  /** Current segment endpoint for an in-progress linear draft — snapped to
   *  15° under shift. */
  private linearPoint(wx: number, wy: number, shift: boolean): { x: number; y: number } {
    const d = this.draft;
    if (!d?.item?.points || d.item.points.length < 2) return { x: wx, y: wy };
    const p = d.item.points;
    const lx = d.item.x + p[p.length - 2]!, ly = d.item.y + p[p.length - 1]!;
    if (!shift) return { x: wx, y: wy };
    const ang = Math.atan2(wy - ly, wx - lx);
    const snapped = Math.round(ang / (Math.PI / 12)) * (Math.PI / 12);
    const len = Math.hypot(wx - lx, wy - ly);
    return { x: lx + Math.cos(snapped) * len, y: ly + Math.sin(snapped) * len };
  }

  private finishLinear(): void {
    const d = this.draft;
    if (!d || d.kind !== "linear" || !d.item) return;
    this.draft = null;
    const it = d.item;
    const p = it.points!;
    if (d.linearDragged && p.length === 2) {
      // Drag-created: the release point is the second vertex.
      const end = this.linearPoint(this.s2wX(this.cursor.x), this.s2wY(this.cursor.y), false);
      p.push(end.x - it.x, end.y - it.y);
    }
    // Drop a trailing vertex that duplicates its predecessor (double-click
    // finishes leave one behind).
    for (; p.length >= 4 &&
        Math.hypot(p[p.length - 2]! - p[p.length - 4]!, p[p.length - 1]! - p[p.length - 3]!) < 3;) {
      p.splice(p.length - 2, 2);
    }
    normalizeLinear(it);
    const span = Math.hypot(it.w, it.h);
    if (span > 3) {
      this.pushUndo();
      this.bindEnds(it);
      this.wb.items.push(it);
      this.selected = new Set([it.id]);
      this.syncFrameMembership();
      this.toolAfterDraw();
      this.dirty();
    }
  }

  private cancelLinear(): void {
    this.draft = null;
  }

  /** Topmost bindable shape whose (tolerance-expanded) frame contains the
   *  point — arrow endpoints bind on containment, not stroke-hit. */
  private bindableHostAt(wx: number, wy: number, exclude: WbItem): WbItem | null {
    const tol = 18 / this.wb.cam.zoom;
    for (let i = this.wb.items.length - 1; i >= 0; i--) {
      const it = this.wb.items[i]!;
      if (it === exclude) continue;
      if (it.kind !== "rect" && it.kind !== "diamond" && it.kind !== "ellipse" && it.kind !== "sticky") continue;
      const f = frameOf(it, this.measure);
      const c = frameCenter(f);
      const p = it.angle ? unrot(wx, wy, c.x, c.y, it.angle) : { x: wx, y: wy };
      if (p.x >= f.x - tol && p.x <= f.x + f.w + tol && p.y >= f.y - tol && p.y <= f.y + f.h + tol) return it;
    }
    return null;
  }

  /** Bind arrow endpoints that land inside/near a shape. */
  private bindEnds(it: WbItem): void {
    if (it.kind !== "arrow" && it.kind !== "line") return;
    const p = it.points!;
    const ends: { key: "bindStart" | "bindEnd"; wx: number; wy: number }[] = [
      { key: "bindStart", wx: it.x + p[0]!, wy: it.y + p[1]! },
      { key: "bindEnd", wx: it.x + p[p.length - 2]!, wy: it.y + p[p.length - 1]! },
    ];
    ends.forEach(e => {
      const host = this.bindableHostAt(e.wx, e.wy, it);
      if (host) {
        it[e.key] = this.bindingAt(host, e.wx, e.wy) ?? undefined;
      }
    });
  }

  /** Binding record for a world point on a host (host-frame fractions). */
  private bindingAt(host: WbItem, wx: number, wy: number): WbItem["bindStart"] {
    const f = frameOf(host, this.measure);
    const c = frameCenter(f);
    const l = host.angle ? unrot(wx, wy, c.x, c.y, host.angle) : { x: wx, y: wy };
    return {
      id: host.id,
      fx: Math.max(0, Math.min(1, (l.x - f.x) / (f.w || 1))),
      fy: Math.max(0, Math.min(1, (l.y - f.y) / (f.h || 1))),
    };
  }

  // ── connection ports ─────────────────────────────────────────────────────────

  /** The four edge-midpoint connection ports of a container, world coords. */
  private portsOf(host: WbItem): { x: number; y: number; fx: number; fy: number }[] {
    const f = frameOf(host, this.measure);
    const c = frameCenter(f);
    const mids = [
      { fx: 0.5, fy: 0 }, { fx: 1, fy: 0.5 }, { fx: 0.5, fy: 1 }, { fx: 0, fy: 0.5 },
    ];
    return mids.map((m) => {
      const lx = f.x + m.fx * f.w, ly = f.y + m.fy * f.h;
      const w = host.angle ? rot(lx, ly, c.x, c.y, host.angle) : { x: lx, y: ly };
      return { x: w.x, y: w.y, fx: m.fx, fy: m.fy };
    });
  }

  /** Whether ports show for this item — connectable containers only, and for
   *  the select tool only when unselected (selected shapes show resize handles
   *  at the same edge midpoints; the square handles mean "resize"). */
  private portable(it: WbItem): boolean {
    if (it.kind !== "rect" && it.kind !== "diamond" && it.kind !== "ellipse" && it.kind !== "sticky") return false;
    if (this.tool === "select" && this.selected.has(it.id)) return false;
    return true;
  }

  /** Container currently showing connection ports: the topmost portable shape
   *  under the cursor. */
  private portHostAtCursor(): WbItem | null {
    const wx = this.s2wX(this.cursor.x), wy = this.s2wY(this.cursor.y);
    for (let i = this.wb.items.length - 1; i >= 0; i--) {
      const it = this.wb.items[i]!;
      if (!this.portable(it)) continue;
      const f = frameOf(it, this.measure);
      const c = frameCenter(f);
      const p = it.angle ? unrot(wx, wy, c.x, c.y, it.angle) : { x: wx, y: wy };
      if (p.x >= f.x - 8 && p.x <= f.x + f.w + 8 && p.y >= f.y - 8 && p.y <= f.y + f.h + 8) return it;
    }
    return null;
  }

  /** Port (host + anchor fractions) under a world point, within hit tol. */
  private portAt(wx: number, wy: number): { host: WbItem; fx: number; fy: number } | null {
    const tol = 9 / this.wb.cam.zoom;
    for (let i = this.wb.items.length - 1; i >= 0; i--) {
      const host = this.wb.items[i]!;
      if (!this.portable(host)) continue;
      const f = frameOf(host, this.measure);
      const c = frameCenter(f);
      const p = host.angle ? unrot(wx, wy, c.x, c.y, host.angle) : { x: wx, y: wy };
      if (p.x < f.x - tol * 2 || p.x > f.x + f.w + tol * 2 ||
          p.y < f.y - tol * 2 || p.y > f.y + f.h + tol * 2) continue;
      const port = this.portsOf(host).find(port => Math.hypot(wx - port.x, wy - port.y) <= tol);
      if (port) return { host, fx: port.fx, fy: port.fy };
    }
    return null;
  }

  /** Begin a connector drag from a port: a pre-bound arrow (or line under the
   *  line tool) whose start tracks the host edge while dragging. */
  private startConnector(port: { host: WbItem; fx: number; fy: number },
    wx: number, wy: number, e: PointerEvent): void {
    const item = this.newItem(this.tool === "line" ? "line" : "arrow", wx, wy);
    item.points = [0, 0];
    item.bindStart = { id: port.host.id, fx: port.fx, fy: port.fy };
    this.draft = {
      kind: "linear", item, startWX: wx, startWY: wy,
      sx0: e.clientX, sy0: e.clientY, moved: false, linearDragged: false,
    };
  }

  /** Midpoint of one raw connector segment in local-world coordinates.
   *  Routed connectors sample the visible path proportionally instead of the
   *  invisible straight chord. */
  private routedSegmentMidpoint(it: WbItem, seg: number): { x: number; y: number } {
    const raw = resolvedPoints(it, this.wb.items, this.measure, this.wb.cam.zoom);
    const rawSegs = Math.max(1, raw.length / 2 - 1);
    if (!it.arrowRoute || it.arrowRoute === "linear") {
      return {
        x: (raw[seg * 2]! + raw[seg * 2 + 2]!) / 2,
        y: (raw[seg * 2 + 1]! + raw[seg * 2 + 3]!) / 2,
      };
    }
    const routed = connectorBasePoints(it, this.wb.items, this.measure, this.wb.cam.zoom);
    return pointAtPolylineFraction(routed, (seg + 0.5) / rawSegs);
  }

  /** Vertex (endpoint/midpoint) circles of the single selected linear item,
   *  screen coords — drawio-style draggable connectors/vertices. */
  private vertexHandles(): { idx: number; x: number; y: number; mid: boolean }[] {
    const sel = this.selectionItems();
    if (sel.length !== 1) return [];
    const it = sel[0]!;
    if ((it.kind !== "line" && it.kind !== "arrow") || !it.points) return [];
    const pts = resolvedPoints(it, this.wb.items, this.measure, this.wb.cam.zoom);
    // resolvedPoints is in the item's unrotated world frame — rotate to true
    // world when the item carries an angle.
    const f = frameOf(it, this.measure);
    const c = frameCenter(f);
    const toScreen = (lx: number, ly: number) => {
      const w = it.angle ? rot(lx, ly, c.x, c.y, it.angle) : { x: lx, y: ly };
      return { x: this.w2sX(w.x), y: this.w2sY(w.y) };
    };
    const out: { idx: number; x: number; y: number; mid: boolean }[] = [];
    for (let i = 0; i + 1 < pts.length; i += 2) {
      const s = toScreen(pts[i]!, pts[i + 1]!);
      out.push({ idx: i / 2, x: s.x, y: s.y, mid: false });
      // Segment midpoint — dragging it inserts a bend (drawio-style).
      if (i + 3 < pts.length) {
        const rm = this.routedSegmentMidpoint(it, i / 2);
        const m = toScreen(rm.x, rm.y);
        if (Math.hypot(m.x - s.x, m.y - s.y) > 14) out.push({ idx: i / 2 + 0.5, x: m.x, y: m.y, mid: true });
      }
    }
    return out;
  }

  private vertexAt(sx: number, sy: number): number {
    const v = this.vertexHandles().find(v => {
      const tol = v.mid ? 6 : 7;
      return Math.abs(sx - v.x) <= tol && Math.abs(sy - v.y) <= tol;
    });
    return v ? v.idx : -1;
  }

  /** Drag a linear vertex; endpoints re-bind (or detach) on release. A
   *  fractional `idx` marks a segment midpoint — inserting a bend there. */
  private startVertexDrag(it: WbItem, idx: number, e: PointerEvent): void {
    // Capture the pre-drag board before materializing a midpoint/bound
    // endpoint — those provisional mutations must be inside the undo window.
    const items0 = this.cloneItems();
    const pts = it.points!;
    if (idx !== Math.floor(idx)) {
      // Bend insert: the midpoint handle becomes a real vertex.
      const seg = Math.floor(idx);
      const rm = this.routedSegmentMidpoint(it, seg);
      const mx = rm.x - it.x;
      const my = rm.y - it.y;
      pts.splice((seg + 1) * 2, 0, mx, my);
      normalizeLinear(it);
      idx = seg + 1;
    }
    const n = pts.length / 2;
    // Materialize the resolved (bound-clipped) vertex into the raw point so
    // dragging starts from where the handle was drawn, without a jump.
    if ((idx === 0 && it.bindStart) || (idx === n - 1 && it.bindEnd)) {
      const res = resolvedPoints(it, this.wb.items, this.measure, this.wb.cam.zoom);
      pts[idx * 2] = res[idx * 2]! - it.x;
      pts[idx * 2 + 1] = res[idx * 2 + 1]! - it.y;
      if (idx === 0) it.bindStart = undefined; else it.bindEnd = undefined;
    }
    this.draft = {
      kind: "vertex", item: it, vIdx: idx, items0,
      startWX: this.s2wX(e.clientX), startWY: this.s2wY(e.clientY),
      sx0: e.clientX, sy0: e.clientY, moved: false,
    };
  }

  // ── text editing ────────────────────────────────────────────────────────────

  private openEditFor(it: WbItem): void {
    if (it.kind === "text" || it.kind === "sticky") {
      this.openEdit(it, "text", (it.text ?? "").length, false);
    } else {
      if (it.fontSize === undefined) it.fontSize = this.style.fontSize;
      this.openEdit(it, "boundText", (it.boundText ?? "").length, false);
    }
  }

  private openEdit(it: WbItem, field: "text" | "boundText" | "link", caret: number, isNew: boolean,
    snapshot?: WbItem[]): void {
    this.editing = {
      itemId: it.id, field, caret, anchor: caret, isNew,
      orig: this.editSigOf(it, field), pending: null,
      snapshot: snapshot ?? this.cloneItems(),
      undoText: [], redoText: [], histKind: "", histTime: 0, typePos: null,
    };
    this.selected = new Set([it.id]);
    this.blinkT = 0;
    this.syncAndroidTextInput();
  }

  /** Undo-diff signature: plain text alone, or text+spans when styled. */
  private editSigOf(it: WbItem, field: WbEdit["field"]): string {
    const t = (field === "text" ? it.text : field === "boundText" ? it.boundText : it.link) ?? "";
    const sp = field === "text" ? it.spans : field === "boundText" ? it.boundSpans : undefined;
    return sp && sp.length ? `${t}${JSON.stringify(sp)}` : t;
  }

  private cloneEditSpans(spans: WbSpan[] | undefined): WbSpan[] | undefined {
    return spans?.map((s) => ({ text: s.text, st: s.st ? { ...s.st } : undefined }));
  }

  private editSnapshot(): WbEditSnap | null {
    const e = this.editing;
    const it = this.editItem();
    if (!e || !it) return null;
    const spans = e.field === "text" ? it.spans : e.field === "boundText" ? it.boundSpans : undefined;
    return {
      text: this.editText(),
      spans: this.cloneEditSpans(spans),
      caret: e.caret,
      anchor: e.anchor,
      pending: e.pending ? { ...e.pending } : null,
    };
  }

  private restoreEditSnapshot(s: WbEditSnap): void {
    const e = this.editing;
    const it = this.editItem();
    if (!e || !it) return;
    const spans = this.cloneEditSpans(s.spans);
    if (e.field === "text") {
      it.text = s.text;
      it.spans = spans;
    } else if (e.field === "boundText") {
      it.boundText = s.text;
      it.boundSpans = spans;
    } else {
      it.link = s.text;
    }
    e.caret = Math.max(0, Math.min(s.caret, s.text.length));
    e.anchor = Math.max(0, Math.min(s.anchor, s.text.length));
    e.pending = s.pending ? { ...s.pending } : null;
    this.blinkT = 0;
    this.dirty();
  }

  private pushEditSnapshot(snap: WbEditSnap, kind: string): void {
    const e = this.editing;
    if (!e) return;
    const now = performance.now();
    const coalesce = kind === "type" && e.histKind === "type" &&
      e.typePos === snap.caret && snap.caret === snap.anchor &&
      now - e.histTime < 900;
    if (!coalesce) {
      e.undoText.push(snap);
      if (e.undoText.length > 200) e.undoText.shift();
      e.redoText.length = 0;
    }
    e.histKind = kind;
    e.histTime = now;
    e.typePos = kind === "type" ? e.caret : null;
  }

  private mutateEdit(kind: string, mutate: () => void): boolean {
    const e = this.editing;
    const it = this.editItem();
    if (!e || !it) return false;
    const before = this.editSnapshot();
    if (!before) return false;
    const beforeSig = this.editSigOf(it, e.field);
    mutate();
    if (beforeSig === this.editSigOf(it, e.field)) return false;
    this.pushEditSnapshot(before, kind);
    return true;
  }

  private undoEdit(): void {
    const e = this.editing;
    if (!e) return;
    const s = e.undoText.pop();
    if (!s) return;
    const cur = this.editSnapshot();
    if (cur) e.redoText.push(cur);
    this.restoreEditSnapshot(s);
    e.histKind = "";
    e.typePos = null;
  }

  private redoEdit(): void {
    const e = this.editing;
    if (!e) return;
    const s = e.redoText.pop();
    if (!s) return;
    const cur = this.editSnapshot();
    if (cur) e.undoText.push(cur);
    this.restoreEditSnapshot(s);
    e.histKind = "";
    e.typePos = null;
  }

  /** The link field edits in a floating box under the item rather than inside
   *  it — opened from the context menu ("Add/Edit link…"). */
  private openLinkEdit(it: WbItem): void {
    this.openEdit(it, "link", (it.link ?? "").length, false);
    this.dirty();
  }

  /** Frame names edit through the floating single-line link editor: the
   *  text is staged in `link` for the session and committed back to `text`
   *  (see commitEdit). Contained, and avoids a third editor surface. */
  private openFrameRename(it: WbItem): void {
    it.link = it.text ?? "";
    this.openEdit(it, "link", it.link.length, false);
    this.dirty();
  }

  /** Follow an item's link: [[Title]] or a bare title opens a doc page;
   *  URLs hand off to the OS browser. */
  private followLink(link: string): void {
    const s = link.trim();
    if (!s) return;
    const wiki = s.match(/^\[\[([^\]]+)\]\]$/);
    if (wiki) { openPageByTitle(wiki[1]!, { pin: true }); return; }
    if (/^(?:https?|mailto|file):/i.test(s)) { downdraft.openExternal(s); return; }
    if (/^www\./i.test(s)) { downdraft.openExternal(`https://${s}`); return; }
    openPageByTitle(s, { pin: true });
  }

  private spawnText(wx: number, wy: number): void {
    const snapshot = this.cloneItems();
    const item = this.newItem("text", wx, wy);
    item.text = "";
    this.wb.items.push(item);
    this.syncFrameMembership();
    this.openEdit(item, "text", 0, true, snapshot);
    this.toolAfterDraw();
    this.dirty();
  }

  private editItem(): WbItem | null {
    if (!this.editing) return null;
    return this.wb.items.find((i) => i.id === this.editing!.itemId) ?? null;
  }

  private commitEdit(): void {
    const e = this.editing;
    if (!e) return;
    this.editing = null;
    this.syncAndroidTextInput();
    this.fmtPop = null;
    const item = this.wb.items.find((i) => i.id === e.itemId);
    const curText = item ? ((e.field === "text" ? item.text
      : e.field === "boundText" ? item.boundText : item.link) ?? "") : "";
    const cur = item ? this.editSigOf(item, e.field) : "";
    if (item && e.field === "link" && item.kind === "frame") {
      // Frame rename session — the name was staged in `link`.
      const name = curText.trim();
      if (name && name !== item.text) {
        item.text = name;
        item.link = undefined;
        this.pushUndo(e.snapshot);
        this.dirty();
      } else {
        item.link = undefined;
      }
      return;
    }
    if (item && e.field === "link" && !curText.trim()) item.link = undefined;
    if (item && !curText.trim() && e.isNew) {
      this.wb.items = this.wb.items.filter((i) => i.id !== e.itemId);
      this.selected.delete(e.itemId);
      this.dirty();
      return;
    }
    if (cur !== e.orig) {
      this.pushUndo(e.snapshot);
      this.dirty();
      // Web embeds: a fresh/changed URL invalidates the static snapshot —
      // capture it now. The old asset stays visible until the new one lands.
      if (item && e.field === "link" && item.kind === "web" && item.link) {
        item.link = normalizeWebUrl(item.link) ?? item.link;
        this.refreshWebSnapshot(item);
      }
    }
  }

  private editText(): string {
    const it = this.editItem();
    if (!it || !this.editing) return "";
    const f = this.editing.field;
    return (f === "text" ? it.text : f === "boundText" ? it.boundText : it.link) ?? "";
  }

  private setEditText(s: string): void {
    const it = this.editItem();
    if (!it || !this.editing) return;
    const f = this.editing.field;
    if (f === "text") it.text = s;
    else if (f === "boundText") it.boundText = s;
    else it.link = s;
  }

  /** Whether the active field carries styled spans — text items and bound
   *  labels yes; stickies stay markdown-source, links stay plain. */
  private spanField(): boolean {
    const e = this.editing;
    const it = this.editItem();
    if (!e || !it) return false;
    return e.field === "boundText" || (e.field === "text" && it.kind === "text");
  }

  private editSpans(): WbSpan[] {
    const it = this.editItem()!;
    return spansOf(it, this.editing!.field as SpanField);
  }

  /** Run one mutation through the shared inline rich-text editor, then write
   *  spans/caret/pending state back into the whiteboard session. Whiteboard
   *  layout, hit-testing, and history stay surface-owned; the editing algebra
   *  (selection replacement, style inheritance, markdown autoformat, pending
   *  marks, and toggles) is the same core used by spreadsheet cells and the
   *  document editor. */
  private withInlineEditor<T>(fn: (editor: InlineRichTextEditor) => T): T | null {
    const e = this.editing;
    const it = this.editItem();
    if (!e || !it || !this.spanField()) return null;
    const field = e.field as SpanField;
    const editor = new InlineRichTextEditor(wbSpansToRich(spansOf(it, field)), e.caret);
    editor.anchor = Math.max(0, Math.min(editor.text.length, e.anchor));
    editor.pending = wbPatchToRichStyle(e.pending);
    const result = fn(editor);
    commitSpans(it, field, richSpansToWb(editor.spans));
    e.caret = editor.caret;
    e.anchor = editor.anchor;
    e.pending = richStyleToWbPatch(editor.pending);
    return result;
  }

  insertEditTextPublic(s: string): void { this.insertEditText(s); }

  private insertEditText(s: string, kind?: string): void {
    const e = this.editing;
    if (!e) return;
    // Textinput delivers control chars for named keys (\x08 Backspace, \x7f
    // Delete, \t Tab) which would otherwise rasterize as tofu; \r normalizes
    // to \n like the doc editor.
    // oxlint-disable-next-line no-control-regex
    s = s.replace(/\r\n?/g, "\n").replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, "");
    if (e.field === "link") s = s.replace(/\n+/g, "");
    if (!s) return;
    const lo = Math.min(e.caret, e.anchor), hi = Math.max(e.caret, e.anchor);
    this.mutateEdit(kind ?? (lo === hi ? "type" : "replace"), () => {
      if (this.spanField()) {
        this.withInlineEditor(editor => editor.insertText(s, { autoformat: kind !== "paste" }));
      } else {
        const t = this.editText();
        this.setEditText(t.slice(0, lo) + s + t.slice(hi));
        e.caret = lo + s.length;
        e.anchor = e.caret;
      }
    });
    this.blinkT = 0;
    this.dirty();
  }

  private deleteEditRange(off: number, count: number): boolean {
    const e = this.editing;
    if (!e) return false;
    const len = this.editText().length;
    const at = Math.max(0, Math.min(off, len));
    const n = Math.max(0, Math.min(count, len - at));
    if (!n) return false;
    return this.mutateEdit("delete", () => {
      if (this.spanField()) {
        this.withInlineEditor(editor => editor.deleteRange(at, at + n));
      } else {
        const t = this.editText();
        this.setEditText(t.slice(0, at) + t.slice(at + n));
      }
      e.caret = at;
      e.anchor = at;
    });
  }

  private deleteSel(): boolean {
    const e = this.editing!;
    if (e.caret === e.anchor) return false;
    const lo = Math.min(e.caret, e.anchor), hi = Math.max(e.caret, e.anchor);
    return this.deleteEditRange(lo, hi - lo);
  }

  /** Toggle a mark (b/i/u/s/m) on the selection, or arm/disarm it as a pending
   *  typing style on a collapsed caret. Mixed selections toggle ON first. */
  private applyMark(k: WbMark): void {
    if (!this.spanField()) return;
    const format: RichTextFormat = k === "b" ? "bold" : k === "i" ? "italic" :
      k === "u" ? "underline" : k === "s" ? "strike" : "code";
    const e = this.editing!;
    if (e.caret === e.anchor) {
      this.withInlineEditor(editor => editor.toggleFormat(format));
      this.blinkT = 0;
      this.dirty();
      return;
    }
    this.mutateEdit("format", () => {
      this.withInlineEditor(editor => editor.toggleFormat(format));
    });
    this.dirty();
  }

  /** Set an attribute (c/h/f/px) on the selection — `undefined` clears the
   *  override so the span inherits the item default again. */
  private applySpanAttr(k: "c" | "h" | "f" | "px", v: number | WbFont | undefined): void {
    if (!this.spanField()) return;
    const patch: RichInlineStyle = {};
    if (k === "c") patch.colorIndex = v as number | undefined;
    else if (k === "h") patch.highlightIndex = v as number | undefined;
    else if (k === "f") patch.family = v ? (v === "mono" ? "jetbrains" : v as "inter" | "hand") : undefined;
    else patch.sizePx = v as number | undefined;
    const e = this.editing!;
    if (e.caret === e.anchor) {
      this.withInlineEditor(editor => editor.applyStylePatch(patch));
      this.dirty();
      return;
    }
    this.mutateEdit("format", () => {
      this.withInlineEditor(editor => editor.applyStylePatch(patch));
    });
    this.dirty();
  }

  /** Ctrl+\ — strip every mark/attr from the selection (or disarm pending). */
  private clearFormat(): void {
    if (!this.spanField()) return;
    const e = this.editing!;
    if (e.caret === e.anchor) {
      this.withInlineEditor(editor => editor.clearFormatting());
      this.dirty();
      return;
    }
    this.mutateEdit("format", () => {
      this.withInlineEditor(editor => editor.clearFormatting());
    });
    this.dirty();
  }

  /** Selected text of the active edit session ("" when collapsed). */
  private editSelText(): string {
    const e = this.editing!;
    const t = this.editText();
    return t.slice(Math.min(e.caret, e.anchor), Math.max(e.caret, e.anchor));
  }

  private clipSet(text: string): void {
    clipboardSet(text);
  }

  private clipGet(): string {
    return clipboardGet();
  }

  private moveCaretTo(idx: number, extend: boolean): void {
    const e = this.editing!;
    idx = Math.max(0, Math.min(this.editText().length, idx));
    e.caret = idx;
    if (!extend) e.anchor = idx;
    this.blinkT = 0;
  }

  /** Copy/cut the in-edit selection — keeps the span slice so a re-paste in
   *  another whiteboard text restores formatting. */
  private editCopy(cut: boolean): void {
    const e = this.editing!;
    const t = this.editSelText();
    const lo = Math.min(e.caret, e.anchor), hi = Math.max(e.caret, e.anchor);
    const spans = this.spanField() && t ? sliceSpans(this.editSpans(), lo, hi) : [];
    const clipText = spans.length
      ? serializeInline(wbSpansToRich(spans).map(span => ({ text: span.text, style: span.style ?? {} })))
      : t;
    this.clipSet(clipText);
    this.lastTextClip = spans.length ? { text: clipText, spans } : null;
    if (cut && this.deleteSel()) this.dirty();
  }

  /** Layout frame/item used by the editor hit-map. Connector labels use a
   *  compact path-centered probe frame rather than the connector AABB. */
  private editGeom(it: WbItem, field: SpanField): { item: WbItem; frame: Frame; lay: ReturnType<typeof richLayout> } {
    if (field === "boundText" && (it.kind === "line" || it.kind === "arrow")) {
      const g = connectorTextLayout(it, this.wb.items, this.measure, this.wb.cam.zoom);
      return { item: g.item, frame: g.frame, lay: g.lay };
    }
    return { item: it, frame: frameOf(it, this.measure), lay: richLayout(it, field, this.measure) };
  }

  /** Caret offset for a point inside the item being edited. */
  private caretAt(it: WbItem, sx: number, sy: number): number {
    const e = this.editing!;
    const f = frameOf(it, this.measure);
    const c = frameCenter(f);
    const lx = this.s2wX(sx), ly = this.s2wY(sy);
    const p = it.angle ? unrot(lx, ly, c.x, c.y, it.angle) : { x: lx, y: ly };
    const field = (e.field === "boundText" ? "boundText" : "text") as SpanField;
    const g = this.editGeom(it, field);
    const startY = textStartY(g.item, field, g.frame, g.lay);
    const { line } = lineAtY(g.lay, p.y - startY);
    const baseX = lineBaseX(g.item, field, g.frame, line, g.lay);
    return offsetAtX(line, p.x - baseX, this.measure);
  }

  /** Map a click to a caret index for the item being edited. */
  private clickToCaret(it: WbItem, sx: number, sy: number, extend: boolean): void {
    this.moveCaretTo(this.caretAt(it, sx, sy), extend);
  }

  /** Caret index for a click inside the floating link editor — single line,
   *  prefix-measured like clickToCaret but against the link-edit rect. */
  private linkClickToCaret(sx: number, extend: boolean): void {
    const r = this.linkEditRect;
    if (!r) return;
    const str = this.editText();
    const tx = sx - r.x - 10 - LINK_ICON_W;
    // The link editor draws in screen px — measure with advance, not the
    // world-unit measure (which is quantized to the zoom-scaled raster size).
    const pt = this.painter();
    const linkFace = faceFor("inter");
    let idx = str.length;
    for (let i = 0; i <= str.length; i++) {
      const w = pt.advance(linkFace, LINK_EDIT_FS, str.slice(0, i));
      const wN = pt.advance(linkFace, LINK_EDIT_FS, str.slice(0, i + 1));
      if (tx < (w + wN) / 2) { idx = i; break; }
    }
    this.moveCaretTo(idx, extend);
  }

  private editKey(e: KeyboardEvent): boolean {
    const k = e.key;
    const ed = this.editing!;
    if (k === "Escape") {
      if (this.fmtPopKind) { this.fmtPopKind = null; this.framePending = true; return true; }
      this.commitEdit();
      return true;
    }
    const ctrl = e.ctrlKey || e.metaKey;
    if (ctrl) {
      switch (k.toLowerCase()) {
        case "a": ed.anchor = 0; ed.caret = this.editText().length; return true;
        case "c": this.editCopy(false); return true;
        case "x":
          if (e.shiftKey) { this.applyMark("s"); return true; }
          this.editCopy(true); return true;
        case "v": {
          const clip = clipboardGetRich();
          // oxlint-disable-next-line no-control-regex — strip control chars
          const t = clip.text.replace(/\r\n?/g, "\n").replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g, "");
          if (!t) return true;
          const internal = this.lastTextClip;
          if (this.spanField() && internal?.text === t) {
            // In-place re-paste restores the copied span styles.
            this.mutateEdit("paste", () => {
              this.withInlineEditor(editor => editor.insertSpans(wbSpansToRich(internal.spans)));
            });
            this.blinkT = 0;
            this.dirty();
          } else if (this.spanField()) {
            // Cross-editor rich text travels as markdown on the plain-text
            // clipboard; HTML offers use the document editor's HTML→md path.
            const source = clip.html ? (htmlToMarkdown(clip.html) ?? t) : t;
            this.mutateEdit("paste", () => {
              this.withInlineEditor(editor => editor.insertSpans(
                parseInline(source).map(span => ({ text: span.text, style: span.patch })),
              ));
            });
            this.blinkT = 0;
            this.dirty();
          } else {
            this.insertEditText(t, "paste");
          }
          return true;
        }
        case "b": this.applyMark("b"); return true;
        case "i": this.applyMark("i"); return true;
        case "u": this.applyMark("u"); return true;
        case "e": this.applyMark("m"); return true;
        case "s": if (e.shiftKey) this.applyMark("s"); return true;
        case "\\": this.clearFormat(); return true;
        case "z": if (e.shiftKey) this.redoEdit(); else this.undoEdit(); return true;
        case "y": this.redoEdit(); return true;
        case "arrowleft": this.moveCaretTo(this.wordEdge(-1), e.shiftKey); return true;
        case "arrowright": this.moveCaretTo(this.wordEdge(1), e.shiftKey); return true;
        case "backspace": {
          if (!this.deleteSel()) {
            const edge = this.wordEdge(-1);
            this.deleteEditRange(edge, ed.caret - edge);
          }
          this.dirty();
          return true;
        }
        case "delete": {
          if (!this.deleteSel()) {
            const edge = this.wordEdge(1);
            this.deleteEditRange(ed.caret, edge - ed.caret);
          }
          this.dirty();
          return true;
        }
      }
      return true;
    }
    switch (k) {
      case "Backspace": {
        if (!this.deleteSel() && ed.caret > 0) {
          const at = codepointLeft(this.editText(), ed.caret);
          this.deleteEditRange(at, ed.caret - at);
        }
        this.dirty();
        return true;
      }
      case "Delete": {
        if (!this.deleteSel() && ed.caret < this.editText().length) {
          const next = codepointRight(this.editText(), ed.caret);
          this.deleteEditRange(ed.caret, next - ed.caret);
        }
        this.dirty();
        return true;
      }
      case "Enter":
        if (ed.field === "link") this.commitEdit();
        else this.insertEditText("\n");
        return true;
      case "Tab":
        if (ed.field === "link") this.commitEdit();
        else this.insertEditText("  ");
        return true;
      case "ArrowLeft": this.moveCaretTo(codepointLeft(this.editText(), ed.caret), e.shiftKey); return true;
      case "ArrowRight": this.moveCaretTo(codepointRight(this.editText(), ed.caret), e.shiftKey); return true;
      case "ArrowUp": this.moveCaretTo(ed.field === "link" ? 0 : this.lineDelta(-1), e.shiftKey); return true;
      case "ArrowDown": this.moveCaretTo(ed.field === "link" ? this.editText().length : this.lineDelta(1), e.shiftKey); return true;
      case "Home": this.moveCaretTo(this.lineStart(), e.shiftKey); return true;
      case "End": this.moveCaretTo(this.lineEnd(), e.shiftKey); return true;
      default:
        if (k.length === 1) {
          this.pendingChars.push({ ch: k, t: performance.now() });
          if (this.pendingChars.length > 32) this.pendingChars.shift();
          this.insertEditText(k);
          return true;
        }
        return false;
    }
  }

  /** Select the whitespace-delimited word under the caret (double-click). */
  private selectEditWord(): void {
    const ed = this.editing!;
    const t = this.editText();
    let a = ed.caret, b = ed.caret;
    for (; a > 0 && !/\s/.test(t[a - 1]!); a--) {}
    for (; b < t.length && !/\s/.test(t[b]!); b++) {}
    ed.anchor = a; ed.caret = b;
    this.blinkT = 0;
    this.dirty();
  }

  /** Triple-click: select the whole laid (visual) line under the caret. */
  private selectEditLine(it: WbItem): void {
    const ed = this.editing!;
    const field = (ed.field === "boundText" ? "boundText" : "text") as SpanField;
    const { line } = lineForOff(this.editGeom(it, field).lay, ed.caret);
    ed.anchor = line.start;
    ed.caret = line.end;
    this.blinkT = 0;
    this.dirty();
  }

  /** Whitespace-delimited word bounds around `off` (selectEditWord's range). */
  private wordRangeAt(off: number): [number, number] {
    const t = this.editText();
    let a = Math.min(off, t.length), b = a;
    for (; a > 0 && !/\s/.test(t[a - 1]!); a--) {}
    for (; b < t.length && !/\s/.test(t[b]!); b++) {}
    return [a, b];
  }

  /** Laid-line bounds containing `off` (selectEditLine's range). */
  private lineRangeAt(it: WbItem, off: number): [number, number] {
    const ed = this.editing!;
    const field = (ed.field === "boundText" ? "boundText" : "text") as SpanField;
    const { line } = lineForOff(this.editGeom(it, field).lay, off);
    return [line.start, line.end];
  }

  /** Extend the in-edit selection to a dragged point — char-granular
   *  normally, but a drag following a double/triple click keeps selecting
   *  whole words/lines (the range unions against the multi-click base). */
  private dragSelTo(it: WbItem, sx: number, sy: number, d: DraftState): void {
    const ed = this.editing!;
    const off = this.caretAt(it, sx, sy);
    if (d.selMode && d.selBase) {
      const [lo, hi] = d.selMode === "word" ? this.wordRangeAt(off) : this.lineRangeAt(it, off);
      ed.anchor = Math.min(d.selBase.lo, lo);
      ed.caret = Math.max(d.selBase.hi, hi);
      this.blinkT = 0;
    } else {
      this.moveCaretTo(off, true);
    }
  }

  private wordEdge(dir: -1 | 1): number {
    const t = this.editText();
    let i = this.editing!.caret;
    if (dir < 0) {
      for (; i > 0 && /\s/.test(t[i - 1]!); i--) {}
      for (; i > 0 && !/\s/.test(t[i - 1]!); i--) {}
    } else {
      for (; i < t.length && /\s/.test(t[i]!); i++) {}
      for (; i < t.length && !/\s/.test(t[i]!); i++) {}
    }
    return i;
  }

  private lineStart(): number {
    const t = this.editText();
    const i = this.editing!.caret;
    const nl = t.lastIndexOf("\n", i - 1);
    return nl + 1;
  }

  private lineEnd(): number {
    const t = this.editText();
    const i = this.editing!.caret;
    const nl = t.indexOf("\n", i);
    return nl < 0 ? t.length : nl;
  }

  /** Caret index one visual line up/down, keeping the pixel column. */
  private lineDelta(dir: -1 | 1): number {
    const it = this.editItem()!;
    const e = this.editing!;
    const field = (e.field === "boundText" ? "boundText" : "text") as SpanField;
    const g = this.editGeom(it, field);
    const lay = g.lay;
    const f = g.frame;
    const { line, li } = lineForOff(lay, e.caret);
    const next = lay.lines[li + dir];
    if (!next) return dir > 0 ? line.end : e.caret;
    const targetW = lineBaseX(g.item, field, f, line, lay) + xInLine(line, e.caret, this.measure);
    return offsetAtX(next, targetW - lineBaseX(g.item, field, f, next, lay), this.measure);
  }

  // ── image insertion ──────────────────────────────────────────────────────────

  /** Insert image files at the current cursor (or canvas center when the
   *  pointer is outside). Files are normalized into content-addressed PNG
   *  assets; one undo step covers a multi-file insert. */
  insertImageFilesPublic(paths: string[]): number {
    return this.insertImageFiles(paths);
  }

  private insertImageFiles(paths: string[], sx?: number, sy?: number): number {
    if (!this.active || !paths.length) return 0;
    const useCursor = sx === undefined || sy === undefined;
    const px = useCursor ? (this.cursor.x || this.rect.x + this.rect.w / 2) : sx!;
    const py = useCursor ? (this.cursor.y || this.rect.y + this.rect.h / 2) : sy!;
    let wx = this.s2wX(px), wy = this.s2wY(py);
    const snapshot = this.cloneItems();
    const news: WbItem[] = [];
    let failed = 0;
    paths.forEach(path => {
      try {
        const img = saveImageAsset(new Uint8Array(readFileSync(path)));
        if (!img) { failed++; return; }
        const scale = Math.min(1, 480 / img.width, 360 / img.height);
        const w = Math.max(8, img.width * scale), h = Math.max(8, img.height * scale);
        const it = this.newItem("image", wx - w / 2, wy - h / 2);
        it.asset = img.id;
        it.w = w; it.h = h;
        news.push(it);
        wx += 24; wy += 24;
      } catch {
        failed++;
      }
    });
    if (!news.length) {
      if (failed) this.showToast(failed === 1 ? "Image decode failed" : `${failed} images failed to decode`);
      return 0;
    }
    this.pushUndo(snapshot);
    this.wb.items.push(...news);
    this.selected = new Set(news.map(i => i.id));
    this.dirty();
    if (failed) this.showToast(`${failed} image${failed === 1 ? "" : "s"} skipped`);
    return news.length;
  }

  private async insertImageDialog(): Promise<void> {
    const paths = await downdraft.showOpenDialog?.({
      title: "Insert image", multi: true,
      filters: [{ name: "Images", extensions: ["png", "jpg", "jpeg", "webp", "gif", "bmp", "avif"] }],
    });
    if (paths?.length) this.insertImageFiles(paths);
  }

  // ── clipboard / ordering / grouping ──────────────────────────────────────────

  private copySelection(cut: boolean): void {
    const sel = this.selectionItems();
    if (!sel.length) return;
    this.clipboard = JSON.parse(JSON.stringify(sel)) as WbItem[];
    this.clipSet(JSON.stringify({ app: "salticus", items: this.clipboard }));
    if (cut) this.deleteSelection();
  }

  private paste(): void {
    let src = this.clipboard;
    if (!src.length) {
      // Cross-window/session paste: recover items from the OS clipboard JSON.
      try {
        const raw = JSON.parse(this.clipGet()) as { app?: string; items?: Partial<WbItem>[] } | null;
        if (raw && raw.app === "salticus" && Array.isArray(raw.items)) {
          src = raw.items.map(i => normalizeWbItem(i as WbItem));
        }
      } catch { /* not ours */ }
    }
    if (!src.length) return;
    this.pushUndo();
    const box = combineAABBs(src.map((i) => frameOf(i, this.measure)));
    const cx = this.s2wX(this.cursor.x || (this.rect.x + this.rect.w / 2));
    const cy = this.s2wY(this.cursor.y || (this.rect.y + this.rect.h / 2));
    const dx = cx - (box.x + box.w / 2), dy = cy - (box.y + box.h / 2);
    const gid = newId("grp");
    const idMap = new Map<string, string>();
    src.forEach(i => idMap.set(i.id, newId("wb")));
    const news: WbItem[] = src.map((i) => {
      const it = JSON.parse(JSON.stringify(i)) as WbItem;
      it.id = idMap.get(i.id)!;
      it.x += dx; it.y += dy;
      if (i.group) it.group = `${i.group}+${gid}`;
      // Connector bindings survive a copy only when their host was copied in
      // the same selection; external hosts would otherwise capture the paste.
      it.bindStart = it.bindStart && idMap.has(it.bindStart.id)
        ? { ...it.bindStart, id: idMap.get(it.bindStart.id)! } : null;
      it.bindEnd = it.bindEnd && idMap.has(it.bindEnd.id)
        ? { ...it.bindEnd, id: idMap.get(it.bindEnd.id)! } : null;
      // Frame membership survives only when the frame came along.
      it.frameId = it.frameId && idMap.has(it.frameId) ? idMap.get(it.frameId) : undefined;
      return it;
    });
    this.wb.items.push(...news);
    this.selected = new Set(news.map((i) => i.id));
    this.dirty();
  }

  private duplicate(): void {
    const sel = this.selectionItems();
    if (!sel.length) return;
    this.pushUndo();
    const idMap = new Map<string, string>();
    const news = sel.map((i) => {
      const it = JSON.parse(JSON.stringify(i)) as WbItem;
      idMap.set(i.id, newId("wb"));
      return it;
    });
    for (let i = 0; i < news.length; i++) {
      news[i]!.id = idMap.get(sel[i]!.id)!;
      news[i]!.x += 16; news[i]!.y += 16;
      if (news[i]!.bindStart && idMap.has(news[i]!.bindStart!.id)) news[i]!.bindStart!.id = idMap.get(news[i]!.bindStart!.id)!;
      else news[i]!.bindStart = null;
      if (news[i]!.bindEnd && idMap.has(news[i]!.bindEnd!.id)) news[i]!.bindEnd!.id = idMap.get(news[i]!.bindEnd!.id)!;
      else news[i]!.bindEnd = null;
      const fid = news[i]!.frameId;
      news[i]!.frameId = fid && idMap.has(fid) ? idMap.get(fid)! : undefined;
      if (sel[i]!.group) news[i]!.group = sel[i]!.group;
    }
    // Regroup duplicates under their own group ids.
    const gmap = new Map<string, string>();
    news.forEach(it => {
      if (!it.group) return;
      if (!gmap.has(it.group)) gmap.set(it.group, newId("grp"));
      it.group = gmap.get(it.group)!;
    });
    this.wb.items.push(...news);
    this.selected = new Set(news.map((i) => i.id));
    this.dirty();
  }

  private deleteSelection(): void {
    const sel = this.selectionItems();
    if (!sel.length) return;
    this.pushUndo();
    const ids = new Set(sel.map((i) => i.id));
    this.wb.items = this.wb.items.filter((i) => !ids.has(i.id));
    // Clear dangling bindings.
    this.wb.items.forEach(it => {
      if (it.bindStart && ids.has(it.bindStart.id)) it.bindStart = null;
      if (it.bindEnd && ids.has(it.bindEnd.id)) it.bindEnd = null;
    });
    this.selected.clear();
    if (this.liveWeb && ids.has(this.liveWeb.itemId)) void this.deactivateWeb();
    this.dirty();
  }

  private reorder(how: "fwd" | "bwd" | "front" | "back"): void {
    const sel = this.selectionItems();
    if (!sel.length) return;
    this.pushUndo();
    const ids = new Set(sel.map((i) => i.id));
    const items = this.wb.items;
    if (how === "front") {
      this.wb.items = [...items.filter((i) => !ids.has(i.id)), ...items.filter((i) => ids.has(i.id))];
    } else if (how === "back") {
      this.wb.items = [...items.filter((i) => ids.has(i.id)), ...items.filter((i) => !ids.has(i.id))];
    } else if (how === "fwd") {
      for (let i = items.length - 2; i >= 0; i--) {
        if (ids.has(items[i]!.id) && !ids.has(items[i + 1]!.id)) {
          const t = items[i]!; items[i] = items[i + 1]!; items[i + 1] = t;
        }
      }
    } else {
      for (let i = 1; i < items.length; i++) {
        if (ids.has(items[i]!.id) && !ids.has(items[i - 1]!.id)) {
          const t = items[i]!; items[i] = items[i - 1]!; items[i - 1] = t;
        }
      }
    }
    this.dirty();
  }

  private group(): void {
    const sel = this.selectionItems();
    if (sel.length < 2) return;
    this.pushUndo();
    const g = newId("grp");
    sel.forEach(it => { it.group = g; });
    this.dirty();
  }

  private ungroup(): void {
    const sel = this.selectionItems();
    if (!sel.some((i) => i.group)) return;
    this.pushUndo();
    sel.forEach(it => { it.group = undefined; });
    this.dirty();
  }

  /** Alignment for multi-selection (context menu + panel actions). */
  private align(mode: "left" | "cx" | "right" | "top" | "cy" | "bottom"): void {
    const sel = this.selectionItems();
    if (sel.length < 2) return;
    this.pushUndo();
    const box = combineAABBs(sel.map((i) => this.aabbOf(i)));
    sel.forEach(it => {
      const a = this.aabbOf(it);
      if (mode === "left") it.x += box.x - a.x;
      else if (mode === "cx") it.x += (box.x + box.w / 2) - (a.x + a.w / 2);
      else if (mode === "right") it.x += (box.x + box.w) - (a.x + a.w);
      else if (mode === "top") it.y += box.y - a.y;
      else if (mode === "cy") it.y += (box.y + box.h / 2) - (a.y + a.h / 2);
      else it.y += (box.y + box.h) - (a.y + a.h);
    });
    this.dirty();
  }

  private distribute(axis: "h" | "v"): void {
    const sel = this.selectionItems();
    if (sel.length < 3) return;
    this.pushUndo();
    const entries = sel.map((i) => ({ it: i, a: this.aabbOf(i) }));
    entries.sort((m, n) => axis === "h" ? m.a.x - n.a.x : m.a.y - n.a.y);
    const first = entries[0]!, last = entries[entries.length - 1]!;
    const span = axis === "h" ? (last.a.x + last.a.w / 2) - (first.a.x + first.a.w / 2)
      : (last.a.y + last.a.h / 2) - (first.a.y + first.a.h / 2);
    const step = span / (entries.length - 1);
    for (let i = 1; i < entries.length - 1; i++) {
      const target = axis === "h" ? first.a.x + first.a.w / 2 + step * i
        : first.a.y + first.a.h / 2 + step * i;
      const e = entries[i]!;
      const cur = axis === "h" ? e.a.x + e.a.w / 2 : e.a.y + e.a.h / 2;
      if (axis === "h") e.it.x += target - cur;
      else e.it.y += target - cur;
    }
    this.dirty();
  }

  /** Unrotated local frame — linears use their routed geometry so curves,
   *  grid stubs and rounded detours stay inside selection/export bounds. */
  private localFrame(it: WbItem): Frame {
    if (it.kind === "line" || it.kind === "arrow") {
      const pts = connectorBasePoints(it, this.wb.items, this.measure, this.wb.cam.zoom);
      const cs: { x: number; y: number }[] = [];
      for (let i = 0; i + 1 < pts.length; i += 2) cs.push({ x: pts[i]!, y: pts[i + 1]! });
      if (cs.length) return combineAABBs(cs.map((p) => ({ x: p.x, y: p.y, w: 0, h: 0 })));
    }
    return frameOf(it, this.measure);
  }

  private aabbOf(it: WbItem): Frame {
    const f = this.localFrame(it);
    if (!it.angle) return f;
    const c = frameCenter(f);
    const cs = [[f.x, f.y], [f.x + f.w, f.y], [f.x + f.w, f.y + f.h], [f.x, f.y + f.h]]
      .map(([x, y]) => rot(x!, y!, c.x, c.y, it.angle));
    return combineAABBs(cs.map((p) => ({ x: p.x, y: p.y, w: 0, h: 0 })));
  }

  // ── resize / rotate ─────────────────────────────────────────────────────────

  private resizeMove(wx: number, wy: number, shift: boolean, alt: boolean): void {
    const d = this.draft;
    if (!d || d.kind !== "resize" || !d.box0 || !d.resizeItems) return;
    const F0 = d.box0;
    const single = d.resizeItems.length === 1 ? d.resizeItems[0]!.it : null;
    const angle = single ? single.angle : 0;
    const c0 = frameCenter(F0);
    // Pointer in the box's local frame.
    const p = angle ? unrot(wx, wy, c0.x, c0.y, angle) : { x: wx, y: wy };
    const m = this.handleMask(d.handle!);
    const min = 4;

    // Grid on → the dragged edges land on grid lines. Otherwise object
    // snapping aligns the moving edge to other items' edges/centers.
    if (this.wbGrid && !angle && !alt) {
      const g = this.gridSize;
      if (m.ex !== 0) p.x = Math.round(p.x / g) * g;
      if (m.ey !== 0) p.y = Math.round(p.y / g) * g;
      this.snapGuide = null;
    } else if (!angle && !alt) {
      const ids = new Set(d.resizeItems.map(r => r.it.id));
      const others = this.wb.items.filter(i => !ids.has(i.id)).map(i => this.aabbOf(i));
      const tol = 6 / this.wb.cam.zoom;
      let bxv = 0, byv = 0;
      let bxg: number | null = null, byg: number | null = null;
      let bxd = tol, byd = tol;
      others.forEach(f => {
        [f.x, f.x + f.w / 2, f.x + f.w].forEach(c => {
          const delta = c - p.x;
          if (m.ex !== 0 && Math.abs(delta) <= bxd) { bxd = Math.abs(delta); bxv = delta; bxg = c; }
        });
        [f.y, f.y + f.h / 2, f.y + f.h].forEach(c => {
          const delta = c - p.y;
          if (m.ey !== 0 && Math.abs(delta) <= byd) { byd = Math.abs(delta); byv = delta; byg = c; }
        });
      });
      if (bxg !== null) p.x += bxv;
      if (byg !== null) p.y += byv;
      this.snapGuide = bxg !== null || byg !== null ? { gx: bxg, gy: byg } : null;
    } else {
      this.snapGuide = null;
    }

    // Anchor = opposite edge (local coords).
    const ax = m.ex < 0 ? F0.x + F0.w : m.ex > 0 ? F0.x : F0.x + F0.w / 2;
    const ay = m.ey < 0 ? F0.y + F0.h : m.ey > 0 ? F0.y : F0.y + F0.h / 2;
    let w1 = m.ex === 0 ? F0.w : Math.max(min, Math.abs(p.x - ax));
    let h1 = m.ey === 0 ? F0.h : Math.max(min, Math.abs(p.y - ay));
    if (shift && m.ex !== 0 && m.ey !== 0) {
      const k = Math.max(w1 / F0.w, h1 / F0.h);
      w1 = Math.max(min, F0.w * k);
      h1 = Math.max(min, F0.h * k);
    }

    let F1: Frame;
    if (single && angle) {
      // Keep the anchor fixed in world space under rotation.
      const A = { x: ax, y: ay };
      const Aw = rot(A.x, A.y, c0.x, c0.y, angle);
      const b = { x: -m.ex * w1 / 2, y: -m.ey * h1 / 2 };
      const Rb = rot(b.x, b.y, 0, 0, angle);
      const o1 = { x: Aw.x - Rb.x, y: Aw.y - Rb.y };
      F1 = { x: o1.x - w1 / 2, y: o1.y - h1 / 2, w: w1, h: h1 };
    } else {
      const nx = m.ex < 0 ? ax - w1 : m.ex > 0 ? ax : F0.x + (F0.w - w1) / 2;
      const ny = m.ey < 0 ? ay - h1 : m.ey > 0 ? ay : F0.y + (F0.h - h1) / 2;
      F1 = { x: nx, y: ny, w: w1, h: h1 };
    }

    if (single) {
      this.applyResize(single, d.resizeItems[0]!.f, F1, m);
    } else {
      // Scale every selected item's frame into the new box.
      const sx = w1 / (F0.w || 1), sy = h1 / (F0.h || 1);
      d.resizeItems.forEach(r => {
        const nf: Frame = {
          x: F1.x + (r.f.x - F0.x) * sx,
          y: F1.y + (r.f.y - F0.y) * sy,
          w: r.f.w * sx,
          h: r.f.h * sy,
        };
        this.applyResize(r.it, r.f, nf, { ex: 1, ey: 1 });
      });
    }
  }

  /** Write a resized frame back into an item (scales points, fonts). */
  private applyResize(it: WbItem, f0: Frame, f1: Frame, m: { ex: number; ey: number }): void {
    if (it.kind === "text") {
      const kx = f1.w / (f0.w || 1), ky = f1.h / (f0.h || 1);
      const k = m.ex !== 0 && m.ey !== 0 ? (kx + ky) / 2 : (m.ex !== 0 ? kx : ky);
      const kk = Math.max(0.2, k);
      it.size = Math.max(6, Math.min(200, it.size * kk));
      // Explicit span sizes scale with the item so the mix stays proportional.
      it.spans?.forEach(sp => {
        if (sp.st?.px) sp.st.px = Math.max(4, Math.min(200, sp.st.px * kk));
      });
      const f = textFrame(it, this.measure);
      it.w = f.w; it.h = f.h;
      // Anchor top-left-ish to the resized frame origin.
      it.x = f1.x; it.y = f1.y;
      return;
    }
    it.x = f1.x; it.y = f1.y; it.w = f1.w; it.h = f1.h;
    if (it.points && it.points.length >= 2) {
      const sx = f1.w / (f0.w || 1), sy = f1.h / (f0.h || 1);
      for (let i = 0; i + 1 < it.points.length; i += 2) {
        it.points[i] = it.points[i]! * sx;
        it.points[i + 1] = it.points[i + 1]! * sy;
      }
    }
  }

  private rotateMove(wx: number, wy: number, shift: boolean): void {
    const d = this.draft;
    if (!d || d.kind !== "rotate" || !d.box0 || !d.resizeItems) return;
    const c = frameCenter(d.box0);
    const a = Math.atan2(wy - c.y, wx - c.x);
    let delta = a - (d.angle0 ?? 0);
    if (shift) delta = Math.round(delta / (Math.PI / 12)) * (Math.PI / 12);
    const single = d.resizeItems.length === 1;
    for (let i = 0; i < d.resizeItems.length; i++) {
      const r = d.resizeItems[i]!;
      const a0 = d.itemsAngle0![i]!;
      // Frames and web embeds are axis-aligned chrome — their content can't
      // rotate (the browser texture is screen-space), so they stay upright.
      r.it.angle = (r.it.kind === "frame" || r.it.kind === "web") ? 0 : a0 + delta;
      if (!single) {
        // Rotate the item's frame center about the box center.
        const fc = frameCenter(r.f);
        const nc = rot(fc.x, fc.y, c.x, c.y, delta);
        r.it.x = nc.x - r.f.w / 2;
        r.it.y = nc.y - r.f.h / 2;
      }
    }
  }

  private handleMask(h: string): { ex: number; ey: number } {
    return {
      ex: h.includes("w") ? -1 : h.includes("e") ? 1 : 0,
      ey: h.includes("n") ? -1 : h.includes("s") ? 1 : 0,
    };
  }

  private handleAt(sx: number, sy: number): string | null {
    const h = this.handleRects.find(h => Math.abs(sx - h.x) <= 6 && Math.abs(sy - h.y) <= 6);
    return h ? h.id : null;
  }

  // ── context menu ────────────────────────────────────────────────────────────

  /** Export format rows shared by whole-board and selection menus. Saves are
   *  grouped separately from clipboard copies so the two destinations scan as
   *  two small blocks inside one cascading Export menu. */
  private exportMenuRows(only?: WbItem[]): MenuRow[] {
    return [
      { label: "Save as SVG", enabled: true, action: () => void this.exportWb("svg", "save", only) },
      { label: "Save as PNG", enabled: true, action: () => void this.exportWb("png", "save", only) },
      { label: "Save as PDF", enabled: true, action: () => void this.exportWb("pdf", "save", only) },
      "sep",
      { label: "Copy as SVG", enabled: true, action: () => void this.exportWb("svg", "copy", only) },
      { label: "Copy as PNG", enabled: true, action: () => void this.exportWb("png", "copy", only) },
      { label: "Copy as PDF", enabled: true, action: () => void this.exportWb("pdf", "copy", only) },
    ];
  }

  private openMenu(sx: number, sy: number, wx: number, wy: number): void {
    const hitIt = this.hitAt(wx, wy);
    if (hitIt && !this.selected.has(hitIt.id)) this.selected = new Set([hitIt.id]);
    if (!hitIt) {
      // Unfilled shapes only hit their stroke during normal picking, but a
      // right-click anywhere inside an active selection must not collapse it —
      // otherwise selection export is almost undiscoverable on unfilled nodes.
      const box = this.selectionBox();
      const insideSel = !!box && wx >= box.f.x && wx <= box.f.x + box.f.w &&
        wy >= box.f.y && wy <= box.f.y + box.f.h;
      if (!insideSel) this.selected.clear();
    }
    const sel = this.selectionItems();
    const multi = sel.length > 1;
    const entries: MenuRow[] = [];
    if (sel.length) {
      entries.push(
        { label: "Copy", key: "Ctrl+C", enabled: true, action: () => this.copySelection(false) },
        { label: "Cut", key: "Ctrl+X", enabled: true, action: () => this.copySelection(true) },
        { label: "Duplicate", key: "Ctrl+D", enabled: true, action: () => this.duplicate() },
        "sep",
        { label: "Copy style", key: "Ctrl+Alt+C", enabled: true, action: () => this.copyStyle() },
        { label: "Paste style", key: "Ctrl+Alt+V", enabled: this.copiedStyle !== null, action: () => this.pasteStyle() },
        "sep",
        { label: "Bring forward", key: "Ctrl+]", enabled: true, action: () => this.reorder("fwd") },
        { label: "Send backward", key: "Ctrl+[", enabled: true, action: () => this.reorder("bwd") },
        { label: "Bring to front", enabled: true, action: () => this.reorder("front") },
        { label: "Send to back", enabled: true, action: () => this.reorder("back") },
        "sep",
        { label: "Group", key: "Ctrl+G", enabled: multi, action: () => this.group() },
        { label: "Ungroup", key: "Ctrl+Shift+G", enabled: sel.some((i) => i.group), action: () => this.ungroup() },
      );
      if (multi) {
        entries.push("sep",
          { label: "Align left", enabled: true, action: () => this.align("left") },
          { label: "Align center", enabled: true, action: () => this.align("cx") },
          { label: "Align right", enabled: true, action: () => this.align("right") },
          { label: "Align top", enabled: true, action: () => this.align("top") },
          { label: "Align middle", enabled: true, action: () => this.align("cy") },
          { label: "Align bottom", enabled: true, action: () => this.align("bottom") },
          { label: "Distribute horizontally", enabled: sel.length >= 3, action: () => this.distribute("h") },
          { label: "Distribute vertically", enabled: sel.length >= 3, action: () => this.distribute("v") },
        );
      }
      if (!multi) {
        const it = sel[0]!;
        entries.push("sep",
          { label: it.kind === "line" || it.kind === "arrow"
              ? (it.boundText ? "Edit label" : "Add label")
              : it.kind === "frame" ? "Rename frame"
              : it.kind === "web" ? "Edit embed text"
              : (it.boundText ? "Edit text" : "Add text"),
            key: "Enter", enabled: it.kind !== "image" && it.kind !== "stroke",
            action: () => it.kind === "frame" ? this.openFrameRename(it) : this.openEditFor(it) },
          { label: it.kind === "web" ? "Edit URL…" : it.link ? "Edit link…" : "Add link…",
            enabled: true, action: () => this.openLinkEdit(it) },
        );
        if (it.kind === "web") {
          const live = this.liveWeb?.itemId === it.id;
          entries.push(
            { label: live ? "Deactivate live page" : "Activate live page",
              key: "dbl-click", enabled: !live && !!it.link || live,
              action: () => { if (live) void this.deactivateWeb(); else void this.activateWeb(it); } },
            { label: "Refresh snapshot", enabled: !!it.link && !live,
              action: () => this.refreshWebSnapshot(it) },
          );
        }
        if (it.link) {
          entries.push(
            { label: "Open link", key: "Ctrl+click", enabled: true, action: () => this.followLink(it.link!) },
            { label: "Remove link", enabled: true, action: () => { this.pushUndo(); it.link = undefined; this.dirty(); } },
          );
        }
      }
      entries.push("sep",
        { label: "Export", enabled: true, submenu: this.exportMenuRows(sel) },
        "sep",
        { label: "Delete", key: "Del", enabled: true, action: () => this.deleteSelection() },
      );
    } else {
      entries.push(
        { label: "Insert image…", key: "Ctrl+I", enabled: true, action: () => void this.insertImageDialog() },
        { label: "Insert web embed…", key: "W", enabled: true, action: () => { this.insertWebAt(wx, wy); } },
        { label: "Paste", key: "Ctrl+V", enabled: this.clipboard.length > 0, action: () => this.paste() },
        { label: "Select all", key: "Ctrl+A", enabled: this.wb.items.length > 0, action: () => { this.selected = new Set(this.wb.items.map((i) => i.id)); } },
        "sep",
        { label: "Zoom to fit", key: "Shift+1", enabled: this.wb.items.length > 0, action: () => this.zoomToFit() },
        { label: "Reset zoom", key: "Ctrl+0", enabled: true, action: () => this.zoomReset() },
        { label: `${this.wbGrid ? "Hide" : "Show"} grid (${this.gridSize}px)`, enabled: true, action: () => { this.wb.grid = !this.wbGrid; this.dirty(); } },
        { label: "Grid: smaller", enabled: this.gridSize > GRID_SIZES[0]!, action: () => this.stepGrid(-1) },
        { label: "Grid: larger", enabled: this.gridSize < GRID_SIZES[GRID_SIZES.length - 1]!, action: () => this.stepGrid(1) },
        "sep",
        { label: "Export", enabled: this.wb.items.length > 0, submenu: this.exportMenuRows() },
      );
    }
    this.subMenuRect = null;
    this.menu = { x: sx, y: sy, entries, hover: -1, openSub: -1, subHover: -1 };
  }

  private menuIndexAt(rows: MenuRow[], rect: UiRect | null, sy: number): number {
    if (!rect) return -1;
    let y = rect.y + 6;
    for (let i = 0; i < rows.length; i++) {
      const ent = rows[i]!;
      const h = ent === "sep" ? 9 : 24;
      if (sy >= y && sy < y + h) return ent === "sep" ? -1 : i;
      y += h;
    }
    return -1;
  }

  // ── toolbar / zoom / props callbacks ─────────────────────────────────────────

  private onToolbarClick(id: string): void {
    if (id === "lock") { this.toolLocked = !this.toolLocked; return; }
    if (id === "undo") { this.undo(); return; }
    if (id === "redo") { this.redo(); return; }
    if (id === "grid") { this.wb.grid = !this.wbGrid; this.dirty(); return; }
    if (id === "image") { void this.insertImageDialog(); return; }
    this.tool = id as Tool;
  }

  private onZoomClick(id: string): void {
    if (id === "zin") this.zoomStep(1.25);
    else if (id === "zout") this.zoomStep(1 / 1.25);
    else if (id === "zlabel") this.zoomReset();
    else if (id === "zfit") this.zoomToFit();
  }

  /** Step the grid spacing through the preset sizes. */
  private stepGrid(dir: -1 | 1): void {
    const cur = this.gridSize;
    let idx = 0;
    for (let i = 0; i < GRID_SIZES.length; i++) {
      if (Math.abs(GRID_SIZES[i]! - cur) < Math.abs(GRID_SIZES[idx]! - cur)) idx = i;
    }
    this.wb.gridSize = GRID_SIZES[Math.max(0, Math.min(GRID_SIZES.length - 1, idx + dir))];
    this.dirty();
  }

  private zoomSetCentered(zoom: number): void {
    const cx = this.rect.x + this.rect.w / 2, cy = this.rect.y + this.rect.h / 2;
    const wx = this.s2wX(cx), wy = this.s2wY(cy);
    const nz = Math.max(0.1, Math.min(10, zoom));
    this.wb.cam.x = wx - (cx - this.rect.x) / nz;
    this.wb.cam.y = wy - (cy - this.rect.y) / nz;
    this.wb.cam.zoom = nz;
    this.dirty();
  }

  private zoomStep(k: number): void {
    this.zoomSetCentered(this.wb.cam.zoom * k);
  }

  private zoomReset(): void {
    this.zoomStep(1 / this.wb.cam.zoom);
  }

  private zoomTo(box: Frame | null): void {
    if (!box || box.w < 1 || box.h < 1) { this.zoomReset(); return; }
    const pad = 80;
    const z = Math.max(0.1, Math.min(10,
      Math.min((this.rect.w - pad * 2) / box.w, (this.rect.h - pad * 2) / box.h)));
    this.wb.cam.zoom = z;
    this.wb.cam.x = box.x + box.w / 2 - (this.rect.w / z) / 2;
    this.wb.cam.y = box.y + box.h / 2 - (this.rect.h / z) / 2;
    this.dirty();
  }

  private zoomToFit(): void {
    if (!this.wb.items.length) { this.zoomReset(); return; }
    this.zoomTo(combineAABBs(this.wb.items.map((i) => this.aabbOf(i))));
  }

  private zoomToSelection(): void {
    const sel = this.selectionItems();
    if (!sel.length) { this.zoomToFit(); return; }
    this.zoomTo(combineAABBs(sel.map((i) => this.aabbOf(i))));
  }

  private styleFromItem(it: WbItem): WbStyleSnapshot {
    return {
      color: it.color, fill: it.fill, fillStyle: it.fillStyle,
      strokeStyle: it.strokeStyle, roughness: it.roughness, round: it.round,
      rectCornerRadius: it.rectCornerRadius ?? this.style.rectCornerRadius,
      size: it.size, fontSize: it.fontSize ?? (it.kind === "text" || it.kind === "sticky" ? it.size : this.style.fontSize),
      opacity: it.opacity ?? 1, font: it.font, startArrow: it.startArrow, endArrow: it.endArrow,
      arrowRoute: it.arrowRoute ?? this.style.arrowRoute,
      cornerRadius: it.cornerRadius ?? this.style.cornerRadius,
      edgeJumps: it.edgeJumps ?? this.style.edgeJumps,
      flow: it.flow ?? this.style.flow,
    };
  }

  /** Copy the first selected object's appearance for later paste. */
  private copyStyle(): void {
    const it = this.selectionItems()[0];
    if (!it) return;
    this.copiedStyle = this.styleFromItem(it);
    this.toast = { text: "Style copied", t: 1.6 };
    this.dirty();
  }

  /** Apply the copied appearance to the current selection. Kind-specific
   *  properties only land on compatible objects; with no selection it simply
   *  becomes the default style for newly drawn items. */
  private pasteStyle(): void {
    const st = this.copiedStyle;
    if (!st) return;
    const sel = this.selectionItems();
    if (sel.length) this.pushUndo();
    this.style.color = st.color;
    this.style.fill = st.fill;
    this.style.fillStyle = st.fillStyle;
    this.style.strokeStyle = st.strokeStyle;
    this.style.roughness = st.roughness;
    this.style.round = st.round;
    this.style.rectCornerRadius = st.rectCornerRadius;
    this.style.size = st.size;
    this.style.fontSize = st.fontSize;
    this.style.opacity = st.opacity;
    this.style.font = st.font;
    if (st.endArrow) this.style.endArrow = st.endArrow;
    this.style.arrowRoute = st.arrowRoute;
    this.style.cornerRadius = st.cornerRadius;
    this.style.edgeJumps = st.edgeJumps;
    this.style.flow = st.flow;

    sel.forEach(it => {
      it.color = st.color;
      it.opacity = st.opacity;
      if (CLOSED_KINDS.includes(it.kind)) {
        it.fill = st.fill;
        if (it.kind !== "sticky") it.fillStyle = st.fillStyle;
      }
      if (it.kind !== "text" && it.kind !== "sticky") it.size = st.size;
      if (it.kind !== "text") it.strokeStyle = st.strokeStyle;
      if (it.kind !== "text") it.roughness = st.roughness;
      if (it.kind === "rect" || LINEAR_KINDS.includes(it.kind)) it.round = st.round;
      if (it.kind === "rect") it.rectCornerRadius = st.rectCornerRadius;
      if (it.kind === "text" || it.kind === "sticky" || LINEAR_KINDS.includes(it.kind) || it.boundText !== undefined) {
        it.font = st.font;
        if (it.kind === "text" || it.kind === "sticky") {
          it.size = st.fontSize;
          if (it.kind === "text") {
            const f = textFrame(it, this.measure);
            it.w = f.w; it.h = f.h;
          }
        } else {
          it.fontSize = st.fontSize;
        }
      }
      if (LINEAR_KINDS.includes(it.kind)) {
        it.arrowRoute = st.arrowRoute;
        it.cornerRadius = st.cornerRadius;
        it.edgeJumps = st.edgeJumps;
        it.flow = st.flow;
        it.startArrow = st.startArrow;
        it.endArrow = st.endArrow;
      }
    });
    this.toast = { text: sel.length ? "Style pasted" : "Default style updated", t: 1.6 };
    this.dirty();
  }

  /** Property-panel apply: updates the selection AND the draw defaults. */
  private applyProp(id: string, value: string): void {
    const sel = this.selectionItems();
    const pushable = sel.length > 0;
    if (pushable) this.pushUndo();
    const forEach = (pred: (i: WbItem) => boolean, fn: (i: WbItem) => void) => {
      sel.forEach(it => { if (pred(it)) fn(it); });
    };
    switch (id) {
      case "stroke": {
        const v = Number(value);
        this.style.color = v;
        forEach(() => true, (it) => { it.color = v; });
        break;
      }
      case "fill": {
        const v = Number(value);
        this.style.fill = v;
        forEach((i) => CLOSED_KINDS.includes(i.kind), (it) => { it.fill = v; });
        break;
      }
      case "fillStyle": {
        this.style.fillStyle = value as WbItem["fillStyle"];
        forEach((i) => i.kind !== "sticky" && CLOSED_KINDS.includes(i.kind), (it) => {
          it.fillStyle = value as WbItem["fillStyle"];
          // A fill style on an unfilled shape is invisible — adopt the
          // current fill color (or the stroke's matching fill swatch).
          if (it.fill < 0) it.fill = this.style.fill >= 0 ? this.style.fill : it.color;
        });
        break;
      }
      case "sw": {
        const v = Number(value);
        this.style.size = v;
        forEach((i) => i.kind !== "text" && i.kind !== "sticky", (it) => { it.size = v; });
        break;
      }
      case "ss": {
        this.style.strokeStyle = value as WbItem["strokeStyle"];
        forEach((i) => i.kind !== "text", (it) => { it.strokeStyle = value as WbItem["strokeStyle"]; });
        break;
      }
      case "route": {
        const v = value as WbConnectorRoute;
        this.style.arrowRoute = v;
        forEach((i) => LINEAR_KINDS.includes(i.kind), (it) => { it.arrowRoute = v; });
        break;
      }
      case "jumps": {
        const curLinear = sel.find((i) => LINEAR_KINDS.includes(i.kind));
        const v = !(curLinear?.edgeJumps ?? this.style.edgeJumps);
        this.style.edgeJumps = v;
        forEach((i) => LINEAR_KINDS.includes(i.kind), (it) => { it.edgeJumps = v; });
        break;
      }
      case "flow": {
        const curLinear = sel.find((i) => LINEAR_KINDS.includes(i.kind));
        const v = !(curLinear?.flow ?? this.style.flow);
        this.style.flow = v;
        forEach((i) => LINEAR_KINDS.includes(i.kind), (it) => { it.flow = v; });
        break;
      }
      case "rough": {
        const v = Number(value);
        this.style.roughness = v;
        forEach((i) => i.kind !== "text", (it) => { it.roughness = v; });
        break;
      }
      case "edge": {
        const v = value === "round";
        this.style.round = v;
        forEach((i) => i.kind === "rect" || i.kind === "line" || i.kind === "arrow", (it) => { it.round = v; });
        break;
      }
      case "font": {
        this.style.font = value as WbItem["font"];
        forEach((i) => i.kind === "text" || i.kind === "sticky" || i.boundText !== undefined,
          (it) => { it.font = value as WbItem["font"]; });
        break;
      }
      case "fs": {
        const v = Number(value);
        this.style.fontSize = v;
        forEach((i) => i.kind === "text" || i.kind === "sticky" || i.boundText !== undefined, (it) => {
          if (it.kind === "text" || it.kind === "sticky") {
            it.size = v;
            if (it.kind === "text") { const f = textFrame(it, this.measure); it.w = f.w; it.h = f.h; }
          } else {
            it.fontSize = v;
          }
        });
        break;
      }
      case "ahStart": {
        const heads: WbArrowhead[] = ["none", "arrow", "triangle", "dot"];
        forEach((i) => LINEAR_KINDS.includes(i.kind), (it) => {
          const cur = heads.indexOf(it.startArrow ?? "none");
          it.startArrow = heads[(cur + 1) % heads.length];
        });
        break;
      }
      case "ahEnd": {
        const heads: WbArrowhead[] = ["none", "arrow", "triangle", "dot"];
        forEach((i) => LINEAR_KINDS.includes(i.kind), (it) => {
          const cur = heads.indexOf(it.endArrow ?? "arrow");
          it.endArrow = heads[(cur + 1) % heads.length];
          this.style.endArrow = it.endArrow;
        });
        break;
      }
      case "act": {
        if (value === "dup") this.duplicate();
        else if (value === "del") this.deleteSelection();
        else if (value === "fwd") this.reorder("fwd");
        else if (value === "bwd") this.reorder("bwd");
        else if (value === "front") this.reorder("front");
        else if (value === "back") this.reorder("back");
        else if (value === "grp") this.group();
        else if (value === "ungrp") this.ungroup();
        else if (value.startsWith("al")) this.align(value.slice(2) as "left" | "cx" | "right" | "top" | "cy" | "bottom");
        else if (value === "dh") this.distribute("h");
        else if (value === "dv") this.distribute("v");
        return; // actions manage their own undo
      }
    }
    if (pushable) this.dirty();
  }

  private onPropClick(id: string, value: string, r: UiRect, sx: number): void {
    if (id === "paletteOpen") {
      const kind = value as "stroke" | "fill";
      this.palettePop = this.palettePop?.kind === kind ? null : { kind, anchorY: r.y };
      this.framePending = true;
      return;
    }
    if (id === "opacity" || id === "radius" || id === "rectRadius") {
      // Begin a slider drag.
      this.draft = {
        kind: "slider", sliderId: id, startWX: 0, startWY: 0,
        sx0: r.x, sy0: r.y, moved: false, items0: this.cloneItems(),
      };
      this.sliderMove(sx);
      return;
    }
    this.applyProp(id, value);
  }

  private sliderMove(sx: number): void {
    const d = this.draft;
    if (!d || d.kind !== "slider") return;
    const trackW = 96;
    const t = Math.max(0, Math.min(1, (sx - d.sx0) / trackW));
    const sel = this.selectionItems();
    if (d.sliderId === "radius") {
      const v = Math.round(t * 32);
      this.style.cornerRadius = v;
      sel.forEach(it => {
        if (LINEAR_KINDS.includes(it.kind)) it.cornerRadius = v;
      });
    } else if (d.sliderId === "rectRadius") {
      const v = Math.round(t * 64);
      this.style.rectCornerRadius = v;
      sel.forEach(it => {
        if (it.kind === "rect") it.rectCornerRadius = v;
      });
    } else {
      const v = Math.max(0.05, Math.round(t * 100) / 100);
      if (sel.length) sel.forEach(it => { it.opacity = v; });
      this.style.opacity = v;
    }
    this.draftMovedDirty();
  }

  private draftMovedDirty(): void {
    if (this.draft) this.draft.moved = true;
    this.dirty();
  }

  // ── render ─────────────────────────────────────────────────────────────────

  private t(): ReturnType<typeof tokens> {
    return tokens(store.getState().theme);
  }

  update(dt: number): void {
    // Wall-clock delta — see EditorSurface.tick (sparse renderOnce service).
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

  /** Engine damage-gate poll (damageOnly): framePending covers content
   *  mutations; the toast fade rides animating() and lastAnim lands its
   *  settle frame. */
  takeDirty(): boolean {
    const a = this.animating();
    const d = this.framePending || a || this.lastAnim;
    this.framePending = false;
    this.lastAnim = a;
    return d;
  }

  /** Time-driven visuals: the short toast fade, plus connectors explicitly
   *  marked as flowing. Flowing strokes are opt-in because they keep the
   *  damage-driven render loop awake. */
  animating(): boolean {
    if (!this.active || this.disposed) return false;
    if (this.toast !== null && this.time - this.toast.t < 3) return true;
    const flowing = (it: WbItem | undefined) => !!it && it.flow === true &&
      (it.kind === "line" || it.kind === "arrow") &&
      (it.strokeStyle === "dashed" || it.strokeStyle === "dotted" || it.strokeStyle === "wavy");
    return this.wb.items.some((it) => flowing(it)) || flowing(this.draft?.item);
  }

  /** A blinking edit caret is visible — blink flips mark a frame via
   *  ctx.requestFrame() (see update). */
  wantsBlink(): boolean {
    return this.active && this.editing !== null && !this.disposed;
  }

  render(pass: GPURenderPassEncoder, surfaceW: number, surfaceH: number): void {
    if (this.rect.w <= 0) return;
    const p = this.pass;
    const t = this.t();
    const z = this.wb.cam.zoom;
    const pt = this.painter();
    p.begin();

    // Live web embeds composite in screen space — re-project their rect now
    // that a frame is guaranteed (input/camera mutations mark frames).
    this.syncLiveWeb();

    const canvasScissor: [number, number, number, number] =
      [this.rect.x, this.rect.y, this.rect.w, this.rect.h];
    const ranges: { start: number; end: number; scissor?: [number, number, number, number] }[] =
      [{ start: 0, end: -1, scissor: canvasScissor }];
    // Frame-children clip to their host frame: contiguous quad runs sharing
    // a scissor batch into one range; the scissor switch closes/reopens.
    let openKey = "canvas";
    const switchScissor = (sc: [number, number, number, number] | null): void => {
      const key = sc ? sc.map((v) => v.toFixed(1)).join(",") : "canvas";
      if (key === openKey) return;
      ranges[ranges.length - 1]!.end = p.quadCount;
      ranges.push({ start: p.quadCount, end: -1, scissor: sc ?? canvasScissor });
      openKey = key;
    };

    p.rect(this.rect.x, this.rect.y, this.rect.w, this.rect.h, hex(t.bg));

    // Dot grid — finer than before; adaptive level-of-detail so dots never
    // moiré when zoomed out. Hidden in exports.
    if (this.wbGrid && !this.exportClean) {
      let spacing = this.gridSize * z;
      for (; spacing < 9; spacing *= 4) {} // drop to a coarser level
      if (spacing >= 9) {
        const dot = hex(t.line);
        const s = Math.max(1.5, Math.min(2.5, 1.6 * Math.sqrt(z)));
        const gx0 = this.rect.x - (((this.wb.cam.x * z) % spacing) + spacing) % spacing;
        const gy0 = this.rect.y - (((this.wb.cam.y * z) % spacing) + spacing) % spacing;
        for (let gy = gy0; gy < this.rect.y + this.rect.h; gy += spacing) {
          for (let gx = gx0; gx < this.rect.x + this.rect.w; gx += spacing) {
            p.roundedRect(gx - s / 2, gy - s / 2, s, s, s / 2, dot);
          }
        }
      }
    }

    // Items — culled to the visible world rect (also bounds how many image
    // assets decode/upload per frame on big boards).
    const vx0 = this.wb.cam.x - 40, vy0 = this.wb.cam.y - 40;
    const vx1 = this.wb.cam.x + this.rect.w / z + 40, vy1 = this.wb.cam.y + this.rect.h / z + 40;
    this.wb.items.forEach(it => {
      if (this.exportIds && !this.exportIds.has(it.id)) return;
      const f = it.kind === "line" || it.kind === "arrow" ? this.localFrame(it) : frameOf(it, this.measure);
      if (f.x > vx1 || f.x + f.w < vx0 || f.y > vy1 || f.y + f.h < vy0) return;
      const clip = this.frameClipScissor(it);
      if (clip && clip[2] < 1) return; // fully clipped away by its frame
      switchScissor(clip);
      pt.drawItem(it, this.wb.items, {
        edit: this.editing?.itemId === it.id && this.editing.field !== "link"
          ? { field: this.editing.field, caret: this.editing.caret, anchor: this.editing.anchor, blinkOn: this.blinkT % 1 < BLINK_DUTY }
          : undefined,
        webLive: this.liveWeb?.itemId === it.id,
      });
    });
    switchScissor(null);
    if (!this.exportClean) {
      // Draft previews.
      if (this.draft?.item) {
        pt.drawItem(this.draft.item, this.wb.items, { isDraft: true });
        if (this.draft.kind === "linear") this.drawLinearGhost(pt);
      }
      // Snap guides.
      if (this.snapGuide) {
        const g = hex(t.accent);
        if (this.snapGuide.gx !== null) {
          const x = this.w2sX(this.snapGuide.gx);
          p.rect(x - 0.5, this.rect.y, 1, this.rect.h, withAlpha(g, 0.6));
        }
        if (this.snapGuide.gy !== null) {
          const y = this.w2sY(this.snapGuide.gy);
          p.rect(this.rect.x, y - 0.5, this.rect.w, 1, withAlpha(g, 0.6));
        }
      }
      this.drawConnectors(pt, t);
      this.drawSelection(pt, t);
      // Eraser cursor.
      if (this.tool === "eraser" && !this.draft) {
        p.roundedRect(this.cursor.x - 7, this.cursor.y - 7, 14, 14, 7, [1, 1, 1, 0.08]);
        const c = hex(t.danger);
        p.ellipse(this.cursor.x - 7, this.cursor.y - 7, 14, 14, [c[0], c[1], c[2], 0.35]);
      }
    }
    ranges[ranges.length - 1]!.end = p.quadCount;

    // Floating UI (unclipped) — suppressed entirely while exporting.
    if (!this.exportClean) {
      ranges.push({ start: p.quadCount, end: -1 });
      this.drawToolbar(pt, t);
      this.drawZoomIsland(pt, t);
      this.drawPropsPanel(pt, t);
      this.drawFmtBar(t);
      this.drawPalettePop(t);
      this.drawLinkBadges(t);
      if (this.editing?.field === "link") this.drawLinkEditor(pt, t);
      if (this.menu) this.drawMenu(pt, t);
      if (this.toast) this.drawToast(pt, t);
      ranges[ranges.length - 1]!.end = p.quadCount;
    }

    p.renderRanges(pass, surfaceW, surfaceH, this.atlas, this.time, ranges, this.dpr);
  }

  /** Ghost line tracking the cursor while a multi-point element is open. */
  private drawLinearGhost(pt: WbPainter): void {
    const d = this.draft;
    if (!d?.item?.points || d.item.points.length < 2) return;
    const it = d.item;
    const end = this.linearPoint(this.s2wX(this.cursor.x), this.s2wY(this.cursor.y), false);
    const ghost: WbItem = {
      ...it,
      points: [...it.points!, end.x - it.x, end.y - it.y],
      bindEnd: undefined,
    };
    const routed = connectorBasePoints(ghost, this.wb.items, this.measure, this.wb.cam.zoom);
    if (routed.length < 4) return;
    const sp: number[] = [];
    for (let i = 0; i + 1 < routed.length; i += 2) sp.push(this.w2sX(routed[i]!), this.w2sY(routed[i + 1]!));
    const color = withAlpha(STROKE_COLORS[it.color % STROKE_COLORS.length]!, 0.55);
    pt.strokePath(sp, Math.max(0.8, it.size * this.wb.cam.zoom * 0.55), color, [8, 6]);
  }

  /** Port dots on the hovered connectable shape + a bind-target highlight
   *  while dragging a connector or endpoint. */
  private drawConnectors(pt: WbPainter, t: ReturnType<typeof tokens>): void {
    const p = this.pass;
    const accent = hex(t.accent);
    const d = this.draft;

    // Highlight the shape a dragged endpoint/connector would bind to.
    if ((d?.kind === "vertex" || d?.kind === "linear") && d.item &&
        (d.item.kind === "arrow" || d.item.kind === "line")) {
      const host = this.bindableHostAt(this.s2wX(this.cursor.x), this.s2wY(this.cursor.y), d.item);
      if (host) {
        const f = frameOf(host, this.measure);
        const c = frameCenter(f);
        const [scx, scy] = pt.s(c.x, c.y);
        const prev = p.rotation;
        p.rotation = host.angle ? { angle: host.angle, x: scx, y: scy } : null;
        const [x0, y0] = pt.s(f.x - 5 / this.wb.cam.zoom, f.y - 5 / this.wb.cam.zoom);
        const [x1, y1] = pt.s(f.x + f.w + 5 / this.wb.cam.zoom, f.y + f.h + 5 / this.wb.cam.zoom);
        pt.strokePath([x0, y0, x1, y0, x1, y1, x0, y1, x0, y0], 1.5, withAlpha(accent, 0.85), [5, 4]);
        p.rotation = prev;
      }
    }

    // Idle ports on the hovered shape — visible affordance for "drag to connect".
    if (this.editing || d || this.menu) return;
    if (this.tool !== "select" && this.tool !== "arrow" && this.tool !== "line") return;
    const host = this.portHostAtCursor();
    if (!host) return;
    this.portsOf(host).forEach(port => {
      const [px, py] = pt.s(port.x, port.y);
      p.ellipse(px - 5.5, py - 5.5, 11, 11, withAlpha(accent, 0.25));
      p.ellipse(px - 4, py - 4, 8, 8, accent);
      p.ellipse(px - 2.5, py - 2.5, 5, 5, [1, 1, 1, 0.95]);
    });
  }

  // ── selection chrome ─────────────────────────────────────────────────────────

  private drawSelection(pt: WbPainter, t: ReturnType<typeof tokens>): void {
    const p = this.pass;
    const box = this.selectionBox();
    this.handleRects = [];
    const accent = hex(t.accent);
    if (box) {
      const f = box.f;
      const pad = 5 / this.wb.cam.zoom;
      const c = frameCenter(f);
      const [scx, scy] = pt.s(c.x, c.y);
      const prevRot = p.rotation;
      p.rotation = box.angle ? { angle: box.angle, x: scx, y: scy } : null;
      const [x0, y0] = pt.s(f.x - pad, f.y - pad);
      const [x1, y1] = pt.s(f.x + f.w + pad, f.y + f.h + pad);
      // Thin outline (4 rects for crisp edges).
      p.rect(x0, y0, x1 - x0, 1.2, accent);
      p.rect(x0, y1 - 1.2, x1 - x0, 1.2, accent);
      p.rect(x0, y0, 1.2, y1 - y0, accent);
      p.rect(x1 - 1.2, y0, 1.2, y1 - y0, accent);
      // Handles (corners + edges) in the same rotated frame.
      const mx = (x0 + x1) / 2, my = (y0 + y1) / 2;
      const spots: { id: string; x: number; y: number }[] = [
        { id: "nw", x: x0, y: y0 }, { id: "n", x: mx, y: y0 }, { id: "ne", x: x1, y: y0 },
        { id: "e", x: x1, y: my }, { id: "se", x: x1, y: y1 }, { id: "s", x: mx, y: y1 },
        { id: "sw", x: x0, y: y1 }, { id: "w", x: x0, y: my },
      ];
      // Rotate-handle anchor above top-center.
      const rx = mx, ry = y0 - 24;
      p.capsule(mx, y0, rx, ry + 5, 0.8, withAlpha(accent, 0.8));
      spots.forEach(s => {
        p.roundedRect(s.x - 4, s.y - 4, 8, 8, 2, [1, 1, 1, 0.95]);
        const oc = withAlpha(accent, 0.9);
        p.rect(s.x - 4, s.y - 4, 8, 1, oc); p.rect(s.x - 4, s.y + 3, 8, 1, oc);
        p.rect(s.x - 4, s.y - 4, 1, 8, oc); p.rect(s.x + 3, s.y - 4, 1, 8, oc);
      });
      p.roundedRect(rx - 5, ry - 5, 10, 10, 5, [1, 1, 1, 0.95]);
      p.ellipse(rx - 3, ry - 3, 6, 6, accent);
      // Handle hit positions must be in the UNrotated screen frame — the
      // shader already rotates them visually; hit-test needs their drawn pos.
      const unrot = (x: number, y: number): { x: number; y: number } =>
        box.angle ? rot(x, y, scx, scy, box.angle) : { x, y };
      spots.forEach(s => {
        const u = unrot(s.x, s.y);
        this.handleRects.push({ id: s.id, x: u.x, y: u.y });
      });
      const ur = unrot(rx, ry);
      this.handleRects.push({ id: "rot", x: ur.x, y: ur.y });
      p.rotation = prevRot;
      // Vertex handles on a single selected line/arrow — endpoint circles
      // drag to reshape/rebind; smaller midpoint circles insert a bend.
      this.vertexHandles().forEach(v => {
        const r = v.mid ? 4 : 5.5;
        p.ellipse(v.x - r, v.y - r, r * 2, r * 2, accent);
        p.ellipse(v.x - r + 2, v.y - r + 2, r * 2 - 4, r * 2 - 4, [1, 1, 1, 0.95]);
      });
    }
    // Marquee.
    if (this.draft?.kind === "marquee" && this.draft.moved) {
      const d = this.draft;
      const x0 = Math.min(d.sx0, this.cursor.x), x1 = Math.max(d.sx0, this.cursor.x);
      const y0 = Math.min(d.sy0, this.cursor.y), y1 = Math.max(d.sy0, this.cursor.y);
      p.rect(x0, y0, x1 - x0, y1 - y0, hex(t.selSoft));
      p.rect(x0, y0, x1 - x0, 1, accent); p.rect(x0, y1 - 1, x1 - x0, 1, accent);
      p.rect(x0, y0, 1, y1 - y0, accent); p.rect(x1 - 1, y0, 1, y1 - y0, accent);
    }
  }

  // ── toolbar / zoom islands ─────────────────────────────────────────────────────

  private island(x: number, y: number, w: number, h: number, t: ReturnType<typeof tokens>): void {
    const p = this.pass;
    p.roundedRect(x + 1.5, y + 3, w, h, 10, [0, 0, 0, 0.4]);
    p.roundedRect(x, y, w, h, 10, hex(t.bgElev));
    const oc = hex(t.line);
    p.rect(x, y, w, 1, oc); p.rect(x, y + h - 1, w, 1, oc);
    p.rect(x, y, 1, h, oc); p.rect(x + w - 1, y, 1, h, oc);
  }

  private drawToolbar(pt: WbPainter, t: ReturnType<typeof tokens>): void {
    // Shrink buttons on narrow canvases so the island never overflows.
    const btn = this.rect.w < 560 ? 24 : 30, pad = 5;
    const toolsW = TOOLS.length * (btn + 2);
    const w = pad * 2 + (btn + 2) + 10 + toolsW + 10 + 2 * (btn + 2) + 10 + 2 * (btn + 2);
    const x = Math.max(this.rect.x + 8, this.rect.x + (this.rect.w - w) / 2);
    const y = this.rect.y + 8;
    this.island(x, y, w, 42, t);
    this.toolbarRect = { x, y, w, h: 42 };
    this.toolRects = [];

    let cx = x + pad;
    // Lock toggle.
    this.toolBtn(cx, y + 6, btn, "lock", this.toolLocked, t, pt);
    cx += btn + 2;
    cx = this.divider(cx, y, t);
    TOOLS.forEach(tl => {
      this.toolBtn(cx, y + 6, btn, tl.id, this.tool === tl.id, t, pt, tl.num);
      cx += btn + 2;
    });
    cx = this.divider(cx, y, t);
    this.toolBtn(cx, y + 6, btn, "undo", false, t, pt); cx += btn + 2;
    this.toolBtn(cx, y + 6, btn, "redo", false, t, pt); cx += btn + 2;
    cx = this.divider(cx, y, t);
    this.toolBtn(cx, y + 6, btn, "grid", this.wbGrid, t, pt); cx += btn + 2;
    this.toolBtn(cx, y + 6, btn, "image", false, t, pt);

    // Tooltip on hover.
    const hov = this.toolRects.find((tr) =>
      this.cursor.x >= tr.r.x && this.cursor.x <= tr.r.x + tr.r.w &&
      this.cursor.y >= tr.r.y && this.cursor.y <= tr.r.y + tr.r.h);
    if (hov && TOOL_TIPS[hov.id]) this.drawTooltip(TOOL_TIPS[hov.id]!, hov.r.x + hov.r.w / 2, y + 46, pt, t);
  }

  private drawTooltip(label: string, cx: number, y: number,
    pt: WbPainter, t: ReturnType<typeof tokens>): void {
    const p = this.pass;
    const tw = pt.advance("inter:400:normal", 11, label);
    const w = tw + 16, h = 22;
    p.roundedRect(cx - w / 2, y, w, h, 6, hex(t.bgElev));
    const oc = hex(t.line);
    p.rect(cx - w / 2, y, w, 1, oc); p.rect(cx - w / 2, y + h - 1, w, 1, oc);
    p.rect(cx - w / 2, y, 1, h, oc); p.rect(cx + w / 2 - 1, y, 1, h, oc);
    this.pt(cx - tw / 2, y + 5, 11, label, hex(t.text), pt);
  }

  private divider(cx: number, y: number, t: ReturnType<typeof tokens>): number {
    this.pass.rect(cx + 4, y + 10, 1, 22, hex(t.line));
    return cx + 10;
  }

  private toolBtn(x: number, y: number, w: number, id: string, active: boolean,
    t: ReturnType<typeof tokens>, pt: WbPainter, num?: string): void {
    const p = this.pass;
    if (active) p.roundedRect(x, y, w, 30, 7, hex(t.accentSoft));
    this.drawToolIcon(id, x, y, w, 30, hex(active ? t.accentText : t.textDim), pt, t);
    if (num) this.pt(x + w - 9, y + 19, 8, num, hex(t.textFaint), pt);
    this.toolRects.push({ id, r: { x, y, w, h: 30 } });
  }

  private pt(x: number, y: number, size: number, str: string, color: Rgba, pt: WbPainter): void {
    pt.text(x, y, "inter:400:normal", size, str, color);
  }

  /** Bottom-center status pill (export confirmations, etc.). */
  private drawToast(pt: WbPainter, _t: ReturnType<typeof tokens>): void {
    const p = this.pass;
    const toast = this.toast!;
    const age = this.time - toast.t;
    const a = Math.max(0, Math.min(1, 3 - age / 0.9));
    if (a <= 0) return;
    const w = pt.advance(faceFor("inter"), 12, toast.text) + 26;
    const x = this.rect.x + (this.rect.w - w) / 2;
    const y = this.rect.y + this.rect.h - 52;
    p.roundedRect(x, y, w, 26, 13, [0, 0, 0, 0.55 * a]);
    this.pt(x + 13, y + 8, 12, toast.text, [1, 1, 1, 0.92 * a], pt);
  }

  // ── in-text format toolbar ──────────────────────────────────────────────────

  private onFmtBtn(id: string): void {
    switch (id) {
      case "b": this.applyMark("b"); return;
      case "i": this.applyMark("i"); return;
      case "u": this.applyMark("u"); return;
      case "s": this.applyMark("s"); return;
      case "m": this.applyMark("m"); return;
      case "clear": this.clearFormat(); return;
      case "color": case "highlight": case "font": case "size":
        this.fmtPopKind = this.fmtPopKind === id ? null : id as FmtPopKind;
        this.framePending = true;
        return;
    }
  }

  /** Mini toolbar above an in-text selection — same glyphs, palette grid,
   *  and marks as the doc editor, plus the diagram's font/size controls. */
  private drawFmtBar(t: ReturnType<typeof tokens>): void {
    this.fmtBar = null;
    this.fmtBtns = [];
    this.fmtPop = null;
    const e = this.editing;
    if (!e || e.caret === e.anchor || !this.spanField()) { this.fmtPopKind = null; return; }
    const it = this.editItem();
    if (!it) { this.fmtPopKind = null; return; }
    const field = e.field as SpanField;
    const g = this.editGeom(it, field);
    const lay = g.lay;
    const f = g.frame;
    const lo = Math.min(e.caret, e.anchor), hi = Math.max(e.caret, e.anchor);
    const { line } = lineForOff(lay, lo);
    const startWY = textStartY(g.item, field, f, lay);
    // Anchor at the selection's left edge, above its first line — rotated
    // items project unrotated (the bar itself is screen-space).
    const baseW = lineBaseX(g.item, field, f, line, lay);
    const sx0 = this.w2sX(baseW + xInLine(line, lo, this.measure));
    const sy0 = this.w2sY(startWY + line.y);
    const spans = this.editSpans();

    const curC = rangeAttr(spans, lo, hi, s => s.c);
    const curH = rangeAttr(spans, lo, hi, s => s.h);
    const curPx = rangeAttr(spans, lo, hi, s => s.px);
    const sizeLabel = typeof curPx === "number" ? String(Math.round(curPx))
      : curPx === "mixed" ? "±" : String(Math.round(wbFontSize(it)));
    const colorTone = curC === "mixed" ? hex(t.accent)
      : typeof curC === "number" ? INLINE_TEXT_COLORS[curC % INLINE_TEXT_COLORS.length]!
        : hex(t.text);
    const hiTone = curH === "mixed" ? withAlpha(hex(t.accent), 0.32)
      : typeof curH === "number" ? INLINE_HIGHLIGHT_COLORS[curH % INLINE_HIGHLIGHT_COLORS.length]!
        : INLINE_HIGHLIGHT_COLORS[0]!;

    const BTNS: FormatButtonSpec[] = [
      { id: "b", kind: "bold", w: 30, active: rangeAllHave(spans, lo, hi, s => !!s.b) },
      { id: "i", kind: "italic", w: 28, active: rangeAllHave(spans, lo, hi, s => !!s.i) },
      { id: "u", kind: "underline", w: 30, active: rangeAllHave(spans, lo, hi, s => !!s.u) },
      { id: "s", kind: "strike", w: 30, active: rangeAllHave(spans, lo, hi, s => !!s.s) },
      { id: "m", kind: "code", w: 36, active: rangeAllHave(spans, lo, hi, s => !!s.m) },
      { id: "color", kind: "color", w: 30, tone: colorTone,
        active: typeof curC === "number" || this.fmtPopKind === "color" },
      { id: "highlight", kind: "highlight", w: 30, tone: hiTone,
        active: typeof curH === "number" || this.fmtPopKind === "highlight" },
      { id: "font", kind: "font", w: 32, active: this.fmtPopKind === "font" },
      { id: "size", kind: "size", w: 32, label: sizeLabel, active: this.fmtPopKind === "size" },
      { id: "clear", kind: "clear", w: 28 },
    ];
    const w = formatBarWidth(BTNS);
    const h = 32;
    const x = Math.max(this.rect.x + 6, Math.min(this.rect.x + this.rect.w - w - 6, sx0 - w / 2));
    const y = Math.max(this.rect.y + 54, Math.min(sy0 - h - 10, this.rect.y + this.rect.h - h - 6));
    const theme: FormatBarTheme = {
      bg: hex(t.bgElev),
      border: hex(t.line),
      text: hex(t.text),
      muted: hex(t.textDim),
      activeBg: withAlpha(hex(t.sel), 0.35),
    };
    const bar = renderFormatBar({
      pass: this.pass, cache: this.cache, atlas: this.atlas,
      x, y, buttons: BTNS, theme, shadow: true, pixelScale: this.dpr,
    });
    this.fmtBar = bar.rect;
    this.fmtBtns = bar.buttons;

    if (!this.fmtPopKind) return;
    const kind = this.fmtPopKind;
    const anchor = this.fmtBtns.find(b => b.id === kind)?.r;
    if (!anchor) { this.fmtPopKind = null; return; }

    if (kind === "color" || kind === "highlight") {
      const palette = kind === "color" ? INLINE_TEXT_COLORS : INLINE_HIGHLIGHT_COLORS;
      const cur = kind === "color" ? curC : curH;
      const pop = renderTonePopover<number>({
        pass: this.pass,
        choices: [{ value: undefined }, ...palette.map((color, value) => ({ value, color }))],
        current: typeof cur === "number" ? cur : undefined,
        mixed: cur === "mixed",
        anchorX: anchor.x, anchorW: anchor.w,
        bar: bar.rect, bounds: this.rect, theme,
      });
      this.fmtPop = { kind, rect: pop.rect,
        cells: pop.cells.map(c => ({ v: c.value, r: c.r })) };
      return;
    }

    const cur = kind === "font" ? rangeAttr(spans, lo, hi, s => s.f) : curPx;
    const choices = kind === "font"
      ? [
        { value: undefined as FmtValue, label: "auto", face: "inter:400:normal", size: 9 },
        ...(["hand", "inter", "mono"] as WbFont[]).map(vf => ({
          value: vf as FmtValue, label: "Aa", face: faceFor(vf), size: 12,
        })),
      ]
      : [
        { value: undefined as FmtValue, label: "auto", face: "inter:400:normal", size: 9 },
        ...FONT_SIZES.map(v => ({
          value: v as FmtValue, label: String(v), face: "inter:400:normal", size: 9,
        })),
      ];
    const pop = renderChoicePopover<FmtValue>({
      pass: this.pass, cache: this.cache, atlas: this.atlas,
      choices,
      current: cur === "mixed" ? undefined : cur as FmtValue,
      mixed: cur === "mixed",
      anchorX: anchor.x, anchorW: anchor.w,
      bar: bar.rect, bounds: this.rect, theme,
      cellW: 32, cellH: 24,
    });
    this.fmtPop = { kind, rect: pop.rect,
      cells: pop.cells.map(c => ({ v: c.value, r: c.r })) };
  }

  // ── export ──────────────────────────────────────────────────────────────────

  private showToast(text: string): void {
    this.toast = { text, t: this.time };
    this.dirty();
  }

  /** Export the board or an explicit selected-item subset. Saving writes to
   *  ~/Downloads. Copying PNG places real image data on the clipboard; SVG/PDF
   *  are copied as their exported file objects (file managers/attachments). */
  private async exportWb(fmt: "svg" | "png" | "pdf", dest: "save" | "copy", only?: WbItem[]): Promise<void> {
    if (this.exportBusy) { this.showToast("Export already in progress"); return; }
    const wb = this.wb;
    const exportItems = only?.length ? only : wb.items;
    if (!exportItems.length) { this.showToast("Nothing to export"); return; }
    const scoped = !!only?.length && exportItems.length !== wb.items.length;
    const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-");
    const base = join(downloadsDir(), `whiteboard${scoped ? "-selection" : ""}-${stamp}`);
    const path = `${base}.${fmt}`;
    this.exportBusy = true;
    try {
      if (fmt === "svg") {
        const tk = tokens(store.getState().theme);
        writeFileSync(path, wbSvg(wb, this.measure, loadAssetBase64, exportItems, {
          theme: { bg: hex(tk.bg), text: hex(tk.text), codeBg: hex(tk.codeBg) },
          textMetrics: (face, size, text) => this.cache.getRun(face, size, text),
        }));
        if (dest === "copy") {
          if (!clipboardSetFile(path)) { this.showToast("Copy failed: file clipboard unavailable"); return; }
          this.showToast("Copied SVG file");
        } else this.showToast(`Saved ${path}`);
        return;
      }
      if (fmt === "pdf" && process.env.SALTICUS_RASTER_PDF !== "1") {
        try {
          const tk = tokens(store.getState().theme);
          const bytes = await wbVectorPdfBytes(wb, this.cache, {
            bg: hex(tk.bg), text: hex(tk.text), codeBg: hex(tk.codeBg),
          }, loadAsset, exportItems, { scope: scoped ? "selection" : "board" });
          writeFileSync(path, bytes);
          if (dest === "copy") {
            if (!clipboardSetFile(path)) { this.showToast("Copy failed: file clipboard unavailable"); return; }
            this.showToast("Copied PDF file");
          } else this.showToast(`Saved ${path}`);
          return;
        } catch {
          // Raster capture below remains the emergency compatibility path.
        }
      }
      const host = getNativeHost() as {
        surface?: {
          width: number; height: number;
          captureNextFrame?: (ms?: number) => Promise<Uint8Array | null>;
        };
      } | null;
      const surf = host?.surface;
      if (!surf?.captureNextFrame) { this.showToast("Export needs a native surface"); return; }

      // Fit just the exported content into the canvas for one clean frame,
      // then crop tightly to that content's bounds rather than the viewport.
      const b = wbBounds(exportItems, this.measure, wb.items);
      const cam0 = { x: wb.cam.x, y: wb.cam.y, zoom: wb.cam.zoom };
      const z = Math.max(0.1, Math.min(4, Math.min(this.rect.w / b.w, this.rect.h / b.h)));
      wb.cam.zoom = z;
      wb.cam.x = b.x + b.w / 2 - this.rect.w / (2 * z);
      wb.cam.y = b.y + b.h / 2 - this.rect.h / (2 * z);
      this.exportIds = scoped ? new Set(exportItems.map((it) => it.id)) : null;
      this.exportClean = true;
      this.dirty();
      let frame: Uint8Array | null = null;
      try {
        frame = await surf.captureNextFrame(2500).catch(() => null);
      } finally {
        wb.cam.x = cam0.x; wb.cam.y = cam0.y; wb.cam.zoom = cam0.zoom;
        this.exportIds = null;
        this.exportClean = false;
        this.dirty();
      }
      if (!frame || frame.length < surf.width * surf.height * 4) {
        this.showToast("Export failed: no frame");
        return;
      }
      // The export camera centered the bounds in the surface, so the tight
      // crop rect is deterministic even though the interactive camera was
      // already restored above.
      const ex = this.rect.x + (this.rect.w - b.w * z) / 2;
      const ey = this.rect.y + (this.rect.h - b.h * z) / 2;
      const img = cropRgba({ w: surf.width, h: surf.height, data: frame },
        ex * this.dpr, ey * this.dpr, b.w * z * this.dpr, b.h * z * this.dpr);
      if (fmt === "png") {
        if (dest === "copy") {
          if (!clipboardSetImage(img.w, img.h, img.data)) {
            this.showToast("Copy failed: image clipboard unavailable");
            return;
          }
          this.showToast("Copied PNG");
        } else {
          writeFileSync(path, encodePNG(img.w, img.h, img.data));
          this.showToast(`Saved ${path}`);
        }
      } else {
        writeFileSync(path, pdfFromRgba(img));
        if (dest === "copy") {
          if (!clipboardSetFile(path)) { this.showToast("Copy failed: file clipboard unavailable"); return; }
          this.showToast("Copied PDF file");
        } else this.showToast(`Saved ${path}`);
      }
    } catch (err) {
      this.exportIds = null;
      this.exportClean = false;
      this.showToast(`Export failed: ${String(err).slice(0, 80)}`);
    } finally {
      this.exportBusy = false;
    }
  }

  private drawZoomIsland(pt: WbPainter, t: ReturnType<typeof tokens>): void {
    const p = this.pass;
    const w = 132, h = 32;
    const x = this.rect.x + 10, y = this.rect.y + this.rect.h - h - 10;
    this.island(x, y, w, h, t);
    this.zoomRects = [
      { id: "zout", r: { x: x + 4, y: y + 3, w: 26, h: 26 } },
      { id: "zlabel", r: { x: x + 32, y: y + 3, w: 52, h: 26 } },
      { id: "zin", r: { x: x + 86, y: y + 3, w: 26, h: 26 } },
    ];
    const dim = hex(t.textDim);
    p.rect(x + 10, y + 15, 12, 1.6, dim);
    p.rect(x + 93, y + 15, 12, 1.6, dim); p.rect(x + 98.2, y + 10, 1.6, 11, dim);
    const pct = `${Math.round(this.wb.cam.zoom * 100)}%`;
    const tw = pt.advance("inter:400:normal", 11, pct);
    this.pt(x + 32 + (52 - tw) / 2, y + 9, 11, pct, dim, pt);
    // Fit button to the right.
    this.island(x + w + 8, y, 62, h, t);
    this.zoomRects.push({ id: "zfit", r: { x: x + w + 8, y, w: 62, h } });
    const fw = pt.advance("inter:400:normal", 11, "Fit");
    this.pt(x + w + 8 + (62 - fw) / 2, y + 9, 11, "Fit", dim, pt);
    const hov = this.zoomRects.find((zr) =>
      this.cursor.x >= zr.r.x && this.cursor.x <= zr.r.x + zr.r.w &&
      this.cursor.y >= zr.r.y && this.cursor.y <= zr.r.y + zr.r.h);
    if (hov && TOOL_TIPS[hov.id]) this.drawTooltip(TOOL_TIPS[hov.id]!, hov.r.x + hov.r.w / 2, y - 26, pt, t);
  }

  // ── props panel ──────────────────────────────────────────────────────────────

  private drawPropsPanel(pt: WbPainter, t: ReturnType<typeof tokens>): void {
    const p = this.pass;
    const sel = this.selectionItems();
    const drawTool = this.tool !== "select" && this.tool !== "hand" && this.tool !== "eraser";
    if (sel.length === 0 && !drawTool) { this.panelRect = null; this.propRects = []; return; }
    const hasClosed = sel.some((i) => CLOSED_KINDS.includes(i.kind)) ||
      ["rect", "diamond", "ellipse", "sticky"].includes(this.tool);
    const hasText = sel.some((i) => i.kind === "text" || i.kind === "sticky" || i.boundText !== undefined) ||
      this.tool === "text" || this.tool === "sticky";
    const hasLinear = sel.some((i) => LINEAR_KINDS.includes(i.kind)) ||
      this.tool === "arrow" || this.tool === "line";
    const hasRect = sel.some((i) => i.kind === "rect") || this.tool === "rect";
    const hasStrokeable = sel.some((i) => i.kind !== "text") ||
      ["pen", "rect", "diamond", "ellipse", "arrow", "line"].includes(this.tool);

    const rows: { label: string; h: number; draw: (y: number) => void }[] = [];
    const cur = sel.length === 1 ? sel[0]! : null;

    const row = (label: string, h: number, draw: (y: number) => void) => rows.push({ label, h, draw });
    const W = 236, x = this.rect.x + 10;
    const segW = 26;
    const swPitch = 19; // swatch spacing — tight enough to fit row + expand btn

    /** Small "more colors" button at the end of a swatch row — opens the
     *  expanded palette popover. */
    const paletteBtn = (kind: "stroke" | "fill", bx: number, y: number): void => {
      const open = this.palettePop?.kind === kind;
      p.roundedRect(bx, y - 1, 18, 20, 5, hex(open ? t.accentSoft : t.bgHover));
      const c = hex(open ? t.accentText : t.textDim);
      for (let gy = 0; gy < 3; gy++) {
        for (let gx = 0; gx < 3; gx++) {
          p.ellipse(bx + 4.5 + gx * 4.5, y + 4.5 + gy * 4.5, 2.4, 2.4, c);
        }
      }
      this.propRects.push({ id: "paletteOpen", value: kind, r: { x: bx, y: y - 1, w: 18, h: 20 } });
    };

    const segRow = (label: string, id: string,
      opts: { v: string; icon: (x: number, y: number, c: Rgba) => void; cur: boolean }[]): number => {
      const bw = Math.max(20, Math.min(segW, Math.floor((W - 72) / Math.max(1, opts.length)) - 2));
      row(label, 24, (y) => {
        let bx = x + 64;
        opts.forEach(o => {
          if (o.cur) p.roundedRect(bx, y, bw, 20, 5, hex(t.accentSoft));
          o.icon(bx + bw / 2, y + 10, hex(o.cur ? t.accentText : t.textDim));
          this.propRects.push({ id, value: o.v, r: { x: bx, y, w: bw, h: 20 } });
          bx += bw + 2;
        });
      });
      return 24;
    };

    // Stroke swatches.
    row("Stroke", 24, (y) => {
      let bx = x + 64;
      for (let i = 0; i < BASE_SWATCHES.length; i++) {
        const curC = (sel.length ? sel.every((it) => it.color === i) : this.style.color === i);
        if (curC) p.roundedRect(bx - 2, y - 1, 19, 20, 6, hex(t.accentSoft));
        p.roundedRect(bx + 1, y + 2, 14, 14, 7, STROKE_COLORS[i]!);
        this.propRects.push({ id: "stroke", value: String(i), r: { x: bx - 2, y: y - 1, w: swPitch, h: 20 } });
        bx += swPitch;
      }
      paletteBtn("stroke", bx + 1, y);
    });
    if (hasClosed) {
      row("Fill", 24, (y) => {
        let bx = x + 64;
        // Transparent swatch.
        const noneCur = sel.length ? sel.every((it) => it.fill < 0 || !CLOSED_KINDS.includes(it.kind)) : this.style.fill < 0;
        if (noneCur) p.roundedRect(bx - 2, y - 1, 19, 20, 6, hex(t.accentSoft));
        p.roundedRect(bx + 1, y + 2, 14, 14, 7, [1, 1, 1, 0.10]);
        p.capsule(bx + 2, y + 15, bx + 14, y + 3, 0.8, hex(t.danger));
        this.propRects.push({ id: "fill", value: "-1", r: { x: bx - 2, y: y - 1, w: swPitch, h: 20 } });
        bx += swPitch;
        for (let i = 0; i < BASE_SWATCHES.length; i++) {
          const curC = sel.length ? sel.every((it) => it.fill === i) : this.style.fill === i;
          if (curC) p.roundedRect(bx - 2, y - 1, 19, 20, 6, hex(t.accentSoft));
          p.roundedRect(bx + 1, y + 2, 14, 14, 7, FILL_COLORS[i]!);
          p.roundedRect(bx + 1, y + 2, 14, 14, 7, [0, 0, 0, 0]);
          this.propRects.push({ id: "fill", value: String(i), r: { x: bx - 2, y: y - 1, w: swPitch, h: 20 } });
          bx += swPitch;
        }
        paletteBtn("fill", bx + 1, y);
      });
      segRow("FillStyle", "fillStyle", [
        { v: "hachure", cur: sel.length ? sel.some((i) => i.fillStyle === "hachure") : this.style.fillStyle === "hachure",
          icon: (ix, iy, c) => { pt.strokePath([ix - 6, iy + 5, ix + 6, iy - 5], 1, c); pt.strokePath([ix - 2, iy + 5, ix + 6, iy - 1], 1, c); } },
        { v: "cross", cur: sel.length ? sel.some((i) => i.fillStyle === "cross") : this.style.fillStyle === "cross",
          icon: (ix, iy, c) => { pt.strokePath([ix - 6, iy + 5, ix + 6, iy - 5], 1, c); pt.strokePath([ix - 6, iy - 5, ix + 6, iy + 5], 1, c); } },
        { v: "solid", cur: sel.length ? sel.some((i) => i.fillStyle === "solid") : this.style.fillStyle === "solid",
          icon: (ix, iy, c) => { p.roundedRect(ix - 6, iy - 5, 12, 10, 2, c); } },
      ]);
    }
    if (hasStrokeable) {
      segRow("SW", "sw", [
        { v: "1.5", cur: (cur?.size ?? this.style.size) <= 1.7,
          icon: (ix, iy, c) => pt.strokePath([ix - 8, iy, ix + 8, iy], 0.9, c) },
        { v: "2.5", cur: (cur?.size ?? this.style.size) > 1.7 && (cur?.size ?? this.style.size) < 3.2,
          icon: (ix, iy, c) => pt.strokePath([ix - 8, iy, ix + 8, iy], 1.6, c) },
        { v: "4", cur: (cur?.size ?? this.style.size) >= 3.2,
          icon: (ix, iy, c) => pt.strokePath([ix - 8, iy, ix + 8, iy], 2.6, c) },
      ]);
      segRow("Style", "ss", [
        { v: "solid", cur: (cur?.strokeStyle ?? this.style.strokeStyle) === "solid",
          icon: (ix, iy, c) => pt.strokePath([ix - 8, iy, ix + 8, iy], 1.2, c) },
        { v: "double", cur: (cur?.strokeStyle ?? this.style.strokeStyle) === "double",
          icon: (ix, iy, c) => {
            pt.strokePath([ix - 8, iy - 2.4, ix + 8, iy - 2.4], 0.8, c);
            pt.strokePath([ix - 8, iy + 2.4, ix + 8, iy + 2.4], 0.8, c);
          } },
        { v: "dashed", cur: (cur?.strokeStyle ?? this.style.strokeStyle) === "dashed",
          icon: (ix, iy, c) => pt.strokePath([ix - 8, iy, ix + 8, iy], 1.2, c, [4, 3]) },
        { v: "dotted", cur: (cur?.strokeStyle ?? this.style.strokeStyle) === "dotted",
          icon: (ix, iy, c) => pt.strokePath([ix - 8, iy, ix + 8, iy], 1.4, c, "dot") },
        { v: "wavy", cur: (cur?.strokeStyle ?? this.style.strokeStyle) === "wavy",
          icon: (ix, iy, c) => pt.strokePath([
            ix - 8, iy, ix - 5, iy - 3, ix - 2, iy, ix + 1, iy + 3,
            ix + 4, iy, ix + 7, iy - 3, ix + 8, iy - 2,
          ], 1, c) },
        { v: "outlined", cur: (cur?.strokeStyle ?? this.style.strokeStyle) === "outlined",
          icon: (ix, iy, c) => {
            pt.strokePath([ix - 8, iy, ix + 8, iy], 2.5, c);
            pt.strokePath([ix - 8, iy, ix + 8, iy], 1, hex(t.bgElev));
          } },
      ]);
      segRow("Sloppy", "rough", [
        { v: "0", cur: (cur?.roughness ?? this.style.roughness) === 0,
          icon: (ix, iy, c) => pt.strokePath([ix - 8, iy, ix + 8, iy], 1.2, c) },
        { v: "1", cur: (cur?.roughness ?? this.style.roughness) === 1,
          icon: (ix, iy, c) => pt.strokePath([ix - 8, iy, ix - 4, iy - 2, ix, iy + 2, ix + 4, iy - 2, ix + 8, iy], 1.2, c) },
        { v: "2", cur: (cur?.roughness ?? this.style.roughness) === 2,
          icon: (ix, iy, c) => { pt.strokePath([ix - 8, iy - 1, ix - 5, iy + 2, ix - 2, iy - 3, ix + 1, iy + 3, ix + 4, iy - 3, ix + 7, iy + 2, ix + 8, iy], 1.2, c); } },
      ]);
      segRow("Edges", "edge", [
        { v: "sharp", cur: !(cur?.round ?? this.style.round),
          icon: (ix, iy, c) => pt.strokePath([ix - 6, iy + 5, ix - 6, iy - 5, ix + 7, iy - 5], 1.1, c) },
        { v: "round", cur: (cur?.round ?? this.style.round),
          icon: (ix, iy, c) => pt.strokePath([ix - 6, iy + 5, ix - 6, iy - 2, ix - 5, iy - 5, ix + 7, iy - 5], 1.1, c) },
      ]);
      if (hasRect) {
        const rectCur = cur?.kind === "rect" ? cur : sel.find((i) => i.kind === "rect");
        const rr = rectCur?.rectCornerRadius ?? this.style.rectCornerRadius;
        row("Corner", 24, (y) => {
          const tx = x + 64, tw = 96;
          const v = Math.max(0, Math.min(1, rr / 64));
          p.roundedRect(tx, y + 8, tw, 4, 2, hex(t.bgHover));
          p.roundedRect(tx, y + 8, tw * v, 4, 2, hex(t.accent));
          p.roundedRect(tx + tw * v - 5, y + 4, 10, 12, 5, [1, 1, 1, 0.9]);
          this.pt(tx + tw + 6, y + 5, 10, `${Math.round(rr)}px`, hex(t.textDim), pt);
          this.propRects.push({ id: "rectRadius", value: "", r: { x: tx - 4, y, w: tw + 8, h: 20 } });
        });
      }
    }
    // Opacity slider.
    {
      const v = sel.length ? sel[0]!.opacity : this.style.opacity;
      row("Opacity", 24, (y) => {
        const tx = x + 64, tw = 96;
        p.roundedRect(tx, y + 8, tw, 4, 2, hex(t.bgHover));
        p.roundedRect(tx, y + 8, tw * v, 4, 2, hex(t.accent));
        p.roundedRect(tx + tw * v - 5, y + 4, 10, 12, 5, [1, 1, 1, 0.9]);
        const pct = `${Math.round(v * 100)}`;
        this.pt(tx + tw + 6, y + 5, 10, pct, hex(t.textDim), pt);
        this.propRects.push({ id: "opacity", value: "", r: { x: tx - 4, y, w: tw + 8, h: 20 } });
      });
    }
    if (hasText) {
      segRow("Font", "font", [
        { v: "hand", cur: (cur?.font ?? this.style.font) === "hand",
          icon: (ix, iy, c) => pt.text(ix - pt.advance(faceFor("hand"), 13, "Aa") / 2, iy - 6, faceFor("hand"), 13, "Aa", c) },
        { v: "inter", cur: (cur?.font ?? this.style.font) === "inter",
          icon: (ix, iy, c) => pt.text(ix - pt.advance(faceFor("inter"), 12, "Aa") / 2, iy - 6, faceFor("inter"), 12, "Aa", c) },
        { v: "mono", cur: (cur?.font ?? this.style.font) === "mono",
          icon: (ix, iy, c) => pt.text(ix - pt.advance(faceFor("mono"), 12, "Aa") / 2, iy - 6, faceFor("mono"), 12, "Aa", c) },
      ]);
      segRow("Size", "fs", FONT_SIZES.map((s, i) => ({
        v: String(s),
        cur: Math.abs(((cur && (cur.kind === "text" || cur.kind === "sticky" ? cur.size : cur.fontSize ?? this.style.fontSize)) ?? this.style.fontSize) - s) < 2,
        icon: (ix: number, iy: number, c: Rgba) =>
          this.pt(ix - 4, iy - 5, 9 + i * 1.5, ["S", "M", "L", "X"][i]!, c, pt),
      })));
    }
    if (hasLinear) {
      const linearCur = cur && LINEAR_KINDS.includes(cur.kind) ? cur : sel.find((i) => LINEAR_KINDS.includes(i.kind));
      const routeCur = linearCur?.arrowRoute ?? (this.tool === "line" && !sel.length ? "linear" : this.style.arrowRoute);
      segRow("Route", "route", [
        { v: "linear", cur: routeCur === "linear",
          icon: (ix, iy, c) => pt.strokePath([ix - 7, iy + 5, ix + 7, iy - 5], 1.1, c) },
        { v: "bezier", cur: routeCur === "bezier",
          icon: (ix, iy, c) => {
            const q: number[] = [];
            for (let i = 0; i <= 8; i++) {
              const u = i / 8, v = 1 - u;
              q.push(
                v * v * (ix - 8) + 2 * v * u * ix + u * u * (ix + 8),
                v * v * (iy + 5) + 2 * v * u * (iy - 8) + u * u * (iy + 5),
              );
            }
            pt.strokePath(q, 1.1, c);
          } },
        { v: "grid", cur: routeCur === "grid",
          icon: (ix, iy, c) => pt.strokePath([ix - 8, iy + 5, ix - 8, iy - 5, ix + 2, iy - 5, ix + 2, iy + 1, ix + 8, iy + 1], 1.1, c) },
      ]);

      const radius = linearCur?.cornerRadius ?? this.style.cornerRadius;
      row("Radius", 24, (y) => {
        const tx = x + 64, tw = 96;
        const v = Math.max(0, Math.min(1, radius / 32));
        p.roundedRect(tx, y + 8, tw, 4, 2, hex(t.bgHover));
        p.roundedRect(tx, y + 8, tw * v, 4, 2, hex(t.accent));
        p.roundedRect(tx + tw * v - 5, y + 4, 10, 12, 5, [1, 1, 1, 0.9]);
        this.pt(tx + tw + 6, y + 5, 10, `${Math.round(radius)}`, hex(t.textDim), pt);
        this.propRects.push({ id: "radius", value: "", r: { x: tx - 4, y, w: tw + 8, h: 20 } });
      });

      row("Connect", 24, (y) => {
        let bx = x + 64;
        const toggle = (id: "jumps" | "flow", label: string, on: boolean) => {
          const w = 68;
          p.roundedRect(bx, y, w, 20, 5, hex(on ? t.accentSoft : t.bgHover));
          const c = hex(on ? t.accentText : t.textDim);
          const tw = pt.advance("inter:400:normal", 10, label);
          this.pt(bx + (w - tw) / 2, y + 6, 10, label, c, pt);
          this.propRects.push({ id, value: "", r: { x: bx, y, w, h: 20 } });
          bx += w + 4;
        };
        toggle("jumps", "Jumps", linearCur?.edgeJumps ?? this.style.edgeJumps);
        toggle("flow", "Motion", linearCur?.flow ?? this.style.flow);
      });

      row("Heads", 24, (y) => {
        const start = cur?.startArrow ?? "none";
        const end = cur?.endArrow ?? this.style.endArrow;
        let bx = x + 64;
        const headBtn = (id: string, cur: string, dir: 1 | -1) => {
          p.roundedRect(bx, y, 40, 20, 5, hex(t.bgHover));
          const c = hex(t.textDim);
          const tipX = dir === 1 ? bx + 32 : bx + 8;
          const tailX = dir === 1 ? bx + 8 : bx + 32;
          const midY = y + 10;
          pt.strokePath([tailX, midY, tipX, midY], 1.2, c);
          if (cur === "arrow") pt.strokePath([tipX - dir * 7, midY - 4, tipX, midY, tipX - dir * 7, midY + 4], 1.2, c);
          else if (cur === "triangle") pt.fillPoly([tipX, midY, tipX - dir * 7, midY - 4, tipX - dir * 7, midY + 4], c);
          else if (cur === "dot") p.ellipse(tipX - 2.5, midY - 2.5, 5, 5, c);
          this.propRects.push({ id, value: "", r: { x: bx, y, w: 40, h: 20 } });
          bx += 46;
        };
        headBtn("ahStart", start, -1);
        headBtn("ahEnd", end, 1);
      });
    }
    if (sel.length) {
      row("Actions", 24, (y) => {
        let bx = x + 64;
        const act = (v: string, glyph: (ix: number, iy: number) => void, w = segW) => {
          p.roundedRect(bx, y, w, 20, 5, hex(t.bgHover));
          glyph(bx + w / 2, y + 10);
          this.propRects.push({ id: "act", value: v, r: { x: bx, y, w, h: 20 } });
          bx += w + 2;
        };
        const dim = hex(t.textDim);
        act("dup", (ix, iy) => {
          p.roundedRect(ix - 5, iy - 3, 9, 8, 2, [0, 0, 0, 0]);
          pt.strokePath([ix - 5, iy - 3, ix - 5, iy - 6, ix + 4, iy - 6, ix + 4, iy + 5, ix - 5, iy + 5, ix - 5, iy - 3], 0.9, dim);
        });
        act("del", (ix, iy) => {
          pt.strokePath([ix - 4, iy - 4, ix + 4, iy + 4], 1.1, hex(t.danger));
          pt.strokePath([ix + 4, iy - 4, ix - 4, iy + 4], 1.1, hex(t.danger));
        });
        act("fwd", (ix, iy) => {
          pt.strokePath([ix - 6, iy + 4, ix + 6, iy + 4], 1.1, dim);
          pt.strokePath([ix - 3, iy, ix + 6, iy], 1.1, dim);
          pt.strokePath([ix + 3, iy - 4, ix + 6, iy, ix + 3, iy + 4], 1, dim);
        });
        act("bwd", (ix, iy) => {
          pt.strokePath([ix - 6, iy + 4, ix + 6, iy + 4], 1.1, dim);
          pt.strokePath([ix - 6, iy, ix + 3, iy], 1.1, dim);
          pt.strokePath([ix - 3, iy - 4, ix - 6, iy, ix - 3, iy + 4], 1, dim);
        });
        act("grp", (ix, iy) => {
          pt.strokePath([ix - 6, iy - 2, ix - 1, iy - 6, ix + 4, iy - 2, ix - 1, iy + 2, ix - 6, iy - 2], 0.9, dim);
        });
      });
    }

    // Draw the panel.
    const pad = 8;
    const totalH = pad * 2 + rows.reduce((a, r) => a + r.h + 2, 0);
    const y = this.rect.y + 58;
    this.panelRect = { x, y, w: W, h: totalH };
    this.propRects = [];
    this.island(x, y, W, totalH, t);
    let ry = y + pad;
    rows.forEach(r => {
      this.pt(x + 10, ry + 6, 10, r.label, hex(t.textFaint), pt);
      r.draw(ry);
      ry += r.h + 2;
    });
  }

  // ── palette popover ──────────────────────────────────────────────────────────

  /** Expanded color grid opened by a swatch row's palette button — every
   *  hue family laid out light→deep (PALETTE_ROWS). */
  private drawPalettePop(t: ReturnType<typeof tokens>): void {
    const pop = this.palettePop;
    const p = this.pass;
    if (!pop || !this.panelRect) {
      this.palettePop = null;
      this.paletteSwatches = [];
      return;
    }
    const cols = PALETTE_ROWS[0]!.idx.length;
    const cell = 22, sw = 16, pad = 9;
    const w = pad * 2 + cols * cell - (cell - sw);
    const h = pad * 2 + PALETTE_ROWS.length * cell - (cell - sw);
    let x = this.panelRect.x + this.panelRect.w + 8;
    if (x + w > this.rect.x + this.rect.w - 8) x = this.panelRect.x - w - 8;
    const y = Math.max(this.rect.y + 8,
      Math.min(pop.anchorY - pad, this.rect.y + this.rect.h - h - 8));
    this.island(x, y, w, h, t);

    const colors = pop.kind === "stroke" ? STROKE_COLORS : FILL_COLORS;
    const sel = this.selectionItems();
    const cur = pop.kind === "stroke"
      ? (sel.length ? (sel.every(i => i.color === sel[0]!.color) ? sel[0]!.color : -1) : this.style.color)
      : (sel.length ? (sel.every(i => i.fill === sel[0]!.fill) ? sel[0]!.fill : -1) : this.style.fill);
    this.paletteSwatches = [];
    PALETTE_ROWS.forEach((row, ri) => {
      row.idx.forEach((ci, col) => {
        const sx = x + pad + col * cell, sy = y + pad + ri * cell;
        if (ci === cur) p.roundedRect(sx - 3, sy - 3, sw + 6, sw + 6, 6, hex(t.accentSoft));
        p.roundedRect(sx, sy, sw, sw, 4, colors[ci % colors.length]!);
        this.paletteSwatches.push({ idx: ci, r: { x: sx - 3, y: sy - 3, w: sw + 6, h: sw + 6 } });
      });
    });
  }

  // ── context menu ─────────────────────────────────────────────────────────────

  /** Link badge on hovered/selected linked items — the Ctrl+click affordance. */
  private drawLinkBadges(t: ReturnType<typeof tokens>): void {
    const p = this.pass;
    if (!this.wb.items.some(i => i.link)) return;
    const hover = this.tool === "select" && !this.editing && !this.draft && !this.menu
      ? this.hitAt(this.s2wX(this.cursor.x), this.s2wY(this.cursor.y)) : null;
    const accent = hex(t.accent);
    this.wb.items.forEach(it => {
      if (!it.link || (it !== hover && !this.selected.has(it.id))) return;
      const f = frameOf(it, this.measure);
      const bx = this.w2sX(f.x) - 8, by = this.w2sY(f.y) - 8;
      p.roundedRect(bx + 1, by + 2, 16, 16, 4, [0, 0, 0, 0.4]);
      p.roundedRect(bx, by, 16, 16, 4, accent);
      const w: Rgba = [1, 1, 1, 0.95];
      p.capsule(bx + 5, by + 11, bx + 11, by + 5, 1.3, w);
      p.capsule(bx + 7, by + 5, bx + 11, by + 5, 1.3, w);
      p.capsule(bx + 11, by + 5, bx + 11, by + 9, 1.3, w);
    });
  }

  /** Floating link editor — a single-line input docked under the item. */
  private drawLinkEditor(pt: WbPainter, t: ReturnType<typeof tokens>): void {
    const p = this.pass;
    const it = this.editItem();
    if (!it) { this.linkEditRect = null; return; }
    const f = frameOf(it, this.measure);
    const ed = this.editing!;
    const str = this.editText();
    const fs = LINK_EDIT_FS;
    const pad = 10;
    const textW = pt.advance(faceFor("inter"), fs, str || "https://…  ·  [[Page Title]]");
    const w = Math.max(260, Math.min(560, textW + pad * 2 + LINK_ICON_W + 8));
    let x = this.w2sX(f.x), y = this.w2sY(f.y + f.h) + 8;
    x = Math.max(this.rect.x + 8, Math.min(x, this.rect.x + this.rect.w - w - 8));
    y = Math.max(this.rect.y + 8, Math.min(y, this.rect.y + this.rect.h - LINK_EDIT_H - 8));
    this.linkEditRect = { x, y, w, h: LINK_EDIT_H };
    p.roundedRect(x + 2, y + 4, w, LINK_EDIT_H, 8, [0, 0, 0, 0.45]);
    p.roundedRect(x, y, w, LINK_EDIT_H, 8, hex(t.bgElev));
    const oc = hex(t.line);
    p.rect(x, y, w, 1, oc); p.rect(x, y + LINK_EDIT_H - 1, w, 1, oc);
    p.rect(x, y, 1, LINK_EDIT_H, oc); p.rect(x + w - 1, y, 1, LINK_EDIT_H, oc);
    // External-link glyph.
    const ac = hex(t.accent);
    const gx = x + pad + 6, gy = y + LINK_EDIT_H / 2;
    p.capsule(gx - 3, gy + 3, gx + 3, gy - 3, 1.3, ac);
    p.capsule(gx - 1, gy - 3, gx + 3, gy - 3, 1.3, ac);
    p.capsule(gx + 3, gy - 3, gx + 3, gy + 1, 1.3, ac);
    const tx = x + pad + LINK_ICON_W;
    if (!str) {
      this.pt(tx, y + 9, fs, "https://…  ·  [[Page Title]]", hex(t.textFaint), pt);
    } else {
      const lo = Math.min(ed.caret, ed.anchor), hi = Math.max(ed.caret, ed.anchor);
      if (hi > lo) {
        const lx = tx + pt.advance(faceFor("inter"), fs, str.slice(0, lo));
        const rx = tx + pt.advance(faceFor("inter"), fs, str.slice(0, hi));
        p.roundedRect(lx, y + 7, rx - lx, 16, 4, hex(t.selSoft));
      }
      this.pt(tx, y + 9, fs, str, hex(t.text), pt);
    }
    if (this.blinkT % 1 < BLINK_DUTY) {
      const cx = tx + pt.advance(faceFor("inter"), fs, str.slice(0, ed.caret));
      p.rect(cx, y + 7, 1.5, 16, ac);
    }
  }

  private menuHeight(rows: MenuRow[]): number {
    let h = 12;
    rows.forEach(e => { h += e === "sep" ? 9 : 24; });
    return h;
  }

  /** Paint one menu level. Cascading menus reuse the same row metrics as the
   *  root menu, which keeps hit-testing and rendering locked together. */
  private drawMenuRows(pt: WbPainter, t: ReturnType<typeof tokens>, rows: MenuRow[],
    x: number, y: number, w: number, h: number, hover: number): void {
    const p = this.pass;
    p.roundedRect(x + 2, y + 4, w, h, 9, [0, 0, 0, 0.45]);
    p.roundedRect(x, y, w, h, 9, hex(t.bgElev));
    const oc = hex(t.line);
    p.rect(x, y, w, 1, oc); p.rect(x, y + h - 1, w, 1, oc);
    p.rect(x, y, 1, h, oc); p.rect(x + w - 1, y, 1, h, oc);
    let ry = y + 6;
    for (let i = 0; i < rows.length; i++) {
      const e = rows[i]!;
      if (e === "sep") {
        p.rect(x + 8, ry + 4, w - 16, 1, hex(t.lineSoft));
        ry += 9;
        continue;
      }
      if (i === hover && e.enabled) p.roundedRect(x + 4, ry, w - 8, 24, 6, hex(t.accentSoft));
      const c = e.enabled ? hex(t.text) : hex(t.textFaint);
      this.pt(x + 12, ry + 6, 12, e.label, c, pt);
      if (e.key) this.pt(x + w - 12 - pt.advance("inter:400:normal", 10, e.key), ry + 8, 10, e.key, hex(t.textFaint), pt);
      if (e.submenu) {
        const cx = x + w - 15, cy = ry + 12;
        pt.fillPoly([cx, cy - 4, cx, cy + 4, cx + 5, cy], c);
      }
      ry += 24;
    }
  }

  private drawMenu(pt: WbPainter, t: ReturnType<typeof tokens>): void {
    const m = this.menu!;
    const W = 190, SUB_W = 170;
    const h = this.menuHeight(m.entries);
    // Keep the menu inside the canvas.
    const x = Math.min(m.x, this.rect.x + this.rect.w - W - 8);
    const y = Math.min(m.y, this.rect.y + this.rect.h - h - 8);
    this.menuRect = { x, y, w: W, h };
    this.drawMenuRows(pt, t, m.entries, x, y, W, h, m.hover);

    const parent = m.openSub >= 0 ? m.entries[m.openSub] : null;
    const rows = parent && parent !== "sep" && parent.enabled ? parent.submenu : undefined;
    if (!rows) { this.subMenuRect = null; return; }

    let rowY = y + 6;
    for (let i = 0; i < m.openSub; i++) rowY += m.entries[i] === "sep" ? 9 : 24;
    const sh = this.menuHeight(rows);
    let sx = x + W - 2;
    if (sx + SUB_W > this.rect.x + this.rect.w - 8) sx = x - SUB_W + 2;
    const sy = Math.max(this.rect.y + 4,
      Math.min(rowY - 4, this.rect.y + this.rect.h - sh - 4));
    this.subMenuRect = { x: sx, y: sy, w: SUB_W, h: sh };
    this.drawMenuRows(pt, t, rows, sx, sy, SUB_W, sh, m.subHover);
  }

  // ── tool icons ────────────────────────────────────────────────────────────────

  private drawToolIcon(id: string, x: number, y: number, w: number, h: number, c: Rgba,
    pt: WbPainter, t: ReturnType<typeof tokens>): void {
    const p = this.pass;
    const cx = x + w / 2, cy = y + h / 2;
    switch (id) {
      case "lock": {
        p.roundedRect(cx - 5, cy - 1, 10, 8, 2, c);
        p.capsule(cx - 3, cy - 1, cx - 3, cy - 5, 1, c);
        p.capsule(cx - 3, cy - 5, cx - 3, cy - 6, 1, c);
        p.capsule(cx - 3, cy - 6, cx + 3, cy - 6, 1, c);
        p.capsule(cx + 3, cy - 6, cx + 3, cy - 1, 1, c);
        break;
      }
      case "select":
        // Filled pointer cursor (distinct from the arrow tool).
        pt.fillPoly([
          cx - 3.5, cy - 7, cx + 5, cy - 1,
          cx + 0.8, cy - 0.6, cx + 4.2, cy + 4,
          cx + 1.9, cy + 5.4, cx - 0.9, cy + 0.6, cx - 3.5, cy + 2.6,
        ], c);
        break;
      case "hand":
        p.roundedRect(cx - 5, cy - 2, 10, 8, 3, c);
        p.capsule(cx - 3, cy - 2, cx - 3, cy - 7, 1.4, c);
        p.capsule(cx, cy - 2, cx, cy - 8, 1.4, c);
        p.capsule(cx + 3, cy - 2, cx + 3, cy - 7, 1.4, c);
        break;
      case "pen":
        p.capsule(cx - 5, cy + 5, cx + 5, cy - 5, 1.3, c);
        p.capsule(cx + 2, cy + 6, cx + 6, cy + 2, 1.3, c);
        break;
      case "rect":
        p.roundedRect(cx - 6, cy - 5, 12, 10, 1.5, c);
        p.roundedRect(cx - 4.6, cy - 3.6, 9.2, 7.2, 1, hex(t.bgElev));
        break;
      case "diamond":
        pt.strokePath([cx, cy - 6, cx + 6, cy, cx, cy + 6, cx - 6, cy, cx, cy - 6], 1.3, c);
        break;
      case "ellipse":
        p.ellipse(cx - 6, cy - 5, 12, 10, c);
        p.ellipse(cx - 4.6, cy - 3.6, 9.2, 7.2, hex(t.bgElev));
        break;
      case "arrow":
        p.capsule(cx - 6, cy + 5, cx + 5, cy - 5, 1.4, c);
        p.capsule(cx + 5, cy - 5, cx + 0.5, cy - 5.4, 1.2, c);
        p.capsule(cx + 5, cy - 5, cx + 5.6, cy - 0.9, 1.2, c);
        break;
      case "line":
        p.capsule(cx - 6, cy + 6, cx + 6, cy - 6, 1.4, c);
        break;
      case "text":
        pt.text(cx - pt.advance("inter:600:normal", 15, "T") / 2, cy - 8, "inter:600:normal", 15, "T", c);
        break;
      case "sticky":
        p.roundedRect(cx - 6, cy - 5.5, 12, 11, 2, c);
        p.rect(cx - 3.5, cy - 1.5, 7, 1.2, hex(t.bgElev));
        p.rect(cx - 3.5, cy + 1.5, 5, 1.2, hex(t.bgElev));
        break;
      case "eraser":
        p.roundedRect(cx - 6, cy - 4, 12, 8, 2, c);
        p.rect(cx - 6, cy, 12, 1.2, hex(t.bgElev));
        break;
      case "frame": {
        // Dashed container outline with a name tab — Excalidraw's frame glyph.
        const bg = hex(t.bgElev);
        p.roundedRect(cx - 6, cy - 3.5, 12, 9, 1.5, c);
        p.roundedRect(cx - 4.8, cy - 2.3, 9.6, 6.6, 1, bg);
        p.rect(cx - 6, cy - 6.5, 6, 2.6, c);
        break;
      }
      case "web": {
        // Browser window: outline, title bar dot-row, content lines.
        const bg = hex(t.bgElev);
        p.roundedRect(cx - 6.5, cy - 5.5, 13, 11, 1.5, c);
        p.roundedRect(cx - 5.3, cy - 4.3, 10.6, 8.6, 1, bg);
        p.rect(cx - 5.3, cy - 4.3, 10.6, 2.4, c);
        p.rect(cx - 4, cy - 0.5, 8, 1.1, c);
        p.rect(cx - 4, cy + 1.8, 5.5, 1.1, c);
        break;
      }
      case "image":
        p.roundedRect(cx - 6, cy - 5, 12, 10, 2, c);
        p.roundedRect(cx - 4.5, cy - 3.5, 9, 7, 1, hex(t.bgElev));
        pt.fillPoly([cx - 4, cy + 3, cx - 1, cy - 1, cx + 1, cy + 1, cx + 4, cy - 2, cx + 4, cy + 3], c);
        p.ellipse(cx - 2.5, cy - 2.2, 1.6, 1.6, c);
        break;
      case "undo":
        pt.strokePath([cx - 5, cy - 2, cx - 5, cy + 3, cx - 1, cy + 6, cx + 4, cy + 6], 1.3, c);
        pt.strokePath([cx - 8, cy - 4, cx - 5, cy - 7, cx - 2, cy - 4], 1.3, c);
        p.capsule(cx - 5, cy - 5, cx - 5, cy - 2, 1.3, c);
        break;
      case "redo":
        pt.strokePath([cx + 5, cy - 2, cx + 5, cy + 3, cx + 1, cy + 6, cx - 4, cy + 6], 1.3, c);
        pt.strokePath([cx + 8, cy - 4, cx + 5, cy - 7, cx + 2, cy - 4], 1.3, c);
        p.capsule(cx + 5, cy - 5, cx + 5, cy - 2, 1.3, c);
        break;
      case "grid":
        [[-4, -4], [2, -4], [-4, 2], [2, 2]].forEach(([dx, dy]) => {
          p.rect(cx + dx!, cy + dy!, 3, 3, c);
        });
        break;
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.editing = null;
    this.syncAndroidTextInput();
    void this.deactivateWeb();
    this.unsubs.forEach(u => u());
    this.imgAtlas.destroy();
    this.pass.destroy();
  }
}
