import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, extname, join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { fileURLToPath } from "node:url";
import { brotliDecompressSync } from "node:zlib";
import { MIN_CLI_VERSION, cliScripts, parseStableRelease, resolveCliSpecifier } from "./cli-spec.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const skillRoot = join(here, "..");
const fontsDir = join(skillRoot, "assets", "fonts");

// Known WOFF2 table tags (W3C WOFF2 Table 1)
const KNOWN_TAGS = [
  "cmap", "head", "hhea", "hmtx", "maxp", "name", "OS/2", "post",
  "cvt ", "fpgm", "glyf", "loca", "prep", "CFF ", "VORG", "EBDT",
  "EBLC", "gasp", "hdmx", "kern", "LTSH", "PCLT", "VDMX", "vhea",
  "vmtx", "BASE", "GDEF", "GPOS", "GSUB", "EBSC", "JSTF", "MATH",
  "CBDT", "CBLC", "COLR", "CPAL", "SVG ", "sbix", "acnt", "avar",
  "bdat", "bloc", "bsln", "cvar", "fdsc", "feat", "fmtx", "fvar",
  "gvar", "hsty", "just", "lcar", "mort", "morx", "opbd", "prop",
  "trak", "Zapf", "Silf", "Glat", "Gloc", "Feat", "Sill",
];

function readBase128(buf, start) {
  let value = 0;
  let offset = start;
  for (let i = 0; i < 5; i++) {
    const byte = buf[offset++];
    value = (value << 7) | (byte & 0x7f);
    if ((byte & 0x80) === 0) return [value, offset];
  }
  throw new Error("Invalid WOFF2 UIntBase128");
}

function readWoff2Tables(buf) {
  assert.equal(buf.toString("ascii", 0, 4), "wOF2");
  const numTables = buf.readUInt16BE(12);
  let offset = 48;
  let streamOffset = 0;
  const tables = [];
  for (let i = 0; i < numTables; i++) {
    const flags = buf[offset++];
    const tagIndex = flags & 0x3f;
    const tag = tagIndex === 63 ? buf.toString("ascii", offset, (offset += 4)) : KNOWN_TAGS[tagIndex];
    const [origLen, afterOrig] = readBase128(buf, offset);
    offset = afterOrig;
    const transformVer = (flags >> 6) & 0x03;
    const hasTransform = tag === "glyf" || tag === "loca" ? transformVer !== 3 : transformVer !== 0;
    let transformLen = origLen;
    if (hasTransform) [transformLen, offset] = readBase128(buf, offset);
    tables.push({ tag, streamOffset, transformLen });
    streamOffset += transformLen;
  }
  return { tables, dataOffset: offset, compressedSize: buf.readUInt32BE(20) };
}

function addFormat4CodePoints(cmap, subOff, codePoints) {
  const segCount = cmap.readUInt16BE(subOff + 6) / 2;
  const endOff = subOff + 14;
  const startOff = endOff + segCount * 2 + 2;
  const deltaOff = startOff + segCount * 2;
  const rangeOff = deltaOff + segCount * 2;
  for (let s = 0; s < segCount; s++) {
    const end = cmap.readUInt16BE(endOff + s * 2);
    const start = cmap.readUInt16BE(startOff + s * 2);
    if (start === 0xffff) continue;
    const delta = cmap.readInt16BE(deltaOff + s * 2);
    const ro = cmap.readUInt16BE(rangeOff + s * 2);
    for (let cp = start; cp <= end; cp++) {
      const rawGid = ro === 0 ? cp : cmap.readUInt16BE(rangeOff + s * 2 + ro + (cp - start) * 2);
      const gid = rawGid === 0 ? 0 : (rawGid + delta) & 0xffff;
      if (gid !== 0) codePoints.add(cp);
    }
  }
}

function addFormat12CodePoints(cmap, subOff, codePoints) {
  const numGroups = cmap.readUInt32BE(subOff + 12);
  for (let g = 0; g < numGroups; g++) {
    const base = subOff + 16 + g * 12;
    const start = cmap.readUInt32BE(base);
    const end = cmap.readUInt32BE(base + 4);
    for (let cp = start; cp <= end; cp++) codePoints.add(cp);
  }
}

