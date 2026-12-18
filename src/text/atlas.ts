// ============================================================================
// atlas.ts — shelf-packed coverage atlas for rasterized text runs.
//
// One rgba8unorm texture; runs upload their premultiplied coverage bitmap
// into a region. Eviction is generational: when the atlas fills, `reset()`
// bumps `generation` and all cached regions invalidate (callers re-rasterize
// on demand — run rasterization is ~100µs).
// ============================================================================

interface Shelf {
  y: number;
  h: number;
  x: number;
}

export interface AtlasRegion {
  u: number;
  v: number;
  w: number;
  h: number;
  generation: number;
}

export class TextAtlas {
  readonly size: number;
  readonly texture: GPUTexture;
  readonly view: GPUTextureView;
  generation = 0;
  private shelves: Shelf[] = [];
  private nextY = 0;
  private padded = new Uint8Array(0);

  constructor(readonly device: GPUDevice, size = 2048) {
    this.size = size;
    this.texture = device.createTexture({
      label: "text-atlas",
      size: { width: size, height: size },
      format: "rgba8unorm",
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    });
    this.view = this.texture.createView();
    this.device.queue.writeTexture(
      { texture: this.texture },
      new Uint8Array(size * size * 4),
      { bytesPerRow: size * 4 },
      { width: size, height: size },
    );
  }

  /** Allocate a texel rectangle, or null if the atlas is full. The returned
   *  region is inset by one texel; upload replicates the edge into that
   *  gutter so linear sampling can't bleed in neighboring runs. */
  alloc(w: number, h: number): AtlasRegion | null {
    if (w <= 0 || h <= 0) return null;
    const aw = w + 2, ah = h + 2;
    if (aw > this.size || ah > this.size) return null;
    // Best-fit shelf: shortest shelf that still fits the height.
    let best: Shelf | null = null;
    for (const s of this.shelves) {
      if (s.h >= ah && s.x + aw <= this.size) {
        if (!best || s.h < best.h) best = s;
      }
    }
    if (best) {
      const r: AtlasRegion = { u: best.x + 1, v: best.y + 1, w, h, generation: this.generation };
      best.x += aw;
      return r;
    }
    if (this.nextY + ah > this.size) return null;
    const shelf: Shelf = { y: this.nextY, h: ah, x: aw };
    this.shelves.push(shelf);
    this.nextY += ah;
    return { u: 1, v: shelf.y + 1, w, h, generation: this.generation };
  }

  /** Upload premultiplied RGBA coverage into an allocated region. */
  upload(region: AtlasRegion, data: Uint8Array, srcW = region.w, srcX = 0, srcY = 0): void {
    const w = region.w;
    const h = region.h;
    const ow = w + 2, oh = h + 2;
    const bpr = Math.ceil((ow * 4) / 256) * 256;
    const need = bpr * oh;
    if (this.padded.length < need) this.padded = new Uint8Array(need);
    this.padded.fill(0, 0, need);
    for (let row = 0; row < h; row++) {
      const dst = (row + 1) * bpr + 4;
      const src = ((srcY + row) * srcW + srcX) * 4;
      this.padded.set(data.subarray(src, src + w * 4), dst);
      // Clamp-style gutter: replicate edge texels (and corners below) rather
      // than leaving zeroes, so scaled image edges don't fade either.
      this.padded.set(this.padded.slice(dst, dst + 4), (row + 1) * bpr);
      this.padded.set(this.padded.slice(dst + (w - 1) * 4, dst + w * 4), (row + 1) * bpr + (w + 1) * 4);
    }
    this.padded.set(this.padded.slice(bpr, bpr + ow * 4), 0);
    this.padded.set(this.padded.slice(h * bpr, h * bpr + ow * 4), (h + 1) * bpr);
    this.device.queue.writeTexture(
      { texture: this.texture, origin: { x: region.u - 1, y: region.v - 1 } },
      this.padded.subarray(0, need),
      { bytesPerRow: bpr },
      { width: ow, height: oh },
    );
  }

  /** Invalidate every region. Callers must re-rasterize on next lookup. */
  reset(): void {
    this.generation++;
    this.shelves.length = 0;
    this.nextY = 0;
  }

  destroy(): void {
    this.texture.destroy();
  }
}
