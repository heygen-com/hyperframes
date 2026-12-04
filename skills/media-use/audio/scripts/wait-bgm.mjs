#!/usr/bin/env node
// Phase 4c pre-assemble helper — wait for detached BGM, then write status.
//
// audio.mjs may launch Lyria / MusicGen in a detached process so voice work can
// keep moving. Before assemble-index.mjs decides whether to emit the BGM audio
// track, this script gives the background renderer a bounded chance to finish
// and converts log/process state into a small bgm_status.json file.
//
// Always exits 0 for normal pipeline use: missing/failed BGM should not block a
// voice/captions/SFX render. Structural invocation errors still exit 1.
//
// Usage: see USAGE below, or run with --help.

import { existsSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { replaceFile } from "../../scripts/lib/manifest.mjs";
import { recordInManifest } from "./lib/media-record.mjs";
import { engineBgmLog, projectPath } from "./lib/project-path.mjs";
import { terminalText } from "../../scripts/lib/terminal-text.mjs";

const USAGE = `Usage: node wait-bgm.mjs [--audio-meta ./audio_meta.json] [--hyperframes .]
                         [--timeout-ms 120000] [--interval-ms 2000] [--out <dir>/bgm_status.json]

Waits for music that audio.mjs is generating in the background (bgm_pending: true),
then writes bgm_status.json with status ready | failed | timeout | missing | disabled.
Music already in place (a retrieved track) is reported ready at once. Exits 0 whatever
the music did; only a missing or broken audio_meta.json exits 1.

Options:
  --audio-meta <path>   the engine's audio_meta.json. Default: ./audio_meta.json
  --hyperframes <dir>   the project folder. Default: .
  --timeout-ms <n>      longest wait. Default: 120000
  --interval-ms <n>     time between looks, at least 250. Default: 2000
  --out <path>          status file. Default: <project>/bgm_status.json
  -h, --help            show this help and exit`;

const argv = process.argv.slice(2);
if (argv.includes("--help") || argv.includes("-h")) {
  console.log(USAGE);
  process.exit(0);
}
const flag = (name, def) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : def;
};

function die(msg) {
  console.error(`✗ wait-bgm.mjs: ${msg}`.split("\n").map(terminalText).join("\n"));
  process.exit(1);
}

const audioMetaPath = resolve(flag("audio-meta", "./audio_meta.json"));
const hyperframesDir = resolve(flag("hyperframes", "."));
const outPath = resolve(flag("out", join(hyperframesDir, "bgm_status.json")));
const timeoutMs = Math.max(0, Number(flag("timeout-ms", "120000")) || 0);
const intervalMs = Math.max(250, Number(flag("interval-ms", "2000")) || 2000);

