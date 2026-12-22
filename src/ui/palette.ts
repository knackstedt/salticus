// ============================================================================
// ui/palette.ts — command palette + workspace search, custom GPU overlay.
//
// Opens on Ctrl/Cmd+K (or the sidebar Search button). A centered modal above
// everything (order +20): query input, filtered page hits (title + content
// snippets via workspace search), and app commands. ↑↓ navigate, Enter runs,
// Esc or backdrop click closes.
// ============================================================================

import type { ScreenUiCompositor, RendererModuleContext } from "@downdraft/engine/module/renderer-module";
import { GpuTextPass, drawTextChunk, type Rgba } from "../text/gpu-text";
import { RunCache } from "../text/run-cache";
import { TextAtlas } from "../text/atlas";
import { tokens } from "../app/theme";
import { store, type PageType } from "../app/store";
import { searchPages } from "../app/workspace";
import { createPage, openPage } from "../app/actions";
import { hex } from "../text/color";
import { registry, type SearchResultRow } from "../plugins/core/registry";

const PANEL_W = 560;
const ROW_H = 40;
const MAX_ROWS = 8;
/** Caret on-fraction of each 1s blink cycle — update() marks frames on the
 *  same transition render() draws, or an OFF window can go unpresented. */
const BLINK_DUTY = 0.53;

interface PaletteRow {
  kind: "page" | "command";
  label: string;
  sub: string | null;
  iconType: PageType | "cmd";
  run: () => void;
}

export class PaletteSurface implements ScreenUiCompositor {
  order = 20;
  private pass: GpuTextPass;
  private cache: RunCache;
  private atlas: TextAtlas;
  private unsubs: (() => void)[] = [];
  private disposed = false;
  private query = "";
  private sel = 0;
  private rows: PaletteRow[] = [];
  private blinkT = 0;
  private lastTickMs = 0;
  private rect = { x: 0, y: 0, w: 0, h: 0 };
  private bounds = { x: 0, y: 0, w: 0, h: 0 };
  /** Engine damage-gate mark — refreshed rows/rect while closed must still
   *  repaint the frame the palette appears on. */
  private framePending = true;
  private blinkOn = true;

  constructor(private ctx: RendererModuleContext, sharedCache?: RunCache) {
    const device = ctx.getDevice();
    this.pass = new GpuTextPass(device, ctx.getFormat());
    this.cache = sharedCache ?? new RunCache(new TextAtlas(device, 2048));
    this.atlas = this.cache.atlas!;
    this.installInput();
    this.refresh();
  }

  get open(): boolean {
    return store.getState().paletteOpen;
  }

  /** Buffer px per logical px — set by setRect; converts input + projection. */
  private dpr = 1;

  setRect(r: { x: number; y: number; w: number; h: number }, dpr = 1): void {
    this.dpr = dpr;
    // All surface math is logical px; the caller's rect is buffer px.
    this.rect = { x: r.x / dpr, y: r.y / dpr, w: r.w / dpr, h: r.h / dpr };
    this.framePending = true;
  }

  private setOpen(open: boolean): void {
    store.setState({ paletteOpen: open });
    if (open) { this.query = ""; this.sel = 0; this.refresh(); }
  }

  private refresh(): void {
    const hits = searchPages(this.query);
    const rows: PaletteRow[] = hits.map((h) => ({
      kind: "page",
      label: h.title || "Untitled",
      sub: h.snippet,
      iconType: h.type,
      run: () => openPage(h.pageId),
    }));
    const q = this.query.toLowerCase();
    const cmds: PaletteRow[] = ([
      { kind: "command", label: "New document", sub: null, iconType: "doc", run: () => createPage({ type: "doc" }) },
      { kind: "command", label: "New board", sub: null, iconType: "board", run: () => createPage({ type: "board" }) },
      { kind: "command", label: "New whiteboard", sub: null, iconType: "whiteboard", run: () => createPage({ type: "whiteboard" }) },
    ] as PaletteRow[])
      // Plugin commands federate into the command list.
      .concat([...registry.commands.values()].map((c) => ({
        kind: "command" as const,
        label: c.title,
        sub: null,
        iconType: "cmd" as const,
        run: () => c.run(),
      })))
      .filter((c) => !q || c.label.toLowerCase().includes(q));
    this.baseRows = [...rows.slice(0, MAX_ROWS - 2), ...cmds];
    this.rows = [...this.baseRows, ...this.providerRows].slice(0, MAX_ROWS + 4);
    if (this.sel >= this.rows.length) this.sel = Math.max(0, this.rows.length - 1);
    this.refreshProviders(0);
  }

