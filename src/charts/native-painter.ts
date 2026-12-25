import { registerPainter, setPlatformAPI } from "zrender";
import type Storage from "zrender/lib/Storage";
import type { PainterBase } from "zrender/lib/PainterBase.js";
import type Displayable from "zrender/lib/graphic/Displayable.js";
import { brush, brushLoopFinalize, type BrushScope } from "zrender/lib/canvas/graphic.js";
import { NativeCanvas, NativeCanvasContext, parseColor, setChartRunCache, type ChartImage } from "./native-canvas";
import type { RunCache } from "../text/run-cache";

interface NativePainterOpts {
  devicePixelRatio?: number;
  width?: number | string;
  height?: number | string;
}

function num(v: number | string | undefined, fallback: number): number {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string") {
    const n = Number.parseFloat(v);
    if (Number.isFinite(n)) return n;
  }
  return fallback;
}

/**
 * zrender painter backed by the app's own CPU canvas. ECharts still owns the
 * scene graph, scales, layout, clipping and shape construction; this painter
 * executes exactly the canvas-brush operations against native pixels rather
 * than a DOM canvas.
 */
export class NativeZRenderPainter implements PainterBase {
  type = "native";
  ssrOnly = true;
  root?: HTMLElement;
  readonly dpr: number;
  private logicalWidth: number;
  private logicalHeight: number;
  private canvas: NativeCanvas;
  private ctx: NativeCanvasContext;
  private background: unknown = null;
  private disposed = false;

  constructor(root: HTMLElement, private storage: Storage, opts: NativePainterOpts, _id: number) {
    this.root = root;
    this.dpr = Math.max(1, opts.devicePixelRatio || 1);
    this.logicalWidth = Math.max(1, num(opts.width, 300));
    this.logicalHeight = Math.max(1, num(opts.height, 150));
    this.canvas = new NativeCanvas(this.logicalWidth * this.dpr, this.logicalHeight * this.dpr, this.dpr);
    this.ctx = this.canvas.getContext("2d")!;
  }

  getType(): string {
    return "native";
  }

  getWidth(): number {
    return this.logicalWidth;
  }

  getHeight(): number {
    return this.logicalHeight;
  }

  getViewportRoot(): HTMLElement {
    return this.root!;
  }

  getViewportRootOffset(): { offsetLeft: number; offsetTop: number } {
    return { offsetLeft: 0, offsetTop: 0 };
  }

  configLayer(): void {}

  setBackgroundColor(backgroundColor: unknown): void {
    this.background = backgroundColor;
  }

  resize(width?: number | string, height?: number | string): void {
    this.logicalWidth = Math.max(1, num(width, this.logicalWidth));
    this.logicalHeight = Math.max(1, num(height, this.logicalHeight));
    this.canvas.width = this.logicalWidth * this.dpr;
    this.canvas.height = this.logicalHeight * this.dpr;
    this.ctx = this.canvas.getContext("2d")!;
  }

  clear(): void {
    this.ctx.data.fill(0);
  }

  refresh(): void {
    if (this.disposed) return;
    const ctx = this.ctx;
    ctx.data.fill(0);
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    if (typeof this.background === "string" && this.background !== "transparent") {
      const c = parseColor(this.background);
      if (c[3] > 0) {
        const a = Math.max(0, Math.min(255, Math.round(c[3] * 255)));
        for (let i = 0; i < ctx.data.length; i += 4) {
          ctx.data[i] = Math.round(c[0] * 255);
          ctx.data[i + 1] = Math.round(c[1] * 255);
          ctx.data[i + 2] = Math.round(c[2] * 255);
          ctx.data[i + 3] = a;
        }
      }
    }
    const list = this.storage.getDisplayList(true);
    const scope: BrushScope = {
      inHover: false,
      viewWidth: this.logicalWidth,
      viewHeight: this.logicalHeight,
      beforeBrushParam: { contentRetained: false },
      prevElClipPaths: undefined,
      prevEl: undefined,
      allClipped: false,
    };
    ctx.save();
    for (let i = 0; i < list.length; i++) {
      brush(ctx as unknown as CanvasRenderingContext2D, list[i] as Displayable, scope);
    }
    brushLoopFinalize(ctx as unknown as CanvasRenderingContext2D, scope);
    ctx.restore();
  }

  image(): ChartImage {
    return {
      width: this.ctx.width,
      height: this.ctx.height,
      data: new Uint8Array(this.ctx.data),
    };
  }

  dispose(): void {
    this.disposed = true;
  }
}

let installed = false;
let measureCanvas: NativeCanvas | null = null;

export function installNativeChartPlatform(cache: RunCache | null): void {
  setChartRunCache(cache);
  if (installed) return;
  installed = true;
  registerPainter("native", NativeZRenderPainter as never);
  setPlatformAPI({
    createCanvas: () => new NativeCanvas(1, 1, 1) as unknown as HTMLCanvasElement,
    measureText: (text: string, font?: string) => {
      if (!measureCanvas) measureCanvas = new NativeCanvas(1, 1, 1);
      const ctx = measureCanvas.getContext("2d")!;
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.font = font || "12px sans-serif";
      return ctx.measureText(text) as TextMetrics;
    },
    getTime: () => Date.now(),
    loadImage: (_src: string, onload?: ((img: HTMLImageElement) => void) | null) => {
      const image = { width: 1, height: 1 } as HTMLImageElement;
      if (onload) setTimeout(() => onload(image), 0);
      return image;
    },
  });
}

export function painterOf(chart: { getZr(): { painter: unknown } }): NativeZRenderPainter | null {
  const painter = chart.getZr().painter;
  return painter instanceof NativeZRenderPainter ? painter : null;
}
