#!/usr/bin/env bun
// Isolated whiteboard interaction harness. Unlike scripts/smoke.ts, every
// scenario starts on a fresh board and canvas coordinates are authored in
// content-local logical px, then translated into dispatch_click buffer px.
//
//   SALTICUS_PID=<pid> bun run scripts/wb-harness.ts

import { $ } from "bun";
import { existsSync, mkdirSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

const DRAFT = `${process.env.HOME}/.bun/bin/bun`;
const cwd = `${import.meta.dir}/..`;
const OUT = "/var/tmp/salticus-wb-audit";
mkdirSync(OUT, { recursive: true });
const PID_ARGS = process.env.SALTICUS_PID ? ["--pid", process.env.SALTICUS_PID] : [];
let failures = 0;
let DPR = 1;
let originX = 0;
let originY = 0;
const createdPages: string[] = [];

type Json = Record<string, unknown>;
type WbDetail = {
  id: string; kind: string; x: number; y: number; w: number; h: number;
  angle: number; nPoints?: number; points?: number[]; text?: string; boundText?: string;
  group?: string; bindStart?: { id: string } | null; bindEnd?: { id: string } | null;
  spans?: unknown[]; fillStyle?: string; strokeStyle?: string; opacity?: number; fill?: number; asset?: string;
};

async function mcp(tool: string, args: Json = {}): Promise<Json> {
  const r = await $`${DRAFT} run draft mcp call ${tool} ${JSON.stringify(args)} ${{ raw: PID_ARGS.join(" ") }}`.cwd(cwd).quiet().nothrow();
  const out = r.stdout.toString().trim();
  if (r.exitCode !== 0) throw new Error(`${tool} failed: ${r.stderr.toString() || out}`);
  try { return JSON.parse(out) as Json; } catch { return { raw: out }; }
}

function assert(cond: unknown, msg: string): void {
  if (!cond) throw new Error(msg);
}
const sleep = (ms: number) => Bun.sleep(ms);

async function wb(): Promise<Json> { return mcp("wb_state"); }
async function detail(): Promise<WbDetail[]> { return (await wb()).detail as WbDetail[]; }
async function selectedCount(): Promise<number> { return ((await wb()).selected as string[]).length; }

async function until<T>(fn: () => Promise<T>, pred: (v: T) => boolean, what: string, timeout = 2500): Promise<T> {
  const start = Date.now();
  let v = await fn();
  while (!pred(v)) {
    if (Date.now() - start > timeout) throw new Error(`timed out waiting for ${what}`);
    await sleep(50);
    v = await fn();
  }
  return v;
}

async function shot(name: string): Promise<void> {
  const path = `${OUT}/${name}.png`;
  await $`${DRAFT} run draft mcp screenshot ${path} ${{ raw: PID_ARGS.join(" ") }}`.cwd(cwd).quiet().nothrow();
}

async function key(k: string, mods: Json = {}): Promise<void> {
  await mcp("dispatch_key", { key: k, ...mods });
}
async function typeKeys(text: string): Promise<void> {
  for (let i = 0; i < text.length; i++) await key(text[i]!);
}
/** Coordinates are content-local logical px for canvas/world interactions. */
async function click(x: number, y: number, type = "click"): Promise<void> {
  await mcp("dispatch_click", { x: originX + x * DPR, y: originY + y * DPR, type });
}
/** Raw logical screen coordinates, used for toolbars/panels/menus. */
async function clickAbs(x: number, y: number, type = "click"): Promise<void> {
  await mcp("dispatch_click", { x: x * DPR, y: y * DPR, type });
}
async function drag(x0: number, y0: number, x1: number, y1: number, steps = 4): Promise<void> {
  await click(x0, y0, "mousedown");
  for (let i = 1; i <= steps; i++) {
    await click(x0 + (x1 - x0) * i / steps, y0 + (y1 - y0) * i / steps, "mousemove");
  }
  await click(x1, y1, "mouseup");
}
async function rightClick(x: number, y: number): Promise<void> {
  await mcp("dispatch_click", { x: originX + x * DPR, y: originY + y * DPR, type: "click", button: 2 });
}

async function createBoard(title: string): Promise<string> {
  const p = await mcp("create_page", { type: "whiteboard", title });
  const id = p.id as string;
  createdPages.push(id);
  assert(id, "create_page returned no id");
  // Page switches are flushed through a zero-delay subscriber and the first
  // surface activation/frame can take a few hundred ms under software rendering.
  await sleep(500);
  return id;
}
async function closeBoard(id: string): Promise<void> {
  await mcp("delete_page", { id }).catch(() => undefined);
}

async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
  try {
    await fn();
    console.log(`  ok   ${name}`);
  } catch (e) {
    failures++;
    console.log(`  FAIL ${name}: ${e}`);
    await shot(`fail-${name.replace(/[^a-z0-9]+/gi, "-").toLowerCase()}`);
  }
}