  /** Async plugin search providers — results append below local hits and
   *  repaint through the damage-governed frame path. */
  private providerSeq = 0;
  private providerRows: PaletteRow[] = [];
  private refreshProviders(_unused: number): void {
    const providers = [...registry.searchProviders.values()].sort((a, b) => a.priority - b.priority);
    const query = this.query;
    const seq = ++this.providerSeq;
    if (!providers.length) {
      if (this.providerRows.length) { this.providerRows = []; this.mergeProviderRows(); }
      return;
    }
    const limit = 4;
    Promise.all(providers.map(async (p) => {
      try {
        const hits = await p.search(query, limit);
        return hits.slice(0, limit).map((h: SearchResultRow): PaletteRow => ({
          kind: "command",
          label: h.label,
          sub: h.sub ? `${p.label} — ${h.sub}` : p.label,
          iconType: "cmd",
          run: () => p.activate(h),
        }));
      } catch {
        return [] as PaletteRow[];
      }
    })).then((lists) => {
      if (seq !== this.providerSeq || !this.open) return;
      this.providerRows = lists.flat();
      this.mergeProviderRows();
    });
  }

  private baseRows: PaletteRow[] = [];
  private mergeProviderRows(): void {
    this.rows = [...this.baseRows, ...this.providerRows].slice(0, MAX_ROWS + 4);
    this.framePending = true;
    this.ctx.requestFrame();
  }

