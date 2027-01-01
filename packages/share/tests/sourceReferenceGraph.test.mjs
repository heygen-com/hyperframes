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

const byPath = (missing) => [...missing].sort((a, b) => (a.path < b.path ? -1 : 1));
const face = (src) => `<style>@font-face{font-family:A;${src}}</style>`;
// [markup, files named beside others for the same place, files named alone]
for (const [markup, beside, alone] of [
  ['<video><source src="a.webm"><source src="b.mp4"></video>', ["a.webm", "b.mp4"], []],
  [
    '<audio><source src="a.ogg"><track src="t.vtt"><source src="b.mp3"></audio>',
    ["a.ogg", "b.mp3"],
    ["t.vtt"],
  ],
  [
    '<video src="a.webm" poster="p.jpg"><source src="b.mp4"></video>',
    [],
    ["a.webm", "b.mp4", "p.jpg"],
  ],
  [
    '<video><source src="a.mov" type="video/quicktime"><source src="b.webm" media="(width>1px)"></video>',
    ["a.mov", "b.webm"],
    [],
  ],
  ['<video><source src="https://cdn.example/a.mp4"><source src="b.mp4"></video>', ["b.mp4"], []],
  [
    '<video><source src="a.mp4"></video><video><source src="b.mp4"></video>',
    [],
    ["a.mp4", "b.mp4"],
  ],
  ['<video><source src="a.mp4"><source src="a.mp4"></video>', [], ["a.mp4"]],
  [
    '<template><audio><source src="a.ogg"><source src="b.mp3"></audio></template>',
    ["a.ogg", "b.mp3"],
    [],
  ],
  ['<img src="a.png" srcset="b.png 2x">', ["a.png", "b.png"], []],
  ['<img srcset="a.png 1x, b.png 2x">', ["a.png", "b.png"], []],
  [
    '<picture><source srcset="a.avif"><img src="b.png"></picture><img src="c.png">',
    ["a.avif", "b.png"],
    ["c.png"],
  ],
  ['<video><source src="a.mp4"></video><img src="b.png">', [], ["a.mp4", "b.png"]],
  [face("src:url(a.woff2),url(b.woff)"), ["a.woff2", "b.woff"], []],
  [face('src:url(a.eot);src:url(b.woff2) format("woff2")'), ["a.eot", "b.woff2"], []],
  [face("src:local(Arial),url(a.woff)"), [], ["a.woff"]],
  [face('src:url(a.eot);src:url("a.eot?#iefix")'), [], ["a.eot"]],
  [face("src:url(a.woff)") + face("src:url(b.woff)"), [], ["a.woff", "b.woff"]],
  [
    '<video><source src="a.mp4"><source src="b.mp4"></video><video src="a.mp4"></video>',
    ["b.mp4"],
    ["a.mp4"],
  ],
]) {
  test(`every file that is not there is reported, and whether others are named beside it: ${markup}`, async () => {
    const index = page(markup);
    const all = [...beside, ...alone];
    const report = (gone) =>
      sorted(gone).map((path) => ({ path, alternative: beside.includes(path) }));
    for (const there of [[], ...all.map((path) => [path]), all]) {
      const files = Object.fromEntries(there.map((path) => [path, "1"]));
      const deps = await sourceGraph({ "index.html": index, ...files }).deps();
      assert.deepEqual(sorted(deps.needed), sorted(["index.html", ...there]));
      assert.deepEqual(byPath(deps.missing), report(all.filter((path) => !there.includes(path))));
      assert.equal(deps.opaque, false);
    }
  });
}

