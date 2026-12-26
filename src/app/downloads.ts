// User Downloads directory resolution. Honors XDG user dirs when available
// and falls back to ~/Downloads on non-XDG platforms.

import { existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { xdgUserDir } from "./user-dirs";

export function downloadsDir(): string {
  const home = homedir();
  const dir = xdgUserDir("DOWNLOAD", home) ?? join(home, "Downloads");
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  return dir;
}
