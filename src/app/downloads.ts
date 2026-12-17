// User Downloads directory resolution. Honors XDG user dirs when available
// and falls back to ~/Downloads on non-XDG platforms.

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

function parseUserDirs(home: string): string | null {
  const cfg = process.env.XDG_CONFIG_HOME || join(home, ".config");
  try {
    const text = readFileSync(join(cfg, "user-dirs.dirs"), "utf8");
    const line = text.split(/\r?\n/).find((l) => l.startsWith("XDG_DOWNLOAD_DIR="));
    if (!line) return null;
    let v = line.slice("XDG_DOWNLOAD_DIR=".length).trim().replace(/^"|"$/g, "");
    v = v.replaceAll("$HOME", home);
    return isAbsolute(v) ? v : join(home, v);
  } catch {
    return null;
  }
}

export function downloadsDir(): string {
  const home = homedir();
  let dir = "";
  try {
    dir = execFileSync("xdg-user-dir", ["DOWNLOAD"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch { /* xdg-user-dir is optional */ }
  // xdg-user-dir prints $HOME when no Download directory is configured;
  // that is a missing answer, not a request to export directly into home.
  if (!isAbsolute(dir) || dir === home) dir = parseUserDirs(home) ?? join(home, "Downloads");
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  return dir;
}
