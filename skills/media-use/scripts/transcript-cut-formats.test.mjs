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
  [
    "fragmented MP4",
    "mp4",
    "aac",
    ["-movflags", "+frag_keyframe+empty_moov"],
    "libx264",
    "fragmented MP4",
  ],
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

function runCut(cwd, file, out, ...args) {
  return spawnSync(
    process.execPath,
    [SCRIPT, "--input", file, "--transcript", "words.json", "--out", out, "--json", ...args],
    { cwd, encoding: "utf8", env: { ...process.env, HYPERFRAMES_NO_TELEMETRY: "1" } },
  );
}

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
    const cut = (...args) => runCut(cwd, file, "result.wav", ...args);
    const plan = cut("--cut-silence", "5", "--plan");
    const exportCut = cut("--cut-silence", "5");
    if (["WAV", "MP3 with frame count", "M4A fast start", "MP4 fast start"].includes(name)) {
      writeFileSync(
        join(cwd, "words.json"),
        JSON.stringify([{ text: "word", start: 0, end: 2.001 }]),
      );
      for (const mode of [["--plan"], []]) {
        const late = cut("--cut-silence", "5", ...mode);
        assert.equal(late.status, 0, late.stdout + late.stderr);
      }
      writeFileSync(
        join(cwd, "words.json"),
        JSON.stringify([{ text: "word", start: 0, end: 0.6 }]),
      );
    }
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

const multiTrack = [
  ["M4A with a longer second audio track", "m4a", ["-map", "0:a", "-map", "1:a"]],
  [
    "Matroska with a longer first audio track",
    "mkv",
    [
      "-map",
      "1:a",
      "-map",
      "0:a",
      "-c:a:1",
      "libopus",
      "-ac:a:1",
      "2",
      "-disposition:a:0",
      "0",
      "-disposition:a:1",
      "default",
    ],
  ],
  ["MP4 with a longer subtitle", "mp4", ["-c:s", "mov_text"]],
  ["Matroska with a longer subtitle", "mkv", ["-c:s", "srt"]],
];

for (const [name, ext, options] of multiTrack) {
  const subtitle = options.includes("-c:s");
  const needed = [
    "aac",
    ...(subtitle ? ["libx264"] : options.includes("libopus") ? ["libopus"] : []),
  ];
  const skip = !probe || needed.some((codec) => !encoders?.includes(codec));
  test(`transcript-cut keeps the selected tracks in ${name}`, { skip }, (t) => {
    const cwd = mkdtempSync(join(tmpdir(), "cut-tracks-"));
    t.after(() => rmSync(cwd, { recursive: true, force: true }));
    writeFileSync(join(cwd, "words.json"), JSON.stringify([{ text: "word", start: 0, end: 0.6 }]));
    writeFileSync(join(cwd, "late.srt"), "1\n00:00:00,200 --> 00:00:03,000\nEnd\n");
    const extra = subtitle
      ? [
          "-f",
          "lavfi",
          "-i",
          "testsrc2=size=48x48:rate=25:duration=2",
          "-i",
          "late.srt",
          "-c:v",
          "libx264",
        ]
      : ["-f", "lavfi", "-i", "sine=duration=2.5"];
    const file = "in." + ext;
    execFileSync(
      "ffmpeg",
      [
        "-v",
        "error",
        "-f",
        "lavfi",
        "-i",
        "sine=duration=2",
        ...extra,
        "-threads",
        "1",
        "-c:a",
        "aac",
        ...options,
        file,
      ],
      { cwd },
    );
    const out = subtitle ? "result.mp4" : "result.wav";
    const args = ["--cut-silence", "5"];
    const plan = runCut(cwd, file, out, ...args, "--plan");
    const exported = runCut(cwd, file, out, ...args);
    for (const result of [plan, exported])
      assert.equal(result.status, 0, result.stdout + result.stderr);
    const segments = JSON.parse(plan.stdout);
    assert.deepEqual(JSON.parse(exported.stdout).segments, segments);
    assert.ok(Math.abs(segments[0].end - 2) < 0.06, plan.stdout);
    if (ext === "m4a") assert.equal(segments[0].end, 2);
  });
}