async function clickRootMenuEntry(label: string): Promise<void> {
  const st = await until(wb, v => !!v.menu, `context menu for ${label}`);
  const menu = st.menu as { entries: ({ label: string } | string)[]; rect: { x: number; y: number; w: number } };
  const idx = menu.entries.findIndex(e => e !== "sep" && (e.label === label || e.label.startsWith(`${label} (`)));
  assert(idx >= 0, `menu entry ${label} missing: ${JSON.stringify(menu.entries)}`);
  let y = menu.rect.y + 6;
  for (let i = 0; i < idx; i++) y += menu.entries[i] === "sep" ? 9 : 24;
  await clickAbs(menu.rect.x + menu.rect.w / 2, y + 12);
}

async function scenario(name: string, fn: () => Promise<void>): Promise<void> {
  const id = await createBoard(`WB Harness ${name}`);
  // The first keyboard shortcut only reaches a custom surface after the canvas
  // has received focus; subsequent shortcuts in a scenario already have it.
  await click(30, 30);
  try { await fn(); }
  finally { await closeBoard(id); }
}

async function drawShape(toolKey: string, x0: number, y0: number, x1: number, y1: number): Promise<void> {
  await key(toolKey);
  await drag(x0, y0, x1, y1);
  await key("v");
}
function centerOf(it: WbDetail): [number, number] { return [it.x + it.w / 2, it.y + it.h / 2]; }
async function clickUiRect(r: { x: number; y: number; w: number; h: number }, type = "click"): Promise<void> {
  await clickAbs(r.x + r.w / 2, r.y + r.h / 2, type);
}

console.log("whiteboard harness: driving running instance via MCP");
const app = await mcp("app_state");
DPR = typeof app.dpr === "number" && app.dpr > 0 ? app.dpr : 1;
const cr = app.contentRect as { x: number; y: number };
originX = cr.x; originY = cr.y; // already buffer px; click() adds local*dpr.
assert(app.pages && Object.keys(app.pages as object).length > 0, "workspace has pages");
console.log(`  dpr=${DPR} contentOriginBuffer=(${originX.toFixed(1)},${originY.toFixed(1)})`);

await check("drawing, selection, transforms, undo", async () => {
  await scenario("drawing", async () => {
    await drawShape("r", 340, 90, 460, 180);
    await drawShape("o", 510, 90, 630, 180);
    // Upward/leftward pen stroke exercises negative frame-relative point migration.
    await key("p");
    await drag(770, 220, 700, 150, 6);
    await key("v");
    await drawShape("l", 340, 260, 470, 330);
    await drawShape("a", 510, 260, 640, 330);

    let st = await wb();
    assert(st.items === 5, `expected 5 items, got ${st.items}: ${JSON.stringify(st.kinds)}`);
    const stroke = (st.detail as WbDetail[]).find(i => i.kind === "stroke");
    assert(stroke && (stroke.points ?? []).every(v => v >= -0.01), `stroke has negative relative points ${JSON.stringify(stroke?.points)}`);

    // Click-select then drag the rectangle away.
    const rect0 = (st.detail as WbDetail[]).find(i => i.kind === "rect")!;
    await click(rect0.x + 8, rect0.y + rect0.h - 8);
    assert(await selectedCount() === 1, "click did not select rect");
    await drag(rect0.x + 8, rect0.y + rect0.h - 8, rect0.x + 68, rect0.y + rect0.h + 40);
    st = await wb();
    const rect1 = (st.detail as WbDetail[]).find(i => i.kind === "rect")!;
    assert(rect1.x > rect0.x + 20 && rect1.y > rect0.y + 15, `rect did not move ${rect0.x},${rect0.y} -> ${rect1.x},${rect1.y}`);

    // Resize through the southeast handle. Handles are reported in absolute logical px.
    st = await until(wb, v => (v.handles as unknown[]).length >= 8, "selection handles");
    const se = (st.handles as { id: string; x: number; y: number }[]).find(h => h.id === "se")!;
    await clickAbs(se.x, se.y, "mousedown");
    await clickAbs(se.x + 34, se.y + 28, "mousemove");
    await clickAbs(se.x + 34, se.y + 28, "mouseup");
    const rect2 = (await detail()).find(i => i.id === rect1.id)!;
    assert(rect2.w > rect1.w + 10 && rect2.h > rect1.h + 10, `resize failed ${rect1.w}x${rect1.h} -> ${rect2.w}x${rect2.h}`);

    // Rotate through the dedicated rotation handle.
    st = await until(wb, v => (v.handles as unknown[]).length >= 9, "rotation handle");
    const rot = (st.handles as { id: string; x: number; y: number }[]).find(h => h.id === "rot")!;
    await clickAbs(rot.x, rot.y, "mousedown");
    await clickAbs(rot.x + 35, rot.y + 10, "mousemove");
    await clickAbs(rot.x + 35, rot.y + 10, "mouseup");
    const rect3 = (await detail()).find(i => i.id === rect1.id)!;
    assert(Math.abs(rect3.angle) > 0.05, `rotation failed angle=${rect3.angle}`);

    await key("z", { ctrlKey: true });
    const afterUndo = (await detail()).find(i => i.id === rect1.id)!;
    assert(Math.abs(afterUndo.angle) < 0.01, `undo did not revert rotation angle=${afterUndo.angle}`);
    await key("z", { ctrlKey: true, shiftKey: true });
    const afterRedo = (await detail()).find(i => i.id === rect1.id)!;
    assert(Math.abs(afterRedo.angle) > 0.05, "redo did not restore rotation");
    await shot("drawing-transforms");
  });
});

