import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

export interface XdgUserDirOptions {
  configHome?: string;
  useCommand?: boolean;
}

function parseUserDir(home: string, kind: string, configHome?: string): string | null {
  const cfg = configHome || process.env.XDG_CONFIG_HOME || join(home, ".config");
  const key = `XDG_${kind}_DIR=`;
  try {
    const text = readFileSync(join(cfg, "user-dirs.dirs"), "utf8");
    const line = text.split(/\r?\n/).find((l) => l.startsWith(key));
    if (!line) return null;
    let v = line.slice(key.length).trim().replace(/^"|"$/g, "");
    v = v.replaceAll("$HOME", home);
    return isAbsolute(v) ? v : join(home, v);
  } catch {
    return null;
  }
}

export function xdgUserDir(kind: string, home = homedir(), opts: XdgUserDirOptions = {}): string | null {
  let dir = "";
  if (opts.useCommand !== false) {
    try {
      dir = execFileSync("xdg-user-dir", [kind], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    } catch { /* xdg-user-dir is optional */ }
  }
  if (isAbsolute(dir) && dir !== home) return dir;
  const parsed = parseUserDir(home, kind, opts.configHome);
  return parsed && parsed !== home ? parsed : null;
}

export function assetsDir(home = homedir()): string {
  return join(home, "Assets");
}

export function musicDir(home = homedir(), opts: XdgUserDirOptions = {}): string {
  return xdgUserDir("MUSIC", home, opts) ?? join(home, "Music");
}