for (const [ext, flags, marker, warning, noTrackLengths] of [
  ["mp4", ["-movflags", "+frag_keyframe+empty_moov"], Buffer.from("moof"), /fragmented MP4/],
  ["mkv", ["-live", "1", "-cluster_time_limit", "500"], Buffer.from("1f43b675", "hex"), /Matroska/],
  [
    "mkv",
    ["-write_crc32", "0", "-cluster_time_limit", "500"],
    Buffer.from("1f43b675", "hex"),
    /track/i,
    true,
  ],
]) {
  const skip = !probe || !encoders?.includes("libx264") || !encoders?.includes("aac");
  const detail = noTrackLengths ? " without track lengths" : "";
  test(`transcript-cut warns at a clean ${ext} recording boundary${detail}`, { skip }, (t) => {
    const cwd = mkdtempSync(join(tmpdir(), "cut-prefix-"));
    t.after(() => rmSync(cwd, { recursive: true, force: true }));
    const file = "capture." + ext;
    writeFileSync(join(cwd, "words.json"), JSON.stringify([{ text: "word", start: 0, end: 0.6 }]));
    execFileSync(
      "ffmpeg",
      [
        "-v",
        "error",
        "-f",
        "lavfi",
        "-i",
        "testsrc2=size=48x48:rate=25:duration=4",
        "-f",
        "lavfi",
        "-i",
        "sine=duration=4",
        "-threads",
        "1",
        "-c:v",
        "libx264",
        "-g",
        "20",
        "-c:a",
        "aac",
        ...flags,
        file,
      ],
      { cwd },
    );
    const bytes = readFileSync(join(cwd, file));
    let pos = -1;
    for (let i = 0; i < 3; i++) {
      pos = bytes.indexOf(marker, pos + 1);
      assert.ok(pos > 0);
    }
    if (noTrackLengths) {
      // Stream an open-ended Segment with a movie duration but no per-track DURATION tags.
      const segment = bytes.indexOf(Buffer.from("18538067", "hex"));
      assert.ok(segment > 0);
      assert.equal(bytes[segment + 4], 1);
      bytes.fill(255, segment + 5, segment + 12);
      for (let i = 0; i < 2; i++) {
        const tag = bytes.indexOf("DURATION");
        assert.ok(tag > 0 && tag < pos);
        bytes.write("ORIGINAL", tag);
        if (i === 0) {
          writeFileSync(join(cwd, file), bytes);
          const audio = runCut(cwd, file, "out.wav", "--plan", "--cut-silence", "5");
          assert.equal(audio.status, 0, audio.stdout + audio.stderr);
          assert.doesNotMatch(audio.stderr, /cannot verify/i);
        }
      }
    }
    writeFileSync(join(cwd, file), bytes.subarray(0, ext === "mp4" ? pos - 4 : pos));
    for (const args of [
      ["--cut-silence", "5"],
      ["--keep", "0-4"],
    ]) {
      const plan = runCut(cwd, file, "result.wav", ...args, "--plan");
      const exported = runCut(cwd, file, "result.wav", ...args);
      for (const result of [plan, exported]) {
        assert.equal(result.status, 0, result.stdout + result.stderr);
        assert.match(result.stderr, warning);
      }
      const segments = JSON.parse(plan.stdout);
      assert.deepEqual(JSON.parse(exported.stdout).segments, segments);
      assert.ok(segments[0].end > 0.6 && segments[0].end < 4);
    }
  });
}

for (const kind of ["broken video", "late cluster"]) {
  const skip = !probe || !encoders?.includes("libx264") || !encoders?.includes("aac");
  test(`transcript-cut checks the selected tracks with a ${kind}`, { skip }, (t) => {
    const cwd = mkdtempSync(join(tmpdir(), "cut-selected-"));
    t.after(() => rmSync(cwd, { recursive: true, force: true }));
    writeFileSync(join(cwd, "words.json"), JSON.stringify([{ text: "word", start: 0, end: 0.6 }]));
    const video = kind === "broken video";
    const file = video ? "in.mp4" : "in.mkv";
    execFileSync(
      "ffmpeg",
      [
        "-v",
        "error",
        "-f",
        "lavfi",
        "-i",
        "testsrc2=size=48x48:rate=25:duration=4",
        "-f",
        "lavfi",
        "-i",
        "sine=duration=4",
        "-threads",
        "1",
        "-c:v",
        "libx264",
        "-g",
        "20",
        "-c:a",
        "aac",
        ...(video ? [] : ["-cluster_time_limit", "500"]),
        file,
      ],
      { cwd },
    );
    const data = readFileSync(join(cwd, file));
    if (video) {
      const { packets } = JSON.parse(
        execFileSync(
          "ffprobe",
          [
            "-v",
            "error",
            "-select_streams",
            "v:0",
            "-show_entries",
            "packet=pos,size",
            "-of",
            "json",
            "--",
            file,
          ],
          { cwd, encoding: "utf8" },
        ),
      );
      const last = packets.at(-1);
      data.fill(0, Number(last.pos), Number(last.pos) + Number(last.size));
    } else {
      const cluster = data.lastIndexOf(Buffer.from("1f43b675", "hex"));
      const timestamp = data.indexOf(Buffer.from("e782", "hex"), cluster);
      assert.ok(cluster > 0 && timestamp > cluster && timestamp < cluster + 32);
      data.writeUInt16BE(data.readUInt16BE(timestamp + 2) + 30000, timestamp + 2);
    }
    writeFileSync(join(cwd, file), data);
    for (const plan of [["--plan"], []]) {
      const result = runCut(cwd, file, "out.mp4", "--cut-silence", "5", ...plan);
      assert.equal(result.status, 1, result.stdout + result.stderr);
      assert.match(result.stdout, video ? /could not decode/ : /header/);
      if (video) {
        for (const args of [
          ["--keep", "0-1"],
          ["--cut-silence", "5"],
        ]) {
          const wav = runCut(cwd, file, "out.wav", ...args, ...plan);
          assert.equal(wav.status, 0, wav.stdout + wav.stderr);
          const parsed = JSON.parse(wav.stdout);
          const [range] = plan.length ? parsed : parsed.segments;
          assert.equal(range.end, args[0] === "--keep" ? 1 : 4);
        }
      }
    }
  });
}

test(
  "an audio-only cut of silent footage reports the missing audio track",
  {
    skip: !probe || !encoders?.includes("libx264"),
  },
  (t) => {
    const cwd = mkdtempSync(join(tmpdir(), "cut-no-audio-"));
    t.after(() => rmSync(cwd, { recursive: true, force: true }));
    writeFileSync(join(cwd, "words.json"), "[]");
    execFileSync(
      "ffmpeg",
      [
        "-v",
        "error",
        "-f",
        "lavfi",
        "-i",
        "testsrc2=size=48x48:duration=1",
        "-threads",
        "1",
        "-c:v",
        "libx264",
        "in.mp4",
      ],
      { cwd },
    );
    for (const plan of [["--plan"], []]) {
      const result = runCut(cwd, "in.mp4", "out.wav", "--keep", "0-1", ...plan);
      assert.equal(result.status, 1);
      assert.match(result.stdout, /recording has no decodable audio/);
    }
  },
);
