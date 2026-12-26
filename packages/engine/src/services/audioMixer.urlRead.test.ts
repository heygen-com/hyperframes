import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server, type ServerResponse } from "node:http";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { cpus, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getFfmpegBinary } from "../utils/ffmpegBinaries.js";
import { processCompositionAudio } from "./audioMixer.js";

vi.mock("node:os", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:os")>()),
  availableParallelism: () => 8,
  cpus: () =>
    Array.from({ length: 8 }, () => ({}) as ReturnType<typeof import("node:os").cpus>[number]),
}));

const HAS_FFMPEG = spawnSync(getFfmpegBinary(), ["-version"], { encoding: "utf-8" }).status === 0;
const BYTES_PER_SECOND = 48_000 * 2 * 2;

// Writes body[start, end) in pieces, counting the bytes served.
async function streamBody(
  res: ServerResponse,
  body: Buffer,
  start: number,
  end: number,
  served?: { bytes: number },
): Promise<void> {
  for (let at = start; at < end && !res.destroyed; at += 65_536) {
    const piece = body.subarray(at, Math.min(at + 65_536, end));
    if (served) served.bytes += piece.length;
    if (!res.write(piece)) await once(res, "drain").catch(() => undefined);
  }
  res.end();
}

// A range server like S3's. With `cut`, the link dies at `cut.at`: every answer starting before it stops
// there and drops the connection. With `served`, each answer is capped at SERVED_RANGE_BYTES, since an
// open-ended answer fills the socket buffers before the client closes it and the count would measure
// buffering, which varies with load, not what the client read.
const SERVED_RANGE_BYTES = 1_048_576;
function serve(body: Buffer, cut?: { at: number }, served?: { bytes: number }): Promise<Server> {
  const server = createServer(async (req, res) => {
    const start = Number(/bytes=(\d+)-/.exec(req.headers.range ?? "")?.[1] ?? 0);
    const end = served ? Math.min(body.length, start + SERVED_RANGE_BYTES) : body.length;
    res.writeHead(206, {
      "Accept-Ranges": "bytes",
      "Content-Length": end - start,
      "Content-Range": `bytes ${start}-${end - 1}/${body.length}`,
      "Content-Type": "audio/wav",
    });
    if (cut === undefined || start >= cut.at) return streamBody(res, body, start, end, served);
    res.write(body.subarray(start, cut.at), () => res.destroy());
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server)));
}

