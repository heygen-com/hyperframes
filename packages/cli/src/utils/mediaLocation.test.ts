import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join as joinPath } from "node:path";
import { crc32 } from "node:zlib";
import AdmZip from "adm-zip";
import { describe, expect, it } from "vitest";
import { blankLocation } from "./mediaLocation.js";
import {
  buildPublishFileMap,
  createPublishArchive,
  zipForPublishing,
  zipPublishFileMap,
} from "./publishProject.js";

/** The file after it was blanked; the one given stays as it is. */
const withoutLocation = (file: Buffer) => {
  const bytes = Buffer.from(file);
  return { unread: blankLocation(bytes), bytes };
};

const u16 = (value: number) => Buffer.from([value >> 8, value & 255]);
const u32 = (value: number, little = false) => {
  const out = Buffer.alloc(4);
  if (little) out.writeUInt32LE(value);
  else out.writeUInt32BE(value);
  return out;
};
const join = (...parts: (Buffer | string)[]) =>
  Buffer.concat(
    parts.map((part) => (typeof part === "string" ? Buffer.from(part, "latin1") : part)),
  );
const box = (kind: string, ...parts: (Buffer | string)[]) => {
  const body = join(...parts);
  return join(u32(8 + body.length), kind, body);
};
const PICTURE = Buffer.from(Array.from({ length: 4096 }, (_, index) => index % 251));

// 12° 34' 56" as a camera keeps it, an invented location.
const DEGREES = join(...[12, 1, 34, 1, 56, 1].map((value) => u32(value)));
const FILM_LOCATION = "+12.5822+098.7654/";

const entry = (tag: number, kind: number, count: number, value: number) =>
  join(u16(tag), u16(kind), u32(count), u32(value));
const table = (...entries: Buffer[]) => join(u16(entries.length), ...entries, u32(0));
/** A rotation and a pointer to the location table, whose latitude stands behind it. `gone`: as it should come out. */
const exif = (gone = false) =>
  join(
    "MM\0*",
    u32(8),
    table(entry(0x0112, 3, 1, 6 << 16), entry(0x8825, 4, 1, 38)),
    gone ? Buffer.alloc(18 + DEGREES.length) : join(table(entry(2, 5, 3, 56)), DEGREES),
  );

const jpeg = (block: Buffer) =>
  join("\xff\xd8\xff\xe1", u16(block.length + 8), "Exif\0\0", block, "\xff\xda", PICTURE);

const pngChunk = (kind: string, body: Buffer) =>
  join(u32(body.length), kind, body, u32(crc32(join(kind, body))));
const png = (block: Buffer) =>
  join(
    "\x89PNG\r\n\x1a\n",
    pngChunk("IHDR", Buffer.alloc(13)),
    pngChunk("IDAT", PICTURE),
    pngChunk("eXIf", block),
    pngChunk("IEND", Buffer.alloc(0)),
  );

const riffChunk = (kind: string, body: Buffer) => join(kind, u32(body.length, true), body);
const webp = (block: Buffer) =>
  riffChunk("RIFF", join("WEBP", riffChunk("ANMF", PICTURE), riffChunk("EXIF", block)));

const heic = (block: Buffer) => {
  const type = box("ftyp", "heic", u32(0), "mif1heic");
  const index = (at: number) =>
    box(
      "meta",
      u32(0),
      box("iinf", u32(0), u16(1), box("infe", "\x02\0\0\0", u16(1), u16(0), "Exif", "\0")),
      box("iloc", u32(0), u16(0x4400), u16(1), u16(1), u16(0), u16(1), u32(at), u32(block.length)),
    );
  const at = type.length + index(0).length + 8;
  return join(type, index(at), box("mdat", block, PICTURE));
};

const FILM_TYPE = box("ftyp", "qt  ", u32(0), "qt  ");
const mov = (gone = false) => {
  const place = gone
    ? box("free", Buffer.alloc(4 + FILM_LOCATION.length))
    : box("\xa9xyz", u16(FILM_LOCATION.length), u16(0), FILM_LOCATION);
  return join(FILM_TYPE, box("mdat", PICTURE), box("moov", box("udta", place)));
};
/** An iPhone keeps it under a name: `keys` lists the names, `ilst` the values by number. */
const namedMov = (gone = false) => {
  const names = ["com.apple.quicktime.make", "com.apple.quicktime.location.ISO6709"];
  const value = (number: number, text: string) =>
    box(u32(number).toString("latin1"), box("data", u32(1), u32(0), text));
  const place = gone
    ? box("free", Buffer.alloc(16 + FILM_LOCATION.length))
    : value(2, FILM_LOCATION);
  const meta = box(
    "meta",
    box("hdlr", Buffer.alloc(24)),
    box("keys", u32(0), u32(2), ...names.map((name) => box("mdta", name))),
    box("ilst", value(1, "MadeCam"), place),
  );
  return join(FILM_TYPE, box("moov", meta), box("mdat", PICTURE));
};
const BROKEN_FILM = join(FILM_TYPE, u32(1_000_000), "moov", PICTURE);