const strayBase = '<template><base href="other/"></template>';
for (const [name, before, base, folder] of [
  ["a template", strayBase, "", ""],
  ["a template, before the page's own", strayBase, '<base href="real/">', "real/"],
  [
    "a template in a video",
    "<video><template></video><base href=other/></template></video>",
    "",
    "",
  ],
  [
    "a template in a foreignObject",
    `<svg><foreignObject>${strayBase}</foreignObject></svg>`,
    "",
    "",
  ],
  [
    "a template in which another opens",
    '<template><template/></template><base href="other/"></template>',
    "",
    "",
  ],
  ["an SVG", '<svg><base href="other/"/></svg>', "", ""],
  [
    "a table's cell, and one loose in the table",
    '<table><tr><td><base href="other/"></td></tr><base href="real/"></table>',
    "",
    "real/",
  ],
  ["a select", '<select><base href="real/"></select>', '<base href="other/">', "real/"],
  [
    "nothing: a template in an SVG in a template",
    "<template><svg><template></svg></template>",
    '<base href="real/">',
    "real/",
  ],
  ["nothing: a template closed at once", "<svg><template/></svg>", '<base href="real/">', "real/"],
  [
    "nothing: raw text in an SVG",
    "<svg><style/></svg><style></style>",
    '<base href="real/">',
    "real/",
  ],
])
  test(`the page keeps its address with a <base> in ${name}`, async () => {
    const files = {
      "index.html": `${before}${base}<img src=".a.png"><link rel="stylesheet" href="a.css">`,
      [`${folder}.a.png`]: "picture",
      [`${folder}a.css`]: 'a{background:url(".b.png")}',
      [`${folder}.b.png`]: "picture",
    };
    const { needed, missing } = await sourceGraph(files).deps();
    assert.deepEqual([sorted(needed), missing], [Object.keys(files).sort(), []]);
    const shared = sourceGraph(files);
    await shared.run();
    assert.deepEqual(sorted(shared.walk.files.map(({ path }) => path)), Object.keys(files).sort());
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
  assert.deepEqual(byPath(deps.missing), [
    { path: "missing.woff2", alternative: true },
    { path: "scenes/missing.avif", alternative: true },
    { path: "scenes/missing.ogg", alternative: true },
  ]);
});

test("a local source for a video cannot cover a missing audio track", async () => {
  const { missing, missingGroups } = await sourceGraph({
    "index.html": page(
      '<video><source src="gone.webm"><source src="used.mp4"></video>' +
        '<audio><source src="missing.ogg"><source src="missing.wav"></audio>',
    ),
    "used.mp4": "video",
  }).deps();
  assert.deepEqual(missing, [
    { path: "gone.webm", alternative: true },
    { path: "missing.ogg", alternative: true },
    { path: "missing.wav", alternative: true },
  ]);
  assert.deepEqual(missingGroups, [
    { missing: ["gone.webm"], present: ["used.mp4"] },
    { missing: ["missing.ogg", "missing.wav"], present: [] },
  ]);
});

test("a missing path belongs to each picture that names it and separately to a poster", async () => {
  const { missing, missingGroups } = await sourceGraph({
    "index.html": page(
      '<picture><source srcset="ok.jpg, ./ok.jpg?x 2x"><img src="a.jpg"></picture>' +
        '<picture><source srcset="a.jpg, ./a.jpg 2x"><img src="b.jpg"></picture>' +
        '<video poster="a.jpg" src="ok.mp4"></video>',
    ),
    "ok.jpg": "image",
    "ok.mp4": "video",
  }).deps();
  assert.deepEqual(missing, [
    { path: "a.jpg", alternative: false },
    { path: "b.jpg", alternative: true },
  ]);
  assert.deepEqual(missingGroups, [
    { missing: ["a.jpg"], present: ["ok.jpg"] },
    { missing: ["a.jpg", "b.jpg"], present: [] },
    { missing: ["a.jpg"], present: [] },
  ]);
});

test("font faces list their own local files, excluding remote sources and installed fonts", async () => {
  const { missingGroups } = await sourceGraph({
    "index.html": page(
      face("src:url(ok.woff),url(a.woff2)") +
        face("src:local(A),url(a.woff2),url(https://example.org/b.woff)"),
    ),
    "ok.woff": "font",
  }).deps();
  assert.deepEqual(missingGroups, [
    { missing: ["a.woff2"], present: ["ok.woff"] },
    { missing: ["a.woff2"], present: [] },
  ]);
});

test("a mounted scene can use a root file that the same page in an iframe cannot", async () => {
  const graph = sourceGraph({
    "index.html": page(
      '<div data-composition-src="d/p.html"></div><iframe src="d/p.html"></iframe>',
    ),
    "d/p.html": '<video><source src="gone.webm"><source src="ok.mp4"></video>',
    "ok.mp4": "video",
  });
  const { missingGroups } = await graph.deps();
  assert.equal(graph.reads.get("d/p.html"), 1);
  assert.deepEqual(
    new Set(missingGroups),
    new Set([
      { missing: ["d/gone.webm"], present: ["ok.mp4"] },
      { missing: ["d/gone.webm", "d/ok.mp4"], present: [] },
    ]),
  );
});