// Each case runs a mix of real ffmpeg processes, and on a Windows runner busy with the engine's 200-clip
// mixes they take seconds, not the default 5. The assertions hold at any speed, so the suite is not timed.
describe.skipIf(!HAS_FFMPEG)("audio cut from a cloud-held file's URL", { timeout: 60_000 }, () => {
  let dir: string;
  let server: Server | undefined;
  let abort: AbortController;
  let mixing: Promise<unknown> | undefined;

  function makeMedia(name: string, args: string[]): Buffer {
    const path = join(dir, name);
    const made = spawnSync(getFfmpegBinary(), ["-v", "error", "-y", ...args, path]);
    expect(made.status).toBe(0);
    return readFileSync(path);
  }

  let cachedVoice: Buffer | undefined;
  const makeVoice = () => {
    if (!cachedVoice) {
      cachedVoice = makeMedia("voice.wav", [
        ...["-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=20"],
        ...["-ac", "2", "-c:a", "pcm_s16le"],
      ]);
    }
    return cachedVoice;
  };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "hf-audio-url-read-"));
    abort = new AbortController();
    mixing = undefined;
  });

  afterEach(async () => {
    // A mix still running holds its work files open, and Windows refuses to delete an open file.
    abort.abort();
    await mixing?.catch(() => undefined);
    await new Promise((resolve) => (server ? server.close(resolve) : resolve(undefined)));
    server = undefined;
    rmSync(dir, { recursive: true, force: true });
  });

  async function mixFromUrl(
    clip: { name: string; type: "audio" | "video"; mediaStart: number; end: number } = {
      name: "voice.wav",
      type: "audio",
      mediaStart: 2,
      end: 10,
    },
  ) {
    const { port } = server!.address() as AddressInfo;
    const baseDir = join(dir, "project");
    mixing = processCompositionAudio(
      [
        {
          id: "clip",
          src: `takes/${clip.name}`,
          start: 0,
          end: clip.end,
          mediaStart: clip.mediaStart,
          layer: 0,
          volume: 1,
          type: clip.type,
        },
      ],
      baseDir,
      join(dir, "work"),
      join(dir, "out.m4a"),
      clip.end,
      abort.signal,
      {
        urlByAbsentLocalPath: new Map([
          [join(baseDir, "takes", clip.name), `http://127.0.0.1:${port}/${clip.name}`],
        ]),
      },
    );
    return mixing as ReturnType<typeof processCompositionAudio>;
  }

  it("mixes the whole span when the URL serves it", async () => {
    server = await serve(makeVoice());

    const result = await mixFromUrl();

    expect(result.failures).toBeUndefined();
    expect(result.success).toBe(true);
  });

  it("fails the track when the read is cut mid-span, instead of padding it with silence", async () => {
    // The clip reads source seconds 2 to 12; the link fails at second 6.
    const cut = { at: 6 * BYTES_PER_SECOND };
    server = await serve(makeVoice(), cut);

    const result = await mixFromUrl();

    expect(result.success).toBe(false);
    expect(result.failures).toEqual([
      expect.objectContaining({
        elementId: "clip",
        stage: "prepare",
        reason: "download_failed",
        owner: "system",
        retryable: true,
      }),
    ]);
    expect(result.failures?.[0]?.detail).toContain(`Stream ends prematurely at ${cut.at}`);
  });

  it.each([
    { answer: "503", lengthKnown: true },
    { answer: "503", lengthKnown: false },
    { answer: "a dropped connection", lengthKnown: true },
    { answer: "a dropped connection", lengthKnown: false },
  ])(
    "keeps a track retryable when its URL answers $answer (length known: $lengthKnown)",
    async ({ answer, lengthKnown }) => {
      server = createServer((_req, res) => {
        if (answer === "503") res.writeHead(503).end();
        else res.destroy();
      });
      await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));

      const result = await mixFromUrl({
        name: "voice.wav",
        type: "audio",
        mediaStart: 2,
        end: lengthKnown ? 10 : 0,
      });

      expect(result.success).toBe(false);
      expect(result.failures?.length).toBeGreaterThan(0);
      for (const failure of result.failures ?? [])
        expect(failure.retryable, failure.reason).toBe(true);
    },
  );

  it("mixes a video whose audio track ends before its picture", async () => {
    const video = makeMedia("take.mp4", [
      ...["-f", "lavfi", "-i", "testsrc2=size=64x64:rate=25:duration=6"],
      ...["-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=4"],
      ...["-c:v", "mpeg4", "-c:a", "aac", "-movflags", "+faststart"],
    ]);
    server = await serve(video);

    const result = await mixFromUrl({ name: "take.mp4", type: "video", mediaStart: 0, end: 6 });

    expect(result.failures).toBeUndefined();
    expect(result.success).toBe(true);
  });

  it.each([
    { codec: "aac", mediaStart: 2.37 },
    { codec: "libopus", mediaStart: 0 },
  ])(
    "reads a video's $codec sidecar and mixes exactly the audio the video itself gives",
    async ({ codec, mediaStart }) => {
      const take = makeMedia("take.mp4", [
        ...["-f", "lavfi", "-i", "testsrc2=size=1280x720:rate=15:duration=15"],
        ...["-f", "lavfi", "-i", "anoisesrc=d=15:c=pink:r=48000:seed=7:amplitude=0.4"],
        ...["-c:v", "mjpeg", "-q:v", "1", "-c:a", codec, "-b:a", "128k", "-movflags", "+faststart"],
      ]);
      const sidecar = makeMedia("take.audio.m4a", [
        ...["-i", join(dir, "take.mp4"), "-map", "0:a:0", "-vn", "-c:a", "copy"],
        ...["-movflags", "+faststart", "-f", "mp4"],
      ]);
      const clip = {
        start: 0,
        end: 6,
        mediaStart,
        layer: 0,
        volume: 1,
        type: "video" as const,
      };
      const mix = (
        urls: Map<string, string>,
        sidecars: Map<string, string> | undefined,
        name: string,
      ) => {
        const run = processCompositionAudio(
          [{ id: "take-audio", src: "takes/take.mp4", ...clip }],
          join(dir, "project"),
          join(dir, `work-${name}`),
          join(dir, `${name}.m4a`),
          clip.end,
          abort.signal,
          {
            urlByAbsentLocalPath: urls,
            audioSidecarUrlByLocalPath: sidecars,
            keepEncoderInputAt: join(dir, `${name}.wav`),
          },
        );
        mixing = run;
        return run;
      };

      const local = join(dir, "project", "takes", "take.mp4");
      mkdirSync(join(dir, "project", "takes"), { recursive: true });
      writeFileSync(local, take);
      expect((await mix(new Map(), undefined, "local")).success).toBe(true);
      rmSync(local);

      const takeServed = { bytes: 0 };
      server = await serve(take, undefined, takeServed);
      const sidecarServer = await serve(sidecar);
      try {
        const takeUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/take.mp4`;
        const sidecarUrl = `http://127.0.0.1:${(sidecarServer.address() as AddressInfo).port}/take.m4a`;
        const remote = await mix(
          new Map([[local, takeUrl]]),
          new Map([[local, sidecarUrl]]),
          "remote",
        );

        expect(remote.success).toBe(true);
        expect(
          readFileSync(join(dir, "remote.wav")).equals(readFileSync(join(dir, "local.wav"))),
        ).toBe(true);
        expect(takeServed.bytes).toBeLessThan(take.length / 4);
      } finally {
        await new Promise((resolve) => sidecarServer.close(resolve));
      }
    },
  );

  // A clip with no length makes the mixer probe its source first.
  const probeFirst = (src: string, urls = new Map<string, string>()) => {
    const run = processCompositionAudio(
      [{ id: "clip", src, start: 0, end: 0, mediaStart: 0, layer: 0, volume: 1, type: "audio" }],
      join(dir, "project"),
      join(dir, "work"),
      join(dir, "out.m4a"),
      10,
      abort.signal,
      { urlByAbsentLocalPath: urls },
    );
    mixing = run;
    return run;
  };

  it("retries a cloud-held file whose index could not be read, instead of calling it bad media", async () => {
    // No faststart: the index sits at the end, and every read reaching it gets a 503.
    const voice = makeMedia("voice.m4a", [
      ...["-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=20"],
      ...["-c:a", "aac", "-f", "mp4"],
    ]);
    const indexAt = voice.lastIndexOf("moov") - 4;
    expect(indexAt).toBeGreaterThan(voice.length / 2);
    server = createServer((req, res) => {
      const start = Number(/bytes=(\d+)-/.exec(req.headers.range ?? "")?.[1] ?? 0);
      if (start >= indexAt) return void res.writeHead(503).end();
      res.writeHead(206, {
        "Accept-Ranges": "bytes",
        "Content-Length": voice.length - start,
        "Content-Range": `bytes ${start}-${voice.length - 1}/${voice.length}`,
      });
      void streamBody(res, voice, start, voice.length);
    });
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;

    const result = await probeFirst(
      "takes/voice.m4a",
      new Map([[join(dir, "project", "takes", "voice.m4a"), `http://127.0.0.1:${port}/voice.m4a`]]),
    );

    expect(result.failures).toEqual([
      expect.objectContaining({ stage: "probe", reason: "download_failed", retryable: true }),
    ]);
  });

  it("keeps a corrupt local file final", async () => {
    mkdirSync(join(dir, "project"), { recursive: true });
    writeFileSync(join(dir, "project", "broken.mp4"), Buffer.alloc(64 * 1024, 7));

    const result = await probeFirst("broken.mp4");

    expect(result.failures).toEqual([
      expect.objectContaining({ stage: "probe", reason: "invalid_media", retryable: false }),
    ]);
  });

  it("reads many clips of one URL at once, since the wait is on the network and not the CPU", async () => {
    const body = makeVoice();
    const targetPeak = Math.max(2, Math.floor(cpus().length / 2)) + 1;
    let open = 0;
    let peak = 0;
    const held: (() => void)[] = [];
    const flushHeld = () => {
      for (const release of held.splice(0)) release();
    };
    server = createServer((req, res) => {
      const start = Number(/bytes=(\d+)-/.exec(req.headers.range ?? "")?.[1] ?? 0);
      open++;
      peak = Math.max(peak, open);
      const reply = () => {
        if (res.destroyed || res.writableEnded) return;
        res.writeHead(206, {
          "Accept-Ranges": "bytes",
          "Content-Length": body.length - start,
          "Content-Range": `bytes ${start}-${body.length - 1}/${body.length}`,
        });
        res.end(body.subarray(start));
      };
      if (peak >= targetPeak) {
        res.on("close", () => open--);
        flushHeld();
        reply();
        return;
      }
      // Hold briefly until concurrency reaches targetPeak; once proven, release immediately.
      const timer = setTimeout(reply, 600);
      const release = () => {
        clearTimeout(timer);
        reply();
      };
      held.push(release);
      res.on("close", () => {
        clearTimeout(timer);
        open--;
      });
    });
    server.on("close", flushHeld);
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    const baseDir = join(dir, "project");
    const local = join(baseDir, "takes", "voice.wav");

    const run = processCompositionAudio(
      Array.from({ length: 12 }, (_, i) => ({
        id: `clip-${i}`,
        src: "takes/voice.wav",
        start: i,
        end: i + 1,
        mediaStart: i % 10,
        layer: i,
        volume: 1,
        type: "audio" as const,
      })),
      baseDir,
      join(dir, "work"),
      join(dir, "out.m4a"),
      12,
      abort.signal,
      { urlByAbsentLocalPath: new Map([[local, `http://127.0.0.1:${port}/voice.wav`]]) },
    );
    mixing = run;
    const result = await run;

    expect(result.success).toBe(true);
    expect(peak).toBeGreaterThan(Math.max(2, Math.floor(cpus().length / 2)));
  });
});
