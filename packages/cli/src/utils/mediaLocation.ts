import { crc32 } from "node:zlib";

/** Location metadata of photos and videos: finds it in the common places and blanks it, every other byte as it was. */

type Patch = { start: number; length: number; bytes?: Uint8Array };

// A broken file can state any length, so one file may cost no more than this, all told.
const MAX_READ_BYTES = 32 * 1024 * 1024;
const MAX_STEPS = 50_000;
const MAX_PATCHES = 200;
const MAX_DEPTH = 8;
const MAX_TOP_BOXES = 32;
const MAX_EXIF_BYTES = 1024 * 1024;
// A GPS table knows 32 fields; more entries, or a longer value, is a pointer into something else.
const MAX_GPS_ENTRIES = 64;
const MAX_GPS_VALUE_BYTES = 1024;

const PICTURE_BRANDS = new Set([
  "heic",
  "heix",
  "heim",
  "heis",
  "hevc",
  "hevx",
  "mif1",
  "msf1",
  "avif",
  "avis",
]);
const FILM_STARTS = new Set(["ftyp", "moov", "mdat"]);
const INDEX_BOXES = new Set(["moov", "udta", "meta"]);
const WORD_STARTS = new Set(["wide", "free", "skip"]);
const TYPE_BYTES: Record<number, number> = {
  1: 1,
  2: 1,
  3: 2,
  4: 4,
  5: 8,
  6: 1,
  7: 1,
  8: 2,
  9: 4,
  10: 8,
  11: 4,
  12: 8,
};
const GPS_TABLE = 0x8825;
const EXIF_TABLE = 0x8769;
const FREE = Uint8Array.from("free", (letter) => letter.charCodeAt(0));
const PNG_START = "\x89PNG\r\n\x1a\n";
const EXIF_MARK = "Exif\0\0";
const XMP_MARK = "http://ns.adobe.com/xap/1.0/\0";
const SAMSUNG_FILM = "MotionPhoto_Data";
const HEADERS = ["II*\0", "MM\0*"];

class Unreadable extends Error {}

/** One file: its bytes, what was found in it, and the one count of the work spent on it. */
class Look {
  patches: Patch[] = [];
  /** Something stood where a location belongs and could not be read. */
  puzzled = false;
  #steps = 0;
  #loaded = 0;
  readonly #file: Uint8Array;
  readonly size: number;

  constructor(file: Uint8Array) {
    this.#file = file;
    this.size = file.length;
  }

  load(start: number, end: number): Uint8Array {
    this.step();
    if (start < 0 || end < start || end > this.size) throw new Unreadable();
    this.weigh(end - start);
    return this.#file.subarray(start, end);
  }