await check("text editing, unicode, rich spans, bound text", async () => {
  await scenario("text", async () => {
    await key("t");
    await click(430, 160);
    await typeKeys("a");
    await mcp("wb_type_text", { text: "😀" });
    await typeKeys("b");
    let st = await wb();
    assert(st.editing, "free text edit did not start");
    await key("ArrowLeft");
    await key("ArrowLeft");
    st = await wb();
    assert((st.editing as { caret: number }).caret === 1, `caret did not skip emoji atomically: ${JSON.stringify(st.editing)}`);
    await key("ArrowRight");
    await key("Backspace");
    let txt = ((await detail()).find(i => i.kind === "text")?.text) ?? "";
    assert(txt === "ab", `emoji backspace left malformed text ${JSON.stringify(txt)}`);

    // Style a selected ASCII range and verify spans survive Escape. The emoji
    // deletion leaves the caret between a/b, so explicitly jump to the end.
    await key("End");
    await typeKeys(" styled");
    await key("a", { ctrlKey: true });
    await key("b", { ctrlKey: true });
    await key("i", { ctrlKey: true });
    await key("Escape");
    const item = (await detail()).find(i => i.kind === "text")!;
    assert(item.text === "ab styled", `text mismatch ${JSON.stringify(item.text)}`);
    assert((item.spans?.length ?? 0) >= 1, `formatting spans missing ${JSON.stringify(item.spans)}`);

    await key("t");
    await click(430, 300);
    await mcp("wb_type_text", { text: "first" });
    await key("Enter");
    await mcp("wb_type_text", { text: "last line" });
    await key("Home");
    await key("ArrowDown");
    st = await wb();
    const multiLen = "first\nlast line".length;
    assert((st.editing as { caret: number } | null)?.caret === multiLen,
      `down on last text line ${JSON.stringify(st.editing)}`);
    await key("Home");
    await key("ArrowDown", { shiftKey: true });
    st = await wb();
    const ed = st.editing as { caret: number; anchor: number } | null;
    assert(ed?.caret === multiLen && ed.anchor === "first\n".length,
      `shift-down on last text line ${JSON.stringify(ed)}`);
    await key("Escape");

    // Bound text on a rectangle.
    await drawShape("r", 670, 140, 810, 230);
    const r = (await detail()).find(i => i.kind === "rect")!;
    const [cx, cy] = centerOf(r);
    await click(cx, cy);
    await key("Enter");
    st = await wb();
    assert((st.editing as { field?: string } | null)?.field === "boundText", `bound editing state ${JSON.stringify(st.editing)}`);
    await typeKeys("label");
    await key("Escape");
    const r2 = (await detail()).find(i => i.id === r.id)!;
    assert(r2.boundText === "label", `boundText=${JSON.stringify(r2.boundText)}`);
    await shot("text-rich-bound");
  });
});

