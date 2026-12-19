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
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findFfBinary } from "@hyperframes/parsers/ff-binaries";
import { Hono } from "hono";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { registerPreviewRoutes } from "../routes/preview";
import { registerRenderRoutes } from "../routes/render";
import { stubAdapter } from "../routes/stubAdapter.test-helpers";
import { releaseProjectFiles, resolveProxy, resolveStill } from "./proxyTranscoder";

const ffmpeg = findFfBinary("ffmpeg");
const readsOpenFiles = process.platform === "linux" && Boolean(ffmpeg && findFfBinary("ffprobe"));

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

/** The files in `dir` this process and the ones it started hold open: Windows refuses to move the folder for any. */
const openIn = (dir: string): string[] =>
  processTree(String(process.pid))
    .flatMap((pid) =>
      listed(() => readdirSync(`/proc/${pid}/fd`)).flatMap((fd) =>
        listed(() => [readlinkSync(`/proc/${pid}/fd/${fd}`)]),
      ),
    )
    .filter((file) => file.startsWith(`${dir}/`));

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
});
