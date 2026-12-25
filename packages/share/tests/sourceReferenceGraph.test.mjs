import assert from "node:assert/strict";
import { test } from "node:test";
import { createHash } from "node:crypto";
import { compositionDependencies } from "../src/compositionDependencies.mjs";
import { retainReferencedFiles } from "../src/sources/referencedFiles.mjs";

function sourceGraph(text) {
  const directoryEntries = new Map();
  const files = Object.entries(text).map(([path, content]) => {
    let parent = "";
    for (const name of path.split("/")) {
      if (!directoryEntries.has(parent)) directoryEntries.set(parent, new Set());
      directoryEntries.get(parent).add(name);
      parent = parent ? parent + "/" + name : name;
    }
    return {
      path,
      size: Buffer.byteLength(content),
      mtimeMs: 1,
      include_hidden: path.split("/").some((segment) => segment.startsWith(".")),
    };
  });
  const reads = new Map();
  async function openListed(_root, file) {
    reads.set(file.path, (reads.get(file.path) ?? 0) + 1);
    const bytes = Buffer.from(text[file.path]);
    return {
      read: async (target, offset, length, position) => ({
        bytesRead: bytes.copy(target, offset, position, position + length),
      }),
      stat: async () => ({ size: bytes.length, mtimeMs: 1 }),
      close: async () => {},
    };
  }
  const walk = { files, directoryEntries, problems: [] };
  const options = { roots: [], inspectSource: () => false, observe: () => {} };
  return {
    run: () => retainReferencedFiles("", walk, openListed),
    deps: (more = {}) => compositionDependencies("", walk, openListed, { ...options, ...more }),
    walk,
    reads,
  };
}

test("shared and cyclic scripts are scanned once and resolve media in each document context", async () => {
  const shared = 'import "./shared.js"; fetch(".icons/logo.png");';
  const graph = sourceGraph({
    "index.html":
      '<div data-composition-src="a/page.html"></div><div data-composition-src="b/page.html"></div>',
    "a/page.html": '<script type="module" src="../shared.js"></script>',
    "b/page.html": '<script type="module" src="../shared.js"></script>',
    "shared.js": shared,
    "a/.icons/logo.png": "first",
    "b/.icons/logo.png": "second",
    "b/.icons/other.png": "unreferenced",
  });
  const hashes = await graph.run();
  assert.deepEqual(graph.walk.problems, []);
  assert.deepEqual(
    graph.walk.files.filter((f) => f.include_hidden).map((f) => f.path),
    ["a/.icons/logo.png", "b/.icons/logo.png"],
  );
  assert.equal(graph.reads.get("shared.js"), 1);
  assert.equal(hashes.get("shared.js"), createHash("sha256").update(shared).digest("hex"));
});

test("the scan bounds cumulative reference expansions across document contexts", async () => {
  const pages = Array.from({ length: 320 }, (_, index) => "scenes/" + index + ".html");
  const graph = sourceGraph({
    "index.html": pages.map((page) => '<div data-composition-src="' + page + '"></div>').join(""),
    ...Object.fromEntries(pages.map((page) => [page, '<script src="../shared.js"></script>'])),
    "shared.js": Array.from({ length: 320 }, (_, i) => 'fetch("image-' + i + '.png");').join("\n"),
    "art/.icons/candidate.png": "candidate",
  });
  await graph.run();
  assert.deepEqual(graph.walk.problems, [{ path: "shared.js", problem: "unreadable" }]);
  assert.equal(graph.reads.get("shared.js"), 1);
});

test("literal FontFace sources resolve against the loading document", async () => {
  const graph = sourceGraph({
    "index.html": '<script src="scripts/load.js"></script>',
    "scripts/load.js": 'new FontFace("Brand", "local(Brand), url(.fonts/Brand.woff2)");',
    ".fonts/Brand.woff2": "used font",
    "scripts/.fonts/Brand.woff2": "unused sibling",
  });
  await graph.run();
  assert.deepEqual(graph.walk.problems, []);
  assert.deepEqual(
    graph.walk.files.filter((file) => file.include_hidden).map((file) => file.path),
    [".fonts/Brand.woff2"],
  );
});