await check("connectors, bindings, vertex undo, copy/paste bindings", async () => {
  await scenario("connectors", async () => {
    await drawShape("r", 330, 120, 450, 210);
    await drawShape("r", 670, 120, 790, 210);
    const ds = await detail();
    const a = ds[0]!, b = ds[1]!;
    await key("a");
    await drag(a.x + a.w, a.y + a.h / 2, b.x, b.y + b.h / 2, 5);
    await key("v");
    let ar = (await detail()).find(i => i.kind === "arrow")!;
    assert(ar.bindStart?.id === a.id && ar.bindEnd?.id === b.id, `bindings ${JSON.stringify([ar.bindStart, ar.bindEnd])}`);

    // Select connector. A no-move midpoint press must not insert a bend.
    const mx = (ar.x + ar.w / 2), my = (ar.y + ar.h / 2);
    await click(mx, my);
    assert(await selectedCount() === 1, "connector not selected");
    let st = await until(wb, v => (v.vertexHandles as unknown[]).length >= 3, "vertex handles");
    const mid = (st.vertexHandles as { mid: boolean; x: number; y: number }[]).find(v => v.mid)!;
    await clickAbs(mid.x, mid.y);
    ar = (await detail()).find(i => i.id === ar.id)!;
    assert(ar.nPoints === 2, `no-move midpoint click inserted vertex (${ar.nPoints})`);

    // Drag midpoint: insertion plus movement must be one undoable operation.
    st = await until(wb, v => (v.vertexHandles as unknown[]).length >= 3, "vertex handles again");
    const mid2 = (st.vertexHandles as { mid: boolean; x: number; y: number }[]).find(v => v.mid)!;
    await clickAbs(mid2.x, mid2.y, "mousedown");
    await clickAbs(mid2.x, mid2.y + 70, "mousemove");
    await clickAbs(mid2.x, mid2.y + 70, "mouseup");
    ar = (await detail()).find(i => i.id === ar.id)!;
    assert(ar.nPoints === 3, `midpoint drag did not insert vertex (${ar.nPoints})`);
    await key("z", { ctrlKey: true });
    ar = (await detail()).find(i => i.id === ar.id)!;
    assert(ar.nPoints === 2, `single undo did not remove inserted bend (${ar.nPoints})`);
    await key("z", { ctrlKey: true, shiftKey: true });

    // Copy hosts+connector together: pasted connector must bind copied hosts.
    await key("a", { ctrlKey: true });
    await key("c", { ctrlKey: true });
    await click(900, 400);
    await key("v", { ctrlKey: true });
    const all = await detail();
    assert(all.length === 6, `paste count ${all.length}`);
    const pasted = all.slice(3);
    const pids = new Set(pasted.map(i => i.id));
    const par = pasted.find(i => i.kind === "arrow")!;
    assert(par.bindStart && pids.has(par.bindStart.id) && par.bindEnd && pids.has(par.bindEnd.id),
      `pasted bindings did not remap into pasted hosts ${JSON.stringify([par.bindStart, par.bindEnd, pasted.map(i => i.id)])}`);
    await shot("connectors-bindings");
  });
});

await check("grouping, marquee, duplicate, deletion", async () => {
  await scenario("groups", async () => {
    await drawShape("r", 350, 120, 440, 190);
    await drawShape("o", 480, 120, 570, 190);
    await drawShape("d", 610, 120, 700, 190);
    await drag(320, 90, 740, 230, 5);
    assert(await selectedCount() === 3, `marquee selected ${await selectedCount()}`);
    await key("g", { ctrlKey: true });
    let ds = await detail();
    assert(ds.filter(i => i.group).length === 3, `grouped count ${ds.filter(i => i.group).length}`);
    const before = ds.map(i => [i.x, i.y]);
    await drag(370, 140, 430, 180, 3);
    ds = await detail();
    const dx = ds[0]!.x - before[0]![0]!, dy = ds[0]!.y - before[0]![1]!;
    assert(dx > 10 && dy > 10 && ds.every((it, i) => it.x === before[i]![0]! + dx && it.y === before[i]![1]! + dy),
      `group drag positions ${JSON.stringify(ds.map(i => [i.x, i.y]))} vs ${JSON.stringify(before)}`);
    await key("d", { ctrlKey: true });
    ds = await detail();
    assert(ds.length === 6, `duplicate count ${ds.length}`);
    const groups = new Set(ds.map(i => i.group).filter(Boolean));
    assert(groups.size === 2, `duplicate groups were not distinct: ${[...groups].join(",")}`);
    await key("Delete");
    ds = await detail();
    assert(ds.length === 3, `delete selection count ${ds.length}`);
    await key("z", { ctrlKey: true });
    ds = await detail();
    assert(ds.length === 6, `undo delete count ${ds.length}`);
  });
});

