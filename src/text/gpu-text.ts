// ============================================================================
// gpu-text.ts — instanced quad renderer for the editor surface.
//
// Owns the WGSL pipeline (text.wgsl), a growable instance buffer, the run
// atlas, and a per-frame quad batch. Surfaces call draw*() during their
// frame pass; render() flushes the batch into the open UI render pass.
//
// All coordinates are surface pixels, y-down. Output premultiplied alpha.
// ============================================================================

import shaderSource from "./text.wgsl?raw" with { type: "text" };
import { TextAtlas, type AtlasRegion } from "./atlas";
import type { ChunkBitmap } from "./run-cache";

export const KIND_TEXT = 0;
export const KIND_RECT = 1;
export const KIND_ROUNDED = 2;

/** `roundedRect` corner mask bits — a corner rounds only when its bit is
 *  set, so contiguous translucent fills can square off shared edges
 *  (overlapping quads double-blend; abutting rounded corners leave notches). */
export const CORNER_TL = 1;
export const CORNER_TR = 2;
export const CORNER_BR = 4;
export const CORNER_BL = 8;
export const CORNERS_ALL = 15;

/** Per-corner round mask for one fragment of a vertically contiguous
 *  multi-rect fill (e.g. a multi-line selection band). A corner stays
 *  rounded only where the abutting fragment doesn't cover that edge —
 *  covered corners sit inside the union and must stay square, or they
 *  carve notches / force double-blended bridge strips at every seam. */
export function fragmentCorners(
  rects: { x: number; y: number; w: number; h: number }[], i: number): number {
  const r = rects[i]!;
  const pv = rects[i - 1], nx = rects[i + 1];
  const top = pv && Math.abs(pv.y + pv.h - r.y) < 1 ? pv : undefined;
  const bot = nx && Math.abs(r.y + r.h - nx.y) < 1 ? nx : undefined;
  let c = 0;
  if (!(top && top.x <= r.x && top.x + top.w > r.x)) c |= CORNER_TL;
  if (!(top && top.x < r.x + r.w && top.x + top.w >= r.x + r.w)) c |= CORNER_TR;
  if (!(bot && bot.x <= r.x && bot.x + bot.w > r.x)) c |= CORNER_BL;
  if (!(bot && bot.x < r.x + r.w && bot.x + bot.w >= r.x + r.w)) c |= CORNER_BR;
  return c;
}
export const KIND_CAPSULE = 3;
export const KIND_ELLIPSE = 4;
export const KIND_COLOR = 5;
export const KIND_ELLIPSE_STROKE = 6;

const FLOATS_PER_INSTANCE = 20; // 5 × vec4f
const INITIAL_CAPACITY = 2048;

export type Rgba = [number, number, number, number];

export function drawTextChunk(pass: GpuTextPass, atlas: TextAtlas, chunk: ChunkBitmap,
  x: number, y: number, color: Rgba, scale = 1): void {
  chunk.pieces.forEach(part => {
    pass.text(x + part.x / scale, y + part.y / scale, part.w / scale, part.h / scale,
      { region: part.region, atlasSize: atlas.size, color: chunk.color }, color);
  });
}

export interface RunQuadSrc {
  region: AtlasRegion;
  atlasSize: number;
  /** True when the atlas region carries real color (CBDT emoji) — samples
   *  RGBA instead of tinting alpha coverage. */
  color?: boolean;
  /** Non-default atlas for this quad (e.g. the image atlas) — quads keep
   *  their pushed order; the render pass splits runs by atlas. */
  tex?: TextAtlas;
}

export class GpuTextPass {
  private pipeline: GPURenderPipeline;
  private uniformBuf: GPUBuffer;
  private instanceBuf: GPUBuffer;
  private bindGroupLayout: GPUBindGroupLayout;
  private sampler: GPUSampler;
  private data = new Float32Array(INITIAL_CAPACITY * FLOATS_PER_INSTANCE);
  private uniformData = new Float32Array(4);
  private count = 0;
  private bindGroups = new Map<TextAtlas, GPUBindGroup>();
  /** Per-quad atlas override — indexed by quad slot; null = default atlas. */
  private quadAtlas: (TextAtlas | null)[] = [];
  /** When set, every quad pushed rotates `angle` rad about (x, y) in surface
   *  px. Lets a whole item (strokes, rects, text runs) draw rotated. */
  rotation: { angle: number; x: number; y: number } | null = null;