  private installInput(): void {
    const bus = this.ctx.getInputBus();

    // High priority — palette swallows input while open, Ctrl+K toggles.
    this.unsubs.push(bus.onKeyDown((e, ctrl) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
        this.setOpen(!this.open);
        ctrl.stopPropagation();
        return;
      }
      if (!this.open) return;
      ctrl.stopPropagation();
      const k = e.key;
      if (k === "Escape") { this.setOpen(false); return; }
      if (k === "ArrowDown") { this.sel = Math.min(this.rows.length - 1, this.sel + 1); return; }
      if (k === "ArrowUp") { this.sel = Math.max(0, this.sel - 1); return; }
      if (k === "Enter") {
        const r = this.rows[this.sel];
        this.setOpen(false);
        r?.run();
        return;
      }
      if (k === "Backspace") { this.query = this.query.slice(0, -1); this.sel = 0; this.refresh(); return; }
      if (k.length === 1 && !e.ctrlKey && !e.metaKey) {
        this.query += k;
        this.sel = 0;
        this.refresh();
      }
    }, 10));

    this.unsubs.push(bus.onPointerDown((e, ctrl) => {
      if (!this.open) return;
      ctrl.stopPropagation();
      const d = this.dpr;
      // Bounds live in the surface's logical px; events arrive in buffer px.
      const ex = e.clientX / d, ey = e.clientY / d;
      const b = this.bounds;
      if (ex < b.x || ex > b.x + b.w || ey < b.y || ey > b.y + b.h) {
        this.setOpen(false);
        return;
      }
      // Row click.
      const rowIdx = Math.floor((ey - (b.y + 56)) / ROW_H);
      if (rowIdx >= 0 && rowIdx < Math.min(this.rows.length, MAX_ROWS)) {
        const r = this.rows[rowIdx];
        this.setOpen(false);
        r?.run();
      }
    }, 10));

    const onText = (ev: Event) => {
      if (!this.open) return;
      const s = (ev as { data?: string }).data;
      if (s) { this.query += s; this.sel = 0; this.refresh(); }
    };
    window.addEventListener("textinput", onText);
    this.unsubs.push(() => window.removeEventListener("textinput", onText));

    // Sidebar "Search" button toggles the store flag.
    let last = this.open;
    this.unsubs.push(store.subscribe((s) => {
      if (s.paletteOpen && !last) { this.query = ""; this.sel = 0; this.refresh(); }
      last = s.paletteOpen;
    }));
  }

  update(dt: number): void {
    // Wall-clock delta — see EditorSurface.tick (sparse renderOnce service).
    const nowMs = performance.now();
    const rdt = this.lastTickMs > 0 ? Math.min(0.5, (nowMs - this.lastTickMs) / 1000) : dt;
    this.lastTickMs = nowMs;
    this.blinkT += rdt;
    const on = this.blinkT % 1 < BLINK_DUTY;
    if (on !== this.blinkOn) {
      this.blinkOn = on;
      if (this.wantsBlink()) this.ctx.requestFrame();
    }
  }

  hasContent(): boolean {
    return this.open && this.cache.ready && !this.disposed;
  }

  /** Engine damage-gate poll (damageOnly): refresh/rect mutations mark
   *  framePending; open/close rides the paletteOpen store mark. */
  takeDirty(): boolean {
    const d = this.framePending || this.animating();
    this.framePending = false;
    return d;
  }

  /** No time-driven animations — the query caret is covered by wantsBlink. */
  animating(): boolean {
    return false;
  }

  /** The query caret blinks while the palette is open — blink flips mark a
   *  frame via ctx.requestFrame() (see update). */
  wantsBlink(): boolean {
    return this.hasContent();
  }

  private text(x: number, y: number, face: string, size: number, str: string, color: Rgba): void {
    const scale = Math.max(1, this.dpr);
    const chunk = this.cache.getChunk(face, size * scale, str);
    if (!chunk || !chunk.pieces.length) return;
    const imgX = Math.round(x * scale) / scale;
    const imgY = Math.round(y * scale) / scale;
    drawTextChunk(this.pass, this.atlas, chunk, imgX, imgY, color, scale);
  }

  private measure(face: string, size: number, str: string): number {
    return this.cache.getRun(face, size, str)?.advance ?? str.length * size * 0.55;
  }

  render(pass: GPURenderPassEncoder, surfaceW: number, surfaceH: number): void {
    const p = this.pass;
    const t = tokens(store.getState().theme);
    p.begin();

    // Backdrop — the pass is fed logical px (surfaceW/dpr covers the surface).
    p.rect(0, 0, surfaceW / this.dpr, surfaceH / this.dpr, [0, 0, 0, 0.42]);

    const px = Math.round(this.rect.x + (this.rect.w - PANEL_W) / 2);
    const py = Math.round(this.rect.y + Math.max(40, this.rect.h * 0.18));
    const rowCount = Math.max(1, Math.min(this.rows.length, MAX_ROWS));
    const ph = 56 + rowCount * ROW_H + 8;
    this.bounds = { x: px, y: py, w: PANEL_W, h: ph };

    // Panel.
    p.roundedRect(px + 3, py + 6, PANEL_W, ph, 12, [0, 0, 0, 0.4]);
    p.roundedRect(px, py, PANEL_W, ph, 12, hex(t.bgElev));
    p.roundedRect(px, py, PANEL_W, ph, 12, [1, 1, 1, 0.03]);

    // Input.
    const shown = this.query || "Search or jump to…";
    const qColor = this.query ? hex(t.text) : hex(t.textFaint);
    this.text(px + 18, py + 17, "inter:400:normal", 15, shown, qColor);
    if (this.blinkT % 1 < BLINK_DUTY) {
      const tw = this.measure("inter:400:normal", 15, this.query);
      p.rect(Math.round(px + 18 + tw + 2), py + 16, 1.5, 18, hex(t.accent));
    }
    p.rect(px + 10, py + 50, PANEL_W - 20, 1, hex(t.lineSoft));

    // Rows.
    let ry = py + 58;
    const visible = this.rows.slice(0, MAX_ROWS);
    if (visible.length === 0) {
      this.text(px + 18, ry + 10, "inter:400:normal", 13, "No results", hex(t.textFaint));
    }
    for (let i = 0; i < visible.length; i++) {
      const r = visible[i]!;
      if (i === this.sel) {
        p.roundedRect(px + 6, ry - 2, PANEL_W - 12, ROW_H - 4, 7, hex(t.accentSoft));
      }
      // Type dot / icon glyph.
      const iconTxt = r.iconType === "doc" ? "D" : r.iconType === "board" ? "B" : r.iconType === "whiteboard" ? "W" : "→";
      const iconColor = r.iconType === "cmd" ? hex(t.textFaint) : hex(t.accentText);
      this.text(px + 18, ry + 12, "inter:600:normal", 11, iconTxt, iconColor);
      this.text(px + 38, ry + 10, "inter:500:normal", 13, r.label, hex(t.text));
      if (r.sub) {
        const labelW = this.measure("inter:500:normal", 13, r.label);
        const avail = PANEL_W - 60 - labelW - 20;
        let snip = r.sub;
        // Trailing trim: drop one char at a time until the snippet fits.
        for (let len = snip.length; len > 8 && this.measure("inter:400:normal", 11, snip + "…") > avail; len--) {
          snip = snip.slice(0, len - 1);
        }
        this.text(px + 38 + labelW + 12, ry + 12,
          "inter:400:normal", 11, snip + (snip === r.sub ? "" : "…"), hex(t.textFaint));
      }
      ry += ROW_H;
    }

    p.render(pass, surfaceW, surfaceH, this.atlas, this.blinkT, this.dpr);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const u of this.unsubs) u();
    this.pass.destroy();
  }
}