function woff2CodePoints(filePath) {
  const buf = readFileSync(filePath);
  const { tables, dataOffset, compressedSize } = readWoff2Tables(buf);
  const raw = brotliDecompressSync(buf.subarray(dataOffset, dataOffset + compressedSize));
  const cmapEntry = tables.find((t) => t.tag === "cmap");
  assert.ok(cmapEntry, `Missing cmap table in ${filePath}`);
  const cmap = raw.subarray(cmapEntry.streamOffset, cmapEntry.streamOffset + cmapEntry.transformLen);
  const numSubtables = cmap.readUInt16BE(2);
  const codePoints = new Set();
  for (let i = 0; i < numSubtables; i++) {
    const subOff = cmap.readUInt32BE(4 + i * 8 + 4);
    const format = cmap.readUInt16BE(subOff);
    if (format === 4) addFormat4CodePoints(cmap, subOff, codePoints);
    if (format === 12) addFormat12CodePoints(cmap, subOff, codePoints);
  }
  return codePoints;
}

const SKIP_TAGS = ["script", "style", "title", "desc"];
const NAMED_ENTITIES = { nbsp: " ", amp: "&", lt: "<", gt: ">", quot: '"' };

function decodeEntity(match, named, hex, dec) {
  if (named) return NAMED_ENTITIES[named] ?? match;
  const cp = hex ? Number.parseInt(hex, 16) : Number.parseInt(dec, 10);
  return Number.isFinite(cp) && cp <= 0x10ffff ? String.fromCodePoint(cp) : match;
}