describe("withoutLocation", () => {
  it.each([
    ["JPEG", jpeg(exif()), jpeg(exif(true))],
    ["PNG, with a new checksum", png(exif()), png(exif(true))],
    ["animated WebP", webp(exif()), webp(exif(true))],
    ["HEIC", heic(exif()), heic(exif(true))],
    ["film", mov(), mov(true)],
    ["iPhone film", namedMov(), namedMov(true)],
  ])("blanks it in a %s and keeps every other byte", (_, before, after) => {
    expect(withoutLocation(before)).toEqual({ bytes: after, unread: false });
    expect(withoutLocation(after)).toEqual({ bytes: after, unread: false });
  });

  it("keeps a broken film and says it was not read", () => {
    expect(withoutLocation(BROKEN_FILM)).toEqual({ bytes: BROKEN_FILM, unread: true });
  });

  it("keeps any other file", () => {
    for (const text of ["", "GPS", "<html></html>", "let skip = 1;", "The free world"]) {
      const file = Buffer.from(text);
      expect(withoutLocation(file)).toEqual({ bytes: file, unread: false });
    }
  });

  it("blanks a film's value under any name that says location", () => {
    const named = (film: Buffer) =>
      Buffer.from(
        film.toString("latin1").replace("quicktime.location", "originalLocation.."),
        "latin1",
      );
    expect(withoutLocation(named(namedMov()))).toEqual({
      bytes: named(namedMov(true)),
      unread: false,
    });
  });

  it.each([1, 3, 4, 20])(
    "keeps a PNG that breaks off %i bytes into the end of its block",
    (cut) => {
      const whole = png(exif());
      const file = whole.subarray(0, whole.length - 12 - cut);
      expect(withoutLocation(file)).toEqual({ bytes: file, unread: true });
    },
  );

  it("keeps a PNG whose location fills every patch, so its checksum still fits", () => {
    // Each of 100 tables points to a location table of one long value: two patches each, none left for the checksum.
    const count = 100;
    const at = 8 + 2 + 12 * count + 4;
    const tables = Array.from({ length: count }, (_, i) => entry(0x8825, 4, 1, at + 42 * i));
    const places = tables.map((_, i) => join(table(entry(2, 5, 3, at + 42 * i + 18)), DEGREES));
    const file = png(join("MM\0*", u32(8), table(...tables), ...places));
    expect(withoutLocation(file)).toEqual({ bytes: file, unread: true });
  });

  it("finds it far behind the location in a PNG", () => {
    const long = (block: Buffer) =>
      join(
        png(block).subarray(0, -12),
        pngChunk("tEXt", Buffer.alloc(300_000)),
        png(block).subarray(-12),
      );
    expect(withoutLocation(long(exif()))).toEqual({ bytes: long(exif(true)), unread: false });
  });

  it("says so when it cannot follow the block", () => {
    const tooMany = exif();
    tooMany.writeUInt16BE(500, 8);
    const tooLong = exif();
    tooLong.writeUInt32BE(200, 44);
    for (const block of [tooMany, tooLong]) {
      expect(withoutLocation(jpeg(block)).unread).toBe(true);
    }
  });

  it("stops at a chain of empty tables", () => {
    const tables = Array.from({ length: 60_000 }, (_, at) => join(u16(0), u32(8 + 6 * (at + 1))));
    expect(withoutLocation(webp(join("MM\0*", u32(8), ...tables))).unread).toBe(true);
  });
});