test("a static import is required and a dynamic import is optional", async () => {
  const deps = await sourceGraph({
    "index.html": '<script type="module" src="main.js"></script>',
    "main.js": 'import "./gone-static.js"; import("./gone-dynamic.js");',
  }).deps();
  assert.deepEqual(deps.missing, [{ path: "gone-static.js", alternative: false }]);
  assert.deepEqual(deps.missingGroups, [{ missing: ["gone-static.js"], present: [] }]);
});

test("a file that is there reports its own missing files, also when only a dynamic import leads to it", async () => {
  const deps = await sourceGraph({
    "index.html": '<script type="module" src="main.js"></script>',
    "main.js": 'import("./there.js");',
    "there.js": 'import "./gone.js";',
  }).deps();
  assert.deepEqual(deps.missing, [{ path: "gone.js", alternative: false }]);
});

for (const src of ["./a.png", "a.png"])
  test(`a page in an iframe finds nothing beside the host page: ${src}`, async () => {
    const { missing } = await sourceGraph({
      "index.html": page('<iframe src="d/p.html">'),
      "d/p.html": `<img src="${src}">`,
      "a.png": "x",
    }).deps();
    assert.deepEqual(missing, [{ path: "d/a.png", alternative: false }]);
  });

for (const [name, html, alternative] of [
  ["one file written three ways has none beside it", '<img srcset="./a 1x, a?x 2x, %61#y 3x">', []],
  ["a font's file written two ways", "<style>@font-face{src:url(a),url('./a?#iefix')}</style>", []],
  [
    "an image in a div in a picture",
    "<picture><source srcset=b><div><img src=a></div></picture>",
    [],
  ],
  [
    "a video in an option",
    "<select><option><video><source src=a><source src=b></video></select>",
    ["a", "b"],
  ],
  ["a picture's sources end with it", "<picture><source srcset=b></picture><img src=a>", []],
  [
    "a script between two sources",
    "<video><source src=a><script></script><source src=b></video>",
    ["a", "b"],
  ],
  [
    "a comment that names a closing tag",
    "<video><source src=a><!--</video>--><source src=b></video>",
    ["a", "b"],
  ],
  [
    "a picture closed inside an SVG",
    "<picture><source srcset=b><svg></picture></svg><img src=a>",
    [],
  ],
  [
    "a closing tag in a template between two sources",
    "<video><source src=a><template></video></template><source src=b></video>",
    ["a", "b"],
  ],
  [
    "a template between two sources",
    "<picture><source srcset=a><template><template-x></template-x><img src=c></template><source srcset=b></picture>",
    ["a", "b"],
  ],
])
  test(`beside a missing file: ${name}`, async () => {
    const { missing } = await sourceGraph({ "index.html": page(html) }).deps();
    assert.ok(missing.some(({ path }) => path === "a"));
    assert.deepEqual(
      sorted(missing.filter((file) => file.alternative).map(({ path }) => path)),
      alternative,
    );
  });

test("a color-grading LUT is required and a variable LUT makes the graph opaque", async () => {
  const lut = await sourceGraph({
    "index.html": page(`<div data-color-grading='{"lut":{"src":"looks/warm.cube"}}'></div>`),
  }).deps();
  assert.deepEqual(lut.missing, [{ path: "looks/warm.cube", alternative: false }]);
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
  assert.deepEqual(missing, [{ path: "gone.html", alternative: false }]);
  assert.deepEqual(seen.sort(), ["extra.html", "index.html", "notes.txt"]);
});

test("a file of any src line of a font is reported when it is not there", async () => {
  const graph = sourceGraph({
    "index.html":
      '<style>@font-face{font-family:a;src:url(a.eot);src:url("a.eot?#iefix"),url(a.woff)}@font-face{font-family:b;src:url(a.woff);src:url(b.woff)}</style>',
    "a.woff": "a",
  });
  const { needed, missing } = await graph.deps();
  assert.ok(needed.has("a.woff"));
  assert.deepEqual(byPath(missing), [
    { path: "a.eot", alternative: true },
    { path: "b.woff", alternative: true },
  ]);
});