test("a remote document base does not select a matching local asset", async () => {
  const graph = sourceGraph({
    "index.html": '<base href="https://static.example.test/"><img src="art/.icons/logo.png">',
    "art/.icons/logo.png": "local logo",
  });
  await graph.run();
  assert.deepEqual(graph.walk.problems, []);
  assert.deepEqual(
    graph.walk.files.map((file) => file.path),
    ["index.html"],
  );
});

test("an encoded separator cannot select a hidden folder", async () => {
  const graph = sourceGraph({
    "index.html": '<img src="art%2f.icons/logo.png"><img src="art/.icons/used%20logo.png">',
    "art/.icons/logo.png": "unused logo",
    "art/.icons/used logo.png": "used logo",
  });
  await graph.run();
  assert.deepEqual(graph.walk.problems, []);
  assert.deepEqual(
    graph.walk.files.map((file) => file.path),
    ["index.html", "art/.icons/used logo.png"],
  );
});

const page = (body) => '<main data-composition-id="film">' + body + "</main>";
const sorted = (paths) => [...paths].sort();

for (const [name, markup, first, second] of [
  [
    "font",
    "<style>@font-face{font-family:D;src:url(a.woff2),url(b.woff)}</style>",
    "a.woff2",
    "b.woff",
  ],
]) {
  test(`dependencies keep each present ${name} alternative and list all only when none is present`, async () => {
    const index = page(markup);
    const both = await sourceGraph({
      "index.html": index,
      [first]: "1",
      [second]: "2",
      "x.mov": "x",
    }).deps();
    assert.deepEqual(sorted(both.needed), sorted(["index.html", first, second]));
    assert.deepEqual(sorted(both.missing), []);
    const one = await sourceGraph({ "index.html": index, [second]: "2" }).deps();
    assert.deepEqual(sorted(one.needed), sorted(["index.html", second]));
    assert.deepEqual(sorted(one.missing), []);
    const none = await sourceGraph({ "index.html": index }).deps();
    assert.deepEqual(sorted(none.missing), sorted([first, second]));
  });
}

test("of a media element's sources only the one an export reads is required", async () => {
  const remote = '<source src="https://cdn.example/a.mp4">';
  const list = '<source><source src="b.webm"><source src="c.mp4">';
  const missing = async (markup, there = {}) =>
    sorted((await sourceGraph({ "index.html": page(markup), ...there }).deps()).missing);
  for (const tag of ["video", "audio"]) {
    const markup = `<${tag}>${list}</${tag}>`;
    assert.deepEqual(await missing(markup, { "c.mp4": "1" }), ["b.webm"]);
    assert.deepEqual(await missing(markup, { "b.webm": "1" }), []);
    assert.deepEqual(await missing(`<${tag}>${remote}${list}</${tag}>`), []);
    assert.deepEqual(await missing(`<${tag} src="own.mp4">${list}</${tag}>`), ["own.mp4"]);
    const all = { "b.webm": "1", "c.mp4": "1" };
    const { needed } = await sourceGraph({ "index.html": page(markup), ...all }).deps();
    assert.deepEqual(sorted(needed), ["b.webm", "c.mp4", "index.html"]);
  }
});

// A browser picks one of these and shows a broken image when that file is not there.
for (const markup of [
  '<img src="a.png" srcset="b.png 2x">',
  '<img srcset="a.png 1x, b.png 2x">',
  '<picture><source srcset="a.png"><img src="b.png"></picture>',
  '<picture><source srcset="a.png 1x, b.png 2x"></picture>',
]) {
  test(`each missing candidate of an image is reported: ${markup}`, async () => {
    const index = page(markup);
    for (const [there, gone] of [
      ["a.png", "b.png"],
      ["b.png", "a.png"],
    ]) {
      const deps = await sourceGraph({ "index.html": index, [there]: "1" }).deps();
      assert.deepEqual(sorted(deps.needed), sorted(["index.html", there]));
      assert.deepEqual(sorted(deps.missing), [gone]);
    }
  });
}

