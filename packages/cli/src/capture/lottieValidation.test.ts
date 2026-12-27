import AdmZip from "adm-zip";
import { describe, expect, it } from "vitest";
import {
  MAX_LOTTIE_BYTES,
  plainLottieJson,
  readLottieArchive,
  validLottieJson,
} from "./lottieValidation.js";
import { preflightLottieArchive } from "./lottieArchivePreflight.js";

const animation = JSON.stringify({ w: 100, h: 100, fr: 30, ip: 0, op: 30, layers: [] });

function archive(path: string, content = animation): Buffer {
  const zip = new AdmZip();
  zip.addFile(path, Buffer.from(content));
  return zip.toBuffer();
}

describe("Lottie archive validation", () => {
  it("rejects one deeply segmented name before constructing adm-zip entries", () => {
    const bytes = archive(`a/${"x/".repeat(5000)}demo.json`);
    expect(preflightLottieArchive(bytes)).toBe(false);
    expect(readLottieArchive(bytes)).toBeNull();
  });
  it.each([0x06054b50, 0x06064b50, 0x07064b50])("rejects ambiguous footer marker %s", (marker) => {
    const bytes = archive("a/demo.json");
    const end = bytes.length - 22;
    const injected = Buffer.alloc(4);
    injected.writeUInt32LE(marker);
    const ambiguous = Buffer.concat([bytes.subarray(0, end), injected, bytes.subarray(end)]);
    expect(preflightLottieArchive(ambiguous)).toBe(false);
  });
  it("rejects excessive EOCD entry counts before entry materialization", () => {
    const bytes = archive("a/demo.json");
    const end = bytes.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
    bytes.writeUInt16LE(1000, end + 8);
    bytes.writeUInt16LE(1000, end + 10);
    expect(readLottieArchive(bytes)).toBeNull();
  });
  it.each(["a/demo.json", "animations/demo.json"])("preserves valid %s animation JSON", (path) => {
    expect(readLottieArchive(archive(path))).toBe(animation);
  });
  it("rejects corrupt archives and traversal names", () => {
    expect(readLottieArchive(Buffer.from("not a zip"))).toBeNull();
    expect(readLottieArchive(archive("animations/../demo.json"))).toBeNull();
  });
  it.each([0, MAX_LOTTIE_BYTES + 1])("rejects an unsafe declared expansion size %s", (size) => {
    const bytes = archive("a/demo.json");
    const central = bytes.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
    expect(central).toBeGreaterThan(0);
    bytes.writeUInt32LE(size, central + 24);
    expect(readLottieArchive(bytes)).toBeNull();
  });
});

describe("Lottie JSON validation", () => {
  it("accepts the supported animation shape", () => {
    expect(validLottieJson(animation)).toBe(true);
  });
  it.each([
    '{"w":100,"h":100,"layers":true}',
    '{"w":100000,"h":100000,"layers":[]}',
    '{"w":100,"h":100,"layers":[],"__proto__":{}}',
    '{"w":100,"h":100,"layers":[],"fr":1e999}',
    '{"w":100,"h":100,"layers":[true,null,"x"],"fr":30,"ip":0,"op":30}',
    '{"w":100,"h":100,"layers":[],"fr":5e-324,"ip":0,"op":10000000}',
    '{"w":100,"h":100,"layers":[],"assets":[{"layers":[false]}]}',
  ])("rejects invalid animation data %s", (source) => {
    expect(validLottieJson(source)).toBe(false);
  });
});

function plain(extra: Record<string, unknown>): unknown {
  const source = JSON.stringify({ w: 100, h: 100, fr: 30, ip: 0, op: 30, layers: [], ...extra });
  return JSON.parse(plainLottieJson(source) ?? "null");
}