describe("a motion photo", () => {
  const film = (gone = false) => mov(gone);
  const { length } = film();
  const xmp = (note: string) => {
    const body = join("http://ns.adobe.com/xap/1.0/\0", note);
    return join("\xff\xe1", u16(body.length + 2), body);
  };
  const item = (at: number) =>
    `<rdf:li><Container:Item Item:Semantic="Primary" Item:Length="0"/></rdf:li><rdf:li><Container:Item Item:Mime="video/mp4" Item:Semantic="MotionPhoto" Item:Length="${at}"/></rdf:li>`;
  const photo = (note: string, gone = false) => {
    const file = jpeg(exif(gone));
    return join(file.subarray(0, 2), xmp(note), file.subarray(2), "\xff\xd9");
  };
  const withFilm = (note: string) => (gone: boolean) => join(photo(note, gone), film(gone));
  const samsung = (gone: boolean) => {
    const part = join(u32(0), u32(16, true), "MotionPhoto_Data", film(gone));
    const list = join("SEFH", u32(106, true), u32(1, true), u32(0), u32(part.length, true));
    return join(photo("", gone), part, list, u32(part.length, true), u32(24, true), "SEFT");
  };

  it.each<[string, (gone: boolean) => Buffer]>([
    ["Pixel", withFilm(item(length))],
    ["older Pixel", withFilm(`<x GCamera:MicroVideoOffset="${length}"/>`)],
    [
      "single quotes and spaces",
      withFilm(item(length).replaceAll("=", " = ").replaceAll('"', "'")),
    ],
    ["older Samsung", samsung],
    ["HEIC", (gone) => join(heic(exif(gone)), box("mpvd", film(gone)))],
  ])("loses both locations and keeps every other byte: %s", (_, file) => {
    expect(withoutLocation(file(false))).toEqual({ bytes: file(true), unread: false });
  });

  it("loses a location that stands behind the film's index, in every layout", () => {
    const late = (gone: boolean, between = Buffer.alloc(0)) => {
      const place = gone
        ? box("free", Buffer.alloc(FILM_LOCATION.length))
        : box("\xa9xyz", FILM_LOCATION);
      return join(
        FILM_TYPE,
        box("moov", box("trak")),
        between,
        box("udta", place),
        box("mdat", PICTURE),
      );
    };
    const size = late(false).length;
    const list = join("SEFH", u32(106, true), u32(0), u32(12, true), "SEFT");
    for (const file of [
      (gone: boolean) => join(photo(item(size), gone), late(gone)),
      (gone: boolean) => join(photo(item(size + list.length), gone), late(gone), list),
      (gone: boolean) =>
        join(heic(exif(gone)), box("mpvd", late(gone, box("mpv2", u32(0)))), box("sefd", u32(0))),
    ]) {
      expect(withoutLocation(file(false))).toEqual({ bytes: file(true), unread: false });
    }
  });

  it("is counted when its film is not where the note says, or the note does not say where", () => {
    for (const note of [item(length - 1), item(9e9), 'GCamera:MotionPhoto="1"']) {
      expect(withoutLocation(withFilm(note)(false)).unread).toBe(true);
    }
    const damaged = samsung(false);
    damaged.writeUInt32LE(5, damaged.length - 8);
    expect(withoutLocation(damaged).unread).toBe(true);
  });

  it("reads a note made of unclosed tags quickly", () => {
    const note = '<a Semantic="MotionPhoto"'.repeat(2600);
    expect(withoutLocation(photo(note)).unread).toBe(true);
  });
});

describe("a sequence of pictures", () => {
  it.each(["avis", "msf1", "hevc", "hevx", "heis"])(
    "loses the location in its film index: %s",
    (brand) => {
      const file = (gone = false) => {
        const film = mov(gone);
        return join(box("ftyp", brand, u32(0), brand), film.subarray(FILM_TYPE.length));
      };
      expect(withoutLocation(file())).toEqual({ bytes: file(true), unread: false });
    },
  );

  it("loses it beside the index too, and is read whole however many pieces follow", () => {
    const front = join(box("ftyp", "avis", u32(0), "avis"), box("mdat", PICTURE));
    const place = (gone: boolean) =>
      box(
        "udta",
        gone ? box("free", Buffer.alloc(FILM_LOCATION.length)) : box("\xa9xyz", FILM_LOCATION),
      );
    const pieces = join(...Array.from({ length: 80 }, () => box("moof", u32(0))));
    for (const file of [
      (gone: boolean) => join(front, place(gone)),
      (gone: boolean) => join(front, box("moov", place(gone)), pieces),
    ]) {
      expect(withoutLocation(file(false))).toEqual({ bytes: file(true), unread: false });
    }
  });
});

describe("a published archive", () => {
  it("does not hold a video with a location twice", () => {
    const film = mov();
    const files = new Map([["film.mov", film]]);
    expect(zipForPublishing(files).locationUnread).toEqual([]);
    expect(files.get("film.mov")).toBe(film);
    expect(film).toEqual(mov(true));
  });

  it("leaves the location out, and the files on disk and a cloud render keep it", () => {
    const dir = mkdtempSync(joinPath(tmpdir(), "hf-media-location-"));
    try {
      const media = { "photo.jpg": jpeg(exif()), "film.mov": mov(), "broken.mov": BROKEN_FILM };
      writeFileSync(joinPath(dir, "index.html"), '<html><img src="photo.jpg"></html>');
      for (const [name, bytes] of Object.entries(media)) writeFileSync(joinPath(dir, name), bytes);

      const published = createPublishArchive(dir);
      const zip = new AdmZip(published.buffer);
      expect(zip.readFile("photo.jpg")).toEqual(jpeg(exif(true)));
      expect(zip.readFile("film.mov")).toEqual(mov(true));
      expect(zip.readFile("broken.mov")).toEqual(BROKEN_FILM);
      expect(published.locationUnread).toEqual(["broken.mov"]);

      const render = new AdmZip(zipPublishFileMap(buildPublishFileMap(dir)).buffer);
      for (const [name, bytes] of Object.entries(media)) {
        expect(readFileSync(joinPath(dir, name))).toEqual(bytes);
        expect(render.readFile(name)).toEqual(bytes);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
