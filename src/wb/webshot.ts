// ============================================================================
// wb/webshot.ts — offscreen webpage snapshot capture for web embed items.
//
// Captures run through the raw `downdraft.webui` host bridge (not the
// createWebUi renderer module): the view is never composited or hit-tested,
// we just load the URL, wait for readiness, pull the raster, encode PNG, and
// destroy the view. Captures serialize on a simple promise chain so several
// embeds can't spawn a browser-process storm at once.
// ============================================================================

import { downdraft } from "@downdraft/engine/app/main";
import { encodePNG } from "@downdraft/platform-native";
import type { WebUiHostBridge } from "@downdraft/engine/modules/webui";
import { createLogger } from "@downdraft/engine/util/logger";

const log = createLogger();

let seq = 0;
let chain: Promise<unknown> = Promise.resolve();

export function webshotAvailable(): boolean {
  return !!(downdraft as { webui?: WebUiHostBridge }).webui;
}

function bridge(): WebUiHostBridge | null {
  return (downdraft as { webui?: WebUiHostBridge }).webui ?? null;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface WebshotResult {
  png: Uint8Array;
  width: number;
  height: number;
  ms: number;
}

/** Normalize a user-entered URL — bare hosts gain https://. */
export function normalizeWebUrl(raw: string): string | null {
  const s = raw.trim();
  if (!s) return null;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) return /^https?:\/\//i.test(s) ? s : null;
  if (/^localhost(:\d+)?(\/|$)/i.test(s) || /^[\w.-]+\.[a-z]{2,}(:\d+)?(\/|$)/i.test(s)) return `https://${s}`;
  return null;
}

async function captureNow(url: string, cssW: number, cssH: number): Promise<WebshotResult | null> {
  const b = bridge();
  if (!b) return null;
  const t0 = performance.now();
  const id = `wbshot-${++seq}`;
  const w = Math.max(64, Math.min(1280, Math.round(cssW)));
  const h = Math.max(64, Math.min(1280, Math.round(cssH)));
  let ok = false;
  try {
    ok = await b.createView({
      id, width: w, height: h, scale: 1, url,
      interactive: false, transparent: false, frameRate: 30,
    });
  } catch (e) {
    log.warn("webshot", `createView threw: ${(e as Error).message}`);
  }
  if (!ok) return null;
  try {
    // Wait for document readiness. eval() round-trips through the page's
    // main world — interactive is enough (complete waits on every subresource).
    const deadline = t0 + 9000;
    let ready = false;
    while (performance.now() < deadline) {
      try {
        const rs = await b.eval(id, "document.readyState");
        if (rs === "complete" || rs === "interactive") { ready = true; break; }
      } catch { /* page context not up yet */ }
      await sleep(140);
    }
    if (!ready) log.warn("webshot", `readiness timeout for ${url}`);
    // Settle: fonts/images/first paint. Cheap insurance for a static shot.
    await sleep(650);
    // Pull the raster — first dirty pull is the full buffer.
    let px: Uint8Array | null = null;
    const pullDeadline = performance.now() + 3500;
    while (performance.now() < pullDeadline) {
      try { px = b.pullFrame(id); } catch { /* view not rastering yet */ }
      if (px && px.length >= w * h * 4) break;
      px = null;
      await sleep(90);
    }
    if (!px) {
      log.warn("webshot", `no frame for ${url}`);
      return null;
    }
    const dims = b.getDimensions(id) ?? { w, h };
    const stride = dims.w * dims.h * 4;
    if (px.length < stride) return null;
    // Browsers rasterize BGRA; the PNG encoder wants RGBA.
    const fmt = b.pixelFormat(id);
    const rgba = new Uint8Array(stride);
    if (fmt === "bgra") {
      for (let i = 0; i < stride; i += 4) {
        rgba[i] = px[i + 2]!; rgba[i + 1] = px[i + 1]!; rgba[i + 2] = px[i]!; rgba[i + 3] = px[i + 3]!;
      }
    } else {
      rgba.set(px.subarray(0, stride));
    }
    return { png: encodePNG(dims.w, dims.h, rgba), width: dims.w, height: dims.h, ms: performance.now() - t0 };
  } finally {
    try { await b.destroyView(id); } catch { /* already gone */ }
  }
}

/** Queue a capture — serialized so concurrent captures don't thrash the
 *  browser host. Dimensions are CSS px (1:1 raster); callers cap them. */
export function captureWebshot(url: string, cssW: number, cssH: number): Promise<WebshotResult | null> {
  const run = chain.then(() => captureNow(url, cssW, cssH));
  chain = run.catch(() => null);
  return run;
}