await check("camera zoom, pan, hit projection, grid toggle", async () => {
  await scenario("camera", async () => {
    await drawShape("r", 380, 150, 500, 240);
    const r0 = (await detail())[0]!;
    await key("=");
    let st = await wb();
    const z0 = (st.cam as { zoom: number }).zoom;
    assert(Math.abs(z0 - 1.25) < 1e-6, `= zoom ${z0}`);
    await key("-");
    st = await wb();
    const z1 = (st.cam as { zoom: number }).zoom;
    assert(Math.abs(z1 - 1) < 1e-6, `- zoom reset ${z1}`);
    await key("-");
    st = await wb();
    const z2 = (st.cam as { zoom: number }).zoom;
    assert(Math.abs(z2 - 0.8) < 1e-6, `- zoom ${z2}`);
    await key("=");
    st = await wb();
    const z3 = (st.cam as { zoom: number }).zoom;
    assert(Math.abs(z3 - 1) < 1e-6, `= zoom reset ${z3}`);
    await key("=");
    st = await wb();
    const z4 = (st.cam as { zoom: number }).zoom;
    assert(Math.abs(z4 - 1.25) < 1e-6, `= camera zoom before Ctrl+0 ${z4}`);
    await key("0", { ctrlKey: true });
    st = await wb();
    const z5 = (st.cam as { zoom: number }).zoom;
    assert(Math.abs(z5 - 1) < 1e-6, `Ctrl+0 camera zoom reset ${z5}`);

    await key("h");
    await drag(800, 500, 860, 545, 3);
    st = await wb();
    const cam = st.cam as { x: number; y: number; zoom: number };
    assert(Math.abs(cam.x) + Math.abs(cam.y) > 5, `hand drag did not pan ${JSON.stringify(cam)}`);

    // Project the rect's stroke into content-local screen coordinates and hit it.
    await key("v");
    const sx = (r0.x + 4 - cam.x) * cam.zoom;
    const sy = (r0.y + 4 - cam.y) * cam.zoom;
    await click(sx, sy);
    st = await wb();
    assert((st.selected as string[]).includes(r0.id), `zoomed/panned hit missed at ${sx},${sy} cam=${JSON.stringify(cam)}`);

    // The apostrophe keyboard shortcut is difficult to synthesize portably
    // (dead-key layouts); exercise the same mutation through the canvas menu.
    await click(900, 520);
    await rightClick(900, 520);
    await clickRootMenuEntry("Hide grid");
    st = await wb();
    assert(st.grid === false, `grid hide failed ${JSON.stringify(st.grid)}`);
    await rightClick(900, 520);
    await clickRootMenuEntry("Show grid");
    st = await wb();
    assert(st.grid === true, `grid show failed ${JSON.stringify(st.grid)}`);
    await key("1", { shiftKey: true });
    st = await wb();
    assert((st.cam as { zoom: number }).zoom !== cam.zoom, "zoom-to-fit did not change camera");
  });
});

await check("sticky notes and item link editing", async () => {
  await scenario("sticky-links", async () => {
    await key("s");
    await click(520, 250);
    await mcp("wb_type_text", { text: "- **bold** note" });
    await key("Escape");
    const sticky = (await detail()).find(i => i.kind === "sticky");
    assert(sticky?.text === "- **bold** note", `sticky text ${JSON.stringify(sticky?.text)}`);

    await drawShape("r", 700, 390, 820, 480);
    const r = (await detail()).find(i => i.kind === "rect")!;
    await click(r.x + r.w / 2, r.y + r.h / 2);
    await rightClick(r.x + r.w / 2, r.y + r.h / 2);
    await clickRootMenuEntry("Add link…");
    let st = await until(wb, v => (v.editing as { field?: string } | null)?.field === "link", "link editor");
    assert(st.editing, "link editor closed early");
    await mcp("wb_type_text", { text: "[[Welcome]]" });
    await key("Escape");
    const linked = (await detail()).find(i => i.id === r.id)! as WbDetail & { link?: string };
    assert(linked.link === "[[Welcome]]", `link=${JSON.stringify(linked.link)}`);
    await shot("sticky-links");
  });
});

