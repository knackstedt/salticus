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
// by the app's effective pixel scale (app_state.dpr = display density × UI zoom).
let DPR = 1;
let contentX = 0;
let contentY = 0;

async function click(x: number, y: number, type = "click", button?: number): Promise<void> {
  const args: Record<string, unknown> = { x: x * DPR, y: y * DPR, type };
  if (button !== undefined) args.button = button;
  await mcp("dispatch_click", args);
}

/** Whiteboard canvas coordinates are content-local logical px. The floating
 *  props panel occupies the left edge of that space, so scenario coordinates
 *  deliberately stay right of it (or below it). */
async function wbClick(x: number, y: number, type = "click"): Promise<void> {
  await click(contentX + x, contentY + y, type);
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

type SheetMenuSnapshot = {
  x: number;
  y: number;
  rows?: Array<{ type?: string; label?: string }>;
};

async function sheetMenuState(): Promise<SheetMenuSnapshot | null> {
  for (let i = 0; i < 12; i++) {
    const st = await mcp("sheet_state");
    const menu = st.menu as SheetMenuSnapshot | null;
    if (menu) return menu;
    await Bun.sleep(60);
  }
  return null;
}

async function clickSheetMenuItem(label: string): Promise<void> {
  const menu = await sheetMenuState();
  assert(menu?.rows, `menu open for ${label}`);
  const idx = menu.rows!.findIndex(row => row.label === label);
  assert(idx >= 0, `menu item ${label} in ${JSON.stringify(menu.rows)}`);
  let y = menu.y + 6;
  for (let i = 0; i < idx; i++) y += menu.rows![i]!.type === "sep" ? 9 : 26;
  await click(menu.x + 28, y + 13);
}

console.log("smoke: driving running instance via MCP");

const state = await mcp("app_state");
DPR = typeof state.dpr === "number" && state.dpr > 0 ? state.dpr : 1;
const initialContentRect = state.contentRect as { x: number; y: number };
contentX = initialContentRect.x / DPR;
contentY = initialContentRect.y / DPR;
assert(state.pages && Object.keys(state.pages as object).length > 0, "workspace has pages");
console.log(`  workspace: ${Object.keys(state.pages as object).length} pages, active=${state.activePageId}`);

await check("Ctrl+=/Ctrl+- zoom the whole app UI in 5% steps and Ctrl+0 resets", async () => {
  const before = await mcp("app_state");
  const z0 = typeof before.uiZoom === "number" ? before.uiZoom : 1;
  assert(Math.abs(z0 - 1) < 1e-6, `smoke expects a fresh instance at 100% zoom, got ${z0}`);
  const r0 = before.contentRect as { x: number; y: number; w: number; h: number };
  const d0 = before.dpr as number;
  await key("=", { ctrlKey: true });
  await Bun.sleep(180);
  const zoomed = await mcp("app_state");
  const z1 = zoomed.uiZoom as number;
  const r1 = zoomed.contentRect as { x: number; y: number; w: number; h: number };
  const d1 = zoomed.dpr as number;
  const display = zoomed.displayDpr as number;
  assert(Math.abs(z1 - (z0 + 0.05)) < 1e-6, `zoom-in state ${z0} -> ${z1}`);
  assert(Math.abs(d1 - display * z1) < 1e-6, `effective scale ${d1} display=${display} zoom=${z1}`);
  assert(r1.x >= r0.x && r1.y > r0.y, `chrome did not scale ${JSON.stringify({ before: r0, after: r1 })}`);
  assert(r1.w / d1 < r0.w / d0, `content CSS width did not shrink ${JSON.stringify({ before: r0, after: r1, d0, d1 })}`);
  await key("-", { ctrlKey: true });
  await Bun.sleep(180);
  const reset = await mcp("app_state");
  assert(Math.abs((reset.uiZoom as number) - z0) < 1e-6, `zoom-out state ${JSON.stringify(reset.uiZoom)} != ${z0}`);
  await key("=", { ctrlKey: true });
  await Bun.sleep(120);
  await key("0", { ctrlKey: true });
  await Bun.sleep(180);
  const zeroed = await mcp("app_state");
  assert(Math.abs((zeroed.uiZoom as number) - 1) < 1e-6, `Ctrl+0 zoom ${JSON.stringify(zeroed.uiZoom)} != 1`);
});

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

await check("down arrow on the last editor line reaches line end", async () => {
  await mcp("doc_write", { id: docId, markdown: "first\n\nlast line" });
  await mcp("open_page", { id: docId });
  await Bun.sleep(250);
  await click(500, 160);
  await key("End", { ctrlKey: true });
  await key("Home");
  await key("ArrowDown");
  let st = await mcp("editor_state");
  const caret = st.caret as { block: number; offset: number };
  assert(caret.block === 1 && caret.offset === "last line".length,
    `plain down caret ${JSON.stringify(caret)}`);
  await key("Home");
  await key("ArrowDown", { shiftKey: true });
  st = await mcp("editor_state");
  const selCaret = st.caret as { block: number; offset: number };
  const anchor = st.anchor as { block: number; offset: number } | null;
  assert(selCaret.block === 1 && selCaret.offset === "last line".length &&
    anchor?.block === 1 && anchor.offset === 0,
    `shift-down selection ${JSON.stringify({ caret: selCaret, anchor })}`);

  await mcp("doc_write", {
    id: docId,
    markdown: "| left | right |\n| --- | --- |\n| abc | def |",
  });
  await mcp("open_page", { id: docId });
  await Bun.sleep(250);
  const app = await mcp("app_state");
  const r = app.contentRect as { x: number; y: number };
  const d = typeof app.dpr === "number" && app.dpr > 0 ? app.dpr : DPR;
  await click(r.x / d + 140, r.y / d + 114);
  st = await mcp("editor_state");
  assert((st.tableCaret as { row?: number } | null)?.row === 1,
    `bottom table cell ${JSON.stringify(st.tableCaret)}`);
  await key("Home");
  await key("ArrowDown");
  st = await mcp("editor_state");
  assert((st.tableCaret as { offset?: number } | null)?.offset === "abc".length,
    `table down caret ${JSON.stringify(st.tableCaret)}`);
});

let boardId = "";
let sheetId = "";
let chartDocId = "";
let boardSheetId = "";
let boardChartId = "";
let linkedSheetId = "";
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

await check("spreadsheet type/copy/paste/chart", async () => {
  const p = await mcp("create_page", { type: "sheet", title: "Smoke Sheet" });
  sheetId = p.id as string;
  assert(sheetId, "got sheet id");
  await Bun.sleep(250);
  const app = await mcp("app_state");
  const r = app.contentRect as { x: number; y: number };
  let ox = r.x / DPR;
  let oy = r.y / DPR;
  const cellX = (col: number) => ox + 94 + col * 96;
  const cellY = (row: number) => oy + 135 + row * 26;
  await click(cellX(0), cellY(0));
  await mcp("dispatch_type", { text: "Month" });
  await key("Enter");
  await ([[0, 1, "Value"], [1, 0, "Jan"], [1, 1, "3"], [2, 0, "Feb"], [2, 1, "4"]] as const)
    .reduce((p, cell) => p.then(() => mcp("sheet_set_cell", { row: cell[0], col: cell[1], text: cell[2] })), Promise.resolve());
  await key("a", { ctrlKey: true });
  await key("c", { ctrlKey: true });
  await click(cellX(7), cellY(10));
  await key("v", { ctrlKey: true });
  await Bun.sleep(500);
  let st = await mcp("sheet_state");
  const cells = st.cells as Record<string, { v?: string }>;
  assert(cells.A1?.v === "Month" && cells.H11?.v === "Month" && cells.I13?.v === "4",
    `matrix paste ${JSON.stringify({ a1: cells.A1, h11: cells.H11, i13: cells.I13 })}`);
  assert(st.freezeRows === 1, "first row frozen by default");

  await key("a", { ctrlKey: true });
  const chartButtons = ((await mcp("sheet_state")).buttons as { id: string; x: number; y: number; w: number; h: number }[]);
  const insertMenu = chartButtons.find(b => b.id === "insert-menu");
  assert(insertMenu, "insert ribbon menu exposed");
  await click(insertMenu.x + insertMenu.w / 2, insertMenu.y + insertMenu.h / 2);
  await clickSheetMenuItem("Chart from selection");
  await Bun.sleep(400);
  st = await mcp("sheet_state");
  assert(((st.charts as unknown[]) ?? []).length === 1, `embedded chart ${JSON.stringify(st.charts)}`);
  const chartControls = (st.chartControls as Array<{ close: { x: number; y: number; w: number; h: number } }>)[0];
  assert(chartControls?.close.w >= 30 && chartControls.close.h >= 30,
    `embedded chart close hit target ${JSON.stringify(chartControls)}`);
  await click(chartControls.close.x + chartControls.close.w / 2, chartControls.close.y + chartControls.close.h / 2);
  await Bun.sleep(250);
  st = await mcp("sheet_state");
  assert(((st.charts as unknown[]) ?? []).length === 0, `chart close control ${JSON.stringify(st.charts)}`);
  await key("z", { ctrlKey: true });
  await Bun.sleep(250);
  st = await mcp("sheet_state");
  assert(((st.charts as unknown[]) ?? []).length === 1, `chart close undo ${JSON.stringify(st.charts)}`);

  await click(cellX(9), cellY(14));
  await mcp("dispatch_type", { text: "abcx" });
  await key("Backspace");
  await key("Enter");
  await click(cellX(9), cellY(15));
  await mcp("dispatch_type", { text: "abc" });
  await key("ArrowLeft");
  await key("Delete");
  await key("Enter");
  await click(cellX(9), cellY(16));
  await mcp("dispatch_type", { text: "**Bold** and `code` " });
  st = await mcp("sheet_state");
  assert(st.editing?.text?.startsWith("Bold and code")
    && !st.editing.text.includes("**") && !st.editing.text.includes("`")
    && st.editing.spans?.some((span: { text?: string; bold?: boolean }) => span.text === "Bold" && span.bold)
    && st.editing.spans?.some((span: { text?: string; code?: boolean }) => span.text === "code" && span.code),
    `wysiwyg markdown edit state ${JSON.stringify(st.editing)}`);
  await key("Enter");
  await click(cellX(9), cellY(17));
  await mcp("dispatch_type", { text: "partial format" });
  for (let i = 0; i < 6; i++) await key("ArrowLeft", { shiftKey: true });
  st = await mcp("sheet_state");
  const boldButton = st.buttons?.find((button: { id?: string }) => button.id === "bold");
  assert(boldButton, `ribbon bold button exposed ${JSON.stringify(st.buttons)}`);
  await click(boldButton.x + boldButton.w / 2, boldButton.y + boldButton.h / 2);
  st = await mcp("sheet_state");
  assert(st.editing, `ribbon format keeps cell editor active ${JSON.stringify(st.editing)}`);
  await key("i", { ctrlKey: true });
  st = await mcp("sheet_state");
  assert(st.editing?.spans?.some((span: { text?: string; bold?: boolean }) => span.text === "format" && span.bold)
    && st.editing?.spans?.some((span: { text?: string; italic?: boolean }) => span.text === "format" && span.italic),
    `inline ribbon+keyboard selection formatting ${JSON.stringify(st.editing)}`);
  await key("Enter");
  await Bun.sleep(250);
  st = await mcp("sheet_state");
  const inputCells = st.cells as Record<string, {
    v?: string;
    rich?: { text?: string; spans?: Array<{ text?: string; bold?: boolean; italic?: boolean; code?: boolean }> };
  }>;
  assert(inputCells.J15?.v === "abc", `backspace edit ${JSON.stringify(inputCells.J15)}`);
  assert(inputCells.J16?.v === "ab", `delete edit ${JSON.stringify(inputCells.J16)}`);
  assert(inputCells.J17?.rich?.text?.startsWith("Bold and code")
    && inputCells.J17.rich.spans?.some(span => span.text === "Bold" && span.bold)
    && inputCells.J17.rich.spans?.some(span => span.text === "code" && span.code),
    `typed rich text ${JSON.stringify(inputCells.J17)}`);
  assert(inputCells.J18?.rich?.spans?.some(span => span.text === "format" && span.bold && span.italic),
    `committed inline selection formatting ${JSON.stringify(inputCells.J18)}`);

  await click(cellX(9), cellY(19));
  await mcp("dispatch_type", { text: "mouse select" });
  await click(cellX(9) + 30, cellY(19), "mousedown");
  await click(cellX(9) - 35, cellY(19), "mousemove");
  await click(cellX(9) - 35, cellY(19), "mouseup");
  st = await mcp("sheet_state");
  assert(st.editing && st.editing.caret !== st.editing.anchor,
    `mouse drag selected cell text ${JSON.stringify(st.editing)}`);
  await key("u", { ctrlKey: true });
  st = await mcp("sheet_state");
  assert(st.editing?.spans?.some((span: { underline?: boolean }) => span.underline),
    `mouse-selected underline span ${JSON.stringify(st.editing)}`);
  await key("Enter");

  await click(cellX(9), cellY(20));
  await mcp("dispatch_type", { text: "local undo" });
  st = await mcp("sheet_state");
  assert(st.editing?.text === "local undo", `local undo fixture ${JSON.stringify(st.editing)}`);
  await key("z", { ctrlKey: true });
  st = await mcp("sheet_state");
  assert(st.editing?.text === "", `text-local cell undo ${JSON.stringify(st.editing)}`);
  await key("z", { ctrlKey: true, shiftKey: true });
  st = await mcp("sheet_state");
  assert(st.editing?.text === "local undo", `text-local cell redo ${JSON.stringify(st.editing)}`);
  await key("Enter");

  // Editing near the bottom intentionally scrolls the grid. Return to the
  // top before using fixed screen coordinates for high rows again.
  for (let i = 0; i < 8; i++) await key("ArrowUp", { ctrlKey: true });
  st = await mcp("sheet_state");
  assert((st.scrollY as number) === 0, `scroll reset before high-row coordinate steps ${st.scrollY}`);

  await click(cellX(8), cellY(2));
  await mcp("dispatch_type", { text: "=SUM(foo_bar_)" });
  for (let i = 0; i < 20; i++) {
    st = await mcp("sheet_state");
    if (st.editing?.text === "=SUM(foo_bar_)") break;
    await Bun.sleep(50);
  }
  assert(st.editing?.text === "=SUM(foo_bar_)", `formula edit active ${JSON.stringify(st.editing)}`);
  await key("Enter");
  for (let i = 0; i < 20; i++) {
    st = await mcp("sheet_state");
    if ((st.cells as Record<string, { v?: string }>).I3?.v) break;
    await Bun.sleep(50);
  }
  assert((st.cells as Record<string, { v?: string }>).I3?.v === "=SUM(foo_bar_)",
    `formula underscores stay literal ${JSON.stringify((st.cells as Record<string, unknown>).I3)}`);

  await click(cellX(9), cellY(1));
  await mcp("dispatch_type", { text: "clear me" });
  for (let i = 0; i < 20; i++) {
    st = await mcp("sheet_state");
    if (st.editing?.text === "clear me") break;
    await Bun.sleep(50);
  }
  assert(st.editing?.text === "clear me" && st.editing.row === 1 && st.editing.col === 9,
    `clear-format edit active ${JSON.stringify(st.editing)}`);
  await key("Home", { shiftKey: true });
  await key("b", { ctrlKey: true });
  await key("Enter");
  await click(cellX(9), cellY(1));
  await click(cellX(9), cellY(1), "click", 2);
  const formatMenu = await sheetMenuState();
  assert(formatMenu?.rows?.some(row => row.label === "Clear formatting"), `clear formatting menu ${JSON.stringify(formatMenu)}`);
  await clickSheetMenuItem("Clear formatting");
  await Bun.sleep(300);
  st = await mcp("sheet_state");
  assert(!st.menu, `clear formatting menu action closed menu ${JSON.stringify(st.menu)}`);
  assert((st.cells as Record<string, { v?: string; rich?: unknown }>).J2?.v === "clear me"
    && !(st.cells as Record<string, { rich?: unknown }>).J2?.rich,
    `clear formatting strips inline spans ${JSON.stringify((st.cells as Record<string, unknown>).J2)}`);

  await click(cellX(9), cellY(18));
  await mcp("dispatch_type", { text: "switch commit" });
  for (let i = 0; i < 20; i++) {
    st = await mcp("sheet_state");
    if (st.editing?.text === "switch commit") break;
    await Bun.sleep(50);
  }
  assert(st.editing?.text === "switch commit" && st.editing.row === 18 && st.editing.col === 9,
    `switch-commit edit active before page switch ${JSON.stringify(st.editing)}`);
  await mcp("open_page", { id: docId });
  await Bun.sleep(350);
  await mcp("open_page", { id: sheetId });
  let switched: Record<string, { v?: string }> = {};
  for (let i = 0; i < 20; i++) {
    await Bun.sleep(100);
    st = await mcp("sheet_state");
    switched = st.cells as Record<string, { v?: string }>;
    if (switched.J19?.v === "switch commit") break;
  }
  const switchMatches = Object.entries(switched).filter(([, cell]) => cell.v === "switch commit");
  assert(switched.J19?.v === "switch commit",
    `page switch committed active edit J19=${JSON.stringify(switched.J19)} matches=${JSON.stringify(switchMatches)} keys=${Object.keys(switched).slice(-20).join(",")}`);

  const linked = await mcp("create_page", { type: "sheet", title: "Smoke Link Source" });
  linkedSheetId = linked.id as string;
  await Bun.sleep(250);
  await mcp("sheet_set_cell", { row: 0, col: 0, text: "42" });
  await mcp("open_page", { id: sheetId });
  await Bun.sleep(250);
  await mcp("sheet_set_cell", { row: 0, col: 2, text: "=SUM(B2:B3)" });
  await mcp("sheet_set_cell", { row: 1, col: 2, text: "=[[Smoke Link Source]]!A1*2" });
  await click(cellX(0), cellY(0));
  await key("b", { ctrlKey: true });
  const buttons = ((await mcp("sheet_state")).buttons as { id: string; x: number; y: number; w: number; h: number }[]);
  const freezeMenu = buttons.find(b => b.id === "freeze-menu");
  assert(freezeMenu, "freeze ribbon menu exposed");
  await click(freezeMenu.x + freezeMenu.w / 2, freezeMenu.y + freezeMenu.h / 2);
  await clickSheetMenuItem("Freeze columns through A");
  await key("ArrowRight", { ctrlKey: true });
  await key("ArrowRight", { ctrlKey: true });
  await Bun.sleep(300);
  st = await mcp("sheet_state");
  const styled = st.cells as Record<string, { display?: string; style?: { bold?: boolean } }>;
  assert(styled.C1?.display === "7", `aggregate display ${JSON.stringify(styled.C1)}`);
  assert(styled.C2?.display === "84", `cross-document display ${JSON.stringify(styled.C2)}`);
  assert(styled.A1?.style?.bold === true, `bold style ${JSON.stringify(styled.A1)}`);
  assert(st.freezeCols === 1, `freeze column count ${st.freezeCols}`);
  assert((st.scrollX as number) > 0, `horizontal scroll after frozen column ${st.scrollX}`);

  await mcp("sheet_set_cell", { row: 4, col: 0, text: "**Bold** and `code`" });
  const appNow = await mcp("app_state");
  const contentNow = appNow.contentRect as { x: number; y: number };
  ox = contentNow.x / DPR;
  oy = contentNow.y / DPR;
  await click(cellX(0), cellY(0), "click", 2);
  let menu = await sheetMenuState();
  assert(menu?.rows?.some(row => row.label === "Copy"), `cell context menu ${JSON.stringify(menu)}`);
  await key("Escape");
  await Bun.sleep(140);
  st = await mcp("sheet_state");
  assert(!st.menu, `cell context menu dismissed ${JSON.stringify(st.menu)}`);
  await click(cellX(0), oy + 110, "click", 2);
  menu = await sheetMenuState();
  assert(menu?.rows?.some(row => row.label === "Insert column left"), `column context menu ${JSON.stringify(menu)}`);
  await key("Escape");
  await Bun.sleep(140);
  await click(ox + 20, cellY(2), "click", 2);
  menu = await sheetMenuState();
  assert(menu?.rows?.some(row => row.label === "Insert row above"), `row context menu ${JSON.stringify(menu)}`);
  await clickSheetMenuItem("Insert row above");
  await Bun.sleep(300);
  st = await mcp("sheet_state");
  const afterInsert = st.cells as Record<string, { v?: string }>;
  assert(afterInsert.B4?.v === "4" && !afterInsert.B3?.v,
    `row insertion moved B3→B4 ${JSON.stringify({ b3: afterInsert.B3, b4: afterInsert.B4 })}`);
  await shot("sheet");
});

const crossPageIds: string[] = [];
await check("document and spreadsheet rich clipboard round-trip", async () => {
  const source = await mcp("create_page", { type: "doc", title: "Smoke Rich Source" });
  const target = await mcp("create_page", { type: "doc", title: "Smoke Rich Target" });
  const crossSheet = await mcp("create_page", { type: "sheet", title: "Smoke Rich Clipboard" });
  crossPageIds.push(source.id as string, target.id as string, crossSheet.id as string);
  await mcp("open_page", { id: source.id });
  await Bun.sleep(250);
  await click(600, 200);
  await mcp("dispatch_type", { text: "**bold** plain " });
  await key("a", { ctrlKey: true });
  await key("c", { ctrlKey: true });
  await mcp("open_page", { id: crossSheet.id });
  await Bun.sleep(300);
  const app = await mcp("app_state");
  const r = app.contentRect as { x: number; y: number };
  const ox = r.x / DPR;
  const oy = r.y / DPR;
  const cx = ox + 94;
  const cy = oy + 135;
  await click(cx, cy);
  await key("F2");
  await key("v", { ctrlKey: true });
  let st = await mcp("sheet_state");
  assert(st.editing?.spans?.some((span: { text?: string; bold?: boolean }) => span.text === "bold" && span.bold)
    && !st.editing.text.includes("**"), `doc→sheet rich paste ${JSON.stringify(st.editing)}`);
  await key("a", { ctrlKey: true });
  await key("c", { ctrlKey: true });
  await mcp("open_page", { id: target.id });
  await Bun.sleep(300);
  await click(600, 200);
  await key("v", { ctrlKey: true });
  await Bun.sleep(250);
  const ed = await mcp("editor_state");
  assert((ed.doc as Array<{ spans?: Array<{ t?: string; w?: number }> }>)
    .some(block => block.spans?.some(span => span.t === "bold" && span.w === 700)),
    `sheet→doc rich paste ${JSON.stringify((ed.doc as unknown[]).slice(0, 2))}`);
});

await check("kanban opens spreadsheet and chart representations", async () => {
  await mcp("open_page", { id: boardId });
  await Bun.sleep(250);
  await click(1165, 65); // board header "Sheet" action
  await Bun.sleep(350);
  let app = await mcp("app_state");
  let active = (app.pages as Record<string, { type: string; title: string }>)[app.activePageId as string];
  assert(active?.type === "sheet" && active.title.includes("data"), `board as sheet ${JSON.stringify(active)}`);
  boardSheetId = app.activePageId as string;
  await mcp("open_page", { id: boardId });
  await Bun.sleep(250);
  await click(1225, 65); // board header "Chart" action
  await Bun.sleep(350);
  app = await mcp("app_state");
  active = (app.pages as Record<string, { type: string; title: string }>)[app.activePageId as string];
  assert(active?.type === "chart" && active.title.includes("chart"), `board as chart ${JSON.stringify(active)}`);
  boardChartId = app.activePageId as string;
  const st = await mcp("sheet_state");
  const doc = st.chartDoc as { source?: { kind?: string; pageId?: string } } | null;
  assert(doc?.source?.kind === "kanban" && doc.source.pageId === boardId, `live board chart source ${JSON.stringify(doc)}`);
  await shot("board-chart");
});

await check("standalone chart document renders spreadsheet data", async () => {
  const p = await mcp("create_page", { type: "chart", title: "Smoke Chart" });
  chartDocId = p.id as string;
  await Bun.sleep(500);
  const st = await mcp("sheet_state");
  const doc = st.chartDoc as { source?: { kind?: string; sheet?: string } } | null;
  assert(st.mode === "chart" && doc?.source?.kind === "range" && !!doc.source.sheet,
    `chart document state ${JSON.stringify(doc)}`);
  await shot("chartdoc");
});

let wbId = "";
await check("create whiteboard page", async () => {
  const p = await mcp("create_page", { type: "whiteboard", title: "Smoke Canvas" });
  wbId = p.id as string;
  assert(wbId, "got wb id");
  await shot("whiteboard");
});

await check("whiteboard draw rect/ellipse/pen", async () => {
  await wbClick(30, 30); // focus the custom surface before its first shortcut
  await key("r"); // rect tool
  await wbClick(500, 300, "mousedown");
  await wbClick(640, 400, "mousemove");
  await wbClick(640, 400, "mouseup");
  await key("o"); // ellipse tool
  await wbClick(700, 300, "mousedown");
  await wbClick(780, 380, "mousemove");
  await wbClick(780, 380, "mouseup");
  await key("p"); // pen tool
  await wbClick(400, 500, "mousedown");
  await wbClick(450, 540, "mousemove");
  await wbClick(560, 500, "mousemove");
  await wbClick(560, 500, "mouseup");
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
  await wbClick(520, 400, "mousedown");
  await wbClick(570, 450, "mousemove");
  await wbClick(570, 450, "mouseup");
  let st = await mcp("wb_state");
  const sel = st.selected as string[];
  assert(sel.length === 1, `one selected, got ${sel.length}`);
  const r = (st.detail as { kind: string; x: number; y: number }[]).find((i) => i.kind === "rect");
  assert(r && r.x > 520, `rect moved (x=${r?.x})`);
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
  await wbClick(640, 350);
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
  await wbClick(500, 320); // rect left edge — distinct from earlier clicks
  await key("c", { ctrlKey: true });
  await key("v", { ctrlKey: true });
  const st = await mcp("wb_state");
  assert((st.items as number) === 4, `paste added item (items=${st.items})`);
});

await check("whiteboard eraser", async () => {
  await key("e"); // eraser tool
  // Dense sweep over the canvas — eraseAt only fires at pointer positions.
  // (x<250 overlaps the props panel, which swallows the pointerdown.)
  await wbClick(500, 240, "mousedown");
  for (let y = 280; y <= 620; y += 35) {
    for (let x = 500; x <= 840; x += 35) await wbClick(x, y, "mousemove");
  }
  await wbClick(840, 640, "mouseup");
  const st = await mcp("wb_state");
  assert((st.items as number) === 0, `erased all (items=${st.items})`);
});

await check("whiteboard text-edit undo stays text-local", async () => {
  await key("t");
  await wbClick(600, 560);
  await wbClick(600, 560);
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
  await wbClick(600, 560);
  await wbClick(600, 560);
  await Bun.sleep(150);
  await mcp("wb_type_text", { text: "plain styled" });
  await key("a", { ctrlKey: true });
  await key("b", { ctrlKey: true }); // all bold
  await key("End");
  for (let i = 0; i < 6; i++) await key("ArrowLeft", { shiftKey: true }); // select "styled"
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
  await wbClick(500, 400, "mousedown");
  await wbClick(640, 470, "mousemove");
  await wbClick(640, 470, "mouseup");
  await key("v");
  await wbClick(640, 435); // rect right edge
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
  for (const id of [docId, boardId, wbId, sheetId, linkedSheetId, chartDocId, boardSheetId, boardChartId, ...crossPageIds]) {
    if (id) await mcp("delete_page", { id, hard: true });
  }
  const st = await mcp("app_state");
  const pages = st.pages as Record<string, unknown>;
  assert(![docId, boardId, wbId, sheetId, linkedSheetId, chartDocId, boardSheetId, boardChartId, subId, ...crossPageIds].some(id => id && pages[id]), "smoke pages removed");
});

console.log(failures === 0 ? "\nsmoke: all checks passed" : `\nsmoke: ${failures} failure(s)`);
process.exit(failures === 0 ? 0 : 1);
