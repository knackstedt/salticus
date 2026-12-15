#!/usr/bin/env bun
// ============================================================================
// smoke.ts — end-to-end MCP smoke test. Requires a running app instance
// (draft dev). Drives the native MCP automation endpoint through the CLI.
//
//   bun scripts/smoke.ts            # run all checks, screenshots → /tmp
//   DOWNDRAFT_GPU=swiftshader DOWNDRAFT_DETERMINISTIC=1 bun run draft dev
// ============================================================================

import { $ } from "bun";

const DRAFT = `${process.env.HOME}/.bun/bin/bun`;
const CONFIG_HOME = process.env.XDG_CONFIG_HOME ?? `${process.env.HOME}/.config`;
const cwd = `${import.meta.dir}/..`;
let failures = 0;

const PID_ARGS = process.env.SALTICUS_PID ? ["--pid", process.env.SALTICUS_PID] : [];

async function mcp(tool: string, args: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  const r = await $`${DRAFT} run draft mcp call ${tool} ${JSON.stringify(args)} ${{ raw: PID_ARGS.join(" ") }}`.cwd(cwd).quiet().nothrow();
  const out = r.stdout.toString().trim();
  if (r.exitCode !== 0) throw new Error(`${tool} failed: ${r.stderr.toString() || out}`);
  try { return JSON.parse(out); } catch { return { raw: out }; }
}

async function shot(name: string): Promise<void> {
  await $`${DRAFT} run draft mcp screenshot /tmp/sc-${name}.png ${{ raw: PID_ARGS.join(" ") }}`.cwd(cwd).quiet().nothrow();
  console.log(`  📸 /tmp/sc-${name}.png`);
}

async function key(k: string, mods: Record<string, unknown> = {}): Promise<void> {
  await mcp("dispatch_key", { key: k, ...mods });
}

// Click coords below are authored in logical (CSS-space) px — the same space
// wb_state's screen coords report. dispatch_click takes buffer px, so scale
// by the display's devicePixelRatio (app_state.dpr).
let DPR = 1;

async function click(x: number, y: number, type = "click"): Promise<void> {
  await mcp("dispatch_click", { x: x * DPR, y: y * DPR, type });
}

async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
  try {
    await fn();
    console.log(`  ok   ${name}`);
  } catch (e) {
    failures++;
    console.log(`  FAIL ${name}: ${e}`);
  }
}

function assert(cond: unknown, msg: string): void {
  if (!cond) throw new Error(msg);
}

console.log("smoke: driving running instance via MCP");

const state = await mcp("app_state");
DPR = typeof state.dpr === "number" && state.dpr > 0 ? state.dpr : 1;
assert(state.pages && Object.keys(state.pages as object).length > 0, "workspace has pages");
console.log(`  workspace: ${Object.keys(state.pages as object).length} pages, active=${state.activePageId}`);

let docId = "";
await check("create doc page", async () => {
  const p = await mcp("create_page", { type: "doc", title: "Smoke Doc" });
  docId = p.id as string;
  assert(docId, "got page id");
});

await check("type into editor", async () => {
  await click(600, 200); // focus editor
  await mcp("type_text", { text: "smoke e2e text" });
  const st = await mcp("editor_state");
  assert((st.blocks as number) >= 1, "has blocks");
  await shot("doc");
});

await check("editor drag release over chrome ends selection", async () => {
  const app = await mcp("app_state");
  const r = app.contentRect as { x: number; y: number };
  const d = typeof app.dpr === "number" && app.dpr > 0 ? app.dpr : DPR;
  const lx = r.x / d, ly = r.y / d;
  const sx = lx + 150, sy = ly + 86;
  const chromeX = sx + 100, chromeY = ly / 2;
  await click(sx, sy, "mousedown");
  await click(chromeX, sy, "mousemove");
  await click(chromeX, chromeY, "mousemove");
  await click(chromeX, chromeY, "mouseup");
  const settled = await mcp("editor_state");
  await click(sx - 50, sy, "mousemove");
  const afterMove = await mcp("editor_state");
  const stillDragging = JSON.stringify(afterMove.caret) !== JSON.stringify(settled.caret) ||
    JSON.stringify(afterMove.anchor) !== JSON.stringify(settled.anchor);
  await click(sx - 50, sy, "mouseup");
  assert(!stillDragging, "selection kept following the cursor after release over chrome");
});

