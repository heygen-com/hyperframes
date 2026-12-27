import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const SCRIPT = fileURLToPath(new URL("./transcript-cut.mjs", import.meta.url));
const encoders = spawnSync("ffmpeg", ["-hide_banner", "-encoders"], { encoding: "utf8" }).stdout;
const probe = spawnSync("ffprobe", ["-version"], { stdio: "ignore" }).status === 0;
const formats = [
  ["WAV", "wav", "pcm_s16le"],
  ["MP3 with frame count", "mp3", "libmp3lame", ["-write_xing", "1"]],
  ["MP3 without frame count", "mp3", "libmp3lame", ["-write_xing", "0"], null, "MP3"],
  ["M4A fast start", "m4a", "aac", ["-movflags", "+faststart"]],
  ["MP4 fast start", "mp4", "aac", ["-movflags", "+faststart"], "libx264"],
  ["fragmented MP4", "mp4", "aac", ["-movflags", "+frag_keyframe+empty_moov"], "libx264"],
  ["M4A with metadata at end", "m4a", "aac"],
  ["FLAC", "flac", "flac"],
  ["Matroska", "mkv", "aac", [], "libx264"],
  [
    "Matroska with default Opus after AAC",
    "mkv",
    "aac",
    [
      "-map",
      "0:a",
      "-map",
      "0:a",
      "-c:a:1",
      "libopus",
      "-disposition:a:0",
      "0",
      "-disposition:a:1",
      "default",
      "-ac:a:1",
      "2",
    ],
  ],
  ["WebM with Opus", "webm", "libopus", [], "libvpx"],
  ["ADTS", "aac", "aac", ["-af", "volume=0:enable='lt(t,1.25)'"], null, "ADTS AAC"],
  ["Ogg Vorbis", "ogg", "libvorbis"],
  ["Ogg Opus", "opus", "libopus"],
  ["MPEG-TS", "ts", "aac", ["-f", "mpegts"], null, "MPEG-TS"],
];

for (const [name, ext, audio, options = [], video, warning] of formats) {
  const skip =
    !probe ||
    !encoders?.includes(audio) ||
    (video && !encoders.includes(video)) ||
    (options.includes("libopus") && !encoders?.includes("libopus"));
  test(`transcript-cut checks complete and partial ${name} recordings`, { skip: !!skip }, (t) => {
    const cwd = mkdtempSync(join(tmpdir(), "cut-format-"));
    t.after(() => rmSync(cwd, { recursive: true, force: true }));
    const file = "tone." + ext;
    writeFileSync(join(cwd, "words.json"), JSON.stringify([{ text: "word", start: 0, end: 0.6 }]));
    const picture = video ? ["-f", "lavfi", "-i", "testsrc2=size=48x48:rate=25:duration=2"] : [];
    execFileSync(
      "ffmpeg",
      [
        "-v",
        "error",
        ...picture,
        "-f",
        "lavfi",
        "-i",
        "sine=duration=2",
        "-threads",
        "1",
        "-c:a",
        audio,
        ...(video ? ["-c:v", video] : []),
        ...options,
        file,
      ],
      { cwd },
    );
    const cut = (...args) =>
      spawnSync(
        process.execPath,
        [
          SCRIPT,
          "--input",
          file,
          "--transcript",
          "words.json",
          "--out",
          "result.wav",
          "--json",
          ...args,
        ],
        { cwd, encoding: "utf8", env: { ...process.env, HYPERFRAMES_NO_TELEMETRY: "1" } },
      );
    const plan = cut("--cut-silence", "5", "--plan");
    const exportCut = cut("--cut-silence", "5");
    const bytes = readFileSync(join(cwd, file));
    const packets = () =>
      JSON.parse(
        execFileSync(
          "ffprobe",
          [
            "-v",
            "error",
            "-select_streams",
            "a",
            "-show_entries",
            "packet=pos,size",
            "-of",
            "json",
            "--",
            file,
          ],
          { cwd },
        ),
      ).packets;
    if (name === "Matroska" || ext === "webm") {
      // Keep the picture intact but cut off the final audio packet.
      const last = packets().at(-1);
      writeFileSync(join(cwd, file), bytes.subarray(0, Number(last.pos)));
      for (const mode of [["--plan"], []]) {
        const missing = cut("--keep", "0-2", ...mode);
        assert.equal(missing.status, 1, missing.stdout);
        assert.match(JSON.parse(missing.stdout).error, /ends at|decode recording/);
      }
    }
    if (name === "M4A fast start") {
      // Damage a packet inside the keep, leaving the end timestamp intact.
      const audio = packets();
      const packet = audio[Math.floor(audio.length / 2)];
      const start = Number(packet.pos);
      const broken = Buffer.from(bytes);
      broken.fill(255, start, start + Number(packet.size));
      writeFileSync(join(cwd, file), broken);
      for (const mode of [["--plan"], []]) {
        const damaged = cut("--keep", "0-1.5", ...mode);
        assert.equal(damaged.status, 1, damaged.stdout);
        assert.match(JSON.parse(damaged.stdout).error, /decode/);
      }
    }
    writeFileSync(join(cwd, file), bytes.subarray(0, Math.floor(bytes.length * 0.6)));
    const partialPlan = cut("--keep", "0-2", "--plan");
    const partialCut = cut("--keep", "0-2");
    for (const result of [plan, exportCut])
      assert.equal(result.status, 0, result.stdout + result.stderr);
    const segments = JSON.parse(plan.stdout);
    assert.deepEqual(JSON.parse(exportCut.stdout).segments, segments);
    assert.ok(Math.abs(segments[0].end - 2) < 0.1);
    for (const result of [plan, exportCut, partialPlan, partialCut]) {
      if (warning) assert.match(result.stderr, new RegExp(warning));
      else assert.doesNotMatch(result.stderr, /cannot verify/i);
    }
    assert.equal(partialCut.status, partialPlan.status);
    // A copy may stop on a packet boundary. Without a stored length only the warning is certain.
    if (warning && partialPlan.status === 0) {
      const partial = JSON.parse(partialPlan.stdout);
      assert.deepEqual(JSON.parse(partialCut.stdout).segments, partial);
      assert.ok(partial[0].end < 2 && partial[0].end > 0.6);
    } else {
      for (const result of [partialPlan, partialCut]) {
        assert.equal(result.status, 1, result.stdout + result.stderr);
        assert.match(JSON.parse(result.stdout).error, /ends at|ffprobe|decode recording/);
      }
    }
  });
}
