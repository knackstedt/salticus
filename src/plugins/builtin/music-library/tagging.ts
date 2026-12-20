// ============================================================================
// tagging.ts — best-effort pure-TypeScript audio metadata injection.
//
// Supports ID3v2.3 for MP3 (TIT2/TPE1/COMM frames, prepended or replaced).
// Other formats pass through untouched — the library sidecar always carries
// the authoritative attribution, so tagging is strictly best-effort. No
// native modules. Round-trip safety: unknown existing ID3 headers are
// stripped and replaced; files without ID3 get one prepended.
// ============================================================================

export interface AudioTags {
  title?: string;
  artist?: string;
  comment?: string;
}

function textFrame(id: string, text: string): Uint8Array {
  const enc = new TextEncoder();
  const body = new Uint8Array(1 + text.length * 2 + 2); // utf16 w/ BOM per frame? use latin-safe utf16be-free encoding: encoding byte 0x03 = utf8 (id3v2.4) — for v2.3 use 0x00 latin1-safe fallback
  // Use encoding byte 0x03 would be v2.4-only; v2.3 readers tolerate utf8 poorly.
  // Safer: encoding 0x00 (ISO-8859-1) with non-latin chars replaced.
  const latin = text.replace(/[^\x20-\xff]/g, "?");
  const payload = new Uint8Array(1 + latin.length);
  payload[0] = 0x00;
  for (let i = 0; i < latin.length; i++) payload[1 + i] = latin.charCodeAt(i) & 0xff;
  const frame = new Uint8Array(10 + payload.length);
  const dv = new DataView(frame.buffer);
  frame.set(enc.encode(id), 0);
  dv.setUint32(4, payload.length); // v2.3 frame sizes are plain uint32 (not syncsafe)
  frame.set(payload, 10);
  void body;
  return frame;
}

function syncsafe(n: number): Uint8Array {
  return new Uint8Array([(n >> 21) & 0x7f, (n >> 14) & 0x7f, (n >> 7) & 0x7f, n & 0x7f]);
}

/** Read the byte length of an existing ID3v2 header (0 when absent). */
function existingId3Length(bytes: Uint8Array): number {
  if (bytes.length < 10) return 0;
  if (bytes[0] !== 0x49 || bytes[1] !== 0x44 || bytes[2] !== 0x33) return 0; // "ID3"
  const size = ((bytes[6]! & 0x7f) << 21) | ((bytes[7]! & 0x7f) << 14) | ((bytes[8]! & 0x7f) << 7) | (bytes[9]! & 0x7f);
  return 10 + size;
}

export function buildId3v2(tags: AudioTags): Uint8Array {
  const frames: Uint8Array[] = [];
  if (tags.title) frames.push(textFrame("TIT2", tags.title));
  if (tags.artist) frames.push(textFrame("TPE1", tags.artist));
  if (tags.comment) frames.push(textFrame("COMM", tags.comment));
  const total = frames.reduce((n, f) => n + f.length, 0);
  const out = new Uint8Array(10 + total);
  const enc = new TextEncoder();
  out.set(enc.encode("ID3"), 0);
  out[3] = 3; out[4] = 0; out[5] = 0; // v2.3.0, no flags
  out.set(syncsafe(total), 6);
  let off = 10;
  frames.forEach((f) => { out.set(f, off); off += f.length; });
  return out;
}

/** Inject tags into an MP3 file in place. No-op for non-MP3 files. */
export async function tagAudioFile(path: string, tags: AudioTags): Promise<boolean> {
  if (!/\.mp3$/i.test(path)) return false;
  const f = Bun.file(path);
  if (!(await f.exists())) return false;
  const bytes = new Uint8Array(await f.arrayBuffer());
  const strip = existingId3Length(bytes);
  const header = buildId3v2(tags);
  const out = new Uint8Array(header.length + bytes.length - strip);
  out.set(header, 0);
  out.set(bytes.subarray(strip), header.length);
  await Bun.write(path, out);
  return true;
}
