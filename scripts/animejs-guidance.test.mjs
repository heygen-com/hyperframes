import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");

const guidance = [
  {
    path: "packages/core/src/runtime/adapters/animejs.ts",
    required: ["anime.animate", "anime.createTimeline"],
  },
];

// The `lib/` bundles stopped at 4.0.x; from 4.1 they live in `dist/bundles/`, and 5.0 has no `lib/`.
// Flags every `animejs…/lib/` URL (bare, a range, a tag) unless it pins 3.x or 4.0.x.
const LIB_BUNDLE_URL = /animejs(?:@([^/"'\s]*))?\/lib\//g;
const hasLibBundleFrom41 = (text) =>
  [...text.matchAll(LIB_BUNDLE_URL)].some(([, version]) => !/^(?:3|4\.0)\.\d/.test(version ?? ""));

function read(path) {
  return readFileSync(join(repoRoot, path), "utf8");
}

function fencedCode(source) {
  const normalized = source.replace(/^\s*\* ?/gm, "");
  return [...normalized.matchAll(/```[^\n]*\n([\s\S]*?)```/g)].map((match) => match[1]).join("\n");
}

for (const { path, required } of guidance) {
  test(`${path} uses Anime.js v4/v5 call sites in executable examples`, () => {
    const snippets = fencedCode(read(path));
    for (const call of required) {
      assert.match(snippets, new RegExp(`\\b${call.replace(".", "\\.")}\\s*\\(`));
    }
    assert.doesNotMatch(snippets, /\banime\s*\(\s*\{/);
    assert.doesNotMatch(snippets, /\banime\.timeline\s*\(/);
    assert.ok(!hasLibBundleFrom41(snippets), "4.1+ bundles live in dist/bundles/");
  });
}

test("the runtimes reference teaches Anime.js v4 and v5, never the v3 call sites", () => {
  const runtimes = read("skills/hyperframes/references/runtimes.md");
  assert.match(runtimes, /^\|\s*anime\.js[^|\n]*\bv4\b[^|\n]*\|/im, "a table row names v4");
  assert.match(runtimes, /^\|\s*anime\.js[^|\n]*\bv5\b[^|\n]*\|/im, "a table row names v5");
  assert.ok(!hasLibBundleFrom41(runtimes), "4.1+ bundles live in dist/bundles/");
  assert.doesNotMatch(runtimes, /\banime\s*\(\s*\{/);
  assert.doesNotMatch(runtimes, /\banime\.timeline\s*\(/);
});

test("the window anime global advertises the v4/v5 namespace API", () => {
  const source = read("packages/core/src/runtime/window.d.ts");
  const global = source.match(/\n\s*anime\?: \{([\s\S]*?)\n\s*\};/);
  assert.ok(global, "found Window.anime declaration");
  assert.match(global[1], /\banimate\??:\s*\(/);
  assert.match(global[1], /\bcreateTimeline\??:\s*\(/);
  assert.doesNotMatch(global[1], /^\s*\(params:/m);
  assert.doesNotMatch(global[1], /\btimeline\??:/);
});

test("the adapter's local anime global shape matches v4/v5 while retaining legacy discovery", () => {
  const source = read("packages/core/src/runtime/adapters/animejs.ts");
  const global = source.match(/interface AnimeGlobal \{([\s\S]*?)\n\}/);
  assert.ok(global, "found AnimeGlobal declaration");
  assert.match(global[1], /\banimate\??:\s*\(/);
  assert.match(global[1], /\bcreateTimeline\??:\s*\(/);
  assert.match(global[1], /\brunning\??:/);
  assert.doesNotMatch(global[1], /^\s*\(params:/m);
  assert.doesNotMatch(global[1], /\btimeline\??:/);
});