await check("eraser and persistence across page switch", async () => {
  await scenario("eraser", async () => {
    await drawShape("r", 370, 120, 490, 220);
    await drawShape("o", 550, 120, 670, 220);
    let ds = await detail();
    assert(ds.length === 2, "setup shapes missing");
    // Wait out the debounced save, switch away/back, and ensure normalized content persists.
    await sleep(850);
    const other = await mcp("create_page", { type: "doc", title: "WB Harness Scratch Doc" });
    createdPages.push(other.id as string);
    await mcp("open_page", { id: other.id });
    await sleep(100);
    const pages = await mcp("app_state");
    const wbPageId = createdPages[createdPages.length - 2]!;
    await mcp("open_page", { id: wbPageId });
    await sleep(150);
    ds = await detail();
    assert(ds.length === 2, `persistence reload count ${ds.length}`);
    assert(pages.pages, "app state unavailable during persistence check");

    await key("e");
    await click(330, 80, "mousedown");
    for (let y = 90; y <= 260; y += 25) {
      for (let x = 340; x <= 720; x += 25) await click(x, y, "mousemove");
    }
    await click(720, 260, "mouseup");
    ds = await detail();
    assert(ds.length === 0, `eraser left ${ds.length} items`);
    await closeBoard(other.id as string);
  });
});

await check("format panel property application", async () => {
  await scenario("properties", async () => {
    await drawShape("r", 390, 150, 520, 250);
    const r = (await detail()).find(i => i.kind === "rect")!;
    await click(r.x + r.w / 2, r.y + r.h / 2);
    const st = await until(wb, v => ((v.ui as { props?: unknown[] })?.props?.length ?? 0) > 5, "property panel controls");
    const props = (st.ui as { props: { id: string; value: string; r: { x: number; y: number; w: number; h: number } }[] }).props;
    const solid = props.find(p => p.id === "fillStyle" && p.value === "solid");
    assert(solid, `solid fill control missing: ${JSON.stringify(props.map(p => [p.id, p.value]))}`);
    await clickUiRect(solid!.r);
    const dashed = props.find(p => p.id === "strokeStyle" && p.value === "dashed");
    if (dashed) await clickUiRect(dashed.r);
    const after = (await detail()).find(i => i.id === r.id)!;
    assert(after.fillStyle === "solid", `fillStyle=${after.fillStyle}`);
    if (dashed) assert(after.strokeStyle === "dashed", `strokeStyle=${after.strokeStyle}`);
  });
});

await check("context menu export writes vector and raster files", async () => {
  await scenario("export", async () => {
    await drawShape("r", 370, 120, 510, 220);
    const r = (await detail())[0]!;
    await click(r.x + r.w / 2, r.y + r.h / 2);
    await rightClick(r.x + r.w / 2, r.y + r.h / 2);
    let st = await until(wb, v => !!v.menu, "context menu");
    const menu = st.menu as { entries: ({ label: string } | string)[]; rect: { x: number; y: number; w: number } };
    const ei = menu.entries.findIndex(e => e !== "sep" && e.label === "Export");
    assert(ei >= 0, `Export cascade missing ${JSON.stringify(menu.entries)}`);
    let y = menu.rect.y + 6;
    for (let i = 0; i < ei; i++) y += menu.entries[i] === "sep" ? 9 : 24;
    await clickAbs(menu.rect.x + menu.rect.w / 2, y + 12);
    st = await until(wb, v => !!(v.menu as { subRect?: unknown })?.subRect, "export submenu");
    const menu2 = st.menu as {
      openSub: number; entries: ({ submenu?: ({ label: string } | string)[] } | string)[];
      subRect: { x: number; y: number; w: number };
    };
    const rows = menu2.entries[menu2.openSub];
    assert(rows !== "sep" && rows.submenu, "export submenu rows missing");
    const si = rows.submenu!.findIndex(e => e !== "sep" && e.label === "Save as SVG");
    assert(si >= 0, `Save as SVG missing ${JSON.stringify(rows.submenu)}`);
    let sy = menu2.subRect.y + 6;
    for (let i = 0; i < si; i++) sy += rows.submenu![i] === "sep" ? 9 : 24;
    await clickAbs(menu2.subRect.x + menu2.subRect.w / 2, sy + 12);
    await sleep(500);
    // The deterministic instance is usually run with XDG dirs under /var/tmp. Find
    // the newest salticus SVG rather than assuming the exact Downloads path.
    const candidates = ["/var/tmp/salticus-wb-downloads", "/var/tmp/salticus-wb-xdg/Downloads", `${process.env.HOME}/Downloads`]
      .filter(d => existsSync(d))
      .flatMap(d => readdirSync(d).filter(f => f.endsWith(".svg")).map(f => join(d, f)))
      .filter(f => Date.now() - statSync(f).mtimeMs < 5000);
    assert(candidates.length > 0, "no fresh exported SVG found");
  });
});


