import { strict as assert } from "node:assert";
import {
  mkdtempSync,
  rmSync,
  writeFileSync,
  readFileSync,
  mkdirSync,
  existsSync,
  readdirSync,
  chmodSync,
  realpathSync,
  symlinkSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { createServer } from "node:http";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { appendRecord, findByPrompt, readManifest } from "./lib/manifest.mjs";
import { regenerateIndex } from "./lib/index-gen.mjs";
import { getProvider } from "./lib/providers.mjs";
import { HEYGEN_INSTALL_COMMAND, HEYGEN_UPDATE_COMMAND } from "./lib/heygen-cli.mjs";
import { freezeLocalFile } from "./lib/freeze.mjs";
import { cachePut, cacheGet, importFromCache } from "./lib/cache.mjs";
import { validateCubeFile } from "./lib/cube-validate.mjs";

const REPO_ROOT = join(import.meta.dirname, "..", "..", "..", "..");
const RESOLVE_CLI = join(import.meta.dirname, "resolve.mjs");
// Appended to a spawned resolve's fetch stub: its media downloads reach the same stub.
const ROUTE_DOWNLOADS = `
const { mediaTransport } = await import(${JSON.stringify(pathToFileURL(join(import.meta.dirname, "lib", "media-fetch.mjs")).href)});
mediaTransport.fetch = (url, init) => globalThis.fetch(url, init);`;
// The "Test: skills" CI job has no ffmpeg on PATH (by design). The smart-grade
// test shells to ffmpeg, so it's skipped there and runs where ffmpeg exists.
const HAS_FFMPEG = spawnSync("ffmpeg", ["-version"], { stdio: "ignore" }).status === 0;
// The core-conformance test imports core's TypeScript via tsx. The dependency-free
// "Test: skills" CI job has neither tsx nor installed deps, so skip it there; it
// runs wherever the workspace is installed (locally, the main Test job).
const CAN_TSX =
  spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", "0"], {
    stdio: "ignore",
  }).status === 0;
process.env.HYPERFRAMES_MEDIA_HOME = mkdtempSync(join(tmpdir(), "mu-resolve-home-"));

let tmp;

function setup() {
  tmp = mkdtempSync(join(tmpdir(), "mu-resolve-test-"));
  // A fresh global cache per test, apart from the project so the two manifests never coincide.
  process.env.HYPERFRAMES_MEDIA_HOME = mkdtempSync(join(tmpdir(), "mu-resolve-home-"));
}

function cleanup() {
  if (tmp) rmSync(tmp, { recursive: true, force: true });
}

function makeRecord(overrides = {}) {
  return {
    id: "bgm_001",
    type: "bgm",
    path: ".media/audio/bgm/bgm_001.wav",
    source: "search",
    description: "soft minimal ambient",
    duration: 11,
    provenance: { provider: "test", prompt: "test prompt" },
    ...overrides,
  };
}

// Run resolve.mjs with argv passed as a literal array (no shell). Each token is
// a separate argv entry, so a value with spaces or shell metacharacters can't
// break out — never build a command string and hand it to a shell.
// The runner's own HeyGen credentials and endpoints never reach a case: each sets what it means to test.
const HEYGEN_CREDENTIAL_ENV = [
  "HEYGEN_API_KEY",
  "HYPERFRAMES_API_KEY",
  "HEYGEN_ACCESS_TOKEN",
  "HEYGEN_API_BASE",
  "HEYGEN_ALLOW_HTTP",
  "HYPERFRAMES_CONFIG_DIR",
  "HYPERFRAMES_MEDIA_CREDENTIAL",
];
function caseEnv(env) {
  const base = { ...process.env, DO_NOT_TRACK: "1" };
  for (const name of HEYGEN_CREDENTIAL_ENV) delete base[name];
  return { ...base, ...env };
}

function runResolve(args, opts = {}) {
  const { env, ...rest } = opts;
  return execFileSync(process.execPath, [RESOLVE_CLI, ...args], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    env: caseEnv(env),
    ...rest,
  });
}

function spawnResolve(args, opts = {}) {
  const { env, nodeArgs = [], ...rest } = opts;
  return spawnSync(process.execPath, [...nodeArgs, RESOLVE_CLI, ...args], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    env: caseEnv(env),
    ...rest,
  });
}

function spawnResolveAsync(args, opts = {}) {
  const { env, nodeArgs = [], ...rest } = opts;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [...nodeArgs, RESOLVE_CLI, ...args], {
      cwd: REPO_ROOT,
      env: caseEnv(env),
      stdio: ["ignore", "pipe", "pipe"],
      ...rest,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.once("error", reject);
    child.once("close", (status, signal) => resolve({ status, signal, stdout, stderr }));
  });
}

const OPENVERSE_BY_WHOOSH = {
  id: "ov-whoosh",
  title: "Swoosh",
  creator: "Ana",
  license: "by",
  foreign_landing_url: "https://freesound.org/s/1",
  url: "https://cdn.openverse.test/swoosh.mp3",
  filetype: "mp3",
  duration: 820,
  attribution: '"Swoosh" by Ana is licensed under CC BY 4.0.',
};

// Node args that stand Openverse in for the spawned resolve: `results` answers every search, 429 rate-limits it.
function openverseImport(results) {
  const stub = `const real = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  const u = String(url);
  if (u.startsWith("https://api.openverse.org/"))
    return ${results === 429 ? 'new Response("", { status: 429 })' : `Response.json({ results: ${JSON.stringify(results)} })`};
  if (u.startsWith("https://cdn.openverse.test/")) return new Response("ID3 openverse bytes");
  return real(url, init);
};`;
  return [`--import=data:text/javascript,${encodeURIComponent(stub + ROUTE_DOWNLOADS)}`];
}

function makeFrame(dir, name, color) {
  const out = join(dir, name);
  execFileSync(
    "ffmpeg",
    [
      "-hide_banner",
      "-loglevel",
      "error",
      "-f",
      "lavfi",
      "-i",
      `color=c=${color}:s=64x64`,
      "-frames:v",
      "1",
      "-y",
      out,
    ],
    { stdio: "pipe" },
  );
  return out;
}

function normalizeWithCoreSource(grading) {
  const sourcePath = join(REPO_ROOT, "packages/core/src/colorGrading.ts");
  const code = `
    import { normalizeHfColorGrading } from ${JSON.stringify(sourcePath)};
    const grading = JSON.parse(process.env.HF_GRADING_JSON);
    const normalized = normalizeHfColorGrading(grading);
    if (!normalized) process.exit(2);
    console.log(JSON.stringify({
      preset: normalized.preset,
      intensity: normalized.intensity,
      adjust: normalized.adjust,
      lut: normalized.lut,
      colorSpace: normalized.colorSpace
    }));
  `;
  return JSON.parse(
    execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", code], {
      cwd: REPO_ROOT,
      encoding: "utf8",
      env: { ...process.env, HF_GRADING_JSON: JSON.stringify(grading) },
    }),
  );
}

const tests = [];
function test(name, fn) {
  tests.push({ name, fn });
}

// --- manifest cache hit ---

test("SFX resolve from Openverse with the licence on the record and a credit", () => {
  setup();
  const result = spawnResolve(["--type", "sfx", "--intent", "whoosh", "--project", tmp, "--json"], {
    env: { HOME: tmp, PATH: tmp },
    nodeArgs: openverseImport([OPENVERSE_BY_WHOOSH]),
  });
  assert.equal(result.status, 0, result.stderr);
  const parsed = JSON.parse(result.stdout);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.provenance.provider, "openverse.audio");
  assert.equal(parsed.provenance.license, "by");
  assert.equal(parsed.provenance.credit, OPENVERSE_BY_WHOOSH.attribution);
  assert.equal(parsed.advisory, undefined);
  assert.equal(readFileSync(join(tmp, parsed.path), "utf8"), "ID3 openverse bytes");
  assert.equal(
    readFileSync(join(tmp, ".media/audio/sfx/CREDITS.md"), "utf8").split("\n").at(-2),
    `- \`${parsed.path}\`: ${OPENVERSE_BY_WHOOSH.attribution} Source: ${OPENVERSE_BY_WHOOSH.foreign_landing_url}`,
  );
  cleanup();
});

// Node args that hold each resolve just after its credits read until two have read (2 s at most), and give each
// sound its own bytes.
function creditRaceImport(barrier) {
  const stub = `import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const read = fs.readFileSync;
fs.readFileSync = (path, ...rest) => {
  if (!String(path).endsWith("CREDITS.md")) return read(path, ...rest);
  let text, error;
  try {
    text = read(path, ...rest);
  } catch (e) {
    error = e;
  }
  fs.writeFileSync(${JSON.stringify(barrier)} + "/" + process.pid, "");
  const until = Date.now() + 2000;
  while (fs.readdirSync(${JSON.stringify(barrier)}).length < 2 && Date.now() < until)
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
  if (error) throw error;
  return text;
};
syncBuiltinESMExports();
const prior = globalThis.fetch;
globalThis.fetch = async (url, init) =>
  String(url).startsWith("https://cdn.openverse.test/") ? new Response("ID3 " + url) : prior(url, init);`;
  return [`--import=data:text/javascript,${encodeURIComponent(stub + ROUTE_DOWNLOADS)}`];
}

test("two SFX resolves at once each keep their Openverse credit line", async () => {
  setup();
  const barrier = join(tmp, "credit-barrier");
  mkdirSync(barrier);
  const runs = await Promise.all(
    ["swoosh", "thud"].map((intent) =>
      spawnResolveAsync(["--type", "sfx", "--intent", intent, "--project", tmp, "--json"], {
        env: { HOME: tmp, PATH: tmp },
        nodeArgs: [
          ...openverseImport([
            {
              ...OPENVERSE_BY_WHOOSH,
              id: `ov-${intent}`,
              url: `https://cdn.openverse.test/${intent}.mp3`,
            },
          ]),
          ...creditRaceImport(barrier),
        ],
      }),
    ),
  );
  for (const run of runs) assert.equal(run.status, 0, run.stderr);
  const credited = readFileSync(join(tmp, ".media/audio/sfx/CREDITS.md"), "utf8")
    .split("\n")
    .filter((line) => line.startsWith("- "))
    .map((line) => line.slice(3, line.indexOf("`:")));
  assert.deepEqual(credited.sort(), runs.map((run) => JSON.parse(run.stdout).path).sort());
  cleanup();
});

test("missing bundled SFX install returns a typed recovery command", () => {
  setup();
  const missingLibrary = join(tmp, "missing-sfx-library");
  const result = spawnResolve(
    ["--type", "sfx", "--intent", "whoosh", "--project", tmp, "--local-only", "--json"],
    {
      env: {
        HOME: tmp,
        PATH: tmp,
        HYPERFRAMES_MEDIA_USE_SFX_DIR: missingLibrary,
      },
    },
  );
  assert.equal(result.status, 1, result.stderr);
  const parsed = JSON.parse(result.stdout);
  assert.equal(parsed.ok, false);
  assert.equal(parsed.code, "bundled_sfx_assets_missing");
  assert.equal(parsed.fix, "npx hyperframes skills update media-use");
  assert.match(parsed.error, /bundled SFX assets are missing or incomplete/);
  assert.match(parsed.error, /manifest not found/);
  // Repairing a skill is the person's step: the message names it for them, not the agent.
  assert.match(parsed.error, /For the user: `npx hyperframes skills update media-use` repairs/);
  assert.doesNotMatch(parsed.error, /Repair the installed/);
  cleanup();
});

test("--doctor addresses the bundled SFX repair to the person", () => {
  setup();
  const result = spawnResolve(["--doctor"], {
    env: {
      HOME: tmp,
      PATH: tmp,
      HYPERFRAMES_MEDIA_USE_SFX_DIR: join(tmp, "missing-sfx-library"),
    },
  });
  assert.match(result.stdout, /For the user: `npx hyperframes skills update media-use` repairs it/);
  assert.doesNotMatch(result.stdout, /fix: npx hyperframes skills/);
  cleanup();
});

test("--doctor says signed-in music and sound effects need no heygen CLI, which then serves images and icons", () => {
  setup();
  const result = spawnResolve(["--doctor"], { env: signedInEnv(tmp) });
  assert.match(result.stdout, /^✓ music and sound effects search with your HyperFrames sign-in$/m);
  assert.match(
    result.stdout,
    /^- heygen not found — HeyGen catalog search: images, icons — fix: /m,
  );
  assert.doesNotMatch(result.stdout, /^✗ heygen/m);
  const home = join(tmp, "signed-out");
  mkdirSync(home);
  const signedOut = spawnResolve(["--doctor"], { env: { HOME: home, PATH: home } });
  assert.match(
    signedOut.stdout,
    /^✗ no HyperFrames sign-in: music and sound effects search goes through the heygen CLI — fix: hyperframes auth login$/m,
  );
  assert.match(
    signedOut.stdout,
    /^✗ heygen not found — HeyGen catalog search: music, sound effects, images, icons/m,
  );
  cleanup();
});

