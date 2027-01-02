# salticus — agent notes

## Running

- `bun run dev` starts the app via `draft dev`. Since engine 0.7.x the
  hardware-GPU path works on this machine (RTX 3090 / Vulkan); the old
  wgpu/mesa init panic (Bun abort, exit 129) is fixed. `swiftshader`
  remains selectable via `DOWNDRAFT_GPU=swiftshader draft dev` and is what
  the MCP deterministic harness uses.
- Rendering is damage-driven (engine `damageOnly` since 0.8.0): the rAF
  chain parks when no compositor reports `takeDirty()`, keepalive ticks
  run frame hooks at `damageIdleFps` (4Hz here). New surfaces must return
  false from `takeDirty()` when unchanged — an always-true compositor
  keeps the chain hot. Mutations mark frames via engine input/resize
  marks, `ctx.requestFrame()` in tick/update (blink flips, animations),
  or the FrameGovernor bridge (store subscribe, textinput, `wakeRenderer()`).
  Do NOT hand-roll partial swapchain repaints — `getCurrentTexture()`
  hands back rotating backbuffers whose retained contents are undefined;
  a scissored load-pass presents stale/black frames (tried, reverted).
- `DOWNDRAFT_DETERMINISTIC=1` additionally stabilizes rendering for
  screenshot-based testing.
- `bun draft dev --no-hmr` runs the entry directly without the dev shell.
- HMR restarts can crash the Bun host; a clean restart is the reliable
  recovery.
