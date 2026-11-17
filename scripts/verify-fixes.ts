// Runtime verification for the 5 UX fixes — launched via:
//   bun run draft mcp run scripts/verify-fixes.ts --entry src/native-entry.ts --gpu swiftshader --deterministic
// Prints PASS/FAIL lines; exits 1 on any failure.

import { writeFileSync } from "node:fs";

const URL = process.env.DOWNDRAFT_MCP_URL!;
const TOKEN = process.env.DOWNDRAFT_MCP_TOKEN;
let id = 0;
let fails = 0;

async function call(tool: string, args: Record<string, unknown> = {}): Promise<any> {
  const r = await fetch(URL, {
    method: "POST",
    headers: { "content-type": "application/json", ...(TOKEN ? { authorization: `Bearer ${TOKEN}` } : {}) },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method: "tools/call", params: { name: tool, arguments: args } }),
  });
  const j: any = await r.json();
  if (j.error) throw new Error(`${tool}: ${JSON.stringify(j.error)}`);
  const c = j.result?.content ?? [];
  const img = c.find((b: any) => b.type === "image");
  if (img) return { image: img.data, mime: img.mimeType };
  const t = c.find((b: any) => b.type === "text")?.text;
  try { return t ? JSON.parse(t) : j.result; } catch { return t ?? j.result; }
}
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) fails++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? " — " + detail : ""}`);
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function shot(file: string): Promise<void> {
  const r = await call("capture_screenshot");
  if (r?.image) writeFileSync(file, Buffer.from(r.image, "base64"));
  console.log(`  shot -> ${file} ${r?.image ? "ok" : "NO IMAGE"}`);
}

// ── wait for app ──
for (let i = 0; i < 60; i++) {
  const s = await call("app_state").catch(() => null);
  if (s?.pages !== undefined) break;
  await sleep(500);
}

// ════════════ 1. headings ════════════
const doc = await call("create_page", { title: "verify-headings", type: "doc", open: true });
for (let i = 0; i < 40; i++) { const s = await call("app_state"); if (s?.activePageId === doc.id) break; await sleep(200); }
await sleep(400); // let the editor surface swap in the new document
// The doc content can swap in asynchronously — type until it sticks.
let stuck = false;
for (let i = 0; i < 20 && !stuck; i++) {
  const s = await call("editor_state");
  if (s?.doc?.[0]?.kind === "h1" && s.doc[0].text.startsWith("Alpha")) { stuck = true; break; }
  if (s?.ready && s.doc?.length === 1 && s.doc[0].text === "") {
    await call("type_text", { text: "# " });
    await call("type_text", { text: "Alpha" });
    await call("dispatch_key", { key: "Enter" });
    await call("type_text", { text: "## " });
    await call("type_text", { text: "Beta" });
    await call("dispatch_key", { key: "Enter" });
    await call("type_text", { text: "### " });
    await call("type_text", { text: "Gamma" });
    await call("dispatch_key", { key: "Enter" });
    await call("type_text", { text: "plain body" });
  }
  await sleep(300);
}
let ed: any = await call("editor_state");
const kinds = ed.doc.map((b: any) => b.kind).join(",");
check("block kinds h1/h2/h3/paragraph", kinds === "h1,h2,h3,paragraph", kinds);
const noW = ed.doc.every((b: any) => b.spans.every((s: any) => s.w === undefined && s.i === undefined));
check("spans carry no pinned weight/italic (delta styles)", noW, JSON.stringify(ed.doc[0]?.spans));
const faceOf = (ln: number) => ed.segs.filter((s: any) => s.line === ln)[0]?.face;
check("h1 renders at weight 700", faceOf(0)?.startsWith("inter:700"), faceOf(0));
check("h2 renders at weight 700", faceOf(1)?.startsWith("inter:700"), faceOf(1));
check("h3 renders at weight 600", faceOf(2)?.startsWith("inter:600"), faceOf(2));
check("body renders at weight 400", faceOf(3)?.startsWith("inter:400"), faceOf(3));
await shot("/var/tmp/verify-headings.png");

// ════════════ 2. nav ctx menu ════════════
const app = await call("app_state");
const r0 = app.contentRect;
// sidebar sits left of contentRect; page rows start near the top.
const navX = Math.max(8, Math.round(r0.x / 2));
await shot("/var/tmp/nav-before.png");
const t0 = performance.now();
await call("dispatch_click", { x: navX, y: Math.round(r0.y + 90), type: "click", button: 2 });
const openMs = Math.round(performance.now() - t0);
await sleep(250);
await shot("/var/tmp/nav-menu.png");
console.log(`  nav right-click dispatch took ${openMs}ms`);
await call("dispatch_key", { key: "Escape" });

// ════════════ 3-5. whiteboard text edit ════════════
await call("create_page", { title: "verify-wb", type: "whiteboard", open: true });
for (let i = 0; i < 40; i++) { const s = await call("wb_state").catch(() => null); if (s?.ok) break; await sleep(250); }
const appx = await call("app_state");
const rect = appx.contentRect, dpr = appx.dpr || 1;
const w2s = (wx: number, wy: number, cam: any) => ({ x: rect.x + (wx - cam.x) * cam.zoom, y: rect.y + (wy - cam.y) * cam.zoom });
const cx = Math.round(rect.x + rect.w / 2), cy = Math.round(rect.y + rect.h / 2);
// double-click empty canvas → spawn text edit
await call("dispatch_click", { x: cx, y: cy, type: "click" });
await call("dispatch_click", { x: cx, y: cy, type: "click" });
await sleep(150);
let wb = await call("wb_state");
check("dbl-click spawned text edit", !!wb.editing, JSON.stringify(wb.editing));
await call("wb_type_text", { text: "alpha beta gamma delta epsilon" });
await sleep(120);
wb = await call("wb_state");
const item = wb.detail[0];
check("text item typed", item?.text === "alpha beta gamma delta epsilon" || (item?.spans ?? []).map((s: any) => s.text).join("") === "alpha beta gamma delta epsilon", item?.text ?? JSON.stringify(item?.spans));
const cam = wb.cam;
const itTL = w2s(item.x, item.y, cam);
const itBR = w2s(item.x + item.w, item.y + item.h, cam);
const lineY = Math.round((itTL.y + itBR.y) / 2);
console.log(`  item screen box ${Math.round(itTL.x)},${Math.round(itTL.y)} - ${Math.round(itBR.x)},${Math.round(itBR.y)}`);

// helper: run n quick clicks at a point (multi-click detection is by time+pos)
async function clickAt(x: number, y: number, n: number): Promise<any> {
  for (let i = 0; i < n; i++) await call("dispatch_click", { x, y, type: "click" });
  await sleep(80);
  return call("wb_state");
}
const textLen = "alpha beta gamma delta epsilon".length;
// Probe with SINGLE clicks stepped >8px apart — distance resets clickN, so
// each probe lands a plain caret. Stop when the caret lands inside "gamma"
// (offsets 15..20).
// "gamma" spans offsets 11..16 in "alpha beta gamma delta epsilon".
let gx = 0, hit = false;
for (let x = Math.round(itTL.x + 4); x < itBR.x - 4; x += 10) {
  const s = await clickAt(x, lineY, 1);
  const c = s.editing?.caret;
  if (c !== undefined && c > 11 && c <= 16) { gx = x; hit = true; break; }
}
check("probe found x inside 'gamma'", hit, `gx=${gx}`);
// double-click at gx → word selection (sleep first so clickN resets to 1)
await sleep(450);
const s1 = await clickAt(gx, lineY, 2);
check("dbl-click selects a word", s1.editing && Math.min(s1.editing.anchor, s1.editing.caret) === 11 && Math.max(s1.editing.anchor, s1.editing.caret) === 16,
  `sel=${s1.editing?.anchor}..${s1.editing?.caret}`);

// dbl-click then drag: click (clickN=1) + mousedown (clickN=2 → word mode) + move + up.
// control: plain click+drag (no multi-click) should extend a char-granular sel
await sleep(450);
await call("dispatch_click", { x: gx, y: lineY, type: "mousedown" });
let dbg = await call("wb_state");
console.log(`  plain drag down: draft=${dbg.draft} held=${dbg.held} selMode=${dbg.selMode} sel=${dbg.editing?.anchor}..${dbg.editing?.caret}`);
await call("dispatch_click", { x: gx + 60, y: lineY, type: "mousemove" });
dbg = await call("wb_state");
console.log(`  plain drag move: draft=${dbg.draft} held=${dbg.held} sel=${dbg.editing?.anchor}..${dbg.editing?.caret}`);
await call("dispatch_click", { x: gx + 60, y: lineY, type: "mouseup" });
check("plain click+drag extends selection", dbg.editing && dbg.editing.anchor !== dbg.editing.caret,
  `sel=${dbg.editing?.anchor}..${dbg.editing?.caret}`);

await sleep(450);
await call("dispatch_click", { x: gx, y: lineY, type: "click" });
await call("dispatch_click", { x: gx, y: lineY, type: "mousedown" });
dbg = await call("wb_state");
console.log(`  after mousedown: draft=${dbg.draft} held=${dbg.held} selMode=${dbg.selMode} sel=${dbg.editing?.anchor}..${dbg.editing?.caret}`);
await call("dispatch_click", { x: gx + 40, y: lineY, type: "mousemove" });
dbg = await call("wb_state");
console.log(`  after move+40: draft=${dbg.draft} held=${dbg.held} selMode=${dbg.selMode} sel=${dbg.editing?.anchor}..${dbg.editing?.caret}`);
await call("dispatch_click", { x: gx + 80, y: lineY, type: "mousemove" });
await call("dispatch_click", { x: gx + 120, y: lineY, type: "mousemove" });
await sleep(60);
let s2 = await call("wb_state");
console.log(`  after move+120: draft=${s2.draft} held=${s2.held} selMode=${s2.selMode} sel=${s2.editing?.anchor}..${s2.editing?.caret}`);
await call("dispatch_click", { x: gx + 120, y: lineY, type: "mouseup" });
check("dbl-click+drag extends selection by words",
  s2.editing && s2.editing.anchor === 11 && s2.editing.caret >= 17 && s2.editing.caret <= textLen,
  `sel=${s2.editing?.anchor}..${s2.editing?.caret}`);

// triple-click → whole line
await sleep(450);
const s3 = await clickAt(gx, lineY, 3);
const lo3 = Math.min(s3.editing?.anchor ?? -1, s3.editing?.caret ?? -1);
const hi3 = Math.max(s3.editing?.anchor ?? -1, s3.editing?.caret ?? -1);
check("triple-click selects whole line", lo3 === 0 && hi3 === textLen, `sel=${s3.editing?.anchor}..${s3.editing?.caret} len=${textLen}`);

// ctrl+delete from line start removes first word
await call("dispatch_key", { key: "Home" });
await call("dispatch_key", { key: "Delete", ctrlKey: true });
await sleep(80);
wb = await call("wb_state");
const txt2 = wb.detail[0]?.text ?? (wb.detail[0]?.spans ?? []).map((s: any) => s.text).join("");
check("ctrl+delete removes next word", txt2.startsWith(" beta") || txt2.startsWith("beta"), txt2);

// escape, cleanup pages
await call("dispatch_key", { key: "Escape" });
console.log(fails === 0 ? "ALL PASS" : `${fails} FAILURE(S)`);
process.exit(fails ? 1 : 0);