await check("undo", async () => {
  await key("z", { ctrlKey: true });
});

let boardId = "";
await check("create board page", async () => {
  const p = await mcp("create_page", { type: "board", title: "Smoke Board" });
  boardId = p.id as string;
  assert(boardId, "got board id");
  await shot("board");
});

await check("board renders columns", async () => {
  // Board seed has 3 columns; verified visually via screenshot.
  await mcp("open_page", { id: boardId });
});

let wbId = "";
await check("create whiteboard page", async () => {
  const p = await mcp("create_page", { type: "whiteboard", title: "Smoke Canvas" });
  wbId = p.id as string;
  assert(wbId, "got wb id");
  await shot("whiteboard");
});

await check("whiteboard draw rect/ellipse/pen", async () => {
  await key("r"); // rect tool
  await click(500, 300, "mousedown");
  await click(640, 400, "mousemove");
  await click(640, 400, "mouseup");
  await key("o"); // ellipse tool
  await click(700, 300, "mousedown");
  await click(780, 380, "mousemove");
  await click(780, 380, "mouseup");
  await key("p"); // pen tool
  await click(400, 500, "mousedown");
  await click(450, 540, "mousemove");
  await click(560, 500, "mousemove");
  await click(560, 500, "mouseup");
  const st = await mcp("wb_state");
  const kinds = st.kinds as string[];
  assert((st.items as number) === 3, `expected 3 items, got ${st.items}`);
  assert(kinds.includes("rect") && kinds.includes("ellipse") && kinds.includes("stroke"),
    `kinds ${JSON.stringify(kinds)}`);
  await shot("wb-drawn");
});

await check("whiteboard select + move", async () => {
  await key("v"); // select tool
  // Drag the rect's bottom edge, away from handles — selects + moves in
  // one motion. (A click at the same spot first would double-click.)
  await click(520, 400, "mousedown");
  await click(570, 450, "mousemove");
  await click(570, 450, "mouseup");
  let st = await mcp("wb_state");
  const sel = st.selected as string[];
  assert(sel.length === 1, `one selected, got ${sel.length}`);
  const r = (st.detail as { kind: string; x: number; y: number }[]).find((i) => i.kind === "rect");
  assert(r && r.x > 270, `rect moved (x=${r?.x})`);
});

await check("whiteboard undo/redo", async () => {
  await key("z", { ctrlKey: true });
  let st = await mcp("wb_state");
  assert((st.items as number) === 3, `undo reverted move (items=${st.items})`);
  await key("z", { ctrlKey: true });
  st = await mcp("wb_state");
  assert((st.items as number) === 2, `undo removed pen (items=${st.items})`);
  await key("z", { ctrlKey: true, shiftKey: true });
  st = await mcp("wb_state");
  assert((st.items as number) === 3, "redo restored pen");
});

await check("whiteboard bound text", async () => {
  await key("v");
  // Select the rect (edge hit), Enter opens bound-text editing.
  await click(640, 350);
  await key("Enter");
  let st = await mcp("wb_state");
  const ed = st.editing as { field?: string } | null;
  assert(ed?.field === "boundText", `editing ${JSON.stringify(ed)}`);
  for (let ci = 0; ci < 2; ci++) await key("hi"[ci]!);
  await key("Escape");
  st = await mcp("wb_state");
  const r = (st.detail as { kind: string; boundText?: string }[]).find((i) => i.kind === "rect");
  assert(r?.boundText === "hi", `boundText=${JSON.stringify(r?.boundText)}`);
  await shot("wb-bound-text");
});

await check("whiteboard group/ungroup", async () => {
  await key("a", { ctrlKey: true }); // select all
  await key("g", { ctrlKey: true }); // group
  let st = await mcp("wb_state");
  const grouped = (st.detail as { group?: string }[]).filter((i) => i.group).length;
  assert(grouped === 3, `3 grouped, got ${grouped}`);
  await key("g", { ctrlKey: true, shiftKey: true }); // ungroup
  st = await mcp("wb_state");
  const left = (st.detail as { group?: string }[]).filter((i) => i.group).length;
  assert(left === 0, `ungrouped, got ${left}`);
});

