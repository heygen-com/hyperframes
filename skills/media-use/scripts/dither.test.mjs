import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdtempSync, readdirSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import test from "node:test";
import { fileURLToPath } from "node:url";

const SCRIPT = fileURLToPath(new URL("./dither.mjs", import.meta.url));
const HAS_FFMPEG =
  spawnSync("ffmpeg", ["-version"], { stdio: "ignore" }).status === 0 &&
  spawnSync("ffprobe", ["-version"], { stdio: "ignore" }).status === 0;

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "media-use-dither-"));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

function ffmpeg(args) {
  execFileSync("ffmpeg", ["-y", "-hide_banner", "-loglevel", "error", ...args]);
}

function run(args) {
  return spawnSync(process.execPath, [SCRIPT, ...args, "--json"], { encoding: "utf8" });
}

test("processes an image into the requested ordered palette", { skip: !HAS_FFMPEG }, (t) => {
  const { dir, cleanup } = fixture();
  t.after(cleanup);
  const input = join(dir, "source.png");
  const output = join(dir, "dithered.png");
  ffmpeg(["-f", "lavfi", "-i", "testsrc2=size=16x12:rate=1", "-frames:v", "1", input]);

  const result = run([
    "--input",
    input,
    "--out",
    output,
    "--algorithm",
    "floyd-steinberg",
    "--palette",
    "#000000,#ffffff",
    "--point-size",
    "3",
  ]);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.equal(JSON.parse(result.stdout).type, "image");

  const rgb = execFileSync("ffmpeg", [
    "-hide_banner",
    "-loglevel",
    "error",
    "-i",
    output,
    "-frames:v",
    "1",
    "-f",
    "rawvideo",
    "-pix_fmt",
    "rgb24",
    "-",
  ]);
  for (let index = 0; index < rgb.length; index += 3) {
    const value = rgb[index];
    assert.ok(value === 0 || value === 255);
    assert.equal(rgb[index + 1], value);
    assert.equal(rgb[index + 2], value);
  }
});

test("a clip with a variable frame rate keeps its length", { skip: !HAS_FFMPEG }, (t) => {
  const { dir, cleanup } = fixture();
  t.after(cleanup);
  for (const [name, filter] of [
    ["dense-to-sparse", "select='lt(n,60)+not(mod(n,3))'"],
    ["sparse-to-dense", "select='not(mod(n,30))+gte(n,90)'"],
  ]) {
    const input = join(dir, `${name}.mp4`);
    const output = join(dir, `${name}-out.mp4`);
    ffmpeg([
      ...["-f", "lavfi", "-i", "testsrc2=size=64x48:rate=30:duration=4"],
      ...["-vf", filter, "-fps_mode", "vfr"],
      ...["-c:v", "libx264", "-bf", "0", "-pix_fmt", "yuv420p", input],
    ]);

    const result = run(["--input", input, "--out", output]);
    assert.equal(result.status, 0, result.stderr || result.stdout);

    const duration = execFileSync(
      "ffprobe",
      [
        ...["-v", "error", "-select_streams", "v", "-show_entries", "stream=duration"],
        ...["-of", "csv=p=0", "--", output],
      ],
      { encoding: "utf8" },
    );
    assert.ok(
      Math.abs(Number(duration) - 4) < 0.1,
      `${name} picture lasts ${duration.trim()} s, not 4 s`,
    );
  }
});

test("processes moving MP4 frames, audio, and BT.709 metadata", { skip: !HAS_FFMPEG }, (t) => {
  const { dir, cleanup } = fixture();
  t.after(cleanup);
  const input = join(dir, "source.mp4");
  const output = join(dir, "dithered.mp4");
  ffmpeg([
    "-f",
    "lavfi",
    "-i",
    "testsrc2=size=16x12:rate=3:duration=2",
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=440:duration=3",
    "-c:v",
    "libx264",
    "-pix_fmt",
    "yuv420p",
    "-c:a",
    "aac",
    input,
  ]);

  const result = run([
    "--input",
    input,
    "--out",
    output,
    "--algorithm",
    "atkinson",
    "--palette",
    "#0f380f,#306230,#8bac0f,#9bbc0f",
  ]);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const probe = JSON.parse(
    execFileSync(
      "ffprobe",
      ["-v", "error", "-print_format", "json", "-show_streams", "-show_format", "--", output],
      {
        encoding: "utf8",
      },
    ),
  );
  const video = probe.streams.find((stream) => stream.codec_type === "video");
  const audio = probe.streams.find((stream) => stream.codec_type === "audio");
  assert.equal(video.width, 16);
  assert.equal(video.height, 12);
  assert.equal(video.nb_frames, "6");
  assert.equal(video.color_space, "bt709");
  assert.equal(video.color_transfer, "bt709");
  assert.equal(video.color_primaries, "bt709");
  assert.equal(video.color_range, "tv");
  assert.equal(audio.codec_name, "aac");
  assert.ok(Number(probe.format.duration) < 2.5, "audio must not outlive processed video");
  const keyframes = execFileSync(
    "ffprobe",
    [
      "-v",
      "error",
      "-select_streams",
      "v:0",
      "-skip_frame",
      "nokey",
      "-show_entries",
      "frame=best_effort_timestamp_time",
      "-of",
      "csv=p=0",
      "--",
      output,
    ],
    { encoding: "utf8" },
  )
    .trim()
    .split(/\s+/)
    .map((value) => Number.parseFloat(value));
  assert.deepEqual(keyframes, [0, 1]);
});

