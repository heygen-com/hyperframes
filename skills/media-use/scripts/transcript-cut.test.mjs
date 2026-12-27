import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { SELF_CONTAINED_FORMATS } from "./lib/literal-media-input.mjs";

const SCRIPT = fileURLToPath(new URL("./transcript-cut.mjs", import.meta.url));
const HAS_FFMPEG =
  spawnSync("ffmpeg", ["-version"], { stdio: "ignore" }).status === 0 &&
  spawnSync("ffprobe", ["-version"], { stdio: "ignore" }).status === 0;

const SAMPLE_RATE = 44100;
// A continuous tone's own slope between samples never exceeds amplitude * 2*pi*f/rate
// (~2054 for 440Hz at full scale here); a raw splice between two independently-cut
// points on the same tone lands at two unrelated phases, so an unfaded join jumps far
// past that. This threshold sits well above normal tone motion and well below a splice.
const MAX_CONTINUOUS_STEP = 6000;
const MIN_SUSPICIOUS_ZERO_RUN = 20;

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "media-use-transcript-cut-"));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

function run(args, cwd) {
  return spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8", cwd });
}

function readPcm(filePath) {
  const raw = execFileSync("ffmpeg", [
    "-hide_banner",
    "-loglevel",
    "error",
    "-i",
    filePath,
    "-f",
    "s16le",
    "-ac",
    "1",
    "-ar",
    String(SAMPLE_RATE),
    "-",
  ]);
  const samples = new Int16Array(raw.buffer, raw.byteOffset, raw.length / 2);
  return samples;
}

// Three kept ranges, none starting or ending on a frame boundary of any rate below.
const UNALIGNED_KEEP = "0.137-1.913,2.845-4.111,4.9-5.47";
const UNALIGNED_KEPT_SECONDS = 1.776 + 1.266 + 0.57;

function cutVideo(t, rate, keep = UNALIGNED_KEEP) {
  const { dir, cleanup } = fixture();
  t.after(cleanup);

  const source = join(dir, "source.mp4");
  execFileSync("ffmpeg", [
    "-y",
    "-hide_banner",
    "-loglevel",
    "error",
    "-f",
    "lavfi",
    "-i",
    `testsrc2=size=160x90:rate=${rate}:duration=6`,
    "-f",
    "lavfi",
    "-i",
    `sine=frequency=440:duration=6:sample_rate=${SAMPLE_RATE}`,
    "-c:v",
    "libx264",
    "-preset",
    "ultrafast",
    "-pix_fmt",
    "yuv420p",
    "-c:a",
    "aac",
    source,
  ]);

  const transcriptPath = join(dir, "transcript.json");
  writeFileSync(transcriptPath, JSON.stringify({ words: [{ text: "tone", start: 0, end: 6 }] }));

  const output = join(dir, "out.mp4");
  const result = run([
    "--input",
    source,
    "--transcript",
    transcriptPath,
    "--keep",
    keep,
    "--out",
    output,
    "--json",
  ]);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  return output;
}

function readVideoTimestamps(filePath) {
  const probe = JSON.parse(
    execFileSync(
      "ffprobe",
      [
        "-v",
        "error",
        "-select_streams",
        "v:0",
        "-show_entries",
        "stream=time_base:packet=pts",
        "-of",
        "json",
        "--",
        filePath,
      ],
      { encoding: "utf8" },
    ),
  );
  const [tickNum, tickDen] = probe.streams[0].time_base.split("/").map(Number);
  // Packets come in decode order; B-frames put that out of presentation order.
  const pts = probe.packets.map((packet) => Number(packet.pts)).sort((a, b) => a - b);
  return { tickNum, tickDen, pts };
}

