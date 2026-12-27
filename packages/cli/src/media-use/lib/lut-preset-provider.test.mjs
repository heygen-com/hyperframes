import { strict as assert } from "node:assert";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import {
  mkdtempSync,
  rmSync,
  existsSync,
  readFileSync,
  readdirSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { test } from "node:test";
import {
  LIBRARY_LUT_OFFLINE_CODE,
  RESOLVABLE_PRESET_IDS,
  freezeLibraryLut,
  matchColorLook,
  readBundledLutIndex,
} from "./lut-preset-provider.mjs";
import { buildCube } from "./cube-build.mjs";
import { validateCube, validateCubeFile } from "./cube-validate.mjs";
import { afterEach, beforeEach } from "node:test";
import { mediaTransport } from "./media-fetch.mjs";

// These tests stub globalThis.fetch; media downloads reach the same stub.
const transportFetch = mediaTransport.fetch;
beforeEach(() => {
  mediaTransport.fetch = (url, init) => globalThis.fetch(url, init);
});
afterEach(() => {
  mediaTransport.fetch = transportFetch;
});

const REPO_ROOT = join(import.meta.dirname, "..", "..", "..", "..", "..");

function corePresetIdsFromSource() {
  const src = readFileSync(join(REPO_ROOT, "packages/core/src/colorGrading.ts"), "utf8");
  const match = src.match(/export type HfColorGradingPresetId =([\s\S]*?);/);
  assert.ok(match, "core preset union should be readable");
  return [...match[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]);
}

test("warm daylight and warm natural light resolve to the core warm-daylight preset", () => {
  assert.deepEqual(matchColorLook("warm daylight"), {
    kind: "preset",
    preset: "warm-daylight",
    score: 2,
  });
  assert.equal(matchColorLook("warm natural light").preset, "warm-daylight");
});

test("high contrast punchy resolves to deep-contrast", () => {
  assert.equal(matchColorLook("high contrast punchy").preset, "deep-contrast");
});

test("removed preset phrases resolve to surviving looks", () => {
  assert.equal(matchColorLook("natural lift").preset, "soft-boost");
  assert.equal(matchColorLook("fresh pop").preset, "bright-pop");
  assert.equal(matchColorLook("warm clean").preset, "warm-daylight");
  assert.equal(matchColorLook("cool clean").preset, "clean-studio");
});

test("complete-filter intent aliases resolve deterministically", () => {
  assert.equal(matchColorLook("analog tape").preset, "vhs-playback");
  assert.equal(matchColorLook("creator video").preset, "creator-camcorder");
});

test("library look freezes a validated cube from params offline (--local-only)", async () => {
  const projectDir = mkdtempSync(join(tmpdir(), "mu-lut-provider-"));
  try {
    const match = matchColorLook("teal orange blockbuster");
    assert.equal(match.kind, "library");
    // localOnly forces the deterministic params path (no network); online, the
    // same look downloads its .cube from the CDN url (via "url").
    const frozen = await freezeLibraryLut(match, { projectDir, type: "grade", localOnly: true });
    assert.match(frozen.localPath, /^\.media\/luts\/grade_001\.cube$/);
    assert.ok(existsSync(join(projectDir, frozen.localPath)));
    assert.equal(validateCubeFile(join(projectDir, frozen.localPath)).ok, true);
    assert.equal(frozen.lut.src, frozen.localPath);
    assert.equal(frozen.metadata.provenance.via, "params-fallback");
  } finally {
    rmSync(projectDir, { recursive: true, force: true });
  }
});

test("every resolver preset exists in packages/core/src/colorGrading.ts", () => {
  const corePresetIds = corePresetIdsFromSource();
  assert.deepEqual(
    RESOLVABLE_PRESET_IDS.filter((id) => !corePresetIds.includes(id)),
    [],
  );
  for (const id of RESOLVABLE_PRESET_IDS) {
    const match = matchColorLook(id);
    assert.equal(match.kind, "preset");
    assert.equal(match.preset, id);
  }
});

test("zero-overlap intent returns no preset or library match", () => {
  assert.equal(matchColorLook("zqxv imaginary neutron look"), null);
});

test("bundled LUT index entries resolve from params or url", () => {
  for (const entry of readBundledLutIndex()) {
    assert.ok(entry.id);
    assert.ok(entry.description);
    assert.ok(entry.params || entry.url, `${entry.id} should define params or url`);
    if (entry.params) {
      assert.equal(typeof entry.params, "object");
      assert.equal(validateCube(buildCube(entry.params)).ok, true, `${entry.id} params validate`);
    }
    if (entry.url) assert.equal(typeof entry.url, "string");
  }
});

test("url library entries respect localOnly and freeze through fetch", async () => {
  const projectDir = mkdtempSync(join(tmpdir(), "mu-lut-url-provider-"));
  const match = {
    kind: "library",
    id: "cdn-look",
    description: "CDN-hosted look",
    tags: ["cdn"],
    intensity: 0.7,
    url: "https://example.invalid/look.cube",
  };
  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  try {
    globalThis.fetch = async () => {
      fetchCalls++;
      throw new Error("network should be skipped under localOnly");
    };
    await assert.rejects(
      freezeLibraryLut(match, { projectDir, type: "lut", localOnly: true }),
      (err) => {
        assert.equal(err.code, LIBRARY_LUT_OFFLINE_CODE);
        assert.match(err.message, /--local-only/);
        return true;
      },
    );
    assert.equal(fetchCalls, 0);

    const cube = buildCube({ contrast: 0.1 });
    const body = Buffer.from(cube);
    globalThis.fetch = async (url) => {
      fetchCalls++;
      assert.equal(url, match.url);
      const directory = join(projectDir, ".media/luts");
      const staging = readdirSync(directory).filter((name) => name.startsWith(".lut-download-"));
      assert.equal(staging.length, 1);
      if (process.platform !== "win32") {
        assert.equal(statSync(join(directory, staging[0])).mode & 0o777, 0o700);
      }
      const victim = join(projectDir, "victim.cube");
      writeFileSync(victim, "unchanged");
      symlinkSync(victim, join(directory, "lut_001.cube.tmp"));
      return {
        ok: true,
        headers: { get: () => String(body.length) },
        body: [body],
      };
    };

    const frozen = await freezeLibraryLut(match, { projectDir, type: "lut" });
    assert.equal(fetchCalls, 1);
    assert.match(frozen.localPath, /^\.media\/luts\/lut_001\.cube$/);
    assert.equal(validateCubeFile(join(projectDir, frozen.localPath)).ok, true);
    assert.equal(frozen.metadata.provenance.via, "url");
    assert.equal(readFileSync(join(projectDir, "victim.cube"), "utf8"), "unchanged");
    assert.deepEqual(readdirSync(join(projectDir, ".media/luts")).sort(), [
      "lut_001.cube",
      "lut_001.cube.tmp",
    ]);
  } finally {
    globalThis.fetch = originalFetch;
    rmSync(projectDir, { recursive: true, force: true });
  }
});

for (const source of ["download", "params"]) {
  test(`keeps a competing file during preset publication from ${source}`, async (t) => {
    const projectDir = mkdtempSync(join(tmpdir(), "mu-lut-collision-"));
    const directory = join(projectDir, ".media/luts");
    const other = join(directory, "grade_001.cube");
    const saveOther = () => writeFileSync(other, "another preset", { flag: "wx" });
    const match = matchColorLook("teal orange blockbuster");
    if (source === "download") {
      t.mock.method(mediaTransport, "fetch", async () => {
        saveOther();
        return new Response(buildCube({ contrast: 0.2 }));
      });
    } else {
      const read = fs.readFileSync;
      t.mock.method(fs, "readFileSync", (path, ...args) => {
        if (String(path).startsWith(other + ".hf")) saveOther();
        return read(path, ...args);
      });
      syncBuiltinESMExports();
    }
    t.after(() => {
      t.mock.restoreAll();
      syncBuiltinESMExports();
      rmSync(projectDir, { recursive: true, force: true });
    });
    const selected = source === "download" ? { ...match, params: undefined } : match;
    const result = freezeLibraryLut(selected, {
      projectDir,
      type: "grade",
      localOnly: source === "params",
    });
    const outcome = await result.catch((error) => error);
    assert.equal(readFileSync(other, "utf8").slice(0, 20), "another preset");
    assert.match(outcome.message, /EEXIST/);
    assert.deepEqual(readdirSync(directory), ["grade_001.cube"]);
  });
}

test("a volume without hard links still saves a validated preset exclusively", async (t) => {
  const projectDir = mkdtempSync(join(tmpdir(), "mu-lut-copy-"));
  const denied = t.mock.method(fs, "linkSync", () => {
    throw Object.assign(new Error("no links"), { code: "EISDIR" });
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    rmSync(projectDir, { recursive: true, force: true });
  });
  const match = matchColorLook("teal orange blockbuster");
  const frozen = await freezeLibraryLut(match, { projectDir, type: "grade", localOnly: true });
  assert.equal(denied.mock.callCount(), 1);
  assert.equal(validateCubeFile(frozen.fullPath).ok, true);
  assert.deepEqual(readdirSync(join(projectDir, ".media/luts")), ["grade_001.cube"]);
});

test("failed URL library freeze releases its reservation", async () => {
  const projectDir = mkdtempSync(join(tmpdir(), "mu-lut-failure-"));
  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () => ({
      ok: true,
      headers: { get: () => "12" },
      body: [Buffer.from("not a cube\n")],
    });
    await assert.rejects(
      freezeLibraryLut(
        {
          kind: "library",
          id: "broken-cdn-look",
          description: "Broken CDN look",
          tags: ["broken"],
          intensity: 1,
          url: "https://example.com/broken.cube",
        },
        { projectDir, type: "lut" },
      ),
      /failed to freeze library LUT/,
    );
    assert.deepStrictEqual(readdirSync(join(projectDir, ".media/luts")), []);
  } finally {
    globalThis.fetch = originalFetch;
    rmSync(projectDir, { recursive: true, force: true });
  }
});