- html-ui chrome (sidebar/topbar/ctxmenu) rasters through the Blitz OSR
  cdylib. `OsrDoc.create failed` at boot + blank chrome = the staged
  `libdowndraft_blitz_osr.so` predates the JS FFI spec (probe order prefers
  the crate's `dist/linux-x64/` over `target/release/`). Fix: rebuild+restage
  in the engine repo with `node scripts/build-native.mjs --pkg=downdraft-blitz-osr`
  (diagnose with `node scripts/check-native-symbols.mjs`). Same recipe applies
  to any engine cdylib when an FFI commit lands without a native rebuild.
  In packaged builds first inspect `<appdir>/native/`: downdraft ≤0.15.10
  could let platform-native's partial postinstall dir shadow the full
  `@downdraft/native-<plat>` bundle, omitting OSR/audio/physics entirely
  (blank chrome with `libdowndraft_blitz_osr not found`). Use ≥0.15.11;
  the release workflow now verifies the OSR artifact before publishing.
- html-ui panel raster scale is physical-pixel-aware via
  `src/ui/panel-scale.ts` (`panelRasterScale`). Do not reintroduce a blanket
  `scale: 2` alongside `zoom: dpr`: on a 2x Android display that rasters at
  4x per CSS px and makes otherwise cheap sidebar/tab mutations stall input.
  Structural chrome changes still rebuild the small documents, but active
  page/save-label changes should use selector mutations (`setAttr`,
  `removeAttr`, `setText`) rather than `setHtml`.
- Dependency installs: `bun install` remains the primary path. npm 11 blocks
  dependency lifecycle scripts unless they are covered by `allowScripts`;
  this repo explicitly denies the npm-side scripts for
  `@downdraft/platform-native`, `koffi`, and `esbuild` because their prebuilt
  optional platform packages resolve without postinstall on supported desktop
  targets. Review the native-artifact layout before changing that policy.
- `exceljs@4.4.0` is the latest upstream release but effectively stagnant.
  package.json scopes overrides to that package for `unzipper`, `uuid`, and
  `fast-csv`; do not run `npm audit fix --force` (npm's suggested "fix" is a
  breaking downgrade to exceljs 1.x). The remaining fresh-install deprecation
  noise is `glob`/`inflight` through `archiver@5`; upgrading archiver across
  a major version breaks exceljs streaming, so don't force it casually.

## Verification

- Typecheck: `bunx tsc --noEmit`
- `bun test` shares module state across test files: partial `mock.module`
  replacements for shared modules such as `src/text/fonts` must keep pure
  helpers (notably `faceKey`) behaviorally faithful or unrelated rich-text
  tests fail only in the full suite.
- Smoke suite: `SALTICUS_PID=<pid> bun run scripts/smoke.ts` — drives a running
  instance over MCP (launch it first). To keep smoke pages out of the real
  workspace, launch the instance with `XDG_CONFIG_HOME`, `XDG_DATA_HOME`, and
  `XDG_CACHE_HOME` pointed at scratch dirs under `/var/tmp`, and pass the same
  `XDG_CONFIG_HOME` to the smoke command.
- MCP discovery: `~/.downdraft/port/<pid>` + `<pid>.token`. Other
  DownDraft projects leave stale/alien entries — probe `app_state` to
  confirm an instance is salticus before driving it.
- Cloud-sync regression: `SALTICUS_PID=<pid> bun run scripts/cloud-sync-smoke.ts`
  — creates a scratch git remote, verifies upload/download/rename propagation,
  MCP-managed filtered kanban views, and the issue-source configuration
  lifecycle. Use the same scratch-XDG app instance pattern as the main smoke
  suite; it hard-deletes only the pages it created.
- `app_state.contentRect`/window dimensions are buffer px, while
  editor-surface geometry is logical px (`rect / dpr`). `app_state.dpr` is
  the effective pixel scale (`displayDpr × uiZoom` from browser-style
  Ctrl/Cmd+= / Ctrl+- app zoom), not the raw display density. Ctrl/Cmd+0
  resets app zoom; on a whiteboard it also preserves the canvas camera-reset
  shortcut. `dispatch_click` expects buffer px — author script coordinates in
  logical px and multiply by `dpr` at dispatch time.
- Whiteboard interactions: `SALTICUS_PID=<pid> bun run scripts/wb-harness.ts`.
  This is the isolated/cumulative regression harness; scenarios create fresh
  boards and author canvas coordinates in content-local logical px. Keep
  x coordinates clear of the floating props panel (roughly x<250,y>58). The
  image-insertion scenario needs the app launched with `DD_DIALOGS_MOCK=1`
  and `DD_DIALOGS_MOCK_PATH` pointing at a real PNG.


## Android packaging / on-device verification

- `bun run build` / `bun run release` includes a production APK at
  `release/salticus-android.apk` (default ABI `arm64-v8a`). For an
  automation-enabled device build use
  `bunx draft release --target=android --mcp`; override the ABI with
  `--abi=x86_64`/`all`. Install with `adb install -r` and launch the
  `com.downdraft.salticus` launcher activity. Verify `classes.dex` exists in
  the APK (`unzip -l ... | grep classes.dex`); if it is missing, the CLI
  skipped the small Java shim compile/package step — usually because the app
  picked up a stale published `@downdraft/cli` instead of the linked local
  engine packages.
- CI release APKs must keep one signing identity. The workflow decodes
  `ANDROID_KEYSTORE_BASE64` and signs with `ANDROID_KEYSTORE_PASSWORD` /
  `ANDROID_KEYSTORE_ALIAS` / optional `ANDROID_KEY_PASSWORD`; the local backup
  is `~/.android/salticus-release/`. Changing signers makes Android updates
  fail with `INSTALL_FAILED_UPDATE_INCOMPATIBLE`, often surfaced by the GUI
  installer as a generic "app not installed". Verify both signature and
  launcher-icon regression with `aapt2 dump badging` — `application:` must
  have a non-empty `icon='res/...'`.
- Omitting `--mcp` strips the in-app MCP listener entirely. A live app whose
  forwarded `127.0.0.1:<port>/mcp` socket closes immediately is normally an
  APK built without `--mcp`, not an adb-forward problem.
- Android 15+ edge-to-edge means the native surface extends under the system
  bars, and those bars still own touch input. `src/ui/system-insets.ts`
  applies the conservative 24dp status / 48dp navigation exclusion to chrome
  and `contentRect`; do not remove it when input appears to miss the top or
  bottom of the screen. A future engine API should replace those constants
  with real `WindowInsets`.
- Android stdout/stderr is logcat tag `downdraft`. If boot reaches
  `node_start` and then repeats "still waiting for Android resume", the
  device is usually dozing/locked or the activity is backgrounded; wake and
  foreground it (`adb shell input keyevent KEYCODE_WAKEUP`) before treating
  it as a JS-bundle failure.
- MCP automation works on-device: discover the ephemeral loopback listener
  port (logcat/`/proc/net/tcp` inspection), then
  `adb forward tcp:<port> tcp:<port>` and drive the usual MCP
  tools over `http://127.0.0.1:<port>/mcp`. Document edits are debounced;
  after `dispatch_type`/Backspace, poll `doc_read` for the persisted form
  instead of expecting the file write in the same millisecond.
- Release packaging uses the engine's embedded-libnode small-icu plus
  external `icudt*l.dat` under `assets/bundle/icu/`; do not strip that data
  from the APK — `Intl.Segmenter` crashes without it.
- A standalone npm-install build cannot compile Android engine cdylibs from
  source: the CLI fetches `@downdraft/native-android-<arch>` plus
  `@downdraft/native-mobile-android-<arch>` matching its own version. If those
  artifacts are not published yet, use the linked local engine checkout or
  publish the engine native packages before expecting CI/release APKs.

## Whiteboard frames + web embeds

- Structural frames (`kind: "frame"`) group items by geometric full-
  containment membership (`frameId` on children, recomputed at drag/commit
  boundaries by `syncFrameMembership`). Children move/copy/delete with the
  frame; painting clips them to the frame rect via per-range scissors in
  the item pass (connectors exempt). Frame hit-testing is border/label-only
  unless empty; a lone selected frame resizes without scaling children.
  Frames/webs never rotate. `text` holds the auto name ("Frame N");
  double-click renames through the floating link editor (staged in `link`,
  committed back in commitEdit).
- Web embeds (`kind: "web"`) are hybrid: static snapshot by default
  (serialized offscreen CEF capture in `src/wb/webshot.ts` → content-
  addressed PNG asset → atlas rendering, zero per-frame cost), live
  interactive browser on double-click/context menu. Live panels mount
  through the engine `createWebUi` module (registered in game-module.ts,
  context passed to the WhiteboardSurface constructor) — input routing at
  priority -10 consumes events over the panel, so any canvas pointerdown
  that reaches the surface is the deactivation gesture. Rects re-project
  world→screen (buffer px) every render in `syncLiveWeb`; culled panels
  park at (-4000,-4000). MCP hooks: `wb_insert_web`, `wb_web_control`
  (activate/deactivate/refresh/state).
- **webui backend packaging**: salticus depends on `@downdraft/webui-cef`,
  whose Linux optional package carries `libdowndraft_webui_cef.so`,
  `downdraft_cef_helper`, `libcef.so`, and the Chromium resources under
  `node_modules/@downdraft/native-webui-cef-linux-x64/lib/` (or the arm64
  equivalent). A normal `bun install` is sufficient — do not copy cdylibs or
  symlink the engine repo's vendored CEF tree into `node_modules` anymore.
  `DD_WEBUI_CEF_DIR`/`DD_WEBUI_CEF_LIB` are only for deliberately testing a
  custom engine checkout. Without the optional package, embeds degrade
  gracefully: capture/live report "unavailable" toasts and static placeholders
  render.
- Content format is v4; frames/webs export in both SVG (`src/wb/svg.ts`)
  and vector PDF (`src/wb/pdf.ts`) — snapshots embed as images,
  placeholders carry the URL.

## Conventions

- TypeScript everywhere; avoid `for..of` and `while` loops (use `.forEach`
  or indexed `for`).
- Text clipboard content is plain-text/markdown — rich copy/paste travels as markdown via
  `src/editor/clipmd.ts` (serializer + recursive inline parser + gated
  block parser + `mergeBlocksAtCaret`, shared by the internal-clip path and
  `scripts/import-stackedit.ts`). Covered: all block kinds (`> [!x]` =
  callout, GFM pipe tables → structured `kind:"table"` blocks), inline
  `**`/`__` `*`/`_` `***` `~~` `` ` ``, `<u>` + basic HTML tags, `[t](u)` links,
  `![i](u)` images, autolinks,
  backslash escapes, `&entities;`. Interior slices of a single block export
  marks only (no block marker). `markdownToItems` is the paste gate —
  returns null when the parse equals verbatim prose. Tests:
  `tests/unit/clipmd.test.ts` (`bun test`).
- `src/editor/links.ts` derives clickable ranges from raw block text —
  `[[wiki]]` links and autodetected URLs (https?://, www.domain.tld). No
  model state: `docLinks`/`docLinkAt` feed layout styling and click
  hit-tests; URLs open via `downdraft.openExternal`, wiki targets via
  `openPageByTitle`. Plain click follows by default; the `linkCtrlClick`
  store setting (Settings → "Open links on Ctrl+click") requires
  Ctrl/Cmd+click instead. Link interiors only — boundary offsets stay
  caret positions, and ranges inside inline-code spans/codeblocks are
  inert. Double/triple-click drags extend the selection word/block-
  granular via `dragMode`+`dragRange` in surface.ts (`extendDragTo`).
- Input-bus priorities run low-to-high and html-ui chrome listens at `-10`.
  Custom-surface `onPointerUp` handlers that finish a captured drag use
  `-20`: chrome hit-tests and swallows a release over the sidebar/topbar
  before priority `50+` handlers, which otherwise leaves text/object drags
  stuck following the cursor.
- Whiteboard context menus support one cascading level through
  `MenuEntry.submenu` in `src/wb/surface.ts`; root and submenu hit-testing
  share the same row metrics as `drawMenuRows`, so keep height/padding changes
  synchronized across both paths. Export formats live under a single `Export`
  cascade rather than as flat top-level rows.
- Html-ui `scrollTo` mutations do not emit a followup scroll event; code
  that caches node rects must adjust/invalidate that cache itself. Wheel
  scrolling does emit scroll events. Chrome rows/cards that can be dragged
  need `user-select: none` or the drag gesture selects their label text.
- The native clipboard (arboard) only reaches the X11 selection; on
  Wayland sessions without X11↔Wayland bridging, copies in Wayland apps
  are invisible to it. `src/app/clipboard.ts` mirrors writes to both
  (`wl-copy`) and prefers the Wayland side on reads (`wl-paste`) when the
  wl-clipboard tools exist — all clipboard reads/writes must go through
  it, not `__nativeWindow` directly. `clipboardGetRich` also returns any
  `text/html` sibling offer: `src/editor/htmlmd.ts` converts it to
  markdown so pastes from other apps restore real formatting (the
  plain-text sibling alone is already stripped). Export copy is richer:
  `clipboardSetImage` places real RGBA/PNG image data through the local
  native `dd_window_set_clipboard_image_rgba` FFI (with a wl-copy bridge),
  while `clipboardSetFile` uses `dd_window_set_clipboard_file` to copy an
  exported PDF/SVG as a file object rather than copying its path as text.
- No Devin co-author trailer in commits.
- Store updates are immutable — subscribers should compare slice
  references, never `JSON.stringify` per notification. `searchPages` uses
  an in-memory content-text cache kept coherent by
  `savePageContent`/`deletePageFile`.

## Upstream fixes absorbed in 0.9.0

Two fixes that previously required a locally rebuilt
`libdowndraft_platform.so` / patched package JS shipped upstream in 0.9.0 —
a plain `bun install` is now correct, no repatching needed:

1. **RTL text**: `ft_shim_render_text` re-layouts at the measured advance
   (`downdraft-engine@a5810f65`, `native-rs/src/text.rs`) — fixed RTL runs
   anchoring at x≈3e38 and clipping to nothing.
2. **Ctrl-chord textinput**: `translate_window_event`
   (`native-rs/src/window/events.rs`) gates `event.text` on modifiers
   (`chorded` check) — Ctrl/Cmd chords no longer insert chars over the
   live selection.
3. **iconPath**: `runNativeAppModule` (the 0.9.0 rename of
   `runNativeGameModule`) accepts `iconPath` natively — `_NET_WM_ICON` /
   taskbar icon works from stock packages.

If a future upgrade regresses these, the rebuild recipe is
`cd ~/Pivot/source/apophis/downdraft-engine/packages/platform-native &&
bun run build:native` then copy `native/linux-x64/libdowndraft_platform.so`
into `node_modules/@downdraft/native-linux-x64/lib/`.

## Render-on-demand (frame governor)

`src/app/frame-governor.ts` is the app-side wake bridge for `damageOnly` —
it does not own the loop. It translates app signals the engine can't see
(`store.setState`, `textinput`, `wakeRenderer()` for font loads and
thumbnail captures) into `ctx.requestFrame()` marks, plus a ~2s safety mark
and MCP `suspend`/`resume` plumbing. Each `ScreenUiCompositor` owns its own
dirty reporting: `takeDirty()` (frame-pending mutations, `animating()`
lerps, a settle frame) and blink flips marked via `ctx.requestFrame()` in
`tick`/`update` while `wantsBlink()`. Keep `animating()` honest or the loop
never sleeps — exponential lerps must snap to their target or they report
"animating" forever. `tick`/`update` clocks use wall-clock deltas, not the
engine's capped `dt`.

Engine ≤0.13.4's webui compositor omitted `takeDirty()`, which AppRenderer
treats as always-dirty and therefore pins the whole app at display rate even
with no browser panel mounted. `src/game-module.ts` carries a compatibility
shim that only fills the missing signal; upstream engines with granular
webui damage reporting are left untouched. If the loop is hot while idle,
inspect `__ddDamageStats` over MCP — `skipped`/`idleTicks` should advance
and `rendered` should only move on input, blink, animation, or the safety
mark.

`src/app/thumbnails.ts` remains available, but automatic thumbnail capture is
intentionally dormant: captures synchronously read back, downscale,
PNG-encode, and persist a large frame on the UI thread, while no sidebar
markup currently consumes the images. Do not re-enable `requestThumb` in the
page controller until capture is moved off the input-critical path and the
feature is actually user-visible.

## Text pipeline map

- `src/text/fonts.ts` — bundled faces + `FALLBACK_FACES` ordered chain
  (system Noto faces: script coverage → symbols → CJK → droid-fallback →
  emoji last). The bare `import.meta.glob("../../assets/fonts/*.ttf")` is a
  required packaging side effect — it stages the font dir into `dd-assets/`
  so `FONTS_DIR` resolves in compiled binaries. Removing it = invisible text
  in release builds (v0.1.0/v0.1.1 shipped broken).
- `src/text/run-cache.ts` — `fallbackPieces()` splits text by which chain
  face covers it (harfbuzz `.notdef` detection, RTL-aware `missingRanges`);
  `getChunk()` prefers CBDT color bitmaps when present and tiles bitmaps too
  wide/tall for the glyph atlas into `pieces` — render through
  `drawTextChunk` rather than reading `.region` directly. The atlas may be null
  only for CPU/export instances, in which case GPU-atlas access is skipped and
  callers must use `renderChunkPixels`; interactive editor/chrome surfaces
  still require a real atlas. `FaceDef.data` is
  dropped at registration (harfbuzz copies into its WASM heap, ft_shim
  reads `path`); only faces with real color strikes retain bytes inside
  their `CbdtFont` (~50 MB of system Noto faces freed). Two shapers exist:
  harfbuzz shapes for `clusterOffsets`/coverage, but `ft_shim`
  (cosmic-text) owns the rasterized layout — `getRun().advance` therefore
  comes from `ft.measure`, and only static face files may be registered
  (neither engine applies fvar variation coordinates, so a variable font
  renders at its default instance; regenerate instances via
  `fonttools varLib.instancer <varfont> wght=<w> ... -o <static>.ttf`).
  `faceFor` in `src/wb/model.ts` mirrors the shipped face set — keep
  `WB_FACES` in sync with `FACE_FILES`.
- `src/text/color.ts` — memoized `hex`/`withAlpha`; surfaces call these
  per-frame, don't add per-file copies.
- The pinned Blitz rev clips `white-space: nowrap` text but does not paint
  CSS `text-overflow` ellipses — chrome labels that need one are fitted in
  `src/ui/shell-markup.ts` (`fitTitle`, measured against Inter via ft_shim).
- `src/text/cbdt.ts` — NotoColorEmoji CBDT/CBLC parser (format-17 records:
  metrics 5B + dataSize 4B + PNG).
- `src/text/image-decode.ts` — FFI wrapper for `image_shim_decode`.
- `src/text/shaper.ts` — clusterOffsets handle descending (RTL) clusters.
- `src/editor/layout.ts` — token widths/hit-test/caret use absolute
  cluster-offset deltas (RTL-safe). `selectionRects` returns `SelRect[]`:
  a selection covering a line's trailing break (\n, wrap, block edge) fills
  to the text-column edge (left edge for RTL), and break-only rects carry
  `eol: true` — `showToolbar` ignores them so bare-newline selections don't
  raise the format toolbar.

## Document tables

- Tables are structured blocks (`kind:"table"`, nested `table.rows` cells of
  styled spans), not pipe text in `spans`. `src/editor/table.ts` owns shape
  invariants/cloning/row-column surgery; `clipmd.ts` owns GFM pipe-table
  markdown import/export (including escaped pipes and significant edge
  whitespace). Header row semantics are row 0; alignment comes from the
  delimiter row. Keep payloads rectangular through `normalizeTable`.
- The editor surface keeps a separate cell-local caret (`TablePos`) because
  table cells do not participate in linear block offsets. Structural table
  lines in `DocLayout` are placeholders for document flow; real wrapped cell
  layouts live in `DocLayout.tables`. Any feature that walks text, hit-tests,
  copies, exports, or sanitizes docs must explicitly handle nested table cell
  spans — `blockText(block)` is empty for tables. Never merge prose spans
  into a table block: a parked structural caret re-enters an edge cell for
  typing/paste, and Backspace/Delete at table boundaries navigates rather
  than deleting the grid.
- `/table` inserts a 3-column table. Cell editing supports Tab/Shift+Tab
  navigation (Tab at the end appends a row), Enter moves down/appends at the
  end, arrows move within/across cells, in-cell selections/inline formatting,
  markdown-style inline shortcuts, spreadsheet/markdown matrix paste, and a
  table context menu for row/column insertion/deletion/alignment. Cross-cell
  selection is intentionally not implemented yet. Undo snapshots carry the
  cell caret through `History` — preserve that when adding new history entry
  points.
- Styling/structure: `table.style` is a preset (`good`/`bad`/`neutral`/
  `clear` — clear = booktabs, no verticals/fills); `headerBg`/`bodyBg`/
  `borderColor` + per-cell `cell.bg` are custom RGBA overrides resolved by
  `resolveTableColors` (custom beats preset beats theme). `freezeHeader`
  pins row 0 `position:sticky`-style while scrolling — the pin strip paints
  after body rows with an opaque backing, rides up with the table bottom,
  and has its own screen-space hit-test in `hitTableAtSurface` BEFORE the
  doc-space row loop. Edge (+) buttons (append row bottom-center, append
  column right-center) render/hit-test only while "hot" (pointer near the
  grid or active cell caret) and intercept before cell hit-testing. The ctx
  menu generalizes the "Turn into" submenu machinery — root rows carry
  `subKind` cascades (row/column/table-style), parameterized entries are
  `style:<preset>`/`align:<dir>`, and color rows open a tone popover
  (`tableTonePop`) reusing `renderTonePopover` + the inline highlight/text
  palettes, anchored at the menu invocation point. Move operations
  (`moveTableRow`/`moveTableColumn`) carry per-cell bg with their content.
  Styling survives internal copy/paste and undo (cloneBlockPayload →
  cloneTable) but is intentionally dropped by markdown serialization —
  only alignment round-trips through pipes. Raster (`export.ts`) and vector
  PDF (`pdfexport.ts`) table painting both consume `resolveTableColors`;
  the frozen pin is screen chrome and never exports.
- MCP driving notes: `dispatch_click` `button` is numeric (2 = right-click —
  a string silently falls back to left), and `type:"wheel"` with `deltaY`
  scrolls (keyboard PageDown/keys move the caret but don't reliably scroll
  the view). The ctx menu/popovers are canvas-rendered — measure click
  coordinates from an actual screenshot of the open menu (rows are 26px,
  MENU_PAD 6), not estimated layout math.
- Export pagination may slice a tall table at row boundaries. Export table
  painting must clip/omit content outside the current `DocPageSlice` range;
  drawing the whole grid on every page leaks rows into neighboring slices.
- Pre-table-support saves stored pasted markdown tables as plain codeblocks
  holding the pipe source. `migrateLegacyTableCodeblocks` (clipmd.ts) runs in
  `sanitizeDoc` on load and rewrites any lang-less codeblock whose entire
  text is exactly one pipe table into a real table block — strict whole-text
  match via `parsePipeTableText` (rows wider than the header reject, since
  GFM would drop cells). A language tag skips the block: fenced source with
  a declared language is deliberate example code. The migration persists
  lazily on the page's next save.

## Spreadsheets + native charts

- Built-in page types: `sheet` (surfaceKind `sheet`) and `chart`
  (surfaceKind `chart`) share the singleton `src/sheet/surface.ts` compositor
  because chart documents are intentionally lightweight configured chart
  views. Page routing/persistence lives in `src/app/page-controller.ts`;
  content envelopes are the normal v2 `{type,data}` files.
- Spreadsheet model/pure logic is in `src/sheet/model.ts` and formulas in
  `src/sheet/formula.ts`. Keep those modules UI-free and unit-testable.
  Structural row/column mutation must adjust local formula references;
  internal matrix copy/paste translates relative references through
  `translateFormulaRefs`. Cross-document formulas use
  `[[Page Title]]!A1` (optionally `[[Page Title]]!Sheet2!A1`) and resolve
  through `src/sheet/links.ts`; Ctrl/Cmd-click a cell whose whole value is
  `[[Page Title]]` to open it.
- Multi-cell clipboard interop uses quoted TSV (`parseTsvMatrix` /
  `matrixToTsv`). Internal copy carries styles and a source origin; external
  copy writes displayed values. All clipboard access must continue through
  `src/app/clipboard.ts` — `wl-copy` must be spawned asynchronously because
  it is a clipboard-provider daemon and synchronous spawns freeze input.
- Sheet UX supports freeze rows/columns, resizing, fill-drag numeric series,
  multi-line cells (Alt+Enter), row/column insertion/deletion, sorting,
  styles/number formats, sheet add + double-click rename, embedded movable
  charts, and XLSX/PDF export. MCP hooks: `sheet_state`, `sheet_type_text`,
  `sheet_set_cell`. Smoke coverage lives in `scripts/smoke.ts` under
  "spreadsheet type/copy/paste/chart" and the board/chart integration checks.
- Spreadsheet chrome is canvas-rendered: the grouped toolbar uses prioritized
  overflow plus tooltip titles, and right-clicking cells/row headers/column
  headers opens a custom menu for clipboard, chart insertion, sorting,
  insertion/deletion, freezing, auto-fit, and clearing. `sheet_state.menu`
  exposes menu rows/geometry for MCP tests.
- Cell inline editing is true WYSIWYG rich text. `SheetCell.v` remains the
  concatenated plain text/formula source, while optional `SheetCell.spans`
  must partition it exactly and carry inline style overrides. Active cell
  editing has text-local undo/redo snapshots; workbook undo remains the
  commit-boundary history. The shared
  editing core is `src/text/rich-edit.ts`; measurement/rendering is
  `src/text/rich-text.ts`. The document editor, whiteboard text adapter, and
  spreadsheet cell editor all use those span/mutation/shortcut operations.
  `sheetRichSpans`/`sheetDisplayRichSpans` are only compatibility for
  pre-WYSIWYG markdown-ish saves — do not reintroduce raw-marker editing.
  Inline copy serializes through the document markdown clipboard codec and
  inline paste parses the same representation (including HTML→markdown when
  offered), while internal clip payloads preserve markdown-inexpressible
  attributes. XLSX export maps spans to Excel richText; PDF export draws
  equivalent inline runs, and chart category/series labels use plain text.
  The rich-text module also owns fallback-aware measuring/drawing primitives
  used by WbPainter — extend it rather than forking another glyph-run path.
- Page switches must deactivate surfaces (committing active edit sessions)
  before snapshotting/flushing the outgoing page or loading incoming content.
  Reversing that order loses in-progress sheet/whiteboard edits or can write
  them into the incoming page.
- Kanban integrations are in `src/sheet/integrations.ts` / `kanban.ts`:
  boards can materialize as spreadsheet rows (a snapshot page) or open a
  standalone live chart document referencing the board by stable page id.
  Chart documents can cycle sheet/board sources, edit ranges directly, and
  export PNG.
- Charts use Apache ECharts headlessly, but NOT a browser/DOM canvas.
  `src/charts/native-painter.ts` registers a zrender painter backed by
  `src/charts/native-canvas.ts` (CPU RGBA rasterizer); ECharts retains
  scales/layout/scene semantics. The resulting bitmap is uploaded to the
  sheet chart atlas premultiplied and reused for PNG/PDF export. Do not
  embed a webview for chart rendering. RunCache may be null in unit/export
  contexts; text drawing then degrades but geometry must still rasterize.
- `src/charts/native-canvas.ts` compositing expects straight-alpha RGBA;
  fill coverage is normalized 0..255 before compositing. Preserve the opaque
  alpha regression assertion in `tests/unit/sheet-charts.test.ts` — a past
  coverage-scaling bug produced alpha=1 pixels that looked correct only
  because image viewers ignored alpha.
- XLSX export uses ExcelJS and preserves freeze panes, dimensions, formulas
  with cached results, styles, hidden rows/cols, and multiline wrapping.
  Cross-document `[[...]]` formulas are exported as cached/static values
  because Excel has no equivalent reference syntax.

## Export pipeline

- Document exports are software-rendered in `src/editor/export.ts` rather than
  viewport captures: the doc is re-laid at an A4-width column, rasterized
  through `RunCache.renderChunkPixels`, and emitted as one continuous PNG.
- Document PDF export normally uses the vector/text backend in
  `src/editor/pdfexport.ts`: paginated embedded/subset fonts, vector
  backgrounds/rules/markers, link annotations, source JSON attachments, and
  granular bitmap fallback only for emoji/unsupported or unsafe complex-script
  fragments. `src/editor/export.ts` remains the emergency raster PDF fallback;
  force it globally with `SALTICUS_RASTER_PDF=1`.
- Document PDF generation runs in `src/editor/pdf-export-worker.ts` through
  the per-editor `DocPdfExportClient` (`src/editor/pdf-export-client.ts`). The
  worker owns a CPU-only `RunCache` (constructed with a null atlas), performs
  vector generation plus any raster fallback off the UI thread, and posts
  throttled phase/page progress. `src/editor/surface.ts` shows those events as
  a sticky toast with a progress bar and replaces it with the completion or
  failure toast. Transport/worker failure falls back to the prior main-thread
  exporter rather than losing the export, except when the surface is already
  being disposed. The worker is reused warm across exports and terminated with
  the editor surface; `SALTICUS_RASTER_PDF=1` still forces raster.
- Document context menus expose one direct `Export` row. It opens the
  editor's unified modal export dialog, whose footer carries the Copy and
  Save destinations. Options cover PNG/PDF format, A4/Letter,
  portrait/landscape, narrow/normal/wide margins, PNG scale, first-page
  title header, link annotations, and source/asset embedding. PDF vector/raster
  selection is not user-facing: vector is the normal path and raster remains
  the automatic or `SALTICUS_RASTER_PDF=1` fallback. PNG is continuous image
  output, so orientation and archival/link controls disable there; scale is
  PNG-only and disables for PDF. Geometry is centralized in
  `docExportGeometry` in `src/editor/export.ts`; keep vector and raster
  pagination on that shared geometry when adding options.
- Whiteboard PDF export uses `src/wb/pdf.ts`, not framebuffer capture: it
  reproduces runtime rough geometry through `src/wb/rough-geometry.ts`,
  embeds fonts/vector shapes/text/images, attaches selection-scoped source
  JSON plus deduplicated asset files, and falls back to the old raster capture
  only on catastrophic vector-export failure (or `SALTICUS_RASTER_PDF=1`).
  SVG remains the clean-geometry vector path in `src/wb/svg.ts`.
- PDFKit is isolated behind `src/pdf/core.ts`; register bytes through its
  virtual paths rather than passing host paths directly. Image and attachment
  registries dedupe by sha256. A visible asset normally exists once as an
  image XObject and once as an embedded-file stream — PDF object types do not
  safely allow one stream to serve both roles.
- Embedded diagram blocks (`kind: "diagram"`) are export architecture, not yet
  editor UX: a block can carry a frozen `snapshot` or reference a workspace
  whiteboard by `pageId`; document export clips/scales it into the text column
  through the shared whiteboard vector renderer and embeds its source/assets.
- `src/app/raster.ts` owns shared RGBA cropping and the legacy image-backed
  PDF writer. Whiteboard raster exports capture a native frame and crop
  tightly in buffer px (`logical rect * dpr`).
- Save actions write to the user Downloads directory via `src/app/downloads.ts`
  (XDG user dirs with a `~/Downloads` fallback; `xdg-user-dir` printing `$HOME`
  means "unconfigured", not a valid export destination). Diagram context menus
  offer whole-board actions on empty canvas and selection-scoped actions on
  selected nodes. Selection raster export uses `exportIds` to hide non-selected
  items for one clean frame while still passing the full item list into item
  rendering, preserving bound-arrow endpoint resolution without mutating or
  autosaving a temporary board.

## Plugin system

- Plugin platform lives in `src/plugins/core/` (manifest/permissions/host/
  loaders/RPC/registry/API namespaces); first-party plugins in
  `src/plugins/builtin/` (asset-library, music-library, mcp-server, cloud-sync) register
  statically in `src/plugins/builtin/index.ts` before `pluginHost.start()`.
- MCP is served by `src/mcp/server.ts` (NOT the engine harness): semantic doc
  tools + plugin tools namespaced `<pluginId>__<tool>`, real resources/prompts.
  MCP writes are gated by the `mcp.allowWrites` setting.
- Plugin nav sections render in the sidebar strip below the Search row;
  sidebar views are `plugin:<pluginId>:<sectionId>` strings. Plugin registry
  changes bump `store.pluginUiVersion` to invalidate chrome.
- The library service (`src/plugins/core/api/library.ts`) enforces provenance
  on every import — sourceUrl+accessedAt are mandatory; sidecars are written
  as `<file>.attribution.json` beside the item. Collection roots are
  per-plugin settings (`library.<col>.root`). Builtins default assets to
  `~/Assets` and music to the XDG Music directory or `~/Music`; custom roots
  are chosen through the plugins' `<plugin>__configure` MCP tool.
- Panels: `src/ui/plugin-panels.ts` implements the UiHostBridge — markup
  panels rewrite plugin `data-action`s into the namespaced `ppanel` verb;
  web panels expose their WebViewHandle as `.webView` on the panel handle.
- Music tagging is pure-TS ID3v2.3 (`src/plugins/builtin/music-library/tagging.ts`),
  MP3-only, best-effort — the sidecar is authoritative.


### Cloud sync plugin

- Implementation lives in `src/plugins/builtin/cloud-sync/`. `index.ts` owns
  configuration state, nav/wizards, scheduling, issue writeback, and MCP tools;
  `sync-engine.ts` is provider-independent three-way sync; `workspace.ts` is the
  workspace codec/manifest importer/exporter; `providers/` is only byte-file
  transport. `scripts/cloud-sync-smoke.ts` is the end-to-end MCP regression.
- Canonical remote format: docs are markdown, structured pages are versioned
  Salticus JSON with double extensions (`name.board.json` etc.), hierarchy and
  page ids live in `.salticus/workspace.json`, and whiteboard images are
  content-addressed `.salticus/assets/<sha24>.png`. Plain `.md` files in a git
  target are importable even without a manifest; arbitrary repository `.json`
  files are not sync content unless they follow the Salticus double-extension
  or manifest rules.
- Sync is a three-way baseline per target plus a scope fingerprint. Editing a
  target's provider location/account/space/repo invalidates the baseline so an
  empty new remote is not mistaken for mass deletion; an empty remote with a
  non-empty baseline is refused. Both-sided content edits choose the remote
  content for the main path but preserve the local bytes under
  `.salticus/conflicts/<timestamp>/`; if that conflict copy cannot be written,
  the local page is not overwritten and the old baseline remains for retry.
  Rename/move protection compares post-manifest export paths, and empty
  synthetic folder-index pages are pruned after remote deletions.
- Provider setup constraints:
  - git: configure the repository root plus `remotePath` as the synced
    subdirectory; optional clone/push remote URL. Finalize stages/commits only
    sync-touched paths (`git commit --only`) so unrelated staged user work is
    not swept into sync commits.
  - Google Drive/Dropbox/OneDrive: direct PKCE OAuth with a user-supplied
    public/desktop client id. Google and Microsoft permit runtime loopback
    ports (Microsoft registrations should use `http://localhost`). Dropbox
    requires exact redirect registration, so it binds fixed loopback port
    `53682`: register `http://127.0.0.1:53682/callback`. OAuth tokens and PATs
    go to the OS keychain when available, otherwise an in-memory session-only
    fallback; never persist them in plugin state or workspace files.
  - Proton Drive: uses the external `rclone` CLI and a user-configured rclone
    remote because Proton does not expose a simple public Drive API. Missing
    `rclone` is an explicit configuration error.
  - Confluence: page titles are human-readable, but canonical markdown/JSON
    bytes live in an attachment whose filename encodes the exact sync path and
    page version. The attachment is authoritative only when its encoded page
    version matches the current Confluence page version; edited/legacy pages
    are imported best-effort from storage HTML. Structured JSON/manifest data
    cannot be faithfully reconstructed without the exact attachment, and
    overlong attachment names fail explicitly.
  - OneDrive simple upload is only for small files; larger files use Graph
    upload sessions with 320 KiB-aligned chunks.
- Issue sync (`issues.ts`) supports GitHub, GitLab, and Jira. Cards carry
  `external` metadata with per-field remote hashes. Clean projections follow
  upstream content/state changes; locally edited or moved cards stay dirty
  while unrelated metadata still refreshes. Vanished upstream issues remove
  only clean projections. GitHub/GitLab have open/closed state only: movement
  between two non-done lanes is local organization, while done-like lanes
  close the issue. Jira lanes are status projections and movement attempts a
  matching transition. On a board attached to exactly one source, new local
  cards create upstream issues. Writebacks merge only external metadata into a
  freshly loaded board so slow network calls cannot overwrite concurrent user
  edits. Workspace sync can carry a board to another machine where the source
  id differs; projections are adopted by canonical upstream URL rather than
  duplicated.
- Jira list uses `/rest/api/3/search/jql` with bounded JQL, explicit fields,
  and repeated-token protection, falling back to legacy `startAt` search for
  older/self-hosted instances. Jira creation requires the JQL to contain
  `project=<KEY>`.
- Filtered kanban views (`src/board/views.ts`) are visibility-only projections
  over one backing card set. Filters combine query, tags, provider/source
  class, remote state, and assignee. Drag insertion indexes are interpreted in
  the visible projection while hidden cards keep backing order. Removing an
  issue source can either detach projected cards as local copies (default) or
  delete those projection cards; it never deletes upstream issues.
- Cloud-sync MCP tools are namespaced `cloud-sync__*` and write-capable tools
  call the host `mcp.allowWrites` gate. Useful tools: `status`, `sync_target`,
  `sync_issues`, `upsert_target`, `remove_target`, `upsert_issue_source`,
  `remove_issue_source`, `create_board_view`, and `delete_board_view`.
  `ui_nav` accepts structured `data`; sidebar markup serializes nav-node data
  through `data-nodedata`, so target/issue rows can open the correct edit menu.