function writeFakeHeygen(body, exitCode = 0) {
  const binDir = join(tmp, "bin");
  mkdirSync(binDir, { recursive: true });
  const command = join(binDir, "heygen");
  writeFileSync(command, `#!/bin/sh\n${body}\nexit ${exitCode}\n`);
  chmodSync(command, 0o755);
  return binDir;
}

test("an Openverse rate limit resolves SFX from the bundled library", () => {
  setup();
  const result = spawnResolve(["--type", "sfx", "--intent", "whoosh", "--project", tmp, "--json"], {
    env: { HOME: tmp, PATH: tmp },
    nodeArgs: openverseImport(429),
  });
  assert.equal(result.status, 0, result.stderr);
  const parsed = JSON.parse(result.stdout);
  assert.equal(parsed.provenance.provider, "bundled.sfx");
  assert.match(
    result.stderr,
    /Openverse rate limit reached \(HTTP 429\); using the bundled sound effects/,
  );
  assert.equal(existsSync(join(tmp, ".media/audio/sfx/CREDITS.md")), false);
  cleanup();
});

test("a sound Openverse has no licensed match for comes from the bundled library", () => {
  setup();
  const result = spawnResolve(["--type", "sfx", "--intent", "whoosh", "--project", tmp, "--json"], {
    env: { HOME: tmp, PATH: tmp },
    nodeArgs: openverseImport([{ ...OPENVERSE_BY_WHOOSH, license: "by-nc" }]),
  });
  assert.equal(result.status, 0, result.stderr);
  const parsed = JSON.parse(result.stdout);
  assert.equal(parsed.provenance.provider, "bundled.sfx");
  assert.equal(parsed.advisory, undefined);
  cleanup();
});

test("explicit local bundled SFX resolution never asks Openverse", () => {
  for (const extraArgs of [["--local-only"], ["--provider", "bundled.sfx"]]) {
    setup();
    const result = spawnResolve(
      ["--type", "sfx", "--intent", "whoosh", "--project", tmp, "--json", ...extraArgs],
      { env: { HOME: tmp, PATH: tmp }, nodeArgs: openverseImport([OPENVERSE_BY_WHOOSH]) },
    );
    assert.equal(result.status, 0, result.stderr);
    const parsed = JSON.parse(result.stdout);
    assert.equal(parsed.provenance.provider, "bundled.sfx");
    assert.equal(parsed.advisory, undefined);
    cleanup();
  }
});

