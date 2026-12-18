import { describe, expect, test } from "bun:test";
import { TextAtlas, type AtlasRegion } from "../../src/text/atlas";
import { RunCache, type ChunkPiece } from "../../src/text/run-cache";

if (!("GPUTextureUsage" in globalThis)) {
  Object.defineProperty(globalThis, "GPUTextureUsage", {
    value: { TEXTURE_BINDING: 4, COPY_DST: 8 },
    configurable: true,
  });
}

type WriteCall = {
  dest: { origin?: { x: number; y: number } };
  data: Uint8Array;
  layout: { bytesPerRow: number };
  extent: { width: number; height: number };
};

function harness(size: number): { atlas: TextAtlas; writes: WriteCall[] } {
  const writes: WriteCall[] = [];
  const device = {
    createTexture: () => ({
      createView: () => ({}),
      destroy: () => undefined,
    }),
    queue: {
      writeTexture: (dest: WriteCall["dest"], data: Uint8Array,
        layout: WriteCall["layout"], extent: WriteCall["extent"]) => {
        writes.push({ dest, data, layout, extent });
      },
    },
  } as unknown as GPUDevice;
  return { atlas: new TextAtlas(device, size), writes };
}

describe("TextAtlas", () => {
  test("rejects allocations whose guttered footprint exceeds the texture", () => {
    const { atlas } = harness(8);
    expect(atlas.alloc(7, 1)).toBeNull();
    expect(atlas.alloc(1, 7)).toBeNull();
    expect(atlas.alloc(6, 1)).toMatchObject({ u: 1, v: 1, w: 6, h: 1 });
  });

  test("uploads a source window with edge-replicated gutters", () => {
    const { atlas, writes } = harness(16);
    writes.length = 0;
    const region = atlas.alloc(4, 2)!;
    const srcW = 8, srcH = 3;
    const data = new Uint8Array(srcW * srcH * 4);
    for (let y = 0; y < srcH; y++) {
      for (let x = 0; x < srcW; x++) {
        const o = (y * srcW + x) * 4;
        const v = 1 + x + y * srcW;
        data[o] = v; data[o + 1] = v + 1; data[o + 2] = v + 2; data[o + 3] = v + 3;
      }
    }
    atlas.upload(region, data, srcW, 3, 1);
    expect(writes.length).toBe(1);
    const write = writes[0]!;
    expect(write.dest.origin).toEqual({ x: 0, y: 0 });
    expect(write.extent).toEqual({ width: 6, height: 4 });
    const bpr = write.layout.bytesPerRow;
    const first = 1 + 3 + 1 * srcW;
    const last = 1 + 6 + 1 * srcW;
    expect(Array.from(write.data.subarray(bpr + 4, bpr + 8))).toEqual([first, first + 1, first + 2, first + 3]);
    expect(Array.from(write.data.subarray(bpr, bpr + 4))).toEqual([first, first + 1, first + 2, first + 3]);
    expect(Array.from(write.data.subarray(bpr + 20, bpr + 24))).toEqual([last, last + 1, last + 2, last + 3]);
    expect(Array.from(write.data.subarray(4, 8))).toEqual([first, first + 1, first + 2, first + 3]);
  });

  test("run-cache bitmap upload tiles regions wider than the atlas", () => {
    const { atlas } = harness(12);
    const cache = new RunCache(atlas) as unknown as {
      uploadChunkBitmap(atlas: TextAtlas, bmp: { data: Uint8Array; width: number; height: number },
        drawW: number, drawH: number): { region: AtlasRegion | null; pieces: ChunkPiece[] } | null;
    };
    const bmp = { data: new Uint8Array(24 * 2 * 4), width: 24, height: 2 };
    const upload = cache.uploadChunkBitmap(atlas, bmp, 24, 2);
    expect(upload?.region).toBeNull();
    expect(upload?.pieces.map(p => [p.x, p.y, p.w, p.h])).toEqual([
      [0, 0, 10, 2],
      [10, 0, 10, 2],
      [20, 0, 4, 2],
    ]);
    expect(upload?.pieces.map(p => [p.region.w, p.region.h])).toEqual([
      [10, 2], [10, 2], [4, 2],
    ]);
  });
});