function sleep(ms) {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

function isProcessAlive(pid) {
  if (!pid || !Number.isFinite(Number(pid))) return false;
  try {
    process.kill(Number(pid), 0);
    return true;
  } catch {
    return false;
  }
}

function readTail(path, maxChars = 6000) {
  if (!path) return "";
  try {
    const txt = readFileSync(path, "utf8");
    return txt.slice(Math.max(0, txt.length - maxChars));
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return "";
    throw error;
  }
}

function detectFailure(logTail) {
  if (!logTail) return "";
  const lines = logTail.split("\n");
  // Bare "out of range" over-matched benign BGM-renderer logs (e.g. a "sample rate
  // out of range, resampling" notice), mislabelling a healthy track as failed and
  // silently dropping the music. Anchor to the actual crash strings instead:
  // Python "(list) index out of range" and torch "index … out of bounds".
  const idx = lines.findIndex((line) =>
    /(Traceback|IndexError|RuntimeError|Exception|Killed|No space left|Cannot allocate|index out of range|out of bounds)/i.test(
      line,
    ),
  );
  if (idx < 0) return "";
  return lines.slice(idx).join("\n").trim();
}

function writeStatus(status) {
  const payload = {
    generated_at: new Date().toISOString(),
    ...status,
  };
  // Renamed into place, so a link planted at the status file is replaced, never written through.
  replaceFile(outPath, JSON.stringify(payload, null, 2) + "\n");
  return payload;
}

if (!existsSync(audioMetaPath)) die(`audio_meta.json missing at ${audioMetaPath}`);

let audioMeta;
try {
  audioMeta = JSON.parse(readFileSync(audioMetaPath, "utf8"));
} catch (e) {
  die(`audio_meta.json parse: ${e.message}`);
}
// A track path that leads outside the project counts as no track.
const bgmAbsPath = (audioMeta.bgm?.path && projectPath(hyperframesDir, audioMeta.bgm.path)) || "";
const bgmPath = bgmAbsPath ? audioMeta.bgm.path : "";
// Only the engine's own log in assets/bgm is read; any other bgm_log counts as no log, and its pid goes with it.
const logPath = engineBgmLog(hyperframesDir, audioMeta.bgm_log) || "";
const pid = (logPath && audioMeta.bgm_pid) || null;

const base = {
  enabled: Boolean(audioMeta.bgm_pending && bgmPath),
  provider: audioMeta.bgm_provider || null,
  mode: audioMeta.bgm_mode || null,
  path: bgmPath || null,
  log: logPath || null,
  pid,
  target_duration_s: audioMeta.bgm_target_duration_s || null,
  seed_duration_s: audioMeta.bgm_seed_duration_s || null,
  loop_count: audioMeta.bgm_loop_count || null,
  timeout_ms: timeoutMs,
};

if (!base.enabled) {
  // No background job: music named in audio_meta.json (a retrieved track, or one an earlier run
  // finished) is already in place, or it is not there; with no music named, BGM is off.
  const track = bgmPath ? statSync(bgmAbsPath, { throwIfNoEntry: false }) : null;
  if (track?.isFile()) {
    const how = [base.provider, base.mode].filter(Boolean).join(" ");
    const status = writeStatus({
      ...base,
      status: "ready",
      ready: true,
      waited_ms: 0,
      size_bytes: track.size,
      message: `BGM already in place at ${bgmPath}${how ? ` (${how})` : ""}; nothing to wait for.`,
    });
    console.log(terminalText(`✓ bgm: ready (${status.message})`));
    process.exit(0);
  }
  if (bgmPath) {
    const status = writeStatus({
      ...base,
      status: "missing",
      ready: false,
      waited_ms: 0,
      message: `audio_meta.json names ${bgmPath}, but there is no file there; assemble-index will skip BGM.`,
    });
    console.log(terminalText(`! bgm: missing (${status.message})`));
    process.exit(0);
  }
  const status = writeStatus({
    ...base,
    status: "disabled",
    ready: false,
    waited_ms: 0,
    message: "No BGM in audio_meta.json (not requested, or disabled).",
  });
  console.log(terminalText(`✓ bgm: ${status.status} (${status.message})`));
  process.exit(0);
}

// The job leaves the track that was at the name in place until its own is complete, then renames its own over it.
const before = audioMeta.bgm_replaces;
const isFromBeforeTheJob = (file) =>
  Boolean(before) &&
  file.ino === before.ino &&
  file.size === before.size &&
  file.mtimeMs === before.mtime_ms;

const started = performance.now();
let lastFailure = "";
let lastTail = "";

for (;;) {
  const track = statSync(bgmAbsPath, { throwIfNoEntry: false });
  if (track && !isFromBeforeTheJob(track)) {
    const size = track.size;
    writeStatus({
      ...base,
      status: "ready",
      ready: true,
      waited_ms: Math.round(performance.now() - started),
      size_bytes: size,
      message: `BGM ready at ${bgmPath}.`,
    });
    console.log(terminalText(`✓ bgm: ready (${bgmPath}, ${size}B)`));
    const generated = { path: bgmPath, type: "bgm", source: "generated", provider: base.provider };
    for (const anomaly of recordInManifest(hyperframesDir, [generated]))
      console.error(terminalText(`  ${anomaly}`));
    process.exit(0);
  }

  lastTail = readTail(logPath);
  lastFailure = detectFailure(lastTail);
  const alive = isProcessAlive(pid);
  if (lastFailure || (!alive && logPath && existsSync(logPath))) {
    const message = lastFailure
      ? `BGM renderer failed; see ${logPath}.`
      : `BGM renderer exited without writing ${bgmPath}; see ${logPath}.`;
    const status = writeStatus({
      ...base,
      status: "failed",
      ready: false,
      waited_ms: Math.round(performance.now() - started),
      process_alive: alive,
      message,
      error_tail: (lastFailure || lastTail).slice(-2000),
    });
    console.log(terminalText(`! bgm: failed (${status.message})`));
    process.exit(0);
  }

  const waited = performance.now() - started;
  if (waited >= timeoutMs) break;
  await sleep(Math.min(intervalMs, timeoutMs - waited));
}

const status = writeStatus({
  ...base,
  status: "timeout",
  ready: false,
  waited_ms: Math.round(performance.now() - started),
  process_alive: isProcessAlive(pid),
  message: `Timed out waiting for ${bgmPath}; assemble-index will skip BGM if still absent.`,
  log_tail: lastTail.slice(-2000),
});
console.log(terminalText(`! bgm: timeout after ${status.waited_ms}ms (${bgmPath})`));