function visibleTextFromHtml(html) {
  const lower = html.toLowerCase();
  const chunks = [];
  let i = 0;
  while (i < html.length) {
    const open = html.indexOf("<", i);
    if (open === -1) {
      chunks.push(html.slice(i));
      break;
    }
    if (open > i) chunks.push(html.slice(i, open));
    const close = html.indexOf(">", open + 1);
    if (close === -1) break;
    const tagHead = lower.slice(open + 1, close).trimStart();
    const skip = SKIP_TAGS.find((t) => tagHead.startsWith(t) && /^[\s/>]/.test(tagHead.slice(t.length) || " "));
    if (skip && !tagHead.endsWith("/")) {
      const endTag = lower.indexOf(`</${skip}`, close + 1);
      if (endTag === -1) break;
      const endClose = html.indexOf(">", endTag + skip.length + 2);
      i = endClose === -1 ? html.length : endClose + 1;
    } else {
      i = close + 1;
    }
  }
  return chunks.join(" ").replace(/&(?:(nbsp|amp|lt|gt|quot)|#x([0-9a-fA-F]+)|#(\d+));/g, decodeEntity);
}

function seedHostedCache(cacheRoot) {
  const manifest = JSON.parse(readFileSync(join(skillRoot, "assets", "hosted.json"), "utf8"));
  const dir = join(cacheRoot, "agent-wrapped");
  mkdirSync(dir, { recursive: true });
  for (const item of manifest.files) {
    writeFileSync(join(dir, item.sha256 + extname(item.path)), Buffer.alloc(1));
  }
}

let tempRoot;

beforeEach(() => {
  tempRoot = mkdtempSync(join(tmpdir(), "agent-wrapped-test-"));
  seedHostedCache(join(tempRoot, "cache"));
});

afterEach(() => {
  rmSync(tempRoot, { recursive: true, force: true });
});

function runBuild(storyPath, outDir, extraArgs = [], extraEnv = {}) {
  const res = spawnSync(process.execPath, [join(here, "build.mjs"), storyPath, outDir, ...extraArgs], {
    encoding: "utf8",
    env: {
      ...process.env,
      HYPERFRAMES_CACHE_DIR: join(tempRoot, "cache"),
      ...extraEnv,
    },
  });
  assert.equal(res.status, 0, `build.mjs failed:\n${res.stdout}\n${res.stderr}`);
  return outDir;
}

test("every visible glyph emitted across all surfaces exists in the bundled fallback fonts", () => {
  const bundled = [
    ["sans.woff2", woff2CodePoints(join(fontsDir, "sans.woff2"))],
    ["source-serif-4.woff2", woff2CodePoints(join(fontsDir, "source-serif-4.woff2"))],
    ["serif-italic.woff2", woff2CodePoints(join(skillRoot, "assets", "claude", "serif-italic.woff2"))],
    ["ibm-plex-mono.woff2", woff2CodePoints(join(fontsDir, "ibm-plex-mono.woff2"))],
  ];
  const surfaces = [
    ["claude", join(skillRoot, "references", "claude.json")],
    ["agent", join(skillRoot, "references", "demo.json")],
    ["codex", join(skillRoot, "references", "demo.json")],
    ["chatgpt", join(skillRoot, "references", "demo.json")],
  ];
  const missing = [];
  for (const [surface, story] of surfaces) {
    const outDir = runBuild(story, join(tempRoot, `glyphs-${surface}`), ["--surface", surface]);
    const compDir = join(outDir, "compositions");
    for (const name of readdirSync(compDir).filter((f) => f.endsWith(".html"))) {
      const text = visibleTextFromHtml(readFileSync(join(compDir, name), "utf8"));
      for (const ch of new Set([...text])) {
        if (/\s/.test(ch)) continue;
        const cp = ch.codePointAt(0);
        for (const [fontName, cps] of bundled) {
          if (!cps.has(cp)) {
            missing.push(
              `${surface}/${name}: ${JSON.stringify(ch)} (U+${cp.toString(16).toUpperCase().padStart(4, "0")}) missing in ${fontName}`,
            );
          }
        }
      }
    }
  }
  assert.deepEqual(missing, []);
});

test("visibleTextFromHtml checks SVG <text> and numeric HTML entities", () => {
  const sample = "<svg><path d='M0 0'/><text>&#x2713; &#65;</text></svg><script>ignored</script>";
  const text = visibleTextFromHtml(sample);
  assert.ok(text.includes("✓"));
  assert.ok(text.includes("A"));
  assert.ok(!text.includes("ignored"));
});

test("generated package.json scripts pin max(running CLI version, minimum) across all surfaces", () => {
  const cases = [
    ["claude", join(skillRoot, "references", "claude.json")],
    ["agent", join(skillRoot, "references", "demo.json")],
    ["codex", join(skillRoot, "references", "demo.json")],
  ];
  for (const [surface, story] of cases) {
    const outDir = runBuild(story, join(tempRoot, `out-${surface}`), ["--surface", surface], {
      HYPERFRAMES_PLUGIN_VERSION: "9.8.7",
    });
    const pkg = JSON.parse(readFileSync(join(outDir, "package.json"), "utf8"));
    assert.deepEqual(pkg.scripts, {
      preview: "npx --yes hyperframes@9.8.7 preview",
      check: "npx --yes hyperframes@9.8.7 check",
      render: "npx --yes hyperframes@9.8.7 render",
    });
    assert.ok(existsSync(join(outDir, "index.html")));
  }
});

test("resolveCliSpecifier enforces the minimum release floor, ignores untrusted manifests and prereleases, and never falls back unpinned", () => {
  assert.equal(parseStableRelease("0.10.44\n"), "0.10.44");
  assert.equal(parseStableRelease("hyperframes 0.10.44"), "0.10.44");
  assert.equal(parseStableRelease("0.0.0-dev"), undefined);
  assert.equal(parseStableRelease("0.10.45-rc.0"), undefined);
  assert.equal(parseStableRelease("latest"), undefined);

  const isolated = join(tempRoot, "standalone", "skills", "agent-wrapped");
  const workDir = join(tempRoot, "work");
  mkdirSync(isolated, { recursive: true });
  mkdirSync(workDir, { recursive: true });

  // Old CLI versions and zero versions clamp to MIN_CLI_VERSION; nothing found pins MIN_CLI_VERSION.
  assert.equal(
    resolveCliSpecifier({ base: isolated, cwd: workDir, env: {}, probe: () => "0.9.0\n" }),
    `hyperframes@${MIN_CLI_VERSION}`,
  );
  assert.equal(
    resolveCliSpecifier({ base: isolated, cwd: workDir, env: { HYPERFRAMES_PLUGIN_VERSION: "0.0.0" }, probe: () => "" }),
    `hyperframes@${MIN_CLI_VERSION}`,
  );
  assert.equal(
    resolveCliSpecifier({ base: isolated, cwd: workDir, env: {}, probe: () => "0.10.45-rc.0\n" }),
    `hyperframes@${MIN_CLI_VERSION}`,
  );
  assert.equal(
    resolveCliSpecifier({ base: isolated, cwd: workDir, env: {}, probe: () => "" }),
    `hyperframes@${MIN_CLI_VERSION}`,
  );

  // Newer stable release from env or probe wins over the minimum.
  assert.equal(
    resolveCliSpecifier({ base: isolated, cwd: workDir, env: { HYPERFRAMES_PLUGIN_VERSION: "0.10.44" }, probe: () => "" }),
    "hyperframes@0.10.44",
  );
  assert.equal(
    resolveCliSpecifier({ base: isolated, cwd: workDir, env: { HYPERFRAMES_STANDALONE_CLI_VERSION: "latest" }, probe: () => "0.10.45\n" }),
    "hyperframes@0.10.45",
  );

  // Untrusted manifest inside cwd or a dot-folder is ignored.
  const projSkill = join(workDir, ".claude", "skills", "agent-wrapped");
  mkdirSync(projSkill, { recursive: true });
  writeFileSync(join(workDir, "plugin.json"), JSON.stringify({ name: "hyperframes", version: "9.9.9" }));
  assert.equal(
    resolveCliSpecifier({ base: projSkill, cwd: workDir, env: {}, probe: () => "" }),
    `hyperframes@${MIN_CLI_VERSION}`,
  );

  const dotBundle = join(tempRoot, ".agents", "skills", "agent-wrapped");
  mkdirSync(dotBundle, { recursive: true });
  writeFileSync(join(tempRoot, ".agents", "plugin.json"), JSON.stringify({ name: "hyperframes", version: "9.9.9" }));
  assert.equal(
    resolveCliSpecifier({ base: dotBundle, cwd: workDir, env: {}, probe: () => "" }),
    `hyperframes@${MIN_CLI_VERSION}`,
  );

  // Trusted plugin bundle outside cwd and outside dot folders is read.
  const pluginDir = join(tempRoot, "plugin");
  const pluginSkill = join(pluginDir, "skills", "agent-wrapped");
  mkdirSync(join(pluginDir, ".claude-plugin"), { recursive: true });
  mkdirSync(pluginSkill, { recursive: true });
  writeFileSync(
    join(pluginDir, ".claude-plugin", "plugin.json"),
    JSON.stringify({ name: "hyperframes", version: "0.11.0" }),
  );
  assert.equal(
    resolveCliSpecifier({ base: pluginSkill, cwd: workDir, env: {}, probe: () => "0.9.0" }),
    "hyperframes@0.11.0",
  );

  // Workspace CLI package.json without a plugin manifest is read directly.
  const repoDir = join(tempRoot, "repo");
  const repoSkill = join(repoDir, "skills", "community", "agent-wrapped");
  mkdirSync(join(repoDir, "packages", "cli"), { recursive: true });
  mkdirSync(repoSkill, { recursive: true });
  writeFileSync(
    join(repoDir, "packages", "cli", "package.json"),
    JSON.stringify({ name: "@hyperframes/cli", version: "0.12.0" }),
  );
  assert.equal(
    cliScripts({ base: repoSkill, cwd: workDir, env: {}, probe: () => "" }).render,
    "npx --yes hyperframes@0.12.0 render",
  );
});
