// System clipboard access. The native platform clipboard (arboard) only
// reaches the X11 selection, and on Wayland sessions without X11↔Wayland
// bridging, copies made in Wayland-native apps are invisible to it (and
// ours never reach them). wl-clipboard covers the Wayland data device, so
// writes are mirrored to both sides and reads pick whichever side changed
// since our last write.

import { createLogger } from "@downdraft/engine/util/logger";
import { encodePNG } from "@downdraft/platform-native";
import { pathToFileURL } from "node:url";

const log = createLogger();

type NativeWindow = {
  getClipboardText?: () => string;
  setClipboardText?: (t: string) => void;
  setClipboardImage?: (width: number, height: number, rgba: Uint8Array) => boolean;
  setClipboardFile?: (path: string) => boolean;
};

function nw(): NativeWindow | undefined {
  return (globalThis as { __nativeWindow?: NativeWindow }).__nativeWindow;
}

let wlOk: boolean | null = null;
function wlBridge(): boolean {
  if (wlOk !== null) return wlOk;
  try {
    // No env gate: wl-paste/wl-copy exit non-zero when there is no Wayland
    // session anyway, and the app context may not expose process.env.
    wlOk = !!Bun.which("wl-copy") && !!Bun.which("wl-paste");
  } catch {
    wlOk = false;
  }
  return wlOk;
}

function wlPaste(type: string): string {
  try {
    const r = Bun.spawnSync(["timeout", "0.35s", "wl-paste", "-n", "-t", type], { stderr: "ignore" });
    return r.exitCode === 0 ? r.stdout.toString() : "";
  } catch {
    return "";
  }
}

let x11Ok: boolean | null = null;
function x11Paste(type: string): string {
  if (x11Ok === null) {
    try { x11Ok = !!Bun.which("xclip"); } catch { x11Ok = false; }
  }
  if (!x11Ok) return "";
  try {
    const r = Bun.spawnSync(["timeout", "0.35s", "xclip", "-selection", "clipboard", "-o", "-t", type], { stderr: "ignore" });
    return r.exitCode === 0 ? r.stdout.toString() : "";
  } catch {
    return "";
  }
}


/** wl-copy is a clipboard provider daemon: it intentionally keeps running
 *  after receiving its data. Never spawnSync it on the UI thread — doing so
 *  blocks input/MCP until some other clipboard owner replaces it. Fire it
 *  asynchronously and detach; the provider process is the point. */
function wlCopyAsync(args: string[], input: Uint8Array): boolean {
  try {
    const proc = Bun.spawn(["wl-copy", ...args], { stdin: "pipe", stdout: "ignore", stderr: "ignore" });
    const stdin = proc.stdin as { write(data: Uint8Array): unknown; end(): unknown } | undefined;
    stdin?.write(input);
    stdin?.end();
    (proc as { unref?: () => void }).unref?.();
    void proc.exited.catch(() => undefined);
    return true;
  } catch {
    return false;
  }
}

// Last text this process wrote. Lets clipboardGet() tell "changed
// externally since our write" apart from "still holds our copy".
let lastSet: string | null = null;

export function clipboardSet(text: string): void {
  lastSet = text;
  try { nw()?.setClipboardText?.(text); } catch (e) { log.warn("clipboard", `set failed: ${e}`); }
  if (!wlBridge()) return;
  wlCopyAsync([], new TextEncoder().encode(text));
}


/** Copy RGBA pixels as a real image clipboard offer (paste into chats and
 *  image editors). On Linux the native X11 backend encodes image/png; on
 *  Wayland mirror through wl-copy when available. */
export function clipboardSetImage(width: number, height: number, rgba: Uint8Array): boolean {
  if (width <= 0 || height <= 0 || rgba.length !== width * height * 4) return false;
  let ok = false;
  if (wlBridge() && process.env.WAYLAND_DISPLAY) {
    // Wayland clipboard MIME data is PNG-encoded; the native arboard API
    // performs the same conversion internally for X11.
    ok = wlCopyAsync(["-t", "image/png"], encodePNG(width, height, rgba)) || ok;
  }
  try { ok = nw()?.setClipboardImage?.(width, height, rgba) === true || ok; } catch { /* optional */ }
  if (!ok && wlBridge()) {
    ok = wlCopyAsync(["-t", "image/png"], encodePNG(width, height, rgba));
  }
  return ok;
}

/** Copy an exported file as a file object (paste into a file manager or an
 *  attachment target). This is distinct from copying the path as text. */
export function clipboardSetFile(path: string): boolean {
  let ok = false;
  try { ok = nw()?.setClipboardFile?.(path) === true; } catch { /* optional */ }
  if (!ok && wlBridge()) {
    const uri = `${pathToFileURL(path).href}\r\n`;
    ok = wlCopyAsync(["-t", "text/uri-list"], new TextEncoder().encode(uri));
  }
  return ok;
}

export interface ClipboardRead {
  /** text/plain content. */
  text: string;
  /** text/html content, when the clipboard offers it ("" otherwise). */
  html: string;
}

/** Read the clipboard: freshest text plus any text/html sibling from the
 *  same side. Apps that copy rich text offer html alongside the stripped
 *  plain text — callers that can use it should prefer `html`. */
export function clipboardGetRich(): ClipboardRead {
  let x11 = "";
  try { x11 = nw()?.getClipboardText?.() ?? ""; } catch { /* treat as empty */ }
  if (!wlBridge()) return { text: x11, html: x11Paste("text/html") };
  const wl = wlPaste("text");
  const wlh = wlPaste("text/html");
  if (wl && wl !== x11 && (!x11 || x11 === lastSet || wl !== lastSet)) {
    return { text: wl, html: wlh };
  }
  // The X11 side looks fresher — but an html-only Wayland offer (no
  // text/plain sibling) still wins over an empty or self-owned X11 side.
  if (!x11 || x11 === lastSet) {
    if (wlh) return { text: wl, html: wlh };
  }
  return { text: x11, html: x11Paste("text/html") };
}

export function clipboardGet(): string {
  return clipboardGetRich().text;
}