for (const busy of ["marker", "staging directory"]) {
  test(`a busy ${busy} cannot replace the downloaded LUT with a generated one`, async (t) => {
    const projectDir = mkdtempSync(join(tmpdir(), "mu-lut-busy-"));
    const remove = fs.rmSync;
    const finalPath = join(projectDir, ".media/luts/grade_001.cube");
    let attempts = 0;
    t.mock.method(Atomics, "wait", () => "timed-out");
    t.mock.method(fs, "rmSync", (path, options) => {
      const target =
        busy === "marker" ? path.startsWith(finalPath + ".hf") : path.includes(".lut-download-");
      if (target && existsSync(finalPath)) {
        attempts++;
        throw Object.assign(new Error("file busy"), { code: "EBUSY" });
      }
      return remove(path, options);
    });
    syncBuiltinESMExports();
    t.after(() => {
      t.mock.restoreAll();
      syncBuiltinESMExports();
      remove(projectDir, { recursive: true, force: true });
    });

    const match = matchColorLook("teal orange blockbuster");
    assert.ok(match.url && match.params);
    const body = Buffer.from(buildCube({ contrast: 0.1 }));
    t.mock.method(globalThis, "fetch", async () => ({
      ok: true,
      headers: { get: () => String(body.length) },
      body: [body],
    }));
    const frozen = await freezeLibraryLut(match, { projectDir, type: "grade" });
    assert.equal(frozen.metadata.provenance.via, "url");
    assert.equal(frozen.fullPath, finalPath);
    assert.deepEqual(readFileSync(finalPath), body);
    assert.equal(attempts, 8);
  });
}