test("keeps every frame of a video whose sound ends first", { skip: !HAS_FFMPEG }, (t) => {
  const { dir, cleanup } = fixture();
  t.after(cleanup);
  const input = join(dir, "source.mp4");
  const output = join(dir, "dithered.mp4");
  ffmpeg([
    ...["-f", "lavfi", "-i", "testsrc2=size=16x12:rate=30000/1001:duration=4"],
    ...["-f", "lavfi", "-i", "sine=duration=2"],
    ...["-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", input],
  ]);

  const result = run(["--input", input, "--out", output]);
  assert.equal(result.status, 0, result.stderr || result.stdout);

  const probe = JSON.parse(
    execFileSync(
      "ffprobe",
      ["-v", "error", "-of", "json", "-show_streams", "-show_format", "--", output],
      { encoding: "utf8" },
    ),
  );
  assert.equal(probe.streams.find((stream) => stream.codec_type === "video").nb_frames, "120");
  assert.ok(Number(probe.format.duration) < 4.1, "silence must not outlive the picture");
});

test("rejects tagged PQ or HLG instead of silently producing SDR", { skip: !HAS_FFMPEG }, (t) => {
  const { dir, cleanup } = fixture();
  t.after(cleanup);
  const input = join(dir, "hlg.mp4");
  ffmpeg([
    "-f",
    "lavfi",
    "-i",
    "color=c=white:size=16x12:rate=1:duration=1",
    "-c:v",
    "libx264",
    "-pix_fmt",
    "yuv420p10le",
    "-x264-params",
    "colorprim=bt2020:transfer=arib-std-b67:colormatrix=bt2020nc",
    "-color_primaries:v",
    "bt2020",
    "-color_trc:v",
    "arib-std-b67",
    "-colorspace:v",
    "bt2020nc",
    input,
  ]);

  const result = run(["--input", input, "--out", join(dir, "wrong.mp4")]);
  assert.equal(result.status, 1);
  assert.match(JSON.parse(result.stdout).error, /HDR arib-std-b67 input is not supported/);
});

async function runWithLinkAtOldTempName(input, output, outsideFile) {
  const child = spawn(process.execPath, [SCRIPT, "--input", input, "--out", output, "--json"]);
  let stdout = "";
  child.stdout.on("data", (chunk) => (stdout += chunk));
  const extension = output.slice(output.lastIndexOf("."));
  const oldTempName = `${output.slice(0, -extension.length)}.part-${child.pid}${extension}`;
  symlinkSync(outsideFile, oldTempName);
  const [status] = await once(child, "close");
  return { status, stdout, oldTempName };
}

for (const [kind, source, outName, makeSource] of [
  ["image", "source.png", "dithered.png", ["-frames:v", "1"]],
  ["video", "source.mp4", "dithered.mp4", ["-t", "1", "-pix_fmt", "yuv420p"]],
]) {
  test(
    `the ${kind} output is staged in a fresh folder, so a link at the old temp name is left alone`,
    { skip: !HAS_FFMPEG || process.platform === "win32" },
    async (t) => {
      const { dir, cleanup } = fixture();
      const elsewhere = fixture();
      t.after(cleanup);
      t.after(elsewhere.cleanup);
      const input = join(dir, source);
      const output = join(dir, outName);
      const outsideFile = join(elsewhere.dir, "outside-the-project.bin");
      const otherOutsideFile = join(elsewhere.dir, "also-outside-the-project.bin");
      ffmpeg(["-f", "lavfi", "-i", "testsrc2=size=16x12:rate=3", ...makeSource, input]);
      symlinkSync(otherOutsideFile, output);

      const { status, stdout, oldTempName } = await runWithLinkAtOldTempName(
        input,
        output,
        outsideFile,
      );

      assert.equal(status, 0, stdout);
      assert.equal(existsSync(outsideFile), false);
      assert.equal(existsSync(otherOutsideFile), false);
      assert.equal(lstatSync(output).isFile(), true);
      assert.equal(lstatSync(oldTempName).isSymbolicLink(), true);
      assert.deepEqual(
        readdirSync(dir).filter((name) => name.startsWith(".media-use-dither-")),
        [],
      );
    },
  );
}

test("keeps a rotated phone video upright", { skip: !HAS_FFMPEG }, (t) => {
  const { dir, cleanup } = fixture();
  t.after(cleanup);
  const stored = join(dir, "stored.mp4");
  const input = join(dir, "phone.mp4");
  const output = join(dir, "dithered.mp4");
  ffmpeg([
    ...["-f", "lavfi", "-i", "color=black:size=32x64:rate=5:duration=1"],
    ...["-vf", "drawbox=w=iw:h=ih/2:c=white:t=fill,transpose=2"],
    ...["-c:v", "libx264", "-pix_fmt", "yuv420p", stored],
  ]);
  ffmpeg(["-display_rotation:v:0", "-90", "-i", stored, "-c", "copy", input]);

  const result = run(["--input", input, "--out", output, "--point-size", "1"]);
  assert.equal(result.status, 0, result.stderr || result.stdout);

  const size = execFileSync(
    "ffprobe",
    ["-v", "error", "-show_entries", "stream=width,height", "-of", "csv=p=0", "--", output],
    { encoding: "utf8" },
  );
  assert.equal(size.trim(), "32,64");
  const [top, bottom] = execFileSync("ffmpeg", [
    ...["-v", "error", "-i", output, "-frames:v", "1"],
    ...["-vf", "scale=1:2:flags=area", "-f", "rawvideo", "-pix_fmt", "gray", "-"],
  ]);
  assert.ok(top > 200 && bottom < 55, `top ${top}, bottom ${bottom}`);
});
