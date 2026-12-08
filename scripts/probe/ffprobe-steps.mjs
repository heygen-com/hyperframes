// Times each process the alpha-plane probe starts, so a slow step on Windows shows by name.
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "hf-probe-"));
const timed = (label, cmd, args) => {
  const t = performance.now();
  const r = spawnSync(cmd, args, { encoding: "utf8" });
  const ms = Math.round(performance.now() - t);
  console.log(`PROBE ${label.padEnd(28)} ${String(ms).padStart(6)}ms exit=${r.status}`);
  return ms;
};
const webm = join(dir, "opaque-vp9.webm");
timed("ffmpeg -version", "ffmpeg", ["-version"]);
timed("ffprobe -version", "ffprobe", ["-version"]);
timed("encode vp9 64x64 1s", "ffmpeg", [
  "-v",
  "error",
  "-f",
  "lavfi",
  "-i",
  "color=c=red@0.5:s=64x64:d=1,format=rgba",
  "-c:v",
  "libvpx-vp9",
  "-pix_fmt",
  "yuv420p",
  "-y",
  webm,
]);
for (let i = 0; i < 3; i++) {
  const frame = join(dir, `frame-${i}.nut`);
  const a = timed(`[${i}] ffprobe streams`, "ffprobe", [
    "-v",
    "error",
    "-print_format",
    "json",
    "-show_streams",
    "-show_format",
    "--",
    webm,
  ]);
  const b = timed(`[${i}] ffmpeg decode first frame`, "ffmpeg", [
    "-v",
    "error",
    "-c:v",
    "libvpx-vp9",
    "-i",
    webm,
    "-frames:v",
    "1",
    "-c:v",
    "rawvideo",
    "-y",
    frame,
  ]);
  const c = timed(`[${i}] ffprobe decoded pix_fmt`, "ffprobe", [
    "-v",
    "error",
    "-show_entries",
    "stream=pix_fmt",
    "-of",
    "json",
    "--",
    frame,
  ]);
  console.log(`PROBE [${i}] one file total ${a + b + c}ms`);
}
rmSync(dir, { recursive: true, force: true });