for (const rate of ["30", "30000/1001", "60"]) {
  test(
    `puts every frame of a ${rate} fps video cut on the frame grid, with no gaps`,
    { skip: !HAS_FFMPEG },
    (t) => {
      const [rateNum, rateDen = 1] = rate.split("/").map(Number);
      const { tickNum, tickDen, pts } = readVideoTimestamps(cutVideo(t, rate));
      assert.ok(pts.length > rateNum / rateDen, "expected several seconds of video");

      // Frame i belongs at exactly i / rate seconds. Compared as integers, so a
      // timestamp rounded to the millisecond (0.067 for 2/30) cannot pass.
      const offGrid = pts.filter(
        (value, index) => value * tickNum * rateNum !== index * rateDen * tickDen,
      );
      assert.equal(
        offGrid.length,
        0,
        `${offGrid.length} of ${pts.length} frames are off the ${rate} fps grid (timestamps in units of ${tickNum}/${tickDen} s)`,
      );
    },
  );
}

test(
  "keeps the keyframes of a video cut no more than a second apart",
  { skip: !HAS_FFMPEG },
  (t) => {
    // One kept range of almost four seconds, so only the encoder decides where keyframes go.
    const output = cutVideo(t, "30", "0.137-4.111,4.9-5.47");
    const probe = JSON.parse(
      execFileSync(
        "ffprobe",
        [
          "-v",
          "error",
          "-select_streams",
          "v:0",
          "-show_entries",
          "packet=pts_time,flags",
          "-of",
          "json",
          "--",
          output,
        ],
        { encoding: "utf8" },
      ),
    );
    const keyframes = probe.packets
      .filter((packet) => packet.flags.startsWith("K"))
      .map((packet) => Number(packet.pts_time))
      .sort((a, b) => a - b);
    const gaps = keyframes.slice(1).map((time, index) => time - keyframes[index]);
    const widest = Math.max(...gaps);
    // A frame of slack: the forced keyframe is the first frame at or after each second.
    assert.ok(widest < 1.05, `keyframes are up to ${widest.toFixed(3)}s apart`);
  },
);

test(
  "does not pad the audio of a video cut with encoder priming at each splice",
  { skip: !HAS_FFMPEG },
  (t) => {
    const seconds = readPcm(cutVideo(t, "30")).length / SAMPLE_RATE;
    // The single AAC encode may round the end up by a frame or two (23 ms each).
    // Encoding every segment separately instead adds about 25 ms per splice on top.
    assert.ok(
      Math.abs(seconds - UNALIGNED_KEPT_SECONDS) < 0.05,
      `audio runs ${seconds.toFixed(3)}s for ${UNALIGNED_KEPT_SECONDS.toFixed(3)}s kept`,
    );
  },
);

test(
  "keeps a spliced tone continuous at every cut, with no raw phase jump or silence gap",
  { skip: !HAS_FFMPEG },
  (t) => {
    const { dir, cleanup } = fixture();
    t.after(cleanup);

    const source = join(dir, "tone.wav");
    execFileSync("ffmpeg", [
      "-y",
      "-hide_banner",
      "-loglevel",
      "error",
      "-f",
      "lavfi",
      "-i",
      `sine=frequency=440:duration=6:sample_rate=${SAMPLE_RATE}`,
      source,
    ]);

    const transcriptPath = join(dir, "transcript.json");
    writeFileSync(transcriptPath, JSON.stringify({ words: [{ text: "tone", start: 0, end: 6 }] }));

    const output = join(dir, "out.wav");
    // Two "ugly" removal ranges: neither aligned to the 440Hz period, so the kept
    // segments' cut edges land at unrelated phases of the same continuous tone --
    // exactly the shape that clicks without a fade, and the shape jrusso1020's
    // review proved this branch never actually fades.
    const result = run([
      "--input",
      source,
      "--transcript",
      transcriptPath,
      "--remove",
      "1.37-1.83,3.29-3.71",
      "--out",
      output,
      "--json",
    ]);
    assert.equal(result.status, 0, result.stderr || result.stdout);

    const samples = readPcm(output);
    assert.ok(samples.length > SAMPLE_RATE, "expected several seconds of audio");

    let maxStep = 0;
    let zeroRun = 0;
    let maxZeroRun = 0;
    for (let i = 1; i < samples.length; i++) {
      const step = Math.abs(samples[i] - samples[i - 1]);
      if (step > maxStep) maxStep = step;
      if (samples[i] === 0) {
        zeroRun++;
        if (zeroRun > maxZeroRun) maxZeroRun = zeroRun;
      } else {
        zeroRun = 0;
      }
    }

    assert.ok(
      maxStep <= MAX_CONTINUOUS_STEP,
      `largest sample-to-sample step was ${maxStep}, expected <= ${MAX_CONTINUOUS_STEP} (a raw, unfaded splice)`,
    );
    assert.ok(
      maxZeroRun < MIN_SUSPICIOUS_ZERO_RUN,
      `found a run of ${maxZeroRun} consecutive zero samples, expected < ${MIN_SUSPICIOUS_ZERO_RUN} (a priming-silence gap)`,
    );
  },
);