test("one satisfied group never covers another element, a poster or a second font", async () => {
  const markup =
    '<video poster="still.jpg"><source src="gone.webm"><source src="used.mp4"></video>' +
    '<img src="lone.png">' +
    "<style>@font-face{font-family:A;src:url(a.woff),url(used.woff)}" +
    "@font-face{font-family:B;src:url(b.woff),url(b.woff2)}</style>";
  const deps = await sourceGraph({
    "index.html": page(markup),
    "used.mp4": "video",
    "used.woff": "font",
  }).deps();
  assert.deepEqual(sorted(deps.missing), [
    "b.woff",
    "b.woff2",
    "gone.webm",
    "lone.png",
    "still.jpg",
  ]);
  assert.equal(deps.opaque, false);
});

test("a local() font or an external source satisfies its list", async () => {
  const deps = await sourceGraph({
    "index.html": page(
      "<style>@font-face{font-family:A;src:local(Arial),url(a.woff)}</style>" +
        '<video><source src="https://cdn.example/clip.mp4"></video>',
    ),
  }).deps();
  assert.deepEqual(sorted(deps.missing), []);
});

test("nested template media, a mounted picture and stylesheet fonts keep transitive files", async () => {
  const used = {
    "index.html": page('<div data-composition-src="scenes/scene.html"></div>'),
    "scenes/scene.html":
      '<template><audio><source src="missing.ogg"><source src="sound.wav"></audio></template>' +
      '<picture><source srcset="missing.avif"><img src="logo.svg"></picture>' +
      '<link rel="stylesheet" href="./look.css">',
    "scenes/sound.wav": "audio",
    "scenes/logo.svg": '<svg><image href="./texture.png"/></svg>',
    "scenes/texture.png": "texture",
    "scenes/look.css": "@font-face{font-family:T;src:url(../missing.woff2),url(../title.woff)}",
    "title.woff": "font",
  };
  const deps = await sourceGraph({ ...used, "unused.wav": "unused" }).deps();
  assert.deepEqual(sorted(deps.needed), Object.keys(used).sort());
  assert.deepEqual(sorted(deps.missing), ["scenes/missing.avif", "scenes/missing.ogg"]);
});

test("a static import is required and a dynamic import is optional", async () => {
  const deps = await sourceGraph({
    "index.html": '<script type="module" src="main.js"></script>',
    "main.js": 'import "./gone-static.js"; import("./gone-dynamic.js");',
  }).deps();
  assert.deepEqual(sorted(deps.missing), ["gone-static.js"]);
});

test("a color-grading LUT is required and a variable LUT makes the graph opaque", async () => {
  const lut = await sourceGraph({
    "index.html": page(`<div data-color-grading='{"lut":{"src":"looks/warm.cube"}}'></div>`),
  }).deps();
  assert.deepEqual(sorted(lut.missing), ["looks/warm.cube"]);
  const dynamic = await sourceGraph({
    "index.html": page(`<div data-color-grading='{"lut":"\${look.lut}"}'></div>`),
  }).deps();
  assert.equal(dynamic.opaque, true);
});

test("a host adds roots, more files to read, and sees each source read", async () => {
  const seen = [];
  const graph = sourceGraph({
    "index.html": "<p>film</p>",
    "extra.html": '<img src="a.png"><script src="notes.txt"></script>',
    "notes.txt": 'fetch("b.json")',
    "a.png": "a",
    "b.json": "{}",
  });
  assert.deepEqual([...(await graph.deps()).needed], ["index.html"]);
  const { needed, missing } = await graph.deps({
    roots: new Set(["extra.html", "gone.html"]).values(),
    inspectSource: (path) => path === "notes.txt",
    observe: (path) => seen.push(path),
  });
  assert.deepEqual([...needed].sort(), ["a.png", "extra.html", "index.html", "notes.txt"]);
  assert.deepEqual([...missing], ["gone.html"]);
  assert.deepEqual(seen.sort(), ["extra.html", "index.html", "notes.txt"]);
});

test("only the last src line of a font can miss a file", async () => {
  const graph = sourceGraph({
    "index.html":
      '<style>@font-face{font-family:a;src:url(a.eot);src:url("a.eot?#iefix"),url(a.woff)}@font-face{font-family:b;src:url(a.woff);src:url(b.woff)}</style>',
    "a.woff": "a",
  });
  const { needed, missing } = await graph.deps();
  assert.ok(needed.has("a.woff"));
  assert.deepEqual([...missing], ["b.woff"]);
});