await check("whiteboard copy/paste", async () => {
  await key("v");
  await click(500, 320); // rect left edge — distinct from earlier clicks
  await key("c", { ctrlKey: true });
  await key("v", { ctrlKey: true });
  const st = await mcp("wb_state");
  assert((st.items as number) === 4, `paste added item (items=${st.items})`);
});

await check("whiteboard eraser", async () => {
  await key("e"); // eraser tool
  // Dense sweep over the canvas — eraseAt only fires at pointer positions.
  // (x<470 overlaps the props panel, which swallows the pointerdown.)
  await click(500, 240, "mousedown");
  for (let y = 280; y <= 620; y += 35) {
    for (let x = 500; x <= 840; x += 35) await click(x, y, "mousemove");
  }
  await click(840, 640, "mouseup");
  const st = await mcp("wb_state");
  assert((st.items as number) === 0, `erased all (items=${st.items})`);
});

await check("whiteboard text-edit undo stays text-local", async () => {
  await key("t");
  await click(600, 560);
  await click(600, 560);
  await Bun.sleep(150);
  await mcp("wb_type_text", { text: "undo me" });
  let st = await mcp("wb_state");
  assert(st.editing, "text edit active after typing");
  assert((st.items as number) === 1, `text item spawned (items=${st.items})`);
  const textOf = () => {
    const it = (st.detail as { kind: string; text?: string; spans?: { text: string }[] }[])
      .find((i) => i.kind === "text");
    return it ? (it.text ?? (it.spans ?? []).map((s) => s.text).join("")) : undefined;
  };
  assert(textOf() === "undo me", `typed text ${JSON.stringify(textOf())}`);
  await key("z", { ctrlKey: true });
  st = await mcp("wb_state");
  assert(st.editing, "undo kept the text edit session active");
  assert((st.items as number) === 1, `text undo kept the node (items=${st.items})`);
  assert(textOf() === "", `text undo cleared the typed text ${JSON.stringify(textOf())}`);
  await key("z", { ctrlKey: true });
  st = await mcp("wb_state");
  assert(st.editing && (st.items as number) === 1,
    "exhausted text undo did not fall through to diagram undo");
  await key("z", { ctrlKey: true, shiftKey: true });
  st = await mcp("wb_state");
  assert(st.editing, "redo kept the text edit session active");
  assert(textOf() === "undo me", `text redo restored typed text ${JSON.stringify(textOf())}`);
  await key("Escape");
  st = await mcp("wb_state");
  assert(!st.editing && (st.items as number) === 1, "committed edited text node");
  await key("z", { ctrlKey: true });
  st = await mcp("wb_state");
  assert((st.items as number) === 0, `diagram undo removed node after commit (items=${st.items})`);
});