// Frame 32 at 30 fps sits at 1.0666666 s. A -ss rounded to 1.067 lands just past
// it, so ffmpeg's accurate seek starts that segment on frame 33 and the cut comes
// out a frame short from the join on.
const THIRTY_FPS_FRAME_32 = 32 / 30;

test("a kept range starting on a 30 fps frame keeps that frame", { skip: !HAS_FFMPEG }, (t) => {
  const { dir, cleanup } = fixture();
  t.after(cleanup);

  const source = join(dir, "src.mp4");
  execFileSync("ffmpeg", [
    "-y",
    "-hide_banner",
    "-loglevel",
    "error",
    "-f",
    "lavfi",
    "-i",
    "testsrc2=size=320x180:rate=30",
    "-f",
    "lavfi",
    "-i",
    `sine=frequency=440:sample_rate=${SAMPLE_RATE}`,
    "-t",
    "4",
    "-c:v",
    "libx264",
    "-pix_fmt",
    "yuv420p",
    "-c:a",
    "aac",
    source,
  ]);

  const transcriptPath = join(dir, "transcript.json");
  writeFileSync(transcriptPath, JSON.stringify([{ text: "a", start: 0.1, end: 3.9 }]));

  const output = join(dir, "out.mp4");
  const result = run([
    "--input",
    source,
    "--transcript",
    transcriptPath,
    "--keep",
    `0-1,${THIRTY_FPS_FRAME_32}-3`,
    "--out",
    output,
    "--json",
  ]);
  assert.equal(result.status, 0, result.stderr || result.stdout);

  // Frames 0-29 for 0-1s, then frames 32-89 for the second segment. Rounding
  // -ss to the millisecond drops frame 32 and yields 87.
  const frames = Number(
    execFileSync(
      "ffprobe",
      [
        "-v",
        "error",
        "-select_streams",
        "v",
        "-count_packets",
        "-show_entries",
        "stream=nb_read_packets",
        "-of",
        "csv=p=0",
        "--",
        output,
      ],
      { encoding: "utf8" },
    ).trim(),
  );
  assert.equal(frames, 88, `expected 88 frames, got ${frames}`);
});

// fails without the fix: ffmpeg encoded through a link at `<out>.part<ext>`, onto a file outside.
test("the cut is never encoded through a link beside --out", { skip: !HAS_FFMPEG }, (t) => {
  const { dir, cleanup } = fixture();
  t.after(cleanup);
  const outside = join(dir, "outside.txt");
  writeFileSync(outside, "keep me");
  const output = join(dir, "out.wav");
  symlinkSync(outside, `${output}.part.wav`);
  const result = run([...toneProject(dir), "--out", output, "--json"]);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.equal(readFileSync(outside, "utf8"), "keep me");
  assert.ok(lstatSync(output).isFile());
});