describe("plain keyframe copy of an animation", () => {
  it("returns null for data the validator rejects", () => {
    expect(plainLottieJson('{"w":100,"h":100,"layers":true}')).toBeNull();
    expect(plainLottieJson("not json")).toBeNull();
  });
  it("returns an animation with nothing to drop unchanged", () => {
    expect(plainLottieJson(animation)).toBe(animation);
  });
  it("drops expression text from properties at any depth and keeps the keyframes", () => {
    const expression = "var $bm_rt; $bm_rt = time * 100;";
    const property = () => ({ a: 0, k: [10, 20], x: expression });
    const kept = { a: 0, k: [10, 20] };
    const text = [{ s: { t: "Hello" }, t: 0 }];
    const out = plain({
      layers: [
        { ty: 4, ks: { p: property(), o: { a: 0, k: 100, x: expression } } },
        { ty: 5, t: { d: { k: text, x: expression } } },
        {
          ty: 4,
          ef: [{ ef: [{ v: property() }] }],
          shapes: [{ ty: "gr", it: [{ s: property() }] }],
        },
      ],
      assets: [{ id: "comp_0", layers: [{ ty: 4, ks: { r: property() } }] }],
    });
    expect(JSON.stringify(out)).not.toContain("$bm_rt");
    expect(out).toMatchObject({
      layers: [
        { ty: 4, ks: { p: kept, o: { a: 0, k: 100 } } },
        { ty: 5, t: { d: { k: text } } },
        { ty: 4, ef: [{ ef: [{ v: kept }] }], shapes: [{ ty: "gr", it: [{ s: kept }] }] },
      ],
      assets: [{ id: "comp_0", layers: [{ ty: 4, ks: { r: kept } }] }],
    });
  });
  it.each([[["time * 100"]], [[1, "time"]], [[["time"]]], [true], [null]])(
    "drops an x a player would turn into expression text: %j",
    (x) => {
      const out = plain({ layers: [{ ty: 4, ks: { r: { a: 0, k: 5, x } } }] });
      expect(out).toMatchObject({ layers: [{ ty: 4, ks: { r: { a: 0, k: 5 } } }] });
      expect(JSON.stringify(out)).not.toContain('"x"');
    },
  );
  it("keeps an x that holds numbers or an object, wherever it sits", () => {
    const position = { s: 1, k: [0, 0], x: { a: 0, k: 5 }, y: { a: 0, k: 6 } };
    const eased = { a: 1, k: [{ t: 0, s: [0], o: { x: [0.3], y: [0] }, i: { x: 0.6, y: 1 } }] };
    const layers = [{ ty: 4, ks: { p: position, r: eased, o: { a: 0, k: 100, x: 7 } } }];
    expect(plain({ layers })).toMatchObject({ layers });
  });
  it("still drops an expression inside an x that is kept", () => {
    const position = { s: true, x: { a: 0, k: 5, x: "time" }, y: { a: 0, k: 6 } };
    const out = plain({ layers: [{ ty: 4, ks: { p: position } }] });
    expect(out).toMatchObject({ layers: [{ ks: { p: { s: true, x: { a: 0, k: 5 } } } }] });
    expect(JSON.stringify(out)).not.toContain("time");
  });
  it("drops the list of segment files, which capture does not save", () => {
    expect(JSON.stringify(plain({ segments: [{ time: 0.2 }] }))).not.toContain("segments");
  });
  it("empties every asset address that is not embedded data, and gives a data file an empty one", () => {
    const out = plain({
      assets: [
        { id: "image_0", w: 10, h: 10, u: "https://cdn.example/images/", p: "a.png", e: 0 },
        { id: "image_1", u: "", p: "https://cdn.example/b.png", e: 1 },
        { id: "image_2", u: "//cdn.example/", p: " data:image/png;base64,AA==" },
        { id: "audio_0", u: "https://cdn.example/", p: "a.mp3", t: 2 },
        { id: "data_0", u: "http://127.0.0.1:9/", p: "rows.json", t: 3 },
        { id: "only_u", u: "file:///etc/" },
      ],
    });
    const emptied = { u: "", p: "", e: 1 };
    expect(out).toMatchObject({
      assets: [
        { id: "image_0", w: 10, h: 10, ...emptied },
        { id: "image_1", ...emptied },
        { id: "image_2", ...emptied },
        { id: "audio_0", t: 2, ...emptied },
        { id: "data_0", t: 3, ...emptied, p: "data:application/json,{}" },
        { id: "only_u", ...emptied },
      ],
    });
  });
  it("keeps an embedded asset, with no folder put in front of it", () => {
    const data = "data:image/png;base64,iVBORw0KGgo=";
    const out = plain({
      assets: [
        { id: "image_0", u: "https://cdn.example/", p: data, e: 0 },
        { id: "image_1", p: "DATA:image/png;base64,AA==" },
        { id: "comp_0", layers: [] },
      ],
    });
    expect(out).toMatchObject({
      assets: [
        { id: "image_0", u: "", p: data, e: 1 },
        { id: "image_1", u: "", p: "DATA:image/png;base64,AA==", e: 1 },
        { id: "comp_0", layers: [] },
      ],
    });
  });
  it("gives every data file an empty one, whatever address it had", () => {
    const out = plain({
      assets: [
        { id: "data_0", t: 3, p: "data:text/html,<p>x</p>", e: 1 },
        { id: "data_1", t: 3 },
      ],
    });
    const empty = { t: 3, u: "", p: "data:application/json,{}", e: 1 };
    expect(out).toMatchObject({ assets: [empty, empty] });
  });
  it.each([
    [[{ p: { u: "", p: "http://127.0.0.1:9/a.png", e: 1 } }]],
    [{ 0: { p: { u: "http://127.0.0.1:9/", p: "a.png" } } }],
  ])("empties a slot address when the slots are %j", (slots) => {
    const out = plain({ assets: [{ id: "image_0", sid: "0", p: "" }], slots });
    expect(out).toMatchObject({ slots: { 0: { p: { u: "", p: "", e: 1 } } } });
  });
  it("empties an address a slot would put back onto its asset", () => {
    const data = "data:image/png;base64,iVBORw0KGgo=";
    const out = plain({
      assets: [{ id: "image_0", sid: "logo", u: "", p: data, e: 1 }],
      slots: {
        logo: { p: { u: "http://127.0.0.1:9/", p: "a.png", e: 0 } },
        badge: { p: { p: data } },
        tint: { p: { a: 0, k: [1, 0, 0] } },
        size: { p: 4 },
      },
    });
    expect(out).toMatchObject({
      slots: {
        logo: { p: { u: "", p: "", e: 1 } },
        badge: { p: { u: "", p: data, e: 1 } },
        tint: { p: { a: 0, k: [1, 0, 0] } },
        size: { p: 4 },
      },
    });
  });
  it("empties every font file address and keeps the font's names", () => {
    const names = { fName: "A", fFamily: "A", fStyle: "Regular" };
    const out = plain({
      fonts: {
        list: [
          { ...names, fPath: "https://cdn.example/a.css", origin: 1 },
          { ...names, fPath: "https://cdn.example/b.js", fOrigin: "t" },
          { ...names, fPath: "http://127.0.0.1:9/c.woff2", origin: 3 },
          names,
        ],
      },
    });
    expect(out).toMatchObject({
      fonts: {
        list: [
          { ...names, fPath: "", origin: 1 },
          { ...names, fPath: "", fOrigin: "t" },
          { ...names, fPath: "", origin: 3 },
          names,
        ],
      },
    });
  });
  it("saves a list a player would walk by index, but that is not an array, as empty", () => {
    const walked = {
      0: { u: "https://cdn.example/", p: "a.png", fPath: "https://a.example/f.css" },
      length: 1,
    };
    const out = plain({ assets: walked, fonts: { list: walked } });
    expect(out).toMatchObject({ assets: [], fonts: { list: [] } });
    expect(JSON.stringify(out)).not.toContain(".example");
  });
  it("leaves out list entries no player can load", () => {
    const out = plain({
      assets: [null, 1, "x", { id: "comp_0", layers: [] }],
      fonts: { list: [null, "x", { fName: "A" }] },
      slots: [1, { p: null }],
    });
    expect(out).toEqual(
      expect.objectContaining({
        assets: [{ id: "comp_0", layers: [] }],
        fonts: { list: [{ fName: "A" }] },
        slots: [1, { p: null }],
      }),
    );
    expect(plain({ fonts: [], slots: "x" })).toMatchObject({ fonts: [], slots: "x" });
  });
  it("leaves text under names no player runs or loads from: the stated limit", () => {
    const words = [{ s: { t: "time*100; https://a.example/x" } }];
    const layers = [
      { ty: 5, nm: "thisComp.layer(1)", t: { d: { k: words } } },
      {
        ty: 2,
        refId: "image_0",
        u: "https://a.example/",
        p: "a.png",
        fonts: { list: [{ fPath: "https://a.example/f.css" }] },
      },
    ];
    const markers = [{ cm: "https://a.example/", tm: 0, dr: 0 }];
    expect(plain({ layers, markers })).toMatchObject({ layers, markers });
  });
});