  constructor(readonly device: GPUDevice, format: GPUTextureFormat) {
    const module = device.createShaderModule({ label: "text", code: shaderSource });
    this.bindGroupLayout = device.createBindGroupLayout({
      label: "text-bgl",
      entries: [
        { binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: "uniform" } },
        { binding: 1, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: "read-only-storage" } },
        { binding: 2, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: "float" } },
        { binding: 3, visibility: GPUShaderStage.FRAGMENT, sampler: { type: "filtering" } },
      ],
    });
    this.pipeline = device.createRenderPipeline({
      label: "text",
      layout: device.createPipelineLayout({ bindGroupLayouts: [this.bindGroupLayout] }),
      vertex: { module, entryPoint: "vs" },
      fragment: {
        module,
        entryPoint: "fs",
        targets: [{
          format,
          blend: {
            color: { srcFactor: "one", dstFactor: "one-minus-src-alpha", operation: "add" },
            alpha: { srcFactor: "one", dstFactor: "one-minus-src-alpha", operation: "add" },
          },
        }],
      },
      primitive: { topology: "triangle-list" },
    });
    this.uniformBuf = device.createBuffer({
      label: "text-uniforms",
      size: 16,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    this.instanceBuf = device.createBuffer({
      label: "text-instances",
      size: this.data.byteLength,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
    this.sampler = device.createSampler({
      magFilter: "linear",
      minFilter: "linear",
    });
  }

  begin(): void {
    this.count = 0;
    this.quadAtlas.length = 0;
  }

  private push(): number {
    if (this.count >= this.data.length / FLOATS_PER_INSTANCE) {
      const bigger = new Float32Array(this.data.length * 2);
      bigger.set(this.data);
      this.data = bigger;
      const old = this.instanceBuf;
      this.instanceBuf = this.device.createBuffer({
        label: "text-instances",
        size: bigger.byteLength,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
      });
      this.bindGroups.clear();
      old.destroy();
    }
    return this.count++ * FLOATS_PER_INSTANCE;
  }

  private quad(dst: [number, number, number, number], src: [number, number, number, number],
    color: Rgba, aux: [number, number, number, number]): void {
    const o = this.push();
    const d = this.data;
    d[o] = dst[0]; d[o + 1] = dst[1]; d[o + 2] = dst[2]; d[o + 3] = dst[3];
    d[o + 4] = src[0]; d[o + 5] = src[1]; d[o + 6] = src[2]; d[o + 7] = src[3];
    d[o + 8] = color[0]; d[o + 9] = color[1]; d[o + 10] = color[2]; d[o + 11] = color[3];
    d[o + 12] = aux[0]; d[o + 13] = aux[1]; d[o + 14] = aux[2]; d[o + 15] = aux[3];
    const r = this.rotation;
    if (r) {
      d[o + 16] = r.angle; d[o + 17] = r.x; d[o + 18] = r.y; d[o + 19] = 0;
    } else {
      d[o + 16] = 0; d[o + 17] = 0; d[o + 18] = 0; d[o + 19] = 0;
    }
  }

  /** Draw a coverage-atlas run quad. */
  text(x: number, y: number, w: number, h: number, src: RunQuadSrc, color: Rgba): void {
    const s = src.atlasSize;
    const qi = this.count;
    this.quad([x, y, w, h],
      [src.region.u / s, src.region.v / s, (src.region.u + src.region.w) / s, (src.region.v + src.region.h) / s],
      color, [src.color ? KIND_COLOR : KIND_TEXT, 0, 0, 0]);
    this.quadAtlas[qi] = src.tex ?? null;
  }

  /** Solid rectangle — selections, carets, rules, underlines. */
  rect(x: number, y: number, w: number, h: number, color: Rgba): void {
    this.quad([x, y, w, h], [0, 0, 0, 0], color, [KIND_RECT, 0, 0, 0]);
  }

  /** Rounded rectangle — code spans, chips, block backgrounds. `corners`
   *  masks which corners round (CORNER_* bits, default all). */
  roundedRect(x: number, y: number, w: number, h: number, radius: number, color: Rgba,
    corners = CORNERS_ALL): void {
    this.quad([x, y, w, h], [0, 0, 0, 0], color, [KIND_ROUNDED, radius, corners, 0]);
  }

  /** Capsule segment from (x0,y0) to (x1,y1), radius r — pen strokes, lines,
   *  arrowheads. */
  capsule(x0: number, y0: number, x1: number, y1: number, r: number, color: Rgba): void {
    this.quad([x0, y0, x1, y1], [0, 0, 0, 0], color, [KIND_CAPSULE, r, 0, 0]);
  }

  /** Ellipse fill in a bounding box. */
  ellipse(x: number, y: number, w: number, h: number, color: Rgba): void {
    this.quad([x, y, w, h], [0, 0, 0, 0], color, [KIND_ELLIPSE, 0, 0, 0]);
  }

  /** Ellipse outline in a bounding box — a true SDF ring, smooth at any
   *  zoom. `r` is the stroke half-width in px; `wobble` adds a smooth
   *  radial displacement (px) phased by `phase` for the sketchy look. */
  ellipseStroke(x: number, y: number, w: number, h: number, r: number,
    color: Rgba, wobble = 0, phase = 0): void {
    this.quad([x, y, w, h], [0, 0, 0, 0], color, [KIND_ELLIPSE_STROKE, r, wobble, phase]);
  }

  /** Polyline as a capsule chain (screen-space points). */
  stroke(pts: ArrayLike<number>, r: number, color: Rgba): void {
    for (let i = 0; i + 3 < pts.length; i += 2) {
      this.capsule(pts[i]!, pts[i + 1]!, pts[i + 2]!, pts[i + 3]!, r, color);
    }
    if (pts.length === 2) {
      this.capsule(pts[0]!, pts[1]!, pts[0]! + 0.01, pts[1]! + 0.01, r, color);
    }
  }

  get quadCount(): number {
    return this.count;
  }

  /** Record the batch into the open UI render pass. */
  render(pass: GPURenderPassEncoder, surfaceW: number, surfaceH: number,
    atlas: TextAtlas, time: number, scale = 1): void {
    this.renderRanges(pass, surfaceW, surfaceH, atlas, time,
      [{ start: 0, end: this.count }], scale);
  }

  /** Record sub-ranges of the batch, each optionally scissor-clipped.
   *  Lets surfaces clip quad groups (e.g. kanban column scroll regions)
   *  while keeping a single instance buffer. surfaceW/H are the render
   *  target's physical px; `scale` is buffer-px-per-surface-px (display dpr)
   *  — quads and range scissors are authored in logical px, scissors get
   *  scaled up to physical px for setScissorRect. */
  renderRanges(pass: GPURenderPassEncoder, surfaceW: number, surfaceH: number,
    atlas: TextAtlas, time: number,
    ranges: { start: number; end: number; scissor?: [number, number, number, number] }[],
    scale = 1): void {
    if (this.count === 0) return;
    const bindFor = (a: TextAtlas): GPUBindGroup => {
      let bg = this.bindGroups.get(a);
      if (!bg) {
        bg = this.device.createBindGroup({
          label: "text-bg",
          layout: this.bindGroupLayout,
          entries: [
            { binding: 0, resource: { buffer: this.uniformBuf } },
            { binding: 1, resource: { buffer: this.instanceBuf } },
            { binding: 2, resource: a.view },
            { binding: 3, resource: this.sampler },
          ],
        });
        this.bindGroups.set(a, bg);
      }
      return bg;
    };
    // The projection maps logical surface px → NDC; scissors are physical.
    this.uniformData[0] = surfaceW / scale;
    this.uniformData[1] = surfaceH / scale;
    this.uniformData[2] = time;
    this.uniformData[3] = scale;
    this.device.queue.writeBuffer(this.uniformBuf, 0, this.uniformData);
    this.device.queue.writeBuffer(this.instanceBuf, 0, this.data, 0, this.count * FLOATS_PER_INSTANCE);
    pass.setPipeline(this.pipeline);
    let boundAtlas: TextAtlas | null = null;
    const bindAtlas = (a: TextAtlas) => {
      if (a === boundAtlas) return;
      boundAtlas = a;
      pass.setBindGroup(0, bindFor(a));
    };
    ranges.forEach(r => {
      if (r.end <= r.start) return;
      const clip = r.scissor;
      if (clip) {
        const px = clip[0] * scale, py = clip[1] * scale;
        pass.setScissorRect(
          Math.max(0, Math.floor(px)), Math.max(0, Math.floor(py)),
          Math.max(0, Math.min(surfaceW - px, Math.ceil(clip[2] * scale))),
          Math.max(0, Math.min(surfaceH - py, Math.ceil(clip[3] * scale))));
      }
      // Split the range into runs of consecutive same-atlas quads.
      let i = r.start;
      for (; i < r.end;) {
        const a = this.quadAtlas[i] ?? atlas;
        let j = i + 1;
        for (; j < r.end && (this.quadAtlas[j] ?? atlas) === a;) j++;
        bindAtlas(a);
        pass.draw(6, j - i, 0, i);
        i = j;
      }
      if (clip) pass.setScissorRect(0, 0, surfaceW, surfaceH);
    });
  }

  destroy(): void {
    this.instanceBuf.destroy();
    this.uniformBuf.destroy();
  }
}