  step() {
    if (++this.#steps > MAX_STEPS) throw new Unreadable();
  }

  /** Counts bytes that are gone through, loaded or not. */
  weigh(length: number) {
    this.#loaded += length;
    if (this.#loaded > MAX_READ_BYTES) throw new Unreadable();
  }

  cover(start: number, length: number, bytes?: Uint8Array) {
    if (this.patches.length >= MAX_PATCHES) throw new Unreadable();
    if (length > 0) this.patches.push({ start, length, ...(bytes && { bytes }) });
  }
}

const viewOf = (data: Uint8Array) => new DataView(data.buffer, data.byteOffset, data.byteLength);
const textAt = (data: Uint8Array, start: number, length: number) =>
  String.fromCharCode(...data.subarray(start, start + length));

/** The file without its location, the same bytes when it has none. `unread`: it is broken or past a limit, and what
 *  was found until then is blanked. */
export function withoutLocation(file: Buffer): { bytes: Buffer; unread: boolean } {
  const look = new Look(file);
  let unread = false;
  try {
    kindOf(file.subarray(0, 12))?.(look);
  } catch (error) {
    if (!(error instanceof Unreadable || error instanceof RangeError)) throw error;
    unread = true;
  }
  return { bytes: patched(file, look.patches), unread: unread || look.puzzled };
}

export function withoutLocations(files: ReadonlyMap<string, Buffer>): {
  files: Map<string, Buffer>;
  unread: string[];
} {
  const unread: string[] = [];
  const out = new Map<string, Buffer>();
  for (const [path, file] of files) {
    const copy = withoutLocation(file);
    if (copy.unread) unread.push(path);
    out.set(path, copy.bytes);
  }
  return { files: out, unread };
}

/** `data`, whose first byte is the file's byte `start`, with the patches laid over a copy. */
function patched(data: Uint8Array, patches: readonly Patch[], start = 0): Buffer {
  if (!patches.length) return Buffer.from(data.buffer, data.byteOffset, data.length);
  const out = Buffer.from(data);
  for (const patch of patches) {
    const at = patch.start - start;
    if (patch.bytes) out.set(patch.bytes, at);
    else out.fill(0, at, at + patch.length);
  }
  return out;
}

function kindOf(head: Uint8Array): ((look: Look) => void) | null {
  const start = textAt(head, 0, 12);
  if (start.startsWith("\xff\xd8\xff")) return inJpeg;
  if (start.startsWith(PNG_START)) return inPng;
  if (start.startsWith("RIFF") && start.endsWith("WEBP")) return inWebp;
  if (start.slice(4, 8) === "ftyp" && PICTURE_BRANDS.has(start.slice(8, 12))) return inHeic;
  return startsFilm(start) ? inFilm : null;
}

/** "let skip" and "The free" are text: those words count only behind a small length. */
function startsFilm(start: string): boolean {
  const kind = start.slice(4, 8);
  return FILM_STARTS.has(kind) || (WORD_STARTS.has(kind) && start.startsWith("\0"));
}

/** Every note stands in a segment before the picture itself; a motion photo's film stands behind it. */
// fallow-ignore-next-line complexity
function inJpeg(look: Look) {
  let film: number | undefined;
  for (let at = 2; at + 4 <= look.size; ) {
    const head = look.load(at, Math.min(at + 4 + XMP_MARK.length, look.size));
    // Readers skip fill bytes, and stray ones, up to the next segment.
    if (head[0] !== 0xff || head[1] === 0xff || head[1] === 0) {
      at += 1;
      continue;
    }
    if (head[1] === 0xda || head[1] === 0xd9) break;
    const end = at + 2 + viewOf(head).getUint16(2);
    if (end > look.size) throw new Unreadable();
    if (head[1] === 0xe1 && textAt(head, 4, 6) === EXIF_MARK) inExif(look, at + 4, end);
    if (head[1] === 0xe1 && textAt(head, 4, XMP_MARK.length) === XMP_MARK)
      film ??= filmLength(new TextDecoder("latin1").decode(look.load(at + 4, end)));
    at = end;
  }
  const start = film ? look.size - film : samsungFilm(look);
  if (start === undefined && film === undefined) return;
  if (!start || textAt(look.load(start, start + 8), 4, 4) !== "ftyp") throw new Unreadable();
  inFilm(look, start);
}

/** How far before the end of the file a motion photo's film starts, as Google's format writes it, old and new; 0 when
 *  it names a film and does not say where. Split, not matched as a whole, so a broken note stays quick to read. */
function filmLength(xmp: string): number | undefined {
  const item = xmp
    .split("<rdf:li")
    .find((part) => /Semantic\s*(?:=\s*["']|>)\s*MotionPhoto\b/.test(part));
  const length =
    /:Length\s*(?:=\s*["']|>)\s*(\d+)/.exec(item ?? "") ??
    /MicroVideoOffset\s*(?:=\s*["']|>)\s*(\d+)/.exec(xmp);
  if (length) return Number(length[1]);
  return item || /(?:MotionPhoto|MicroVideo)\s*(?:=\s*["']|>)\s*1/.test(xmp) ? 0 : undefined;
}

/** Older Samsung phones name the film only in their own list at the very end: how far before the list each part
 *  starts, and at that spot its name. */
function samsungFilm(look: Look): number | undefined {
  if (look.size < 20) return;
  const tail = look.load(look.size - 8, look.size);
  if (textAt(tail, 4, 4) !== "SEFT") return;
  const list = look.size - 8 - viewOf(tail).getUint32(0, true);
  const directory = look.load(list, look.size - 8);
  if (textAt(directory, 0, 4) !== "SEFH") throw new Unreadable();
  const entries = viewOf(directory);
  for (let at = 12; at + 12 <= entries.byteLength; at += 12) {
    const part = list - entries.getUint32(at + 4, true);
    const name = part + 8;
    const head = look.load(part, name + SAMSUNG_FILM.length);
    if (textAt(head, 8, SAMSUNG_FILM.length) === SAMSUNG_FILM) return name + SAMSUNG_FILM.length;
  }
}

function inPng(look: Look) {
  for (let at = 8; at + 12 <= look.size; ) {
    const head = look.load(at, at + 8);
    const end = at + 8 + viewOf(head).getUint32(0);
    const kind = textAt(head, 4, 4);
    if (kind === "eXIf") return inPngExif(look, at + 4, end);
    if (kind === "IEND") return;
    at = end + 4;
  }
  throw new Unreadable();
}

/** A PNG block has a checksum: a covered one needs its new one, or strict readers refuse the picture. */
function inPngExif(look: Look, kind: number, end: number) {
  if (end + 4 > look.size) throw new Unreadable();
  const before = look.patches.length;
  try {
    inExif(look, kind + 4, end);
    const patches = look.patches.slice(before);
    if (!patches.length) return;
    const checksum = new Uint8Array(4);
    viewOf(checksum).setUint32(0, crc32(patched(look.load(kind, end), patches, kind)));
    look.cover(end, 4, checksum);
  } catch (error) {
    // Half covered, it would keep a checksum that no longer fits.
    look.patches.length = before;
    throw error;
  }
}

function inWebp(look: Look) {
  for (let at = 12; at + 8 <= look.size; ) {
    const head = look.load(at, at + 8);
    const length = viewOf(head).getUint32(4, true);
    const end = at + 8 + length;
    if (end > look.size) throw new Unreadable();
    if (textAt(head, 0, 4) === "EXIF") inExif(look, at + 8, end);
    at = end + (length % 2);
  }
}

function inHeic(look: Look) {
  for (let at = 0, count = 0; at + 8 <= look.size; count += 1) {
    const box = topBox(look, at);
    if (count >= MAX_TOP_BOXES) throw new Unreadable();
    if (box.kind === "meta") inHeicIndex(look, box);
    // A motion photo's film.
    if (box.kind === "mpvd") inFilm(look, box.body);
    at = box.end;
  }
}

/** The index names the items by kind (`iinf`) and says where each lies (`iloc`). */
function inHeicIndex(look: Look, box: Box) {
  const data = look.load(box.start, box.end);
  const inside = [...boxesOf(look, data, box.start, box.body + 4, box.end)];
  const names = inside.find((child) => child.kind === "iinf");
  const places = inside.find((child) => child.kind === "iloc");
  const items = names ? exifItems(look, data, box.start, names) : new Set<number>();
  if (!items.size) return;
  if (!places) throw new Unreadable();
  const own = inside.find((child) => child.kind === "idat");
  const spots = itemPlaces(look, viewOf(data), places.body - box.start, items, own?.body);
  for (const [start, end] of spots) {
    const front = look.load(start, start + 4);
    // The note starts with how far its header stands behind, which some writers leave out.
    const plain = ["Exif", ...HEADERS].includes(textAt(front, 0, 4));
    inExif(look, plain ? start : start + 4 + viewOf(front).getUint32(0), end);
  }
}

// fallow-ignore-next-line complexity
function exifItems(look: Look, data: Uint8Array, base: number, names: Box): Set<number> {
  const items = new Set<number>();
  const view = viewOf(data);
  const wide = data[names.body - base] !== 0;
  for (const entry of boxesOf(look, data, base, names.body + 4 + (wide ? 4 : 2), names.end)) {
    const at = entry.body - base;
    if (entry.kind !== "infe" || (data[at] ?? 0) < 2) continue;
    const long = (data[at] ?? 0) > 2;
    if (textAt(data, at + (long ? 10 : 8), 4) === "Exif")
      items.add(long ? view.getUint32(at + 4) : view.getUint16(at + 4));
  }
  return items;
}

// fallow-ignore-next-line complexity
function* itemPlaces(
  look: Look,
  view: DataView,
  at: number,
  items: ReadonlySet<number>,
  own?: number,
): Generator<[number, number]> {
  const version = view.getUint8(at);
  const sizes = view.getUint16(at + 4);
  const [offsetSize, lengthSize, baseSize] = [sizes >> 12, (sizes >> 8) & 15, (sizes >> 4) & 15];
  const indexSize = version ? sizes & 15 : 0;
  const number = (from: number, size: number) => {
    if (size === 8) return Number(view.getBigUint64(from));
    return size === 4 ? view.getUint32(from) : 0;
  };
  const wide = version === 2;
  const count = wide ? view.getUint32(at + 6) : view.getUint16(at + 6);
  let next = at + (wide ? 10 : 8);
  for (let index = 0; index < count; index += 1) {
    look.step();
    const item = wide ? view.getUint32(next) : view.getUint16(next);
    next += wide ? 4 : 2;
    const method = version ? view.getUint16(next) & 15 : 0;
    next += version ? 4 : 2;
    const base = number(next, baseSize);
    const extents = view.getUint16(next + baseSize);
    next += baseSize + 2;
    const mine = items.has(item);
    // Method 1 counts from the index's own data box.
    const from = method === 1 ? own : method === 0 ? 0 : undefined;
    if (mine && (from === undefined || extents !== 1)) throw new Unreadable();
    if (mine && from !== undefined) {
      const start = from + base + number(next + indexSize, offsetSize);
      yield [start, start + number(next + indexSize + offsetSize, lengthSize)];
    }
    next += extents * (indexSize + offsetSize + lengthSize);
  }
}

/** Every offset counts from the block's header, which JPEG's own mark may precede, and may not leave the block. */
// fallow-ignore-next-line complexity
function inExif(look: Look, from: number, end: number) {
  if (end - from < 14) throw new Unreadable();
  const start = textAt(look.load(from, from + 6), 0, 6) === EXIF_MARK ? from + 6 : from;
  if (end - start > MAX_EXIF_BYTES) throw new Unreadable();
  const data = look.load(start, end);
  const mark = textAt(data, 0, 4);
  if (!HEADERS.includes(mark)) throw new Unreadable();
  const little = mark[0] === "I";
  const view = viewOf(data);
  const main = view.getUint32(4, little);
  const waiting = [main];
  const seen = new Set<number>();
  for (let table = waiting.pop(); table !== undefined; table = waiting.pop()) {
    look.step();
    if (table < 8 || table + 2 > data.length || seen.has(table)) continue;
    seen.add(table);
    const after = table + 2 + 12 * view.getUint16(table, little);
    if (after > data.length) {
      look.puzzled ||= table === main;
      continue;
    }
    for (let at = table + 2; at < after; at += 12) {
      look.step();
      const tag = view.getUint16(at, little);
      const value = view.getUint32(at + 8, little);
      if (tag === EXIF_TABLE) waiting.push(value);
      if (tag !== GPS_TABLE || seen.has(value)) continue;
      seen.add(value);
      coverGps(look, data, start, value, little);
    }
    if (after + 4 <= data.length) waiting.push(view.getUint32(after, little));
  }
}

/** The table becomes an empty one, and the values it keeps elsewhere in the block become zeros. */
// fallow-ignore-next-line complexity
function coverGps(look: Look, data: Uint8Array, base: number, table: number, little: boolean) {
  look.puzzled ||= table < 8 || table + 2 > data.length;
  if (table < 8 || table + 2 > data.length) return;
  const view = viewOf(data);
  const held = view.getUint16(table, little);
  const end = table + 2 + 12 * held;
  look.puzzled ||= held > MAX_GPS_ENTRIES || end > data.length;
  if (!held || held > MAX_GPS_ENTRIES || end > data.length) return;
  for (let at = table + 2; at < end; at += 12) {
    const length =
      (TYPE_BYTES[view.getUint16(at + 2, little)] ?? 0) * view.getUint32(at + 4, little);
    const value = view.getUint32(at + 8, little);
    look.puzzled ||= length > MAX_GPS_VALUE_BYTES;
    if (length > 4 && length <= MAX_GPS_VALUE_BYTES && value >= 8 && value + length <= data.length)
      look.cover(base + value, length);
  }
  look.cover(base + table, end - table);
}

type Box = { start: number; end: number; kind: string; body: number };

function boxAt(data: Uint8Array, at: number, base: number, end: number): Box {
  const view = viewOf(data);
  let length = view.getUint32(at);
  let body = base + at + 8;
  if (length === 1) {
    length = Number(view.getBigUint64(at + 8));
    body += 8;
  } else if (length === 0) length = end - base - at;
  const start = base + at;
  if (length < body - start || start + length > end) throw new Unreadable();
  return { start, end: start + length, kind: textAt(data, at + 4, 4), body };
}

const topBox = (look: Look, at: number) =>
  boxAt(look.load(at, Math.min(at + 16, look.size)), 0, at, look.size);

/** Only the index is read, never the picture or sound. `from`: where it starts behind a photo. */
function inFilm(look: Look, from = 0) {
  let indexed = false;
  for (let at = from, count = 0; at + 8 <= look.size; count += 1) {
    const box = topBox(look, at);
    if (indexed && box.kind === "moof") return;
    if (count >= MAX_TOP_BOXES) throw new Unreadable();
    if (INDEX_BOXES.has(box.kind)) inList(look, look.load(box.start, box.end), box.start, box, 0);
    indexed ||= box.kind === "moov";
    // What follows the film in a photo is the phone's own list, not boxes.
    if (indexed && from) return;
    at = box.end;
  }
}

function inList(look: Look, data: Uint8Array, base: number, list: Box, depth: number) {
  if (depth > MAX_DEPTH) throw new Unreadable();
  if (list.kind === "meta") {
    inNamedValues(look, data, base, list);
    return;
  }
  for (const box of boxesOf(look, data, base, list.body, list.end)) {
    if (box.kind === "\xa9xyz" || box.kind === "loci") free(look, box);
    else if (box.kind === "udta" || box.kind === "trak" || box.kind === "meta")
      inList(look, data, base, box, depth + 1);
  }
}

function* boxesOf(
  look: Look,
  data: Uint8Array,
  base: number,
  start: number,
  end: number,
): Generator<Box> {
  for (let at = start; at + 8 <= end; ) {
    look.step();
    // QuickTime may close a list with zeros.
    if (textAt(data, at - base, 8) === "\0".repeat(8)) return;
    const box = boxAt(data, at - base, base, end);
    yield box;
    at = box.end;
  }
}

/** QuickTime's named values: `keys` lists the names, and an `ilst` item's kind is its name's number. */
// fallow-ignore-next-line complexity
function inNamedValues(look: Look, data: Uint8Array, base: number, meta: Box) {
  // MP4's `meta` starts with four version bytes, QuickTime's with its first box.
  const plain = ["hdlr", "keys"].includes(textAt(data, meta.body - base + 4, 4));
  const inside = [...boxesOf(look, data, base, meta.body + (plain ? 0 : 4), meta.end)];
  const places = new Set<number>();
  for (const keys of inside.filter((box) => box.kind === "keys")) {
    let at = keys.body + 8;
    for (let number = 1; at + 8 <= keys.end; number += 1) {
      look.step();
      const length = viewOf(data).getUint32(at - base);
      if (length < 8 || at + length > keys.end) throw new Unreadable();
      if (
        textAt(data, at - base + 8, Math.min(length - 8, 256))
          .toLowerCase()
          .includes("location")
      )
        places.add(number);
      at += length;
    }
  }
  for (const list of inside.filter((box) => box.kind === "ilst")) {
    for (const item of boxesOf(look, data, base, list.body, list.end)) {
      if (item.kind === "\xa9xyz" || places.has(viewOf(data).getUint32(item.start - base + 4)))
        free(look, item);
    }
  }
}

/** An empty `free` box in its spot, which every reader skips. */
function free(look: Look, box: Box) {
  look.cover(box.start + 4, 4, FREE);
  look.cover(box.body, box.end - box.body);
}