await check("connector labels, style copy/paste, resize snapping, image insertion", async () => {
  await scenario("feature-workflows", async () => {
    // Connector label editing is available through Enter/double-click and persists on the item.
    await drawShape("a", 380, 150, 620, 150);
    const arrow = (await detail()).find(i => i.kind === "arrow")!;
    await click(arrow.x + arrow.w / 2, arrow.y);
    await key("Enter");
    await mcp("wb_type_text", { text: "flow" });
    await key("Escape");
    const labelled = (await detail()).find(i => i.id === arrow.id)!;
    assert(labelled.boundText === "flow", `connector label=${JSON.stringify(labelled.boundText)}`);

    // Copy a styled rect and paste the appearance onto an ellipse.
    await drawShape("r", 390, 250, 500, 330);
    const r = (await detail()).find(i => i.kind === "rect")!;
    await click(r.x + r.w / 2, r.y + r.h / 2);
    let st = await until(wb, v => ((v.ui as { props?: unknown[] })?.props?.length ?? 0) > 5, "style props");
    const solid = (st.ui as { props: { id: string; value: string; r: { x: number; y: number; w: number; h: number } }[] }).props
      .find(p => p.id === "fillStyle" && p.value === "solid");
    assert(solid, "solid fill control missing");
    await clickUiRect(solid.r);
    await key("c", { ctrlKey: true, altKey: true });
    await drawShape("o", 560, 250, 650, 330);
    const ell = (await detail()).find(i => i.kind === "ellipse")!;
    await click(ell.x + ell.w / 2, ell.y + 3);
    await key("v", { ctrlKey: true, altKey: true });
    const rr = (await detail()).find(i => i.id === r.id)!;
    const ee = (await detail()).find(i => i.id === ell.id)!;
    assert(ee.fillStyle === rr.fillStyle && ee.fill === rr.fill, `style paste ${ee.fill}/${ee.fillStyle} != ${rr.fill}/${rr.fillStyle}`);

    // Resize snapping aligns the moving north edge with the rect's top edge.
    await key("Escape");
    await click(900, 500); // clear selection on empty canvas
    const before = (await detail()).find(i => i.id === ell.id)!;
    await click(before.x + before.w / 2, before.y + before.h / 2);
    st = await until(wb, v => (v.handles as unknown[]).length >= 8, "resize handles for snapping");
    const n = (st.handles as { id: string; x: number; y: number }[]).find(h => h.id === "n")!;
    const targetDelta = (r.y + 2) - before.y; // land inside the snap tolerance, not exactly on target
    await clickAbs(n.x, n.y, "mousedown");
    await clickAbs(n.x, n.y + targetDelta, "mousemove");
    await clickAbs(n.x, n.y + targetDelta, "mouseup");
    const snapped = (await detail()).find(i => i.id === ell.id)!;
    assert(Math.abs(snapped.y - r.y) <= 1, `resize snap y=${snapped.y}, target=${r.y}`);

    // DD_DIALOGS_MOCK resolves the open picker to a prepared PNG path.
    await key("i", { ctrlKey: true });
    await until(detail, ds => ds.some(i => i.kind === "image"), "inserted image item");
    const img = (await detail()).find(i => i.kind === "image")!;
    assert(img.asset && img.w > 0 && img.h > 0, `bad image item ${JSON.stringify(img)}`);
    await shot("feature-workflows");
  });
});

// Cleanup pages created by failed/interrupted scenarios.
for (let i = 0; i < createdPages.length; i++) await closeBoard(createdPages[i]!);

console.log(failures ? `whiteboard harness: ${failures} failure(s)` : "whiteboard harness: all checks passed");
process.exit(failures ? 1 : 0);