// A one-second tone and its transcript, in `dir`.
function toneProject(dir) {
  const source = join(dir, "source.wav");
  execFileSync("ffmpeg", [
    "-y",
    "-hide_banner",
    "-loglevel",
    "error",
    "-f",
    "lavfi",
    "-i",
    "sine=duration=1",
    source,
  ]);
  const transcriptPath = join(dir, "transcript.json");
  writeFileSync(transcriptPath, JSON.stringify({ words: [{ text: "tone", start: 0, end: 1 }] }));
  return ["--input", source, "--transcript", transcriptPath, "--keep", "0.1-0.6"];
}

test("a missing named input signals a transcript-only plan on stderr", (t) => {
  const { dir, cleanup } = fixture();
  t.after(cleanup);
  const transcript = join(dir, "words.json");
  writeFileSync(transcript, "[]");
  const args = ["--transcript", transcript, "--keep", "0-5", "--plan"];
  const plan = run(["--input", "missing.wav", ...args], dir);
  assert.equal(plan.status, 0, plan.stderr);
  assert.deepEqual(JSON.parse(plan.stdout), [{ start: 0, end: 5 }]);
  assert.match(plan.stderr, /--input.*unavailable.*transcript/i);
  assert.doesNotMatch(run(args, dir).stderr, /unavailable/i);
});

test("word timing may overshoot a complete recording by 40 ms", { skip: !HAS_FFMPEG }, (t) => {
  const { dir, cleanup } = fixture();
  t.after(cleanup);
  const args = toneProject(dir).slice(0, 4);
  writeFileSync(args[3], JSON.stringify([{ text: "tone", start: 0, end: 1.04 }]));
  const edit = [...args, "--cut-silence", "5"];
  const plan = run([...edit, "--plan"], dir);
  assert.equal(plan.status, 0, plan.stderr);
  assert.deepEqual(JSON.parse(plan.stdout), [{ start: 0, end: 1 }]);
  const cut = run([...edit, "--out", "out.wav", "--json"], dir);
  assert.equal(cut.status, 0, cut.stdout);
  assert.equal(readPcm(join(dir, "out.wav")).length, SAMPLE_RATE);
});

test("a WAV missing bytes after speech cannot pass as complete", { skip: !HAS_FFMPEG }, (t) => {
  const { dir, cleanup } = fixture();
  t.after(cleanup);
  const args = toneProject(dir).slice(0, 4);
  writeFileSync(args[3], JSON.stringify([{ text: "tone", start: 0, end: 0.6 }]));
  const wave = readFileSync(args[1]);
  const start = wave.indexOf("data") + 8;
  for (const seconds of [0.5996, 0.6, 0.8, 0.999]) {
    writeFileSync(args[1], wave.subarray(0, start + Math.round(seconds * SAMPLE_RATE) * 2));
    for (const mode of [["--plan"], ["--out", "out.wav"]]) {
      const cut = run([...args, "--keep", "0-1", ...mode], dir);
      assert.notEqual(cut.status, 0, String(seconds));
      assert.match(cut.stderr, /WAV/);
    }
  }
  const exact = run([...args, "--keep", "0-0.8", "--out", "out.wav"], dir);
  assert.equal(exact.status, 0, exact.stderr);
  assert.equal(readPcm(join(dir, "out.wav")).length, Math.round(SAMPLE_RATE * 0.8));
});

