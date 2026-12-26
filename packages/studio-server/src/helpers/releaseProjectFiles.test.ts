import { execFileSync } from "node:child_process";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clearFfBinaryLookupCache, findFfBinary } from "@hyperframes/parsers/ff-binaries";
import { Hono } from "hono";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { registerFreezeFrameRoutes } from "../routes/freezeFrame";
import { registerLoudnessRoutes } from "../routes/loudness";
import { registerPcmRoutes } from "../routes/pcm";
import { registerPeakRoutes } from "../routes/peaks";
import { registerPreviewRoutes } from "../routes/preview";
import { registerRenderRoutes } from "../routes/render";
import { stubAdapter } from "../routes/stubAdapter.test-helpers";
import { registerWaveformRoutes } from "../routes/waveform";
import { AUDIO_DECODE_LIMIT } from "./audioDecodes";
import { fileContentVersion } from "./fileVersion";
import { releaseProjectFiles, resolveProxy, resolveStill } from "./proxyTranscoder";
import { generateWaveformCache } from "./waveform";

const ffmpeg = findFfBinary("ffmpeg");
const readsOpenFiles = process.platform === "linux" && Boolean(ffmpeg && findFfBinary("ffprobe"));

/** Twelve days of sound, in a file that takes no room: no ffmpeg reads it to the end before a test's time is up. */
function endlessSound(path: string): void {
  const bytes = 4_000_000_000;
  const header = Buffer.alloc(44);
  header.write("RIFF");
  header.writeUInt32LE(bytes + 36, 4);
  header.write("WAVEfmt ", 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(1, 22); // one channel
  header.writeUInt32LE(4000, 24);
  header.writeUInt32LE(4000, 28);
  header.writeUInt16LE(1, 32);
  header.writeUInt16LE(8, 34);
  header.write("data", 36);
  header.writeUInt32LE(bytes, 40);
  writeFileSync(path, header);
  truncateSync(path, bytes + 44);
}

function listed<T>(read: () => T[]): T[] {
  try {
    return read();
  } catch {
    return []; // a process or file that ended while it was read
  }
}

function processTree(pid: string): string[] {
  const children = listed(() => readdirSync(`/proc/${pid}/task`)).flatMap((task) =>
    listed(() => readFileSync(`/proc/${pid}/task/${task}/children`, "utf8").split(" ")),
  );
  return [pid, ...children.filter(Boolean).flatMap(processTree)];
}

const openBy = (pid: string): string[] =>
  listed(() => readdirSync(`/proc/${pid}/fd`)).flatMap((fd) =>
    listed(() => [readlinkSync(`/proc/${pid}/fd/${fd}`)]),
  );

/** The files in `dir` this process and the ones it started hold open: Windows refuses to move the folder for any. */
const openIn = (dir: string): string[] =>
  processTree(String(process.pid))
    .flatMap(openBy)
    .filter((file) => file.startsWith(`${dir}/`));

/** Not the ffprobe that looks at a file first. */
const isFfmpeg = (pid: string) =>
  listed(() => readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0"))[0]?.endsWith("ffmpeg");

const tmp = () => realpathSync(mkdtempSync(join(tmpdir(), "release-files-")));
let clip = "";
function project(dir = tmp()): { dir: string; video: string } {
  const video = join(dir, "video.mp4");
  cpSync(clip, video);
  return { dir, video };
}

const outcome = (work: Promise<unknown>) =>
  work.then(
    () => "made",
    () => "ended",
  );

const copying = (dir: string) =>
  vi.waitFor(() => expect(openIn(dir).join()).toContain(".transcode-cache"), 15_000);

async function reading(response: Response | Promise<Response>): Promise<void> {
  const reader = (await response).body!.getReader();
  expect((await reader.read()).done).toBe(false);
  reader.closed.catch(() => undefined);
}

describe.runIf(readsOpenFiles)("releaseProjectFiles", () => {
  beforeAll(() => {
    clip = join(tmp(), "clip.mp4");
    const source = ["-f", "lavfi", "-i", "testsrc2=s=1920x1080:r=30:d=14"];
    const encode = ["-c:v", "libx264", "-preset", "ultrafast", "-crf", "12", "-g", "999"];
    execFileSync(ffmpeg!, ["-v", "error", ...source, ...encode, "--", clip]);
  }, 60_000);

  it("ends a project's copy and closes its files, and leaves another project's running", async () => {
    const moving = project();
    const staying = project(`${moving.dir}-2`);
    const ended = outcome(resolveProxy(moving.dir, moving.video));
    const other = outcome(resolveProxy(staying.dir, staying.video));
    await Promise.all([copying(moving.dir), copying(staying.dir)]);

    await releaseProjectFiles(moving.dir);

    expect(openIn(moving.dir)).toEqual([]);
    expect(await ended).toBe("ended");
    expect(openIn(staying.dir)).not.toEqual([]);
    const askedAgain = outcome(resolveProxy(moving.dir, moving.video));
    await copying(moving.dir);
    await Promise.all([moving, staying].map(({ dir }) => releaseProjectFiles(dir)));
    expect(await Promise.all([other, askedAgain])).toEqual(["ended", "ended"]);
  }, 60_000);

  it("waits for a copy its last caller has just left", async () => {
    const { dir, video } = project();
    const page = new AbortController();
    const asked = outcome(resolveProxy(dir, video, "h264", undefined, { signal: page.signal }));
    await copying(dir);
    page.abort();

    await releaseProjectFiles(dir);

    expect(openIn(dir)).toEqual([]);
    await asked;
  }, 30_000);

  it("ends a copy asked for just before, still being looked up", async () => {
    const { dir, video } = project();
    const asked = outcome(resolveProxy(dir, video));

    await releaseProjectFiles(dir);

    expect(await asked).toBe("ended");
    expect(openIn(dir)).toEqual([]);
  }, 30_000);

  it.each([
    ["copy", (dir: string, video: string) => resolveProxy(dir, video)],
    ["still", (dir: string, video: string) => resolveStill(dir, video, 13.5)],
  ])(
    "ends a %s being looked up for the same folder spelled another way",
    async (_what, ask) => {
      const { dir, video } = project();
      const asked = outcome(ask(`${dir}/`, video));

      await releaseProjectFiles(dir);

      expect(await asked).toBe("ended");
      expect(openIn(dir)).toEqual([]);
    },
    30_000,
  );

  /** Runs `ask` with an ffprobe that holds `file` open until it is ended, and waits until it holds it. */
  async function whileProbing<T>(
    file: string,
    dir: string,
    ask: () => Promise<T>,
  ): Promise<{ asked: Promise<T> }> {
    const slow = join(tmp(), "ffprobe");
    writeFileSync(slow, `#!/bin/sh\nexec 3<"${file}"\nexec sleep 25\n`, { mode: 0o755 });
    vi.stubEnv("HYPERFRAMES_FFPROBE_PATH", slow);
    clearFfBinaryLookupCache();
    const asked = ask();
    void asked.catch(() => undefined);
    await vi.waitFor(() => expect(openIn(dir)).toContain(file), { timeout: 10_000, interval: 5 });
    return { asked };
  }

  const unstubProbe = () => (vi.unstubAllEnvs(), clearFfBinaryLookupCache());

  it("ends the probe a still starts with, and settles once it has closed", async () => {
    const { dir, video } = project();
    try {
      const { asked } = await whileProbing(video, dir, () =>
        outcome(resolveStill(dir, video, 13.5)),
      );

      await releaseProjectFiles(dir);

      expect(openIn(dir)).toEqual([]);
      expect(await asked).toBe("ended");
    } finally {
      unstubProbe();
    }
  }, 15_000);

  it("ends a still asked for just before, still being looked up", async () => {
    const { dir, video } = project();
    const asked = outcome(resolveStill(dir, video, 13.5));

    await releaseProjectFiles(dir);

    expect(await asked).toBe("ended");
    expect(openIn(dir)).toEqual([]);
  }, 30_000);

  it("ends a still being made, and closes its clip", async () => {
    const { dir, video } = project();
    const asked = outcome(resolveStill(dir, video, 13.5)); // one keyframe: every frame before it is decoded first
    await vi.waitFor(() => expect(openIn(dir)).toContain(video), { timeout: 15_000, interval: 5 });

    await releaseProjectFiles(dir);

    expect(openIn(dir)).toEqual([]);
    expect(await asked).toBe("ended");
  }, 30_000);

  it("does not wait for a still that has no slot yet, which then opens nothing", async () => {
    const { dir, video } = project();
    let grantSlot = () => {};
    const slot = new Promise<void>((grant) => (grantSlot = grant));
    let waiting = false;
    let refused = false;
    let refusedBeforeAnyRead = false;
    const asked = outcome(
      resolveStill(dir, video, 1, undefined, async (make) => {
        waiting = true;
        await slot;
        const still = make();
        still.catch(() => (refused = true));
        await new Promise(setImmediate);
        refusedBeforeAnyRead = refused;
        return still;
      }),
    );
    await vi.waitFor(() => expect(waiting).toBe(true));

    await releaseProjectFiles(dir);
    grantSlot();

    expect(await asked).toBe("ended");
    expect(refusedBeforeAnyRead).toBe(true);
  });

  it("closes a clip the preview plays, in a project opened through a link", async () => {
    const { dir } = project();
    const link = join(tmp(), "linked");
    symlinkSync(dir, link, "dir");
    const app = new Hono();
    registerPreviewRoutes(app, stubAdapter(link));
    await reading(app.request("/projects/demo/preview/video.mp4"));
    expect(openIn(dir)).not.toEqual([]);

    await releaseProjectFiles(link);

    expect(openIn(dir)).toEqual([]);
  });

  it("closes a finished render being played", async () => {
    const { dir, video } = project();
    const renders = join(dir, "renders");
    mkdirSync(renders);
    cpSync(video, join(renders, "film.mp4"));
    const app = new Hono();
    registerRenderRoutes(app, { ...stubAdapter(dir), rendersDir: () => renders });
    await reading(app.request("/projects/demo/renders/file/film.mp4"));
    expect(openIn(dir)).not.toEqual([]);

    await releaseProjectFiles(dir);

    expect(openIn(dir)).toEqual([]);
  });

  function soundProject() {
    const { dir } = project();
    const bed = join(dir, "bed.wav");
    endlessSound(bed);
    const app = new Hono();
    registerPcmRoutes(app, stubAdapter(dir));
    registerPeakRoutes(app, stubAdapter(dir));
    registerWaveformRoutes(app, stubAdapter(dir));
    registerLoudnessRoutes(app, stubAdapter(dir));
    const ask = async (path: string, init?: RequestInit) =>
      app.request(`/projects/demo/${path}`, init);
    return { dir, bed, ask };
  }

  const ffmpegReads = (file: string, count = 1) =>
    vi.waitFor(
      () => {
        const reading = processTree(String(process.pid)).filter(isFfmpeg);
        expect(reading.filter((pid) => openBy(pid).includes(file))).toHaveLength(count);
      },
      { timeout: 15_000, interval: 5 },
    );

  it("closes a clip whose sound is being streamed, and fails the stream", async () => {
    const { dir, ask } = soundProject();
    const response = await ask("pcm/bed.wav?rate=48000");
    const reader = response.body!.getReader();
    expect((await reader.read()).done).toBe(false);
    expect(openIn(dir)).not.toEqual([]);

    await releaseProjectFiles(dir);

    expect(openIn(dir)).toEqual([]);
    const toTheEnd = async () => {
      while (!(await reader.read()).done);
    };
    await expect(toTheEnd()).rejects.toThrow();
  }, 30_000);

  /** An ffmpeg that has exited while its output, more than a pipe holds, waits for a page that reads none. */
  async function goneBeforeRead({ ask, bed }: ReturnType<typeof soundProject>, page?: AbortSignal) {
    const answer = await ask("pcm/bed.wav?rate=48000", { signal: page });
    await ffmpegReads(bed);
    const running = () => processTree(String(process.pid)).filter(isFfmpeg);
    const written = () =>
      running().map((pid) => readFileSync(`/proc/${pid}/io`, "utf8").match(/wchar: (\d+)/)?.[1]);
    let before: ReturnType<typeof written> = [];
    const pipeIsFull = () => {
      const [last, now] = [before, (before = written())];
      expect(Number(now[0])).toBeGreaterThan(65_536); // its first words alone are 2 KB
      expect(now).toEqual(last);
    };
    await vi.waitFor(pipeIsFull, { timeout: 5_000, interval: 100 });
    const [gone] = running();
    process.kill(Number(gone), "SIGKILL");
    // Out of the process table, not only ended: Node has then seen the exit.
    await vi.waitFor(() => expect(processTree(String(process.pid))).not.toContain(gone), 5_000);
    return answer.body!.getReader();
  }

  it("settles for a sound whose ffmpeg is gone and whose page does not read", async () => {
    const sound = soundProject();
    const reader = await goneBeforeRead(sound);

    await releaseProjectFiles(sound.dir);

    await expect(reader.read()).rejects.toThrow();
  }, 30_000);

  it("still reads sounds after pages left ones whose ffmpeg was gone", async () => {
    const sound = soundProject();
    for (let left = 0; left < AUDIO_DECODE_LIMIT; left++) {
      const page = new AbortController();
      const reader = await goneBeforeRead(sound, page.signal);
      page.abort();
      await reader.cancel().catch(() => undefined);
    }

    await reading(sound.ask("pcm/bed.wav?rate=48000"));

    await releaseProjectFiles(sound.dir);
  }, 30_000);

  it.each([
    ["peaks", "peaks/bed.wav", undefined, 500, "failed to decode audio"],
    ["waveform", "waveform/bed.wav", undefined, 500, "failed to decode audio"],
    [
      "loudness",
      "loudness/normalize",
      { method: "POST", body: JSON.stringify({ src: "bed.wav" }) },
      422,
      "Command failed", // killed: left alone it ends by filling its output limit, which says so
    ],
  ])(
    "closes a clip read for its %s",
    async (_name, path, init, status, said) => {
      const { dir, bed, ask } = soundProject();
      const asked = ask(path, init);
      await ffmpegReads(bed);

      await releaseProjectFiles(dir);

      expect(openIn(dir)).toEqual([]);
      const answer = await asked;
      expect([answer.status, await answer.text()]).toEqual([status, expect.stringContaining(said)]);
      expect(readdirSync(dir)).not.toContain(".waveform-cache");
    },
    30_000,
  );

  it("closes an added sound whose waveform is being drawn", async () => {
    const { dir, bed } = soundProject();
    const drawn = outcome(generateWaveformCache(dir, "bed.wav"));
    await ffmpegReads(bed);

    await releaseProjectFiles(dir);

    expect(openIn(dir)).toEqual([]);
    expect(await drawn).toBe("ended");
  }, 30_000);

  it("ends an added sound's waveform asked for just before, which then opens nothing", async () => {
    const { dir } = soundProject();
    const drawn = outcome(generateWaveformCache(dir, "bed.wav"));

    await releaseProjectFiles(dir);

    const ended = await Promise.race([drawn, new Promise((later) => setTimeout(later, 2_000))]);
    await releaseProjectFiles(dir);
    expect(ended).toBe("ended");
    expect(openIn(dir)).toEqual([]);
  }, 30_000);

  it("ends the probe a sound stream starts with, and answers that it ended", async () => {
    const { dir, bed, ask } = soundProject();
    try {
      const { asked } = await whileProbing(bed, dir, () => ask("pcm/bed.wav?rate=48000"));

      await releaseProjectFiles(dir);

      expect(openIn(dir)).toEqual([]);
      expect((await asked).status).toBe(499);
    } finally {
      unstubProbe();
    }
  }, 15_000);

  it("ends the sound reads still waiting for a slot", async () => {
    const { dir, bed, ask } = soundProject();
    const asked = Array.from({ length: AUDIO_DECODE_LIMIT + 2 }, () =>
      ask("pcm/bed.wav?rate=48000"),
    );
    const answers = asked.map((one) => one.then(({ status }) => status));
    await ffmpegReads(bed, AUDIO_DECODE_LIMIT);

    await releaseProjectFiles(dir);

    expect((await Promise.all(answers)).sort()).toEqual([200, 200, 200, 200, 499, 499]);
    expect(openIn(dir)).toEqual([]);
  }, 30_000);

  it("closes a clip a freeze frame is being taken from, and leaves no picture behind", async () => {
    const { dir, video } = project();
    const page = `<video id="v" class="clip" src="video.mp4" data-start="0" data-duration="14"></video>`;
    writeFileSync(join(dir, "index.html"), page);
    const app = new Hono();
    registerFreezeFrameRoutes(app, stubAdapter(dir));
    const body = JSON.stringify({
      path: "index.html",
      expectedVersion: fileContentVersion(page),
      target: { id: "v" },
      playhead: 13.5,
    });
    const url = "/projects/demo/file-mutations/freeze-frame";
    const asked = Promise.resolve(app.request(url, { method: "POST", body }));
    await ffmpegReads(video);

    await releaseProjectFiles(dir);

    expect(openIn(dir)).toEqual([]);
    expect((await asked).status).toBe(500);
    expect(readdirSync(join(dir, "assets", "freeze"))).toEqual([]);
  }, 30_000);
});
