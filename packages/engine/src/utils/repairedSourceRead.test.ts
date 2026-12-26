import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { getFfmpegBinary } from "./ffmpegBinaries.js";
import { runFfmpeg } from "./runFfmpeg.js";
import { withSourceEtags } from "./sourceEtags.js";

const HAS_FFMPEG = spawnSync(getFfmpegBinary(), ["-version"]).status === 0;
const FRAMES = 60;
const FRAGMENTS = ["-movflags", "empty_moov+default_base_moof", "-frag_duration", "250000"];

/** Reads every frame of a clip whose server cuts or refuses the requests it is told to, and gives where each started. */
async function readClip(
  muxing: string[],
  answer: (request: number) => { cutAfter: number } | 503 | undefined,
) {
  const root = mkdtempSync(join(tmpdir(), "hf-repaired-read-"));
  const path = join(root, "clip.mp4");
  const source = "testsrc2=size=640x360:rate=30:duration=2,noise=alls=40";
  const made = spawnSync(getFfmpegBinary(), [
    ...["-nostdin", "-f", "lavfi", "-i", source, "-c:v", "libx264", "-pix_fmt", "yuv420p"],
    ...["-g", "30", ...muxing, path],
  ]);
  expect(made.status, made.stderr.toString()).toBe(0);
  const clip = readFileSync(path);
  const startsAt: number[] = [];
  const server = createServer((req, res) => {
    const start = Number(/\d+/.exec(req.headers.range ?? "0")![0]);
    const fault = answer(startsAt.push(start));
    if (fault === 503) return void res.writeHead(503).end();
    res.writeHead(206, {
      "Accept-Ranges": "bytes",
      "Content-Length": clip.length - start,
      "Content-Range": `bytes ${start}-${clip.length - 1}/${clip.length}`,
    });
    if (fault === undefined) return void res.end(clip.subarray(start));
    res.write(clip.subarray(start, start + fault.cutAfter), () => res.socket!.end());
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/clip.mp4`;
  const reconnect = ["-reconnect", "1", "-reconnect_delay_max", "2"];
  try {
    const { success, stderr, sourceReadDropped } = await withSourceEtags(
      [{ url, etag: '"1"', path: "clip.mp4" }],
      () => runFfmpeg(["-nostdin", ...reconnect, "-i", url, "-f", "null", "-"]),
    );
    const frames = Number([...stderr.matchAll(/frame=\s*(\d+)/g)].at(-1)?.[1]);
    const runs = startsAt.filter((start) => start === 0).length;
    return { success, sourceReadDropped, frames, runs, startsAt };
  } finally {
    server.closeAllConnections();
    server.close();
    rmSync(root, { recursive: true, force: true });
  }
}

describe.skipIf(!HAS_FFMPEG)("a run that exits 0 after its read was interrupted", () => {
  // fails without the fix: ffmpeg had reconnected and read every frame, and it ran again.
  it("is kept when ffmpeg got the rest past a busy answer", async () => {
    const read = await readClip(
      ["-movflags", "+faststart"],
      (request) => ([{ cutAfter: 200_000 }, 503] as const)[request - 1],
    );
    expect(read).toMatchObject({ success: true, sourceReadDropped: undefined, frames: FRAMES });
    // ffmpeg 8 gives up at that 503 with part of the frames, so there it has to run again.
    expect(read.runs).toBe(read.startsAt[2]! > 0 ? 1 : 2);
  }, 30_000);

  // Guards frames lost without a word: refused a jump inside the file, ffmpeg can exit 0 with half of them.
  it("runs again when a jump inside the file was refused", async () => {
    const read = await readClip(FRAGMENTS, (request) => (request === 2 ? 503 : undefined));
    expect(read.startsAt[1]).toBeGreaterThan(0);
    expect(read).toMatchObject({ success: true, sourceReadDropped: undefined, frames: FRAMES });
    expect(read.runs).toBe(2);
  }, 30_000);

  // Guards the same loss when the run also reconnected twice: before the refused jump, and after it.
  it("runs again when the refused jump came between two repaired cuts", async () => {
    const faults = { 1: { cutAfter: 700 }, 4: 503, 5: { cutAfter: 35_000 } } as const;
    const read = await readClip(FRAGMENTS, (request) => faults[request as keyof typeof faults]);
    expect(read).toMatchObject({ success: true, sourceReadDropped: undefined, frames: FRAMES });
    expect(read.runs).toBe(2);
  }, 30_000);
});