test("a partial recording cannot silently shorten a cut", { skip: !HAS_FFMPEG }, (t) => {
  const { dir, cleanup } = fixture();
  t.after(cleanup);
  const args = toneProject(dir).slice(0, 4);
  writeFileSync(args[3], JSON.stringify({ words: [{ text: "tone", start: 0, end: 0.6 }] }));
  const wave = readFileSync(args[1]);
  const pcmStart = wave.indexOf("data") + 8;
  const truncate = (seconds) =>
    writeFileSync(args[1], wave.subarray(0, pcmStart + Math.round(SAMPLE_RATE * seconds) * 2));
  truncate(0.02);
  for (const edit of [
    ["--keep", "0-5"],
    ["--remove", "0.1-0.2"],
  ]) {
    const plan = run([...args, ...edit, "--plan"], dir);
    assert.notEqual(plan.status, 0);
    assert.match(plan.stderr, /0[.]02s.*0[.]6s/);
  }
  truncate(0.34);
  writeFileSync(join(dir, "out.wav"), "previous cut");
  for (const edit of [
    ["--keep", "0-5"],
    ["--keep", "0-0.3,1-2"],
    ["--remove", "0.25-0.3"],
  ]) {
    const cut = run([...args, ...edit, "--out", "out.wav", "--json"], dir);
    assert.notEqual(cut.status, 0);
    assert.match(JSON.parse(cut.stdout).error, /0[.]34s.*0[.]6s/);
    assert.equal(readFileSync(join(dir, "out.wav"), "utf8"), "previous cut");
  }
  const exact = run([...args, "--keep", "0-0.34", "--out", "out.wav", "--json"], dir);
  assert.equal(exact.status, 0, exact.stderr || exact.stdout);
  assert.equal(readPcm(join(dir, "out.wav")).length, Math.round(SAMPLE_RATE * 0.34));
});

test("longer video cannot hide missing speech", { skip: !HAS_FFMPEG }, (t) => {
  const { dir, cleanup } = fixture();
  t.after(cleanup);
  const file = join(dir, "short-audio.mov");
  execFileSync("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "color=size=16x16:duration=1",
    "-f",
    "lavfi",
    "-i",
    "sine=duration=0.34",
    "-c:a",
    "pcm_s16le",
    file,
  ]);
  writeFileSync(join(dir, "words.json"), JSON.stringify([{ text: "hello", start: 0, end: 0.6 }]));
  const args = ["--input", file, "--transcript", "words.json", "--keep", "0-1"];
  for (const mode of [["--plan"], ["--out", "audio.wav"]]) {
    const result = run([...args, ...mode], dir);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /0[.]34s.*0[.]6s/);
  }
  writeFileSync(join(dir, "words.json"), JSON.stringify([{ text: "hello", start: 0, end: 0.25 }]));
  const audio = run([...args, "--out", "audio.wav", "--json"], dir);
  assert.equal(audio.status, 0, audio.stderr || audio.stdout);
  assert.equal(JSON.parse(audio.stdout).kept_s, 0.34);
  assert.equal(readPcm(join(dir, "audio.wav")).length, Math.round(SAMPLE_RATE * 0.34));
  const plan = run([...args, "--out", "audio.wav", "--plan"], dir);
  assert.deepEqual(JSON.parse(plan.stdout), [{ start: 0, end: 0.34 }]);
});

test(
  "a longer alternate track cannot hide the end of the selected audio",
  { skip: !HAS_FFMPEG },
  (t) => {
    const { dir, cleanup } = fixture();
    t.after(cleanup);
    const file = join(dir, "tracks.mov");
    execFileSync("ffmpeg", [
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "sine=duration=0.34",
      "-f",
      "lavfi",
      "-i",
      "sine=duration=1",
      "-map",
      "0:a",
      "-map",
      "1:a",
      "-ac:a:0",
      "2",
      "-c:a",
      "pcm_s16le",
      file,
    ]);
    writeFileSync(join(dir, "words.json"), JSON.stringify([{ text: "hello", start: 0, end: 0.6 }]));
    const cut = run(
      ["--input", file, "--transcript", "words.json", "--keep", "0-1", "--out", "audio.wav"],
      dir,
    );
    assert.notEqual(cut.status, 0);
    assert.match(cut.stderr, /0[.]34s.*0[.]6s/);
  },
);