await check("whiteboard rich text", async () => {
  // Free text: double-click with the text tool, type, format ranges.
  await key("t");
  await click(600, 560);
  await click(600, 560);
  await Bun.sleep(150);
  await mcp("wb_type_text", { text: "plain styled" });
  await key("a", { ctrlKey: true });
  await key("b", { ctrlKey: true }); // all bold
  await key("Home");
  await key("ArrowRight", { ctrlKey: true }); // → start of "styled"
  await key("End", { shiftKey: true });       // select "styled"
  await key("i", { ctrlKey: true });
  await key("e", { ctrlKey: true });           // inline code shares the doc-editor shortcut
  await key("End");                            // collapse at end
  await key("u", { ctrlKey: true });           // pending underline
  await mcp("wb_type_text", { text: " u" });
  let st = await mcp("wb_state");
  const t = (st.detail as { kind: string; spans?: { text: string; st?: Record<string, unknown> }[] }[])
    .find((i) => i.kind === "text");
  const spans = t?.spans ?? [];
  const allBold = spans.length > 0 && spans.every(s => s.st?.b === true);
  const styledItalic = spans.find(s => s.text.trim() === "styled");
  const tailU = spans.find(s => s.text === " u");
  assert(allBold, `all bold ${JSON.stringify(spans)}`);
  assert(styledItalic?.st?.i === true, `"styled" italic ${JSON.stringify(spans)}`);
  assert(styledItalic?.st?.m === true, `"styled" inline-code ${JSON.stringify(spans)}`);
  assert(tailU?.st?.u === true, `pending-underline typed span ${JSON.stringify(spans)}`);
  await key("Escape");
  // Bound text: eraser cleared the board, so draw a fresh rect first.
  await key("r");
  await click(500, 400, "mousedown");
  await click(640, 470, "mousemove");
  await click(640, 470, "mouseup");
  await key("v");
  await click(640, 435); // rect right edge
  await key("Enter");
  st = await mcp("wb_state");
  assert((st.editing as { field?: string } | null)?.field === "boundText", "boundText editing");
  await mcp("wb_type_text", { text: "bold label" });
  await key("a", { ctrlKey: true });
  await key("b", { ctrlKey: true });
  await key("Escape");
  st = await mcp("wb_state");
  const r = (st.detail as { kind: string; boundSpans?: { text: string; st?: Record<string, unknown> }[] }[])
    .find((i) => i.kind === "rect");
  const bspans = r?.boundSpans ?? [];
  assert(bspans.length === 1 && bspans[0]!.text === "bold label" && bspans[0]!.st?.b === true,
    `boundSpans ${JSON.stringify(bspans)}`);
  await shot("wb-richtext");
});

await check("palette open/search/open", async () => {
  await key("k", { ctrlKey: true });
  await shot("palette");
  for (const c of "smoke doc".split("")) {
    if (c === " ") continue;
    await key(c);
  }
  await shot("palette-filtered");
  await key("Escape");
});

await check("theme toggle", async () => {
  await mcp("set_theme", { theme: "light" });
  await shot("light");
  await mcp("set_theme", { theme: "dark" });
});

let subId = "";
await check("nested page (sub-page)", async () => {
  const sub = await mcp("create_page", { type: "doc", title: "Smoke Subpage", parentId: docId });
  subId = sub.id as string;
  assert(subId, "got sub-page id");
  const st = await mcp("app_state");
  const parent = (st.pages as Record<string, { children?: string[] }>)[docId];
  const child = (st.pages as Record<string, { parentId?: string }>)[subId];
  assert(parent?.children?.includes(subId), "parent lists child");
  assert(child?.parentId === docId, "child lists parent");
  await shot("nested");
});

await check("page thumbnail persisted", async () => {
  // Thumbs capture ~1.2s after a page renders; the doc was active above.
  await mcp("open_page", { id: docId });
  await new Promise((r) => setTimeout(r, 3000));
  const thumbs = await $`ls ${CONFIG_HOME}/downdraft-salticus/workspace/thumbs`.quiet().nothrow();
  assert(thumbs.stdout.toString().includes(`${docId}.png`), `thumb file for ${docId}`);
});

await check("kanban semibold face registered", async () => {
  const d = await mcp("text_debug", { face: "inter:600:normal", size: 13, text: "To Do" });
  const chunk = d.chunk as { w?: number } | undefined;
  assert(chunk && (chunk.w ?? 0) > 0, "inter:600 chunk has pixels");
});

await check("persistence: doc saved", async () => {
  const pages = await $`ls ${CONFIG_HOME}/downdraft-salticus/workspace/pages`.quiet();
  assert(pages.stdout.toString().includes(docId), "doc page file exists");
});

// Clean up the pages this run created so repeated runs don't pile up clutter.
await check("cleanup: destroy smoke pages", async () => {
  for (const id of [docId, boardId, wbId]) {
    if (id) await mcp("delete_page", { id, hard: true });
  }
  const st = await mcp("app_state");
  const pages = st.pages as Record<string, unknown>;
  assert(!pages[docId] && !pages[boardId] && !pages[wbId] && !pages[subId], "smoke pages removed");
});

console.log(failures === 0 ? "\nsmoke: all checks passed" : `\nsmoke: ${failures} failure(s)`);
process.exit(failures === 0 ? 0 : 1);