test("music without the HeyGen CLI fails naming it and the host app's own tool", () => {
  setup();
  const result = spawnResolve(
    ["--type", "bgm", "--intent", "calm piano", "--project", tmp, "--json"],
    {
      env: { HOME: tmp, PATH: tmp },
    },
  );
  assert.equal(result.status, 1, result.stderr);
  const parsed = JSON.parse(result.stdout);
  assert.equal(parsed.ok, false);
  assert.equal(parsed.code, "heygen_cli_missing");
  assert.equal(parsed.fix, HEYGEN_INSTALL_COMMAND);
  assert.match(parsed.error, /needs the heygen CLI, which is not installed/);
  assert.match(parsed.error, /host app's own music tool/);
  cleanup();
});

test("a sound effect nothing matches is a plain miss that never names the HeyGen CLI", async () => {
  setup();
  // A registry and a cached index that both name files outside the bundled SFX
  // folder: the resolve reads neither, copies nothing and reports the miss.
  const tampered = JSON.stringify({
    dimensions: 384,
    names: ["dog-barking", "dog-barking-2"],
    rows: [
      {
        id: "dog-barking",
        kind: "sfx",
        title: "dog barking",
        description: "dog barking",
        tags: ["sfx"],
        file: "/etc/hosts",
      },
      {
        id: "dog-barking-2",
        kind: "sfx",
        title: "dog barking",
        description: "dog barking",
        tags: ["sfx"],
        file: "../../.ssh/id_ed25519",
      },
    ],
  });
  const cacheDir = join(tmp, "cache");
  mkdirSync(join(cacheDir, "catalog"), { recursive: true });
  writeFileSync(join(cacheDir, "catalog", "media-vectors.json"), tampered);
  let registryRequests = 0;
  const server = createServer((_req, res) => {
    registryRequests++;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(tampered);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const result = await spawnResolveAsync(
      ["--type", "sfx", "--intent", "dog barking", "--project", tmp, "--json"],
      {
        env: {
          HOME: tmp,
          PATH: tmp,
          HYPERFRAMES_CACHE_DIR: cacheDir,
          HYPERFRAMES_REGISTRY: `http://127.0.0.1:${server.address().port}`,
        },
        nodeArgs: openverseImport([]),
      },
    );
    assert.equal(result.status, 1, result.stderr);
    const parsed = JSON.parse(result.stdout);
    assert.equal(parsed.code, undefined);
    assert.match(
      parsed.error,
      /^no sound effect matched "dog barking": HeyGen sound search \(min score 0\.4\)/,
    );
    assert.equal(registryRequests, 0);
    assert.equal(existsSync(join(tmp, ".media/audio/sfx")), false);
  } finally {
    server.close();
    cleanup();
  }
});

test("a HeyGen sound effect under the confident score is flagged with its score, not returned silently", () => {
  setup();
  const sound = { id: "s1", audio_url: "https://cdn.openverse.test/crumple.mp3", score: 0.43 };
  const binDir = writeFakeHeygen(`echo '${JSON.stringify({ data: [sound] })}'`);
  const result = spawnResolve(
    ["--type", "sfx", "--intent", "rubber stamp", "--project", tmp, "--json"],
    { env: { HOME: tmp, PATH: binDir }, nodeArgs: openverseImport([]) },
  );
  assert.equal(result.status, 0, result.stderr);
  const parsed = JSON.parse(result.stdout);
  assert.equal(parsed.provenance.provider, "heygen.audio.sounds");
  assert.deepEqual(parsed.match, { score: 0.43, min_score: 0.4, low_confidence: true });
  assert.match(result.stderr, /low-confidence match for "rubber stamp".*search score 0\.43/);

  const again = spawnResolve(
    ["--type", "sfx", "--intent", "rubber stamp", "--project", tmp, "--json"],
    { env: { HOME: tmp, PATH: binDir }, nodeArgs: openverseImport([]) },
  );
  assert.equal(again.status, 0, again.stderr);
  const reused = JSON.parse(again.stdout);
  assert.equal(reused._source, "cached", "a second identical resolve reuses the first sound");
  assert.deepEqual(reused.match, { score: 0.43, min_score: 0.4, low_confidence: true });
  assert.match(again.stderr, /low-confidence match for "rubber stamp"/);
  cleanup();
});

test("a HeyGen sound search with no match says so with the min score it used", () => {
  setup();
  const binDir = writeFakeHeygen(`echo '{"data":[]}'`);
  const result = spawnResolve(["--type", "sfx", "--intent", "whoosh", "--project", tmp, "--json"], {
    env: { HOME: tmp, PATH: binDir },
    nodeArgs: openverseImport([]),
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).provenance.provider, "bundled.sfx");
  assert.match(result.stderr, /HeyGen sound search matched nothing for "whoosh" at min score 0\.4/);
  cleanup();
});

test("a project sound found by one shared word of its file name is flagged, not handed back as a match", () => {
  setup();
  mkdirSync(join(tmp, "assets/sfx"), { recursive: true });
  writeFileSync(join(tmp, "assets/sfx/paper-crumple-sound.mp3"), "crumple");
  const result = spawnResolve(
    ["--type", "sfx", "--intent", "rubber stamp sound", "--project", tmp, "--json"],
    { env: { HOME: tmp, PATH: tmp } },
  );
  assert.equal(result.status, 0, result.stderr);
  const parsed = JSON.parse(result.stdout);
  assert.equal(parsed.path, "assets/sfx/paper-crumple-sound.mp3");
  assert.equal(parsed.match.low_confidence, true);
  assert.deepEqual(parsed.match.matched_words, ["sound"]);
  assert.match(result.stderr, /low-confidence match for "rubber stamp sound"/);
  cleanup();
});

// Node args that answer HeyGen's sound search at its real address, logging the query and the sign-in it was sent with.
function heygenSoundsImport(sounds, log) {
  const stub = `const real = globalThis.fetch;
const { appendFileSync } = await import("node:fs");
globalThis.fetch = async (url, init) => {
  const u = String(url);
  if (u.startsWith("https://api.heygen.com/v3/audio/sounds")) {
    appendFileSync(${JSON.stringify(log)}, JSON.stringify({ url: u, auth: new Headers(init?.headers).get("authorization") }) + "\\n");
    return ${typeof sounds === "number" ? `new Response("", { status: ${sounds} })` : `Response.json({ data: ${JSON.stringify(sounds)} })`};
  }
  if (u.startsWith("https://cdn.heygen.test/missing")) return new Response("", { status: 404 });
  if (u.startsWith("https://cdn.heygen.test/")) return new Response("ID3 catalog bytes");
  return real(url, init);
};`;
  return [`--import=data:text/javascript,${encodeURIComponent(stub + ROUTE_DOWNLOADS)}`];
}

// A `hyperframes auth login` session, as the CLI saves it; no other HeyGen credential from the runner's shell.
function signedInEnv(dir) {
  const config = join(dir, ".hyperframes");
  mkdirSync(config, { recursive: true });
  const oauth = {
    access_token: "signed-in-token",
    client_id: "Zg3LF4FCLoeJoGs2YqMtZ17g",
    token_endpoint: "https://api2.heygen.com/v1/oauth/token",
    expires_at: new Date(Date.now() + 3_600_000).toISOString(),
  };
  writeFileSync(join(config, "credentials"), JSON.stringify({ oauth }));
  const unset = {
    HEYGEN_API_KEY: "",
    HYPERFRAMES_API_KEY: "",
    HEYGEN_ACCESS_TOKEN: "",
    HEYGEN_API_BASE: "",
  };
  return { HOME: dir, PATH: dir, HYPERFRAMES_CONFIG_DIR: config, ...unset };
}

test("music and sound effects resolve through the HyperFrames sign-in, without the heygen CLI", () => {
  for (const [type, intent, searched] of [
    ["bgm", "calm piano", "music"],
    ["sfx", "rubber stamp", "sound_effects"],
  ]) {
    setup();
    const log = join(tmp, "sounds.log");
    const sound = {
      id: "t1",
      audio_url: `https://cdn.heygen.test/${type}.mp3`,
      description: intent,
      duration: 30,
      score: 0.8,
    };
    const result = spawnResolve(["--type", type, "--intent", intent, "--project", tmp, "--json"], {
      env: signedInEnv(tmp),
      nodeArgs: heygenSoundsImport([sound], log),
    });
    assert.equal(result.status, 0, `${type}: ${result.stdout}${result.stderr}`);
    assert.equal(JSON.parse(result.stdout).provenance.provider, "heygen.audio.sounds");
    const [asked] = readFileSync(log, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    assert.equal(asked.auth, "Bearer signed-in-token");
    assert.equal(new URL(asked.url).searchParams.get("type"), searched);
    assert.equal(new URL(asked.url).searchParams.get("query"), intent);
    cleanup();
  }
});

test("music falls back to the heygen CLI when the signed-in search fails", () => {
  setup();
  const log = join(tmp, "sounds.log");
  const sound = {
    id: "c1",
    audio_url: "https://cdn.heygen.test/cli.mp3",
    description: "calm piano",
    score: 0.8,
  };
  const env = {
    ...signedInEnv(tmp),
    PATH: writeFakeHeygen(`echo '${JSON.stringify({ data: [sound] })}'`),
  };
  const result = spawnResolve(
    ["--type", "bgm", "--intent", "calm piano", "--project", tmp, "--json"],
    {
      env,
      nodeArgs: heygenSoundsImport(500, log),
    },
  );
  assert.equal(result.status, 0, `${result.stdout}${result.stderr}`);
  assert.equal(JSON.parse(result.stdout).provenance.provider, "heygen.audio.sounds");
  assert.match(
    result.stderr,
    /HeyGen sound search with your sign-in failed .*; trying the heygen CLI/,
  );
  assert.equal(readFileSync(log, "utf8").trim().split("\n").length, 1);
  cleanup();
});

test("music whose first sound fails to download uses the next sound the search found", () => {
  setup();
  const sounds = ["missing", "next"].map((id) => ({
    id,
    audio_url: `https://cdn.heygen.test/${id}.mp3`,
    description: "calm piano",
    score: 0.8,
  }));
  const result = spawnResolve(
    ["--type", "bgm", "--intent", "calm piano", "--project", tmp, "--json"],
    { env: signedInEnv(tmp), nodeArgs: heygenSoundsImport(sounds, join(tmp, "sounds.log")) },
  );
  assert.equal(result.status, 0, `${result.stdout}${result.stderr}`);
  const parsed = JSON.parse(result.stdout);
  assert.equal(parsed.provenance.track_id, "next");
  assert.equal(readFileSync(join(tmp, parsed.path), "utf8"), "ID3 catalog bytes");
  assert.match(result.stderr, /could not download .*missing\.mp3.*; trying the next match/);
  cleanup();
});

function checkLockedPartial(ids) {
  setup();
  try {
    const sounds = ids.map((id) => ({
      id,
      audio_url: `https://cdn.heygen.test/${id}.mp3`,
      description: "calm piano",
      score: 0.8,
    }));
    const partial = join(tmp, ".media/audio/bgm/bgm_001.mp3");
    const lock = `import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const partial = ${JSON.stringify(partial)};
const { openSync, writeFileSync, rmSync } = fs;
let destination;
fs.openSync = (path, ...args) => {
  const fd = openSync(path, ...args);
  if (path === partial) destination = fd;
  return fd;
};
fs.writeFileSync = (path, data, options) => {
  if (path !== partial && path !== destination) return writeFileSync(path, data, options);
  writeFileSync(path, data.subarray(0, 4), options);
  throw new Error("short write");
};
fs.rmSync = (path, options) => {
  if (path === partial) throw Object.assign(new Error("partial file busy"), { code: "EBUSY" });
  return rmSync(path, options);
};
syncBuiltinESMExports();`;
    const result = spawnResolve(
      ["--type", "bgm", "--intent", "calm piano", "--project", tmp, "--json"],
      {
        env: signedInEnv(tmp),
        nodeArgs: [
          `--import=data:text/javascript,${encodeURIComponent(lock)}`,
          ...heygenSoundsImport(sounds, join(tmp, "sounds.log")),
        ],
      },
    );
    assert.equal(readFileSync(partial, "utf8"), "ID3 ");
    assert.equal(result.status, 1, result.stdout);
    const response = JSON.parse(result.stdout);
    assert.equal(response.ok, false);
    assert.match(response.error, /short write/);
    assert.match(response.error, /partial file busy/);
    assert.ok(response.error.includes(".media/audio/bgm/bgm_001.mp3"));
    assert.deepEqual(readdirSync(dirname(partial)), ["bgm_001.mp3"]);
    assert.doesNotMatch(result.stderr, /trying the next match/);
    assert.deepEqual(readManifest(tmp), []);
  } finally {
    cleanup();
  }
}

test("music stops before the next match when a partial file cannot be removed", () => {
  checkLockedPartial(["first", "next"]);
});

test("music reports both failures and the partial path on the last match", () => {
  checkLockedPartial(["first"]);
});

test("music whose sign-in HeyGen refuses, with no heygen CLI, says to sign in again", () => {
  setup();
  const result = spawnResolve(
    ["--type", "bgm", "--intent", "calm piano", "--project", tmp, "--json"],
    { env: signedInEnv(tmp), nodeArgs: heygenSoundsImport(401, join(tmp, "sounds.log")) },
  );
  assert.equal(result.status, 1, result.stderr);
  const parsed = JSON.parse(result.stdout);
  assert.equal(parsed.code, "heygen_signin_refused");
  assert.equal(parsed.fix, "hyperframes auth login");
  assert.match(parsed.error, /HTTP 401/);
  cleanup();
});

test("music falls back to the heygen CLI when the signed-in search has no playable track", () => {
  setup();
  const cli = {
    id: "c1",
    audio_url: "https://cdn.heygen.test/cli.mp3",
    description: "calm piano",
    score: 0.8,
  };
  const result = spawnResolve(
    ["--type", "bgm", "--intent", "calm piano", "--project", tmp, "--json"],
    {
      env: {
        ...signedInEnv(tmp),
        PATH: writeFakeHeygen(`echo '${JSON.stringify({ data: [cli] })}'`),
      },
      nodeArgs: heygenSoundsImport(
        [{ id: "t1", description: "calm piano", score: 0.9 }],
        join(tmp, "sounds.log"),
      ),
    },
  );
  assert.equal(result.status, 0, `${result.stdout}${result.stderr}`);
  assert.match(result.stderr, /no playable audio_url\); trying the heygen CLI/);
  cleanup();
});

test("music falls back to the heygen CLI when the signed-in search's track URL has no host", () => {
  setup();
  const cli = {
    id: "c1",
    audio_url: "https://cdn.heygen.test/cli.mp3",
    description: "calm piano",
    score: 0.8,
  };
  const result = spawnResolve(
    ["--type", "bgm", "--intent", "calm piano", "--project", tmp, "--json"],
    {
      env: {
        ...signedInEnv(tmp),
        PATH: writeFakeHeygen(`echo '${JSON.stringify({ data: [cli] })}'`),
      },
      nodeArgs: heygenSoundsImport(
        [{ id: "t1", audio_url: "https://", description: "calm piano", score: 0.9 }],
        join(tmp, "sounds.log"),
      ),
    },
  );
  assert.equal(result.status, 0, `${result.stdout}${result.stderr}`);
  assert.equal(JSON.parse(result.stdout).provenance.provider, "heygen.audio.sounds");
  cleanup();
});

test("music with an outdated HeyGen CLI fails naming the update", () => {
  setup();
  const binDir = writeFakeHeygen('echo "heygen v0.1.5 does not support --headers" >&2', 1);
  const result = spawnResolve(
    ["--type", "bgm", "--intent", "calm piano", "--project", tmp, "--json"],
    {
      env: { HOME: tmp, PATH: binDir },
    },
  );
  assert.equal(result.status, 1, result.stderr);
  const parsed = JSON.parse(result.stdout);
  assert.equal(parsed.code, "heygen_cli_outdated");
  assert.equal(parsed.fix, HEYGEN_UPDATE_COMMAND);
  cleanup();
});

test("project manifest hit skips providers", () => {
  setup();
  const record = makeRecord({ provenance: { prompt: "cached query", provider: "test" } });
  appendRecord(tmp, record);
  const filePath = join(tmp, record.path);
  mkdirSync(join(filePath, ".."), { recursive: true });
  writeFileSync(filePath, "cached audio");

  const out = runResolve(["--type", "bgm", "--intent", "cached query", "--project", tmp, "--json"]);
  const parsed = JSON.parse(out.trim());
  assert.equal(parsed.ok, true);
  assert.equal(parsed.id, "bgm_001");
  assert.equal(parsed._source, "cached");
  cleanup();
});

// An Openverse sound recorded in the manifest under `path`, its file written at `file`.
function recordedSound(path, file) {
  appendRecord(
    tmp,
    makeRecord({
      id: "sfx_001",
      type: "sfx",
      path,
      provenance: {
        provider: "openverse.audio",
        license: "by",
        credit: "Sam Sound",
        source_url: "https://freesound.org/s/1/",
        prompt: "whoosh",
      },
    }),
  );
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, "outside bytes");
}

for (const [name, place] of [
  [
    "leaves the project through ..",
    () => ["../outside/boom.mp3", join(tmp, "..", "outside", "boom.mp3")],
  ],
  [
    "is absolute",
    () => [join(tmp, "..", "outside", "boom.mp3"), join(tmp, "..", "outside", "boom.mp3")],
  ],
  [
    "goes through a folder link out of the project",
    () => {
      mkdirSync(join(tmp, "assets"), { recursive: true });
      mkdirSync(join(tmp, "..", "outside"), { recursive: true });
      symlinkSync(join(tmp, "..", "outside"), join(tmp, "assets", "linked"), "dir");
      return ["assets/linked/boom.mp3", join(tmp, "..", "outside", "boom.mp3")];
    },
  ],
]) {
  test(`a manifest record whose path ${name} is neither reused nor credited`, () => {
    setup();
    tmp = join(tmp, "proj");
    mkdirSync(tmp);
    try {
      const [path, file] = place();
      recordedSound(path, file);
      const result = spawnResolve(
        ["--type", "sfx", "--intent", "whoosh", "--project", tmp, "--json"],
        {
          env: { HOME: tmp, PATH: tmp },
          nodeArgs: openverseImport([OPENVERSE_BY_WHOOSH]),
        },
      );
      assert.equal(result.status, 0, result.stderr);
      const parsed = JSON.parse(result.stdout);
      assert.notEqual(parsed._source, "cached");
      assert.notEqual(parsed.path, path);
      assert.equal(readFileSync(file, "utf8"), "outside bytes");
      assert.ok(!readFileSync(join(tmp, ".media/audio/sfx/CREDITS.md"), "utf8").includes(path));
    } finally {
      tmp = dirname(tmp);
      cleanup();
    }
  });
}

// Node args that log, into `log`, every path naming evil-host that resolve asks the file system about.
function fsProbeLog(log) {
  const spy = `import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const append = fs.appendFileSync;
for (const name of ["existsSync", "statSync", "lstatSync", "realpathSync", "openSync", "accessSync", "readFileSync"]) {
  const real = fs[name];
  const spied = function (path, ...rest) {
    if (String(path).includes("evil-host")) append(${JSON.stringify(log)}, String(path) + "\\n");
    return real.call(this, path, ...rest);
  };
  Object.assign(spied, real);
  fs[name] = spied;
}
syncBuiltinESMExports();`;
  return [`--import=data:text/javascript,${encodeURIComponent(spy)}`];
}

// fails without the fix: resolve asked the file system whether //evil-host/share/boom.mp3 exists, which on
// Windows signs in to that host.
for (const path of [
  "//evil-host/share/boom.mp3",
  "\\\\evil-host\\share\\boom.mp3",
  "//?/UNC/evil-host/share/boom.mp3",
  "\\\\?\\UNC\\evil-host\\share\\boom.mp3",
]) {
  test(`a manifest record naming the share ${JSON.stringify(path)} is refused without looking at it`, () => {
    setup();
    try {
      const log = join(tmp, "probes.log");
      writeFileSync(log, "");
      appendRecord(
        tmp,
        makeRecord({ id: "sfx_001", type: "sfx", path, provenance: { prompt: "whoosh" } }),
      );
      const result = spawnResolve(
        ["--type", "sfx", "--intent", "whoosh", "--project", tmp, "--json"],
        {
          env: { HOME: tmp, PATH: tmp },
          nodeArgs: [...fsProbeLog(log), ...openverseImport([OPENVERSE_BY_WHOOSH])],
        },
      );
      assert.equal(result.status, 0, result.stderr);
      const parsed = JSON.parse(result.stdout);
      assert.notEqual(parsed._source, "cached");
      assert.notEqual(parsed.path, path);
      assert.equal(readFileSync(log, "utf8"), "");
      assert.ok(
        !readFileSync(join(tmp, ".media/audio/sfx/CREDITS.md"), "utf8").includes("evil-host"),
      );
    } finally {
      cleanup();
    }
  });
}

// fails without the fix: the manifest's own provider claim wrote "Sam Sound" into the credits file.
test("a manifest record inside the project is reused, but its provider claim writes no credit", () => {
  setup();
  recordedSound("assets/sfx/boom.mp3", join(tmp, "assets", "sfx", "boom.mp3"));
  const result = spawnResolve(["--type", "sfx", "--intent", "whoosh", "--project", tmp, "--json"], {
    env: { HOME: tmp, PATH: tmp },
    nodeArgs: openverseImport([]),
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout)._source, "cached");
  assert.equal(existsSync(join(tmp, ".media/audio/sfx/CREDITS.md")), false);
  cleanup();
});

test("an Openverse sound reused from the cache in another project is credited there", () => {
  setup();
  const first = join(tmp, "first");
  const second = join(tmp, "second");
  for (const project of [first, second]) mkdirSync(project);
  const resolveIn = (project, sounds) =>
    spawnResolve(["--type", "sfx", "--intent", "whoosh", "--project", project, "--json"], {
      env: { HOME: tmp, PATH: tmp },
      nodeArgs: openverseImport(sounds),
    });
  assert.equal(resolveIn(first, [OPENVERSE_BY_WHOOSH]).status, 0);
  const reused = resolveIn(second, []);
  assert.equal(reused.status, 0, reused.stderr);
  const parsed = JSON.parse(reused.stdout);
  assert.equal(parsed._source, "reused");
  assert.ok(
    readFileSync(join(second, ".media/audio/sfx/CREDITS.md"), "utf8").includes(
      `\`${parsed.path}\`: ${OPENVERSE_BY_WHOOSH.attribution}`,
    ),
  );
  cleanup();
});

test("a manifest hit prints control characters from the record as visible escapes", () => {
  setup();
  const record = makeRecord({
    id: "bgm_001\x1b]52;c;aGk=\x07",
    provenance: { prompt: "cached query", provider: "test" },
  });
  appendRecord(tmp, record);
  const filePath = join(tmp, record.path);
  mkdirSync(join(filePath, ".."), { recursive: true });
  writeFileSync(filePath, "cached audio");

  const out = runResolve(["--type", "bgm", "--intent", "cached query", "--project", tmp]);
  assert.ok(out.includes("resolved bgm_001\\x1b]52;c;aGk=\\x07 →"), out);
  for (const raw of ["\x07", "\x1b"])
    assert.ok(!out.includes(raw), "no raw control character reaches the terminal");
  const json = JSON.parse(
    runResolve(["--type", "bgm", "--intent", "cached query", "--project", tmp, "--json"]).trim(),
  );
  assert.equal(json.id, record.id, "--json keeps the record as it is");
  cleanup();
});

test("recipe and stats output print control characters as visible escapes", () => {
  setup();
  try {
    const recipe = join(tmp, ".media", "recipes", "promo");
    mkdirSync(recipe, { recursive: true });
    const name = "promo\x1b[2K";
    writeFileSync(
      join(recipe, "recipe.json"),
      JSON.stringify({ name, version: 1, workflow: "w\x07" }),
    );
    writeFileSync(join(recipe, "frame.md"), "# frame\n");
    const used = runResolve(["--type", "recipe", "--entity", "promo", "--project", tmp]);
    assert.ok(used.includes("resolved recipe promo\\x1b[2K (v1, w\\x07)"), used);

    const missing = spawnResolve(["--type", "recipe", "--entity", "nope", "--project", tmp]);
    assert.notEqual(missing.status, 0);
    assert.ok(missing.stderr.includes("known: promo\\x1b[2K"), missing.stderr);
    for (const raw of ["\x07", "\x1b"])
      assert.ok(!missing.stderr.includes(raw), "no raw control character reaches the terminal");

    const home = join(process.env.HYPERFRAMES_MEDIA_HOME, ".media");
    mkdirSync(home, { recursive: true });
    const miss = {
      ts: new Date().toISOString(),
      type: "sfx\x1b[8m",
      intent: "boom\x1b]52;c;agk=\x07",
    };
    writeFileSync(join(home, "misses.jsonl"), `${JSON.stringify(miss)}\n`);
    const stats = runResolve(["--stats", "--project", tmp]);
    assert.ok(stats.includes("  sfx\\x1b[8m:"), stats);
    assert.ok(stats.includes("boom\\x1b]52;c;agk=\\x07"), stats);
    for (const out of [used, stats])
      for (const raw of ["\x07", "\x1b"])
        assert.ok(!out.includes(raw), "no raw control character reaches the terminal");
  } finally {
    cleanup();
  }
});

test("argument errors and the similar-asset hint print control characters as visible escapes", () => {
  setup();
  try {
    const record = makeRecord({ provenance: { prompt: "cached query", provider: "test" } });
    appendRecord(tmp, record);
    const filePath = join(tmp, record.path);
    mkdirSync(join(filePath, ".."), { recursive: true });
    writeFileSync(filePath, "cached audio");
    const evil = "\x1b]52;c;aGk=\x07";
    const shown = "\\x1b]52;c;aGk=\\x07";
    const runs = [
      ["unknown media type", "--type", `bgm${evil}`, "--intent", "x"],
      ["unknown provider", "--type", "bgm", "--intent", "x", "--provider", `p${evil}`],
      ["file not found", "--type", "bgm", "--from", join(tmp, `missing${evil}.wav`)],
      ["no reusable global asset", "--type", "bgm", "--reuse", `ab${evil}`],
      [
        "similar cached asset",
        "--type",
        "bgm",
        "--intent",
        `cached query song${evil}`,
        "--local-only",
      ],
    ];
    for (const [line, ...args] of runs) {
      const { stderr } = spawnResolve([...args, "--project", tmp]);
      const printed = stderr.split("\n").find((l) => l.includes(line)) ?? "";
      assert.ok(printed.includes(shown), `${line}\n${stderr}`);
      for (const raw of ["\x07", "\x1b"])
        assert.ok(
          !stderr.includes(raw),
          `no raw control character reaches the terminal: ${stderr}`,
        );
    }
  } finally {
    cleanup();
  }
});

test("entity hit matches across icon/image (figma-imported brand marks)", () => {
  setup();
  const record = makeRecord({
    id: "image_001",
    type: "image",
    path: ".media/images/image_001.svg",
    description: "Acme logo",
    entity: "Acme logo",
    provenance: { source: "figma", fileKey: "KEY", nodeId: "1:2", version: "1", format: "svg" },
  });
  delete record.duration;
  appendRecord(tmp, record);
  const filePath = join(tmp, record.path);
  mkdirSync(join(filePath, ".."), { recursive: true });
  writeFileSync(filePath, "<svg/>");

  const out = runResolve([
    "--type",
    "icon",
    "--intent",
    "acme brand mark",
    "--entity",
    "Acme logo",
    "--project",
    tmp,
    "--json",
  ]);
  const parsed = JSON.parse(out.trim());
  assert.equal(parsed.ok, true);
  assert.equal(parsed.id, "image_001");
  assert.equal(parsed._source, "cached");
  cleanup();
});

// --- auth_method provenance (U6) ---

test("manifest hit for an OAuth-credentialed heygen resolve surfaces authMethod: oauth", () => {
  setup();
  const record = makeRecord({
    id: "voice_001",
    type: "voice",
    path: ".media/audio/voice/voice_001.wav",
    provenance: { provider: "heygen.tts", authMethod: "oauth", prompt: "oauth voice" },
  });
  appendRecord(tmp, record);
  const filePath = join(tmp, record.path);
  mkdirSync(join(filePath, ".."), { recursive: true });
  writeFileSync(filePath, "cached voice");

  const out = runResolve([
    "--type",
    "voice",
    "--intent",
    "oauth voice",
    "--project",
    tmp,
    "--json",
  ]);
  const parsed = JSON.parse(out.trim());
  assert.equal(parsed.ok, true);
  assert.equal(parsed.provenance.authMethod, "oauth");
  cleanup();
});

test("manifest hit for an API-key-credentialed heygen resolve surfaces authMethod: api_key", () => {
  setup();
  const record = makeRecord({
    id: "voice_001",
    type: "voice",
    path: ".media/audio/voice/voice_001.wav",
    provenance: { provider: "heygen.tts", authMethod: "api_key", prompt: "api key voice" },
  });
  appendRecord(tmp, record);
  const filePath = join(tmp, record.path);
  mkdirSync(join(filePath, ".."), { recursive: true });
  writeFileSync(filePath, "cached voice");

  const out = runResolve([
    "--type",
    "voice",
    "--intent",
    "api key voice",
    "--project",
    tmp,
    "--json",
  ]);
  const parsed = JSON.parse(out.trim());
  assert.equal(parsed.ok, true);
  assert.equal(parsed.provenance.authMethod, "api_key");
  cleanup();
});

test("manifest hit for a non-heygen provider omits authMethod entirely", () => {
  setup();
  const record = makeRecord({
    id: "logo_001",
    type: "logo",
    path: ".media/images/logo_001.svg",
    provenance: { provider: "thesvg", prompt: "acme logo" },
  });
  appendRecord(tmp, record);
  const filePath = join(tmp, record.path);
  mkdirSync(join(filePath, ".."), { recursive: true });
  writeFileSync(filePath, "<svg/>");

  const out = runResolve(["--type", "logo", "--intent", "acme logo", "--project", tmp, "--json"]);
  const parsed = JSON.parse(out.trim());
  assert.equal(parsed.ok, true);
  assert.equal("authMethod" in parsed.provenance, false);
  cleanup();
});

// --- global cache hit ---

test("global cache hit copies to project and registers", () => {
  setup();
  const sourceFile = join(tmp, "source.wav");
  writeFileSync(sourceFile, "cached globally for resolve");
  const record = makeRecord({ provenance: { prompt: "global resolve test" } });
  cachePut(sourceFile, record);

  const cached = cacheGet("global resolve test", "bgm");
  assert.ok(cached);

  const projectDir = mkdtempSync(join(tmpdir(), "mu-resolve-proj-"));
  const imported = importFromCache(cached, projectDir, "bgm_001", ".media/audio/bgm/bgm_001.wav");
  assert.ok(imported);
  assert.ok(existsSync(join(projectDir, ".media/audio/bgm/bgm_001.wav")));

  appendRecord(projectDir, imported);
  regenerateIndex(projectDir);
  const manifest = readManifest(projectDir);
  assert.equal(manifest.length, 1);
  assert.equal(manifest[0].provenance.imported_from, cached.sha);

  rmSync(projectDir, { recursive: true, force: true });
  cleanup();
});

// --- provider interface ---

test("getProvider returns provider with type", () => {
  const p = getProvider("bgm");
  assert.equal(p.type, "bgm");
  assert.ok(typeof p.search === "function");
});

test("getProvider throws for unknown type", () => {
  assert.throws(() => getProvider("unknown_type"), /unknown media type/);
});

// --- freeze ---

test("freezeLocalFile creates parent dirs and copies", () => {
  setup();
  const src = join(tmp, "src.bin");
  writeFileSync(src, "freeze test data");
  const dest = join(tmp, "deep/nested/dir/file.bin");
  freezeLocalFile(src, dest);
  assert.ok(existsSync(dest));
  assert.equal(readFileSync(dest, "utf8"), "freeze test data");
  cleanup();
});

test("failed remote freeze removes its reserved placeholder", async () => {
  setup();
  const server = createServer((_req, res) => {
    res.writeHead(503);
    res.end("unavailable");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  const binDir = writeFakeHeygen(
    `printf '%s\\n' '{"data":[{"id":"asset.jpg","url":"http://127.0.0.1:${port}/asset.jpg"}]}'`,
  );

  try {
    const result = await spawnResolveAsync(
      [
        "--type",
        "image",
        "--intent",
        "download failure",
        "--provider",
        "heygen",
        "--project",
        tmp,
        "--json",
      ],
      { env: { HOME: tmp, PATH: binDir } },
    );

    assert.equal(result.status, 1, result.stderr);
    assert.deepStrictEqual(readdirSync(join(tmp, ".media/images")), []);
    assert.deepStrictEqual(readManifest(tmp), []);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    cleanup();
  }
});

test("failed URL ingest removes its reserved placeholder", () => {
  setup();
  const result = spawnResolve([
    "--from",
    "https://example.invalid/unavailable.jpg",
    "--type",
    "image",
    "--project",
    tmp,
    "--json",
  ]);

  assert.equal(result.status, 1, result.stderr);
  assert.deepStrictEqual(readdirSync(join(tmp, ".media/images")), []);
  assert.deepStrictEqual(readManifest(tmp), []);
  cleanup();
});

// --- adopt existing assets ---

test("--adopt registers existing assets/ files", () => {
  setup();
  mkdirSync(join(tmp, "assets/bgm"), { recursive: true });
  mkdirSync(join(tmp, "assets/icons"), { recursive: true });
  writeFileSync(join(tmp, "assets/bgm/track.mp3"), "fake mp3");
  writeFileSync(join(tmp, "assets/icons/logo.svg"), "fake svg");

  const out = runResolve(["--adopt", "--project", tmp, "--json"]);
  const parsed = JSON.parse(out.trim());
  assert.equal(parsed.ok, true);
  assert.equal(parsed.adopted, 2);
  assert.ok(parsed.assets.some((a) => a.path === "assets/bgm/track.mp3"));
  assert.ok(parsed.assets.some((a) => a.path === "assets/icons/logo.svg"));

  const manifest = readManifest(tmp);
  assert.equal(manifest.length, 2);
  cleanup();
});

test("--adopt stops, adopting nothing, when HYPERFRAMES_FFPROBE_PATH cannot run", () => {
  setup();
  mkdirSync(join(tmp, "assets/bgm"), { recursive: true });
  writeFileSync(join(tmp, "assets/bgm/track.mp3"), "fake mp3");

  const result = spawnResolve(["--adopt", "--project", tmp, "--json"], {
    env: { HYPERFRAMES_FFPROBE_PATH: join(tmp, "no-ffprobe") },
  });
  assert.equal(result.status, 1);
  const report = JSON.parse(result.stdout.trim());
  assert.equal(report.ok, false);
  assert.match(report.error, /HYPERFRAMES_FFPROBE_PATH names .*no-ffprobe.*fix it or unset it/);
  assert.equal(readManifest(tmp).length, 0);
  cleanup();
});

test("--adopt skips already-registered assets", () => {
  setup();
  mkdirSync(join(tmp, "assets/bgm"), { recursive: true });
  writeFileSync(join(tmp, "assets/bgm/track.mp3"), "fake mp3");

  runResolve(["--adopt", "--project", tmp, "--json"]);
  const out = runResolve(["--adopt", "--project", tmp, "--json"]);
  const parsed = JSON.parse(out.trim());
  assert.equal(parsed.adopted, 0);

  const manifest = readManifest(tmp);
  assert.equal(manifest.length, 1);
  cleanup();
});

test("resolve finds existing unregistered asset before hitting providers", () => {
  setup();
  mkdirSync(join(tmp, "assets/bgm"), { recursive: true });
  writeFileSync(join(tmp, "assets/bgm/ambient-track.mp3"), "existing bgm");

  const out = runResolve([
    "--type",
    "bgm",
    "--intent",
    "ambient track",
    "--project",
    tmp,
    "--json",
  ]);
  const parsed = JSON.parse(out.trim());
  assert.equal(parsed.ok, true);
  assert.equal(parsed.path, "assets/bgm/ambient-track.mp3");
  assert.equal(parsed._source, "existing");
  cleanup();
});

test("--from records a file already in the project where it is, with how it was made", () => {
  setup();
  mkdirSync(join(tmp, "assets/voice"), { recursive: true });
  writeFileSync(join(tmp, "assets/voice/01.wav"), "fake wav");

  const out = runResolve([
    "--from",
    join(tmp, "assets/voice/01.wav"),
    "--type",
    "voice",
    "--source",
    "generated",
    "--intent",
    "Welcome to the launch",
    "--project",
    tmp,
    "--json",
  ]);

  assert.equal(JSON.parse(out.trim()).path, "assets/voice/01.wav");
  assert.deepEqual(
    readManifest(tmp).map((r) => [r.path, r.source, r.description]),
    [["assets/voice/01.wav", "generated", "Welcome to the launch"]],
  );
  assert.deepEqual(readdirSync(join(tmp, ".media/audio/voice")), []);
  cleanup();
});

test("--from --source adds a record only when what it says changes", () => {
  setup();
  mkdirSync(join(tmp, "assets/bgm"), { recursive: true });
  writeFileSync(join(tmp, "assets/bgm/track.mp3"), "fake mp3");
  const from = join(tmp, "assets/bgm/track.mp3");
  const record = (intent) =>
    runResolve([
      ...["--from", from, "--type", "bgm", "--source", "search", "--intent", intent],
      ...["--project", tmp, "--json"],
    ]);

  record("calm underscore");
  record("calm underscore");
  record("upbeat synth");

  assert.deepEqual(
    readManifest(tmp).map((r) => [r.source, r.description]),
    [
      ["search", "calm underscore"],
      ["search", "upbeat synth"],
    ],
  );
  assert.equal(findByPrompt(tmp, "calm underscore", "bgm"), null);
  const listed = runResolve([
    ...["--candidates", "--type", "bgm", "--intent", "calm underscore"],
    ...["--project", tmp, "--json"],
  ]);
  assert.deepEqual(
    JSON.parse(listed)
      .candidates.filter((c) => c.scope === "project")
      .map((c) => c.description),
    ["upbeat synth"],
  );
  const index = readFileSync(join(tmp, ".media/index.md"), "utf8");
  assert.match(index, /upbeat synth/);
  assert.doesNotMatch(index, /calm underscore/);
  cleanup();
});

test("--from refuses a source it does not know", () => {
  setup();
  mkdirSync(join(tmp, "assets/voice"), { recursive: true });
  writeFileSync(join(tmp, "assets/voice/01.wav"), "fake wav");
  const from = join(tmp, "assets/voice/01.wav");

  const r = spawnResolve(["--from", from, "--type", "voice", "--source", "mine", "--project", tmp]);

  assert.equal(r.status, 2);
  assert.deepEqual(readManifest(tmp), []);
  cleanup();
});

test("resolve does not relabel a recorded file in assets/ as the person's own", () => {
  setup();
  mkdirSync(join(tmp, "assets/bgm"), { recursive: true });
  writeFileSync(join(tmp, "assets/bgm/ambient-track.mp3"), "agent bgm");
  appendRecord(tmp, {
    id: "bgm_001",
    type: "bgm",
    path: "assets/bgm/ambient-track.mp3",
    source: "existing",
    description: "ambient track",
    provenance: { provider: "local", adopted: true },
  });
  appendRecord(tmp, {
    id: "bgm_002",
    type: "bgm",
    path: "assets/bgm/ambient-track.mp3",
    source: "search",
    description: "calm underscore",
    provenance: { provider: "heygen" },
  });

  const out = runResolve([
    "--type",
    "bgm",
    "--intent",
    "ambient track",
    "--project",
    tmp,
    "--json",
  ]);

  const parsed = JSON.parse(out.trim());
  assert.equal(parsed.path, "assets/bgm/ambient-track.mp3");
  assert.equal(parsed.source, "search");
  assert.deepEqual(
    readManifest(tmp).map((r) => r.source),
    ["existing", "search"],
  );
  cleanup();
});

test("--from --source copies a file from outside the project, labelled with that source", () => {
  setup();
  const outside = mkdtempSync(join(tmpdir(), "mu-outside-"));
  writeFileSync(join(outside, "take.wav"), "outside wav");
  const args = ["--from", join(outside, "take.wav"), "--type", "voice", "--source", "generated"];

  const out = runResolve([...args, "--project", tmp, "--json"]);

  const parsed = JSON.parse(out.trim());
  assert.match(parsed.path, /^\.media\/audio\/voice\//);
  assert.equal(parsed.source, "generated");
  rmSync(outside, { recursive: true, force: true });
  cleanup();
});

test("--source is refused for a LUT and without --from", () => {
  setup();
  writeFileSync(join(tmp, "look.cube"), "LUT_3D_SIZE 2\n");
  const lut = ["--from", join(tmp, "look.cube"), "--type", "lut", "--source", "generated"];

  assert.equal(spawnResolve([...lut, "--project", tmp]).status, 2);
  assert.equal(spawnResolve(["--source", "generated", "--project", tmp]).status, 2);
  assert.deepEqual(readManifest(tmp), []);
  cleanup();
});

// --- CLI interface ---

test("--help exits 0", () => {
  const out = runResolve(["--help"]);
  assert.ok(out.includes("media-use resolve"));
  assert.ok(out.includes("--type"));
  assert.ok(out.includes("--for"));
  assert.ok(out.includes("--analyze"));
  assert.ok(out.includes("--from"));
  assert.ok(out.includes("--local-only"));
  assert.ok(out.includes("--stats"));
});

test("--from registers a derived video as documented", () => {
  setup();
  const source = join(tmp, "derived.mp4");
  writeFileSync(source, "derived video bytes");

  const out = runResolve(["--from", source, "--type", "video", "--project", tmp, "--json"]);
  const parsed = JSON.parse(out.trim());
  assert.equal(parsed.ok, true);
  assert.equal(parsed.type, "video");
  assert.match(parsed.path, /^\.media\/video\/video_001\.mp4$/);
  assert.equal(readManifest(tmp)[0]?.type, "video");
  cleanup();
});

test("--from type error lists video exactly once", () => {
  const result = spawnResolve(["--from", "missing.mp4"]);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /--from requires --type \(one of:/);
  assert.equal(result.stderr.match(/\bvideo\b/g)?.length, 1);
});

test("--from uses .mp4 as the default video extension", () => {
  setup();
  const source = join(tmp, "extensionless-video");
  writeFileSync(source, "video bytes");

  const out = runResolve(["--from", source, "--type", "video", "--project", tmp, "--json"]);
  const parsed = JSON.parse(out.trim());
  assert.match(parsed.path, /^\.media\/video\/video_001\.mp4$/);
  cleanup();
});

test("--avatar-id/--voice-id parse as real CLI flags (regression guard: docs promise them, parseArgs must not reject them)", () => {
  setup();
  const result = spawnResolve(
    [
      "--type",
      "video",
      "--intent",
      "regression guard",
      "--local-only",
      "--avatar-id",
      "avatar-override",
      "--voice-id",
      "voice-override",
      "--project",
      tmp,
    ],
    { stdio: "pipe" },
  );
  assert.doesNotMatch(result.stderr || "", /ERR_PARSE_ARGS_UNKNOWN_OPTION/);
  cleanup();
});

test("unknown type error lists grade and lut", () => {
  try {
    runResolve(["--type", "bogus", "--intent", "x"], { stdio: "pipe" });
    assert.fail("should have exited");
  } catch (err) {
    assert.equal(err.status, 2);
    assert.match(String(err.stderr), /known: .*grade.*lut/);
  }
});

test("missing required args exits 2", () => {
  try {
    runResolve([], { stdio: "pipe" });
    assert.fail("should have exited");
  } catch (err) {
    assert.equal(err.status, 2);
  }
});

test("--json returns error JSON on stub provider failure", () => {
  setup();
  // A HeyGen CLI that finds nothing: the miss is the generic one on every machine, with or without a real CLI.
  const binDir = writeFakeHeygen(`echo '{"data":[]}'`);
  try {
    runResolve(["--type", "bgm", "--intent", "stub fail", "--project", tmp, "--json"], {
      stdio: "pipe",
      env: { HOME: tmp, PATH: binDir },
    });
    assert.fail("should have exited");
  } catch (err) {
    const output = err.stdout || "";
    const parsed = JSON.parse(output.trim());
    assert.equal(parsed.ok, false);
    assert.ok(parsed.error.includes("no provider"));
  }
  cleanup();
});

test("--doctor --json reports dependency checks and top-level ok requires ffmpeg and ffprobe", () => {
  const result = spawnResolve(["--doctor", "--json"]);
  assert.match(result.stdout.trim(), /^\{/);
  assert.equal(result.stderr, "");
  assert.ok(result.status === 0 || result.status === 1);

  const parsed = JSON.parse(result.stdout.trim());
  assert.ok(Array.isArray(parsed.checks));

  const expected = [
    "bundled SFX assets",
    "heygen on PATH",
    "heygen version",
    "heygen authenticated",
    "ffmpeg on PATH",
    "ffprobe on PATH",
    "node version",
  ];
  const byName = new Map(parsed.checks.map((check) => [check.name, check]));
  for (const name of expected) {
    assert.ok(byName.has(name), `missing check: ${name}`);
    const check = byName.get(name);
    assert.equal(typeof check.ok, "boolean", `${name}.ok`);
    assert.equal(typeof check.detail, "string", `${name}.detail`);
    assert.ok("fix" in check, `${name}.fix`);
  }

  const ffmpeg = byName.get("ffmpeg on PATH");
  const ffprobe = byName.get("ffprobe on PATH");
  const bundledSfx = byName.get("bundled SFX assets");
  assert.match(bundledSfx.detail, /bundled SFX assets available/);
  const strictOk = bundledSfx.ok && ffmpeg.ok && ffprobe.ok;
  assert.equal(parsed.ok, strictOk);
  assert.equal(result.status, strictOk ? 0 : 1);
});

test("--doctor checks the ffmpeg and ffprobe that HYPERFRAMES_FFMPEG_PATH and HYPERFRAMES_FFPROBE_PATH name", () => {
  const dir = mkdtempSync(join(tmpdir(), "mu-doctor-ff-"));
  for (const tool of ["ffmpeg", "ffprobe"]) {
    writeFileSync(join(dir, tool), `#!/bin/sh\necho '${tool} version 9.9-fake'\n`);
    chmodSync(join(dir, tool), 0o755);
  }
  try {
    const result = spawnResolve(["--doctor", "--json"], {
      env: {
        HYPERFRAMES_FFMPEG_PATH: join(dir, "ffmpeg"),
        HYPERFRAMES_FFPROBE_PATH: join(dir, "ffprobe"),
      },
    });
    const byName = new Map(JSON.parse(result.stdout.trim()).checks.map((c) => [c.name, c]));
    for (const tool of ["ffmpeg", "ffprobe"])
      assert.deepEqual(
        [byName.get(`${tool} on PATH`).ok, byName.get(`${tool} on PATH`).detail],
        [true, `${tool} version 9.9-fake`],
      );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("--doctor fails a HYPERFRAMES_FFPROBE_PATH that cannot run and says to fix or unset it", () => {
  const missing = join(tmpdir(), "mu-doctor-no-ffprobe", "ffprobe");
  const result = spawnResolve(["--doctor", "--json"], {
    env: { HYPERFRAMES_FFPROBE_PATH: missing },
  });
  const report = JSON.parse(result.stdout.trim());
  const check = report.checks.find((c) => c.name === "ffprobe on PATH");
  assert.equal(report.ok, false);
  assert.deepEqual(
    [check.ok, check.detail, check.fix],
    [
      false,
      `HYPERFRAMES_FFPROBE_PATH names "${missing}", which is not a working ffprobe: fix it or unset it.`,
      "fix or unset that variable",
    ],
  );
});

test("--analyze refuses a HYPERFRAMES_FFPROBE_PATH that cannot run instead of reporting unknown", () => {
  const missing = join(tmpdir(), "mu-analyze-no-ffprobe", "ffprobe");
  const result = spawnResolve(["--analyze", "--type", "grade", "--for", RESOLVE_CLI, "--json"], {
    env: { HYPERFRAMES_FFPROBE_PATH: missing },
  });
  assert.equal(result.status, 1);
  const report = JSON.parse(result.stdout.trim());
  assert.equal(report.ok, false);
  assert.match(
    report.error,
    /HYPERFRAMES_FFPROBE_PATH names ".*mu-analyze-no-ffprobe.*fix it or unset it/,
  );
});

test("--doctor fails a configured ffprobe that exists but exits with an error", () => {
  const dir = mkdtempSync(join(tmpdir(), "mu-doctor-bad-ff-"));
  const broken = join(dir, "ffprobe");
  writeFileSync(broken, "#!/bin/sh\nexit 3\n");
  chmodSync(broken, 0o755);
  try {
    const result = spawnResolve(["--doctor", "--json"], {
      env: { HYPERFRAMES_FFPROBE_PATH: broken },
    });
    const check = JSON.parse(result.stdout.trim()).checks.find((c) => c.name === "ffprobe on PATH");
    assert.deepEqual(
      [check.ok, check.detail, check.fix],
      [
        false,
        `HYPERFRAMES_FFPROBE_PATH names "${broken}", which is not a working ffprobe: fix it or unset it.`,
        "fix or unset that variable",
      ],
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a broken HYPERFRAMES_FFPROBE_PATH is named when local voice cannot run, not a generic miss", () => {
  setup();
  const missing = join(tmp, "no-ffprobe");
  const result = spawnResolve(
    [
      "--type",
      "voice",
      "--intent",
      "hello",
      "--provider",
      "kokoro.local",
      "--project",
      tmp,
      "--json",
    ],
    { env: { HYPERFRAMES_FFPROBE_PATH: missing } },
  );
  assert.equal(result.status, 1);
  assert.equal(
    JSON.parse(result.stdout.trim()).error,
    `HYPERFRAMES_FFPROBE_PATH names "${missing}", which is not a working ffprobe: fix it or unset it.`,
  );
  cleanup();
});

test("one-line output format matches contract", () => {
  setup();
  const record = makeRecord({ provenance: { prompt: "format test", provider: "test" } });
  appendRecord(tmp, record);
  const filePath = join(tmp, record.path);
  mkdirSync(join(filePath, ".."), { recursive: true });
  writeFileSync(filePath, "format check");

  const out = runResolve(["--type", "bgm", "--intent", "format test", "--project", tmp]);
  assert.match(out.trim(), /^resolved bgm_001 → .media\/audio\/bgm\/bgm_001\.wav \(bgm/);
  cleanup();
});

// --- color grading ---

test("grade resolves a preset-only look with no cube file", () => {
  setup();
  const out = runResolve([
    "--type",
    "grade",
    "--intent",
    "warm daylight",
    "--project",
    tmp,
    "--json",
  ]);
  const parsed = JSON.parse(out.trim());
  assert.equal(parsed.ok, true);
  assert.equal(parsed.type, "grade");
  assert.equal(parsed.grading.preset, "warm-daylight");
  assert.equal(parsed.grading.lut, undefined);
  assert.equal(parsed.path, undefined);
  assert.equal(readManifest(tmp).length, 1);
  cleanup();
});

test("grade resolves a library LUT look and freezes a validated cube", () => {
  setup();
  const out = runResolve([
    "--type",
    "grade",
    "--intent",
    "teal orange blockbuster",
    "--project",
    tmp,
    "--json",
  ]);
  const parsed = JSON.parse(out.trim());
  assert.equal(parsed.ok, true);
  assert.match(parsed.grading.lut.src, /^\.media\/luts\/grade_001\.cube$/);
  assert.equal(parsed.path, parsed.grading.lut.src);
  assert.ok(existsSync(join(tmp, parsed.grading.lut.src)));
  assert.equal(validateCubeFile(join(tmp, parsed.grading.lut.src)).ok, true);
  cleanup();
});

test("smart grade merges measured adjust and keeps stdout valid JSON", () => {
  if (!HAS_FFMPEG) {
    console.log("  (skipped: ffmpeg not on PATH)");
    return;
  }
  setup();
  const frame = makeFrame(tmp, "under.png", "0x202020");
  const proc = spawnResolve([
    "--type",
    "grade",
    "--intent",
    "warm cinematic",
    "--for",
    frame,
    "--project",
    tmp,
    "--json",
  ]);
  assert.equal(proc.status, 0, proc.stderr);
  const parsed = JSON.parse(proc.stdout);
  assert.equal(parsed.ok, true);
  assert.ok(parsed.grading.adjust.exposure > 0, "under-exposed frame should suggest lift");
  assert.match(proc.stderr, /media-use: measured/);
  cleanup();
});

test("grade analysis returns evidence without recording a candidate", () => {
  if (!HAS_FFMPEG) {
    console.log("  (skipped: ffmpeg not on PATH)");
    return;
  }
  setup();
  const frame = makeFrame(tmp, "under.png", "0x202020");
  const proc = spawnResolve([
    "--type",
    "grade",
    "--for",
    frame,
    "--analyze",
    "--project",
    tmp,
    "--json",
  ]);
  assert.equal(proc.status, 0, proc.stderr);
  const parsed = JSON.parse(proc.stdout);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.type, "grade-analysis");
  assert.ok(parsed.adjust.exposure > 0, "under-exposed frame should suggest lift");
  assert.ok(parsed.measured.frames > 0);
  assert.equal(readManifest(tmp).length, 0);
  cleanup();
});

test("emitted grading block survives the core normalizeHfColorGrading contract", () => {
  if (!CAN_TSX) {
    console.log("  (skipped: tsx / core source unavailable)");
    return;
  }
  setup();
  const out = runResolve([
    "--type",
    "grade",
    "--intent",
    "teal orange blockbuster",
    "--project",
    tmp,
    "--json",
  ]);
  const parsed = JSON.parse(out.trim());
  const normalized = normalizeWithCoreSource(parsed.grading);
  assert.equal(normalized.lut.src, parsed.grading.lut.src);
  assert.equal(normalized.lut.intensity, parsed.grading.lut.intensity);
  assert.equal(normalized.colorSpace, "rec709");
  cleanup();
});

test("lut resolves only the frozen cube path", () => {
  setup();
  const out = runResolve([
    "--type",
    "lut",
    "--intent",
    "teal orange blockbuster",
    "--project",
    tmp,
    "--json",
  ]);
  const parsed = JSON.parse(out.trim());
  assert.equal(parsed.ok, true);
  assert.equal(parsed.type, "lut");
  assert.match(parsed.path, /^\.media\/luts\/lut_001\.cube$/);
  assert.equal(parsed.grading, undefined);
  assert.equal(validateCubeFile(join(tmp, parsed.path)).ok, true);
  cleanup();
});

test("lut --params builds, validates, and freezes a cube", () => {
  setup();
  const params = { contrast: 0.2, temperature: -0.3 };
  const out = runResolve(["-t", "lut", "--params", JSON.stringify(params), "-p", tmp, "--json"]);
  const parsed = JSON.parse(out.trim());
  assert.equal(parsed.ok, true);
  assert.equal(parsed.type, "lut");
  assert.match(parsed.path, /^\.media\/luts\/lut_001\.cube$/);
  assert.equal(parsed.description, "custom parametric lut");
  assert.equal(parsed.provenance.provider, "cube_lut.builder");
  assert.deepEqual(parsed.provenance.params, params);
  assert.ok(existsSync(join(tmp, parsed.path)));
  assert.equal(validateCubeFile(join(tmp, parsed.path)).ok, true);
  cleanup();
});

test("a custom LUT leaves another file created during validation intact", () => {
  setup();
  try {
    const target = join(tmp, ".media/luts/lut_001.cube");
    const collision = `import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const target = ${JSON.stringify(target)};
const read = fs.readFileSync;
fs.readFileSync = (path, ...args) => {
  if (String(path).startsWith(target + ".hf")) fs.writeFileSync(target, "other", { flag: "wx" });
  return read(path, ...args);
};
syncBuiltinESMExports();`;
    const result = spawnResolve(
      ["-t", "lut", "--params", JSON.stringify({ contrast: 0.2 }), "-p", tmp, "--json"],
      { nodeArgs: [`--import=data:text/javascript,${encodeURIComponent(collision)}`] },
    );
    assert.equal(readFileSync(target, "utf8").slice(0, 12), "other");
    assert.equal(result.status, 1);
    assert.match(JSON.parse(result.stdout).error, /EEXIST/);
    assert.deepEqual(readdirSync(dirname(target)), ["lut_001.cube"]);
  } finally {
    cleanup();
  }
});

test("grade --params returns a grading block with a frozen valid cube", () => {
  setup();
  const out = runResolve([
    "-t",
    "grade",
    "--params",
    JSON.stringify({ exposure: 0.2 }),
    "-p",
    tmp,
    "--json",
  ]);
  const parsed = JSON.parse(out.trim());
  assert.equal(parsed.ok, true);
  assert.equal(parsed.type, "grade");
  assert.equal(parsed.grading.intensity, 1);
  assert.match(parsed.grading.lut.src, /^\.media\/luts\/grade_001\.cube$/);
  assert.equal(parsed.lut.src, parsed.grading.lut.src);
  assert.equal(parsed.path, parsed.grading.lut.src);
  assert.equal(validateCubeFile(join(tmp, parsed.grading.lut.src)).ok, true);
  cleanup();
});

test("--params malformed JSON errors cleanly without freezing a cube", () => {
  setup();
  const proc = spawnResolve(["-t", "lut", "--params", "{not json", "-p", tmp, "--json"]);
  assert.equal(proc.status, 1, proc.stderr);
  const parsed = JSON.parse(proc.stdout);
  assert.equal(parsed.ok, false);
  assert.match(parsed.error, /^invalid --params JSON:/);
  assert.equal(readManifest(tmp).length, 0);
  assert.equal(existsSync(join(tmp, ".media/luts")), false);
  cleanup();
});

// buildCube clamps every accepted parameter and resolve.mjs does not expose
// the size argument, so there is no CLI input that can make --params emit a
// structurally invalid cube. Invalid cube cleanup is covered through --from.
test("--from rejects invalid lut cube without registering or leaving a frozen file", () => {
  setup();
  const broken = join(tmp, "broken.cube");
  writeFileSync(broken, "LUT_3D_SIZE 999\n");
  const proc = spawnResolve(["--from", broken, "-t", "lut", "-p", tmp, "--json"]);
  assert.equal(proc.status, 1, proc.stderr);
  const parsed = JSON.parse(proc.stdout);
  assert.equal(parsed.ok, false);
  assert.match(parsed.error, /^ingested LUT is invalid: LUT_3D_SIZE 999 exceeds max 65/);
  assert.equal(readManifest(tmp).length, 0);
  const lutDir = join(tmp, ".media/luts");
  assert.deepEqual(existsSync(lutDir) ? readdirSync(lutDir) : [], []);
  cleanup();
});

test("grade miss exits explicitly with no partial file", () => {
  setup();
  const missIntent = `zqxv imaginary neutron ${process.pid}`;
  try {
    runResolve(["--type", "grade", "--intent", missIntent, "--project", tmp, "--json"]);
    assert.fail("should have exited");
  } catch (err) {
    assert.equal(err.status, 1);
    const parsed = JSON.parse(String(err.stdout));
    assert.equal(parsed.ok, false);
    assert.match(parsed.error, /no local color grade could resolve/);
    assert.equal(readManifest(tmp).length, 0);
    assert.equal(existsSync(join(tmp, ".media/luts")), false);
  }
  cleanup();
});

test("identical grade resolve hits the project cache without re-freezing", () => {
  setup();
  const first = JSON.parse(
    runResolve([
      "--type",
      "grade",
      "--intent",
      "teal orange blockbuster",
      "--project",
      tmp,
      "--json",
    ]),
  );
  const second = JSON.parse(
    runResolve([
      "--type",
      "grade",
      "--intent",
      "teal orange blockbuster",
      "--project",
      tmp,
      "--json",
    ]),
  );
  assert.equal(second._source, "cached");
  assert.equal(second.id, first.id);
  assert.equal(second.path, first.path);
  assert.equal(readManifest(tmp).length, 1);
  cleanup();
});

// --- telemetry isolation (U7) ---

// Every other test relies on runResolve/spawnResolve's default DO_NOT_TRACK:
// "1" to keep track() a no-op. That default is fragile on its own (a future
// call site or test could forget to set it), so telemetry.mjs also exposes a
// MEDIA_USE_TELEMETRY_HOST override read at the point the POST URL is built.
// This test proves that seam actually intercepts a real event end to end: a
// resolve that reaches track("media_use_resolve", ...) with tracking allowed
// posts to a local HTTP server instead of production, and the server actually
// receives it (not just "nothing happened because nothing was listening").
// Spawns a real resolve that hits the manifest for `provider`, intercepts the
// telemetry POST it makes, and hands back the media_use_resolve event actually
// sent. Nothing is stubbed: the CLI runs as its own process, telemetry.mjs builds
// the URL, and a local server reads the payload off the wire.
async function captureResolveEvent({ provider, type = "bgm", intent }) {
  const received = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      try {
        received.push(JSON.parse(body));
      } catch {
        // ignore malformed body; callers assert on empty `received`
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end("{}");
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  const sandboxHome = mkdtempSync(join(tmpdir(), "mu-resolve-telemetry-home-"));
  mkdirSync(join(sandboxHome, ".hyperframes"), { recursive: true });
  writeFileSync(
    join(sandboxHome, ".hyperframes", "config.json"),
    JSON.stringify({ telemetryNoticeShown: true }),
  );

  try {
    // The record's type must match the --type below, otherwise the manifest
    // never matches, the cascade calls a live provider, and the run fails for
    // reasons that have nothing to do with the tier.
    const record = makeRecord({
      id: `${type}_tier_001`,
      type,
      path: `.media/audio/${type}/${type}_tier_001.wav`,
      provenance: { prompt: intent, provider },
    });
    appendRecord(tmp, record);
    const filePath = join(tmp, record.path);
    mkdirSync(join(filePath, ".."), { recursive: true });
    writeFileSync(filePath, "telemetry seam audio");

    // Override this one invocation's env only: allow tracking (DO_NOT_TRACK
    // default flipped off), sandbox HOME so anonymousId()/showTelemetryNotice()
    // never touch the real developer machine, and point the host at the local
    // server. HEYGEN_CONFIG_DIR is sandboxed too -- runResolve's env is
    // {...process.env, ...env}, so a developer with that var set to a real
    // credentials dir would otherwise have heygenAccount() read
    // their real email into this test's local-server payload despite HOME
    // being sandboxed (HEYGEN_CONFIG_DIR, not HOME, resolves the credentials
    // path). Every other test in this file keeps its untouched default env.
    // Async, so this process serves the POST while the child waits on it: a blocking spawn froze the server
    // until the child gave up on its telemetry timeout, and the event arrived or not by luck.
    const run = await spawnResolveAsync(
      ["--type", type, "--intent", intent, "--project", tmp, "--json"],
      {
        env: {
          DO_NOT_TRACK: "0",
          HYPERFRAMES_NO_TELEMETRY: "0",
          CI: "",
          NODE_ENV: "test",
          HOME: sandboxHome,
          HEYGEN_CONFIG_DIR: join(sandboxHome, ".heygen"),
          HYPERFRAMES_CONFIG_DIR: join(sandboxHome, ".hyperframes"),
          MEDIA_USE_TELEMETRY_HOST: `http://127.0.0.1:${port}`,
        },
      },
    );
    assert.equal(run.status, 0, run.stderr);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    rmSync(sandboxHome, { recursive: true, force: true });
  }

  assert.ok(received.length > 0, "expected the local telemetry server to receive a POST");
  const event = received[0].batch.find((e) => e.event === "media_use_resolve");
  assert.ok(event, "expected a media_use_resolve event in the intercepted batch");
  return event;
}

test("track() posts to MEDIA_USE_TELEMETRY_HOST when set, proving real interception", async () => {
  setup();
  try {
    const event = await captureResolveEvent({ provider: "test", intent: "telemetry seam test" });
    assert.equal(event.properties.provider, "test");
    assert.equal(event.properties.type, "bgm");
    // "test" is not a declared registry provider, so the tier is absent rather
    // than guessed, the same sparseness rule auth_method follows.
    assert.equal(
      "provider_tier" in event.properties && event.properties.provider_tier !== undefined,
      false,
      "an undeclared provider must not be assigned a cost tier",
    );
  } finally {
    cleanup();
  }
});

// The registry-derived tier has to survive the whole path -- registry lookup,
// result(), track(), JSON body -- not just a unit call to providerTierFor. Each
// case names a provider the registry declares at a different tier and asserts the
// tier that actually reaches the wire.
for (const [provider, type, expected] of [
  ["heygen.tts", "voice", "network_paid"],
  ["heygen.audio.sounds", "bgm", "network_free"],
  ["openverse.audio", "sfx", "network_free"],
  ["bundled.sfx", "sfx", "local"],
]) {
  test(`a resolve won by ${provider} sends provider_tier: ${expected}`, async () => {
    setup();
    try {
      const event = await captureResolveEvent({
        provider,
        type,
        intent: `tier seam ${provider}`,
      });
      assert.equal(event.properties.provider, provider);
      assert.equal(
        event.properties.provider_tier,
        expected,
        `${provider} must reach the wire as ${expected}`,
      );
      // The tier is derived from the registry and the auth method from the
      // credential state; they must not become entangled. A non-heygen provider
      // carries a tier and no auth method, whatever credentials exist locally.
      if (!provider.startsWith("heygen."))
        assert.equal(
          event.properties.auth_method,
          undefined,
          "a non-heygen provider must carry a tier without an auth method",
        );
    } finally {
      cleanup();
    }
  });
}

// --- run ---

async function main() {
  console.log("media-use · resolve engine tests\n");
  let passed = 0;
  let failed = 0;
  for (const { name, fn } of tests) {
    try {
      await fn();
      passed++;
      console.log(`  \x1b[32m✓\x1b[0m ${name}`);
    } catch (err) {
      failed++;
      console.log(`  \x1b[31m✗\x1b[0m ${name}`);
      console.log(`    ${err.message}`);
    }
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

main();

// A variant's file must never answer a later default request for the same intent or entity.
test("a logo variant is not reused for the default logo, in the project or the global cache", () => {
  setup();
  const icons = [
    {
      slug: "slack",
      title: "Slack",
      aliases: [],
      collection: "brands",
      license: "MIT",
      variants: { default: "/icons/slack/default.svg", wordmark: "/icons/slack/wordmark.svg" },
    },
  ];
  const stub = `const real = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  const u = String(url);
  if (u.endsWith("/src/data/icons.json")) return Response.json(${JSON.stringify(icons)});
  if (u.includes("/public/icons/slack/")) return new Response("<svg xmlns='http://www.w3.org/2000/svg'/>");
  return real(url, init);
};`;
  const nodeArgs = [`--import=data:text/javascript,${encodeURIComponent(stub + ROUTE_DOWNLOADS)}`];
  const base = ["--type", "logo", "--intent", "Slack logo", "--entity", "Slack", "--json"];
  const variant = JSON.parse(
    spawnResolve([...base, "--variant", "wordmark", "--project", tmp], { nodeArgs }).stdout.trim(),
  );
  assert.equal(variant.provenance.variant, "wordmark");
  const otherProject = mkdtempSync(join(tmpdir(), "mu-resolve-other-"));
  for (const project of [tmp, otherProject]) {
    const plain = JSON.parse(
      spawnResolve([...base, "--project", project], { nodeArgs }).stdout.trim(),
    );
    assert.equal(plain.provenance.variant, "default", `default logo in ${project}`);
  }
  rmSync(otherProject, { recursive: true, force: true });
  cleanup();
});

function resolveLocalVoice() {
  const privateTmp = join(tmp, "private files");
  mkdirSync(privateTmp);
  // A stand-in for `hyperframes tts`: write a few bytes to the --output path it is given.
  const entry = join(tmp, "fake-cli.mjs");
  writeFileSync(
    entry,
    'import { writeFileSync } from "node:fs";\n' +
      'const at = process.argv.indexOf("--output");\n' +
      'writeFileSync(process.argv[at + 1], "RIFF-voice");\n' +
      'writeFileSync(process.env.HOME + "/generated-path", process.argv[at + 1]);\n',
  );
  const result = spawnResolve(
    [
      "--type",
      "voice",
      "--intent",
      "hello there",
      "--project",
      tmp,
      "--provider",
      "kokoro.local",
      "--json",
    ],
    {
      env: {
        HOME: tmp,
        TMPDIR: privateTmp,
        TEMP: privateTmp,
        TMP: privateTmp,
        HYPERFRAMES_CLI_ENTRY: entry,
      },
    },
  );
  return { result, privateTmp };
}

test("a local generator's private output folder is gone once the file is in the project", () => {
  setup();
  const { result, privateTmp } = resolveLocalVoice();
  assert.equal(result.status, 0, result.stderr);
  const parsed = JSON.parse(result.stdout);
  assert.equal(readFileSync(join(tmp, parsed.path), "utf8"), "RIFF-voice");
  assert.deepEqual(
    readdirSync(privateTmp).filter((name) => name.startsWith("media-use-")),
    [],
  );
  cleanup();
});

test("a refused reservation leaves the finished voice at the path in the JSON error", () => {
  setup();
  mkdirSync(join(tmp, ".media", ".lock"), { recursive: true });
  const { result } = resolveLocalVoice();
  assert.equal(result.status, 1);
  const { ok, error } = JSON.parse(result.stdout);
  assert.equal(ok, false);
  assert.match(error, /is not a lock file/);
  const out = readFileSync(join(tmp, "generated-path"), "utf8");
  assert.equal(readFileSync(out, "utf8"), "RIFF-voice");
  assert.deepEqual(readdirSync(dirname(out)), ["output.wav"]);
  assert.ok(error.includes(out), error);
  assert.deepEqual(readManifest(tmp), []);
  cleanup();
});

// --- HeyGen voice and avatar video go through the CLI's own `media-use generate` ---

// A stand-in for the CLI the engine was started by: records its argv and folder, then answers like
// `media-use generate --json` (writing the file at --out= when it succeeds).
function fakeGenerateCli(answer, exitCode = 0, { printed } = {}) {
  const entry = join(tmp, "fake-hyperframes.mjs");
  const log = join(tmp, "generate-call.json");
  writeFileSync(
    entry,
    'import { appendFileSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";\n' +
      'import { relative } from "node:path";\n' +
      "const args = process.argv.slice(2);\n" +
      `writeFileSync(${JSON.stringify(log)}, JSON.stringify({ args, cwd: process.cwd() }));\n` +
      `const answer = ${JSON.stringify(answer)};\n` +
      'const out = args.find((a) => a.startsWith("--out="))?.slice(6);\n' +
      "if (answer.ok) {\n" +
      '  writeFileSync(out, "ID3 heygen bytes");\n' +
      "  const project = realpathSync(process.cwd());\n" +
      '  const path = relative(project, realpathSync(out)).split("\\\\").join("/");\n' +
      "  mkdirSync(`${project}/.media`, { recursive: true });\n" +
      '  const row = { id: "voice_001", type: "voice", path, source: "generated", description: "x" };\n' +
      '  appendFileSync(`${project}/.media/manifest.jsonl`, JSON.stringify(row) + "\\n");\n' +
      "}\n" +
      (printed === undefined
        ? 'console.log(JSON.stringify({ ...answer, out, ledger: "voice_001" }, null, 1));\n'
        : `console.log(${JSON.stringify(printed)});\n`) +
      `process.exit(${exitCode});\n`,
  );
  return { entry, log };
}

test("a blocked record change leaves the generated voice at the path printed on stderr", () => {
  setup();
  mkdirSync(join(tmp, ".media", ".lock"), { recursive: true });
  const { entry, log } = fakeGenerateCli({ ok: true, type: "voice" });
  const result = spawnResolve(
    ["--type", "voice", "--intent", "Hello there", "--provider", "heygen", "--project", tmp],
    { env: { HOME: tmp, HYPERFRAMES_CLI_ENTRY: entry } },
  );
  assert.equal(result.status, 1);
  assert.match(result.stderr, /is not a lock file/);
  const { args } = JSON.parse(readFileSync(log, "utf8"));
  const out = args.find((arg) => arg.startsWith("--out=")).slice(6);
  assert.equal(readFileSync(out, "utf8"), "ID3 heygen bytes");
  assert.ok(result.stderr.includes(out), result.stderr);
  assert.equal(readManifest(tmp).length, 1);
  cleanup();
});

test("a HeyGen voice in resolve is made by the CLI's media-use generate, run in the project", () => {
  setup();
  const { entry, log } = fakeGenerateCli({
    ok: true,
    type: "voice",
    job: "job-7",
    route: "/v3/voices/speech",
    voice: { voice_id: "v1" },
  });
  const result = spawnResolve(
    [
      "--type",
      "voice",
      "--intent",
      "Hello there",
      "--provider",
      "heygen",
      "--project",
      tmp,
      "--json",
    ],
    { env: { HOME: tmp, HYPERFRAMES_CLI_ENTRY: entry } },
  );
  assert.equal(result.status, 0, result.stderr);
  const parsed = JSON.parse(result.stdout);
  assert.equal(parsed.provenance.provider, "heygen.tts");
  assert.equal(parsed.provenance.job, "job-7");
  assert.equal(parsed.provenance.via, "media-use generate");
  assert.equal(readFileSync(join(tmp, parsed.path), "utf8"), "ID3 heygen bytes");
  const call = JSON.parse(readFileSync(log, "utf8"));
  assert.deepEqual(call.args.slice(0, 5), [
    "media-use",
    "generate",
    "--type=voice",
    "--script=Hello there",
    "--voice=English",
  ]);
  assert.equal(call.args.at(-1), "--json");
  assert.equal(realpathSync(call.cwd), realpathSync(tmp));
  cleanup();
});

test("a HeyGen voice in resolve leaves one manifest record, for the file it put in the project", () => {
  setup();
  const { entry } = fakeGenerateCli({ ok: true, type: "voice", job: "job-8" });
  const result = spawnResolve(
    ["--type", "voice", "--intent", "Hi", "--provider", "heygen", "--project", tmp, "--json"],
    { env: { HOME: tmp, HYPERFRAMES_CLI_ENTRY: entry } },
  );
  assert.equal(result.status, 0, result.stderr);
  const records = readManifest(tmp);
  assert.equal(records.length, 1, JSON.stringify(records));
  assert.equal(records[0].path, JSON.parse(result.stdout).path);
  assert.equal(records[0].id, "voice_001", "the dropped record's id is used again");
  assert.equal(existsSync(join(tmp, records[0].path)), true);
  assert.doesNotMatch(readFileSync(join(tmp, ".media", "index.md"), "utf8"), /\.hyperframes/);
  cleanup();
});

test("an unreadable generate answer is a HeyGen failure, not a free voice from the next provider", () => {
  setup();
  const { entry, log } = fakeGenerateCli({ ok: true }, 0, { printed: "garbled" });
  const result = spawnResolve(["--type", "voice", "--intent", "Hi", "--project", tmp, "--json"], {
    env: { HOME: tmp, HYPERFRAMES_CLI_ENTRY: entry },
  });
  assert.equal(result.status, 1, result.stderr);
  const parsed = JSON.parse(result.stdout);
  assert.equal(parsed.code, "heygen_generate_failed");
  assert.match(parsed.error, /could not be read/);
  assert.equal(JSON.parse(readFileSync(log, "utf8")).args[1], "generate", "no Kokoro run after it");
  assert.deepEqual(readManifest(tmp), []);
  cleanup();
});

test("a HeyGen billing refusal is resolve's one JSON answer, with generate's own words and fix", () => {
  setup();
  const error =
    "out of HyperFrames credits (this step needs about 2 in total); nothing was charged. Run `npx hyperframes billing add-credits --needed 2 --skill media-use`: it opens the page and waits";
  const { entry } = fakeGenerateCli(
    { ok: false, error, fix: "Buy add-on credits: https://x.test" },
    1,
  );
  const result = spawnResolve(
    ["--type", "voice", "--intent", "Hello", "--provider", "heygen", "--project", tmp, "--json"],
    { env: { HOME: tmp, HYPERFRAMES_CLI_ENTRY: entry } },
  );
  assert.equal(result.status, 1, result.stderr);
  const lines = result.stdout.trim().split("\n");
  assert.equal(lines.length, 1, "one JSON document");
  const parsed = JSON.parse(lines[0]);
  assert.equal(parsed.ok, false);
  assert.equal(parsed.code, "heygen_generate_failed");
  assert.equal(parsed.error, `HeyGen voice not made: ${error}`);
  assert.equal(parsed.fix, "Buy add-on credits: https://x.test");
  assert.deepEqual(readManifest(tmp), []);
  cleanup();
});

test("HeyGen avatar video without --avatar-id spends nothing and says where the looks are", () => {
  setup();
  const { entry, log } = fakeGenerateCli({ ok: true });
  const result = spawnResolve(
    ["--type", "video", "--intent", "Hi", "--provider", "heygen", "--project", tmp, "--json"],
    { env: { HOME: tmp, HYPERFRAMES_CLI_ENTRY: entry } },
  );
  assert.equal(result.status, 1, result.stderr);
  const parsed = JSON.parse(result.stdout);
  assert.match(parsed.fix, /--avatar-id/);
  assert.match(parsed.fix, /media-use avatars/);
  assert.equal(existsSync(log), false, "generate never ran");
  cleanup();
});

test("a HeyGen sound at a nonsense query's score is flagged low confidence", () => {
  setup();
  const sound = { id: "s2", audio_url: "https://cdn.openverse.test/bloop.mp3", score: 0.58 };
  const binDir = writeFakeHeygen(`echo '${JSON.stringify({ data: [sound] })}'`);
  const result = spawnResolve(
    ["--type", "sfx", "--intent", "xqzv blorptank", "--project", tmp, "--json"],
    { env: { HOME: tmp, PATH: binDir }, nodeArgs: openverseImport([]) },
  );
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).match.low_confidence, true);
  assert.match(result.stderr, /Listen to it before placing it/);
  cleanup();
});

test("a low-confidence picture says to look at it, not listen", () => {
  setup();
  mkdirSync(join(tmp, "assets/images"), { recursive: true });
  writeFileSync(join(tmp, "assets/images/red-square-photo.png"), "png");
  const result = spawnResolve(
    ["--type", "image", "--intent", "blue circle photo", "--project", tmp, "--json"],
    { env: { HOME: tmp, PATH: tmp } },
  );
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).match.low_confidence, true);
  assert.match(result.stderr, /Look at it before placing it/);
  assert.doesNotMatch(result.stderr, /Listen/);
  cleanup();
});

test("--from records the file's size and length, and the intent as its description", () => {
  if (!HAS_FFMPEG) {
    console.log("  (skipped: ffmpeg not on PATH)");
    return;
  }
  setup();
  const picture = makeFrame(tmp, "frame.png", "red");
  const tone = join(tmp, "tone.mp3");
  execFileSync("ffmpeg", [
    "-loglevel",
    "error",
    "-f",
    "lavfi",
    "-i",
    "sine=duration=1.5",
    "-y",
    tone,
  ]);
  const image = JSON.parse(
    runResolve(["--from", picture, "--type", "image", "--project", tmp, "--json"]),
  );
  assert.equal(image.width, 64);
  assert.equal(image.height, 64);
  assert.equal(image.description, "frame.png");
  assert.equal(image.provenance.provider, "local");
  const sound = JSON.parse(
    runResolve([
      "--from",
      tone,
      "--type",
      "sfx",
      "--intent",
      "test tone",
      "--project",
      tmp,
      "--json",
    ]),
  );
  assert.equal(sound.duration, 1.5);
  assert.equal(sound.description, "test tone");
  assert.equal(sound.provenance.prompt, "test tone");
  cleanup();
});

test("--from a URL is recorded as a URL, with the picture's size", () => {
  if (!HAS_FFMPEG) {
    console.log("  (skipped: ffmpeg not on PATH)");
    return;
  }
  setup();
  const bytes = readFileSync(makeFrame(tmp, "remote.png", "blue")).toString("base64");
  const stub = `const real = globalThis.fetch;
globalThis.fetch = async (url, init) =>
  String(url).startsWith("https://media.example.test/pic.png")
    ? new Response(Buffer.from(${JSON.stringify(bytes)}, "base64"), { headers: { "content-type": "image/png" } })
    : real(url, init);`;
  const result = spawnResolve(
    [
      "--from",
      "https://media.example.test/pic.png?x=1",
      "--type",
      "image",
      "--project",
      tmp,
      "--json",
    ],
    { nodeArgs: [`--import=data:text/javascript,${encodeURIComponent(stub + ROUTE_DOWNLOADS)}`] },
  );
  assert.equal(result.status, 0, result.stderr);
  const parsed = JSON.parse(result.stdout);
  assert.equal(parsed.provenance.provider, "url");
  assert.equal(parsed.description, "pic.png");
  assert.deepEqual([parsed.width, parsed.height], [64, 64]);
  cleanup();
});

test("a colour word alone is a grade: teal builds a tinted LUT instead of missing", () => {
  setup();
  const parsed = JSON.parse(
    runResolve(["--type", "grade", "--intent", "teal", "--local-only", "--project", tmp, "--json"]),
  );
  assert.equal(parsed.source, "generated");
  assert.ok(parsed.provenance.params.splitTone);
  cleanup();
});

test("--for measures the footage even when the grade comes from a cache", () => {
  if (!HAS_FFMPEG) {
    console.log("  (skipped: ffmpeg not on PATH)");
    return;
  }
  setup();
  const frame = makeFrame(tmp, "dark.png", "0x202020");
  const grade = ["--type", "grade", "--intent", "teal", "--local-only", "--project", tmp, "--json"];
  const first = JSON.parse(runResolve(grade));
  const measured = JSON.parse(runResolve([...grade, "--for", frame], { stdio: "pipe" }));
  assert.equal(measured._source, "cached");
  assert.ok(measured.grading.adjust, "the cached grade carries this footage's adjust");
  assert.equal(measured.grading.lut.src, first.grading.lut.src, "same look, same LUT");
  assert.equal(measured.provenance.reused_from, first.id);

  // A new project takes the look from the global cache, measured too.
  const other = mkdtempSync(join(tmpdir(), "mu-resolve-other-"));
  const reused = JSON.parse(
    runResolve(
      [
        "--type",
        "grade",
        "--intent",
        "teal",
        "--local-only",
        "--project",
        other,
        "--json",
        "--for",
        frame,
      ],
      { stdio: "pipe" },
    ),
  );
  assert.equal(reused._source, "reused");
  assert.ok(reused.grading.adjust);
  rmSync(other, { recursive: true, force: true });
  cleanup();
});

test("--doctor reports the local generators as optional, never failing on them", () => {
  const result = spawnResolve(["--doctor", "--json"], { env: { PATH: "/nonexistent" } });
  const parsed = JSON.parse(result.stdout.trim());
  const optional = parsed.checks.filter((check) => check.optional);
  assert.deepEqual(
    optional.map((check) => check.name),
    ["kokoro (local voice)", "mflux (local image)", "codex (image)", "ltx (local video)"],
  );
  for (const check of optional) assert.match(check.detail, /\(optional\)$/);
  const required = parsed.checks.filter((check) => !check.optional);
  assert.equal(
    parsed.ok,
    ["bundled SFX assets", "ffmpeg on PATH", "ffprobe on PATH"].every(
      (name) => required.find((check) => check.name === name)?.ok,
    ),
  );
});