test("a stale MP3 header cannot promise a missing tail", { skip: !HAS_FFMPEG }, (t) => {
  const { dir, cleanup } = fixture();
  t.after(cleanup);
  const args = toneProject(dir).slice(0, 4);
  const mp3 = join(dir, "recording.mp3");
  execFileSync("ffmpeg", ["-v", "error", "-i", args[1], "-b:a", "128k", mp3]);
  args[1] = mp3;
  writeFileSync(args[3], JSON.stringify([{ text: "tone", start: 0, end: 0.25 }]));
  const plan = [...args, "--keep", "0-1", "--plan"];
  const full = run(plan, dir);
  assert.equal(full.status, 0, full.stderr);
  const bytes = readFileSync(mp3);
  writeFileSync(mp3, bytes.subarray(0, Math.floor(bytes.length / 2)));
  const short = run(plan, dir);
  assert.notEqual(short.status, 0);
  assert.match(short.stderr, /header/);
  const prefix = run([...args, "--keep", "0-0.25", "--plan"], dir);
  assert.equal(prefix.status, 0, prefix.stderr);
  assert.deepEqual(JSON.parse(prefix.stdout), [{ start: 0, end: 0.25 }]);
});

test("a plan uses the recording bounds for kept and removed ranges", { skip: !HAS_FFMPEG }, (t) => {
  const { dir, cleanup } = fixture();
  t.after(cleanup);
  const args = toneProject(dir).slice(0, 4);
  writeFileSync(args[3], JSON.stringify({ words: [{ text: "tone", start: 0, end: 0.6 }] }));
  const plan = (...options) => {
    const result = run([...args, ...options, "--plan"], dir);
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  assert.deepEqual(plan("--keep", "0-5"), [{ start: 0, end: 1 }]);
  assert.deepEqual(plan("--keep", "0.5-5"), [{ start: 0.5, end: 1 }]);
  assert.deepEqual(plan("--keep", "2-3"), []);
  assert.deepEqual(plan("--keep", "0.9-5"), []);
  assert.deepEqual(plan("--keep", "0-0.5,1.5-3"), [{ start: 0, end: 0.5 }]);
  assert.deepEqual(plan("--remove", "0-0.3"), [{ start: 0.3, end: 1 }]);
});

test("an explicit cut keeps audio after the last word", { skip: !HAS_FFMPEG }, (t) => {
  const { dir, cleanup } = fixture();
  t.after(cleanup);
  const args = toneProject(dir).slice(0, 4);
  writeFileSync(args[3], JSON.stringify({ words: [{ text: "tone", start: 0, end: 0.6 }] }));
  const out = join(dir, "kept.wav");
  const kept = run([...args, "--keep", "0-1", "--out", out, "--json"], dir);
  assert.equal(kept.status, 0, kept.stderr);
  assert.equal(JSON.parse(kept.stdout).kept_s, 1);
  assert.equal(readPcm(out).length, SAMPLE_RATE);
  const plan = run([...args, "--keep", "0-1", "--plan"], dir);
  assert.equal(plan.status, 0, plan.stderr);
  assert.deepEqual(JSON.parse(plan.stdout), [{ start: 0, end: 1 }]);
  const removed = run([...args, "--remove", "0-0.3", "--out", out, "--json"], dir);
  assert.equal(removed.status, 0, removed.stderr);
  assert.deepEqual(JSON.parse(removed.stdout).segments, [{ start: 0.3, end: 1 }]);
});

test(
  "word edits cannot export an unedited recording with an empty transcript",
  { skip: !HAS_FFMPEG },
  (t) => {
    const { dir, cleanup } = fixture();
    t.after(cleanup);
    const args = toneProject(dir).slice(0, 4);
    writeFileSync(args[3], "{}");
    const cut = run([...args, "--remove-fillers", "um", "--out", join(dir, "out.wav")], dir);
    assert.notEqual(cut.status, 0);
    assert.match(cut.stderr, /no kept segments/);
  },
);

// fails without the fix: a cut named inside the project landed in the folder outside that `cuts` linked to.
test(
  "a cut named inside the project is never written through a linked folder",
  {
    skip: !HAS_FFMPEG,
  },
  (t) => {
    const { dir, cleanup } = fixture();
    t.after(cleanup);
    const project = join(dir, "project");
    const outside = join(dir, "outside");
    mkdirSync(project);
    mkdirSync(outside);
    writeFileSync(join(outside, "out.wav"), "keep me");
    symlinkSync(outside, join(project, "cuts"));
    const result = run([...toneProject(project), "--out", join("cuts", "out.wav")], project);
    assert.notEqual(result.status, 0, result.stdout);
    assert.match(result.stderr, /cuts is a link/);
    assert.equal(readFileSync(join(outside, "out.wav"), "utf8"), "keep me");
    assert.deepEqual(readdirSync(outside), ["out.wav"]);
  },
);

test("a cut into a new folder inside the project is made there", { skip: !HAS_FFMPEG }, (t) => {
  const { dir, cleanup } = fixture();
  t.after(cleanup);
  const result = run([...toneProject(dir), "--out", join("cuts", "deep", "out.wav")], dir);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.ok(lstatSync(join(dir, "cuts", "deep", "out.wav")).isFile());
});

// fails without the fix: --copy writes each part in --out's container (a raw .aac keeps packet bytes as they came),
// and the join opened the parts with every reader, so a part could be read as a manifest naming other files.
for (const { out, codec, reader } of [
  { out: "cut.aac", codec: "aac", reader: "aac" },
  { out: "cut.opus", codec: "libopus", reader: "ogg" },
]) {
  test(
    `a --copy cut to ${out} reads its parts back only as ${reader}, the container it wrote them in`,
    { skip: (!HAS_FFMPEG || process.platform === "win32") && "needs ffmpeg and a POSIX shell" },
    (t) => {
      const { dir, cleanup } = fixture();
      t.after(cleanup);
      const source = join(dir, `source.${out.split(".").pop()}`);
      execFileSync("ffmpeg", [
        ...["-y", "-v", "error", "-f", "lavfi", "-i", "sine=duration=1", "-c:a", codec, source],
      ]);
      const transcriptPath = join(dir, "transcript.json");
      writeFileSync(
        transcriptPath,
        JSON.stringify({ words: [{ text: "tone", start: 0, end: 1 }] }),
      );
      const bin = join(dir, "bin");
      mkdirSync(bin);
      const log = join(dir, "ffmpeg-calls.txt");
      const real = execFileSync("sh", ["-c", "command -v ffmpeg"], { encoding: "utf8" }).trim();
      writeFileSync(
        join(bin, "ffmpeg"),
        `#!/bin/sh\nfor a in "$@"; do printf '%s\\t' "$a"; done >> '${log}'\necho >> '${log}'\nexec '${real}' "$@"\n`,
      );
      chmodSync(join(bin, "ffmpeg"), 0o755);
      const outPath = join(dir, out);
      const keep = ["--keep", "0.1-0.6", "--copy", "--out", outPath];
      const result = spawnSync(
        process.execPath,
        [SCRIPT, "--input", source, "--transcript", transcriptPath, ...keep],
        { encoding: "utf8", env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } },
      );
      assert.equal(result.status, 0, result.stderr || result.stdout);
      const decoded = spawnSync("ffmpeg", ["-v", "error", "-i", outPath, "-f", "null", "-"], {
        encoding: "utf8",
      });
      assert.equal(decoded.status, 0, decoded.stderr);
      assert.equal(decoded.stderr, "");
      const calls = readFileSync(log, "utf8")
        .trim()
        .split("\n")
        .map((line) => line.split("\t").slice(0, -1));
      const joined = calls.find((args) => args.includes("concat"));
      const value = (flag) => joined[joined.indexOf(flag) + 1];
      assert.equal(value("-protocol_whitelist"), "file");
      assert.equal(value("-format_whitelist"), `concat,${reader}`);
      assert.ok(SELF_CONTAINED_FORMATS.split(",").includes(reader), reader);
    },
  );
}
