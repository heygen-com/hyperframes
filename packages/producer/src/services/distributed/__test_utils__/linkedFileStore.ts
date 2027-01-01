import { afterAll, beforeAll } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FFMPEG, NO_FFMPEG } from "../../../__test_utils__/ffmpeg.js";
import { extractDeferredVideoFramesForChunk } from "../chunkFrames.js";
import {
  isPlanV2DeferredSourceArtifact,
  materializePlanV2Target,
  type PlanV2Manifest,
  planV2WithPublisher,
} from "../planV2.js";
import { planV2BlobPath } from "../planV2Layout.js";
import type { PlanV2ArtifactPublisher, PlanV2PublishBlob } from "../planV2Publisher.js";

const ETAG = '"9b2cf535f27731c974343645a3985328-3"';
export const CONFIG = { fps: 30, width: 160, height: 90, format: "mp4" } as const;

/** What the store does with one request instead of sending the file. */
export type Fault = number | "drop" | "drop midway" | "silence" | undefined;

class DirectoryPublisher implements PlanV2ArtifactPublisher {
  constructor(readonly dir: string) {}
  async putBlob(blob: Readonly<PlanV2PublishBlob>): Promise<void> {
    const path = planV2BlobPath(this.dir, blob.sha256);
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, readFileSync(blob.sourcePath));
  }
  async referenceStoredBlob(): Promise<void> {}
  async commitManifest(manifest: string): Promise<void> {
    writeFileSync(join(this.dir, "plan.json"), manifest);
  }
  async abort(): Promise<void> {}
}

type Reported = Error & {
  code?: string;
  kind?: string;
  retryable?: boolean;
  failures?: { kind: string; count: number }[];
};
export async function outcome(work: Promise<unknown>) {
  const startedAt = Date.now();
  const error = await work.then(
    () => undefined,
    (thrown: unknown) => thrown as Reported,
  );
  return { error, seconds: (Date.now() - startedAt) / 1000 };
}

export const always = (fault: Fault) => () => fault;

/** Every file owns its port, fault responses, request counts and temporary clips. */
export function linkedFileStore() {
  let root: string;
  let clip: Buffer;
  let server: Server;
  let origin: string;
  let answer: (request: number, busy: number, name: string) => Fault | Promise<Fault> = () =>
    undefined;
  let requests = 0;
  let busy = 0;
  /** Requests for each clip, by its URL's path. */
  const perClip = new Map<string, number>();

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), "hf-dropped-read-"));
    if (NO_FFMPEG) return;
    const path = join(root, "clip.mp4");
    const made = spawnSync(FFMPEG, [
      ...["-nostdin", "-f", "lavfi", "-i", "testsrc2=size=160x90:rate=30:duration=2"],
      ...["-c:v", "libx264", "-pix_fmt", "yuv420p", "-g", "30", path],
    ]);
    if (made.status !== 0) throw new Error(made.stderr.toString());
    clip = readFileSync(path);
    server = createServer(async (req, res) => {
      const name = req.url!.split("?")[0]!;
      perClip.set(name, (perClip.get(name) ?? 0) + 1);
      busy++;
      res.on("close", () => busy--);
      const fault = await answer(++requests, busy, name);
      if (fault === "silence") return;
      if (typeof fault === "number") return void res.writeHead(fault).end();
      const [start = 0, last = clip.length - 1] = (req.headers.range?.match(/\d+/g) ?? []).map(
        Number,
      );
      res.writeHead(206, {
        "Accept-Ranges": "bytes",
        "Content-Length": last - start + 1,
        "Content-Range": `bytes ${start}-${last}/${clip.length}`,
      });
      if (fault === undefined) return void res.end(clip.subarray(start, last + 1));
      // "drop": the headers and nothing more, which every ffmpeg version tells apart from a cut-off file over http.
      if (fault === "drop midway") res.write(clip.subarray(start, start + 2_000));
      else res.flushHeaders();
      setTimeout(() => res.destroy(), 20);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => {
    server?.close();
    rmSync(root, { recursive: true, force: true });
  });

  let runs = 0;
  function planOf(fault: typeof answer, clips = 1) {
    const dir = join(root, `run-${++runs}`);
    const projectDir = join(dir, "project");
    mkdirSync(projectDir, { recursive: true });
    const names = Array.from({ length: clips }, (_, i) => `c${i}.mp4`);
    const videos = names.map(
      (name, i) => `<video id="v${i}" src="${name}" data-start="0" data-duration="2"
      data-track-index="${i}" muted></video>`,
    );
    writeFileSync(
      join(projectDir, "index.html"),
      `<!doctype html><html><body><div data-composition-id="root" data-no-timeline data-width="160"
      data-height="90" data-duration="2">${videos.join("")}</div></body></html>`,
    );
    const remoteFiles = Object.fromEntries(
      names.map((name) => {
        const sha256 = createHash("sha256").update(`${runs}${name}`).digest("hex");
        const url = `${origin}/${runs}/${name}?signature=secret`;
        return [name, { url, sha256, sizeBytes: clip.length, etag: ETAG }];
      }),
    );
    answer = fault;
    requests = 0;
    perClip.clear();
    const planned = planV2WithPublisher(
      projectDir,
      CONFIG,
      new DirectoryPublisher(join(dir, "v2")),
      {
        stagingParentDir: dir,
        remoteFiles,
      },
    );
    return { dir, planned, url: remoteFiles["c0.mp4"]!.url };
  }

  async function chunkOf(fault: typeof answer, beforeTheChunk = () => {}) {
    const { dir, planned, url } = planOf(() => undefined);
    const manifest: PlanV2Manifest = await planned;
    const source = manifest.artifacts.find(isPlanV2DeferredSourceArtifact)!;
    const work = join(dir, "chunk");
    const remoteSources = { [source.path]: { url, etag: ETAG } };
    materializePlanV2Target(join(dir, "v2"), { role: "chunk", chunkIndex: 0 }, work, {
      remoteSources,
    });
    answer = fault;
    requests = 0;
    beforeTheChunk();
    return extractDeferredVideoFramesForChunk({
      planDir: work,
      planVideos: JSON.parse(readFileSync(join(work, "meta/videos.json"), "utf-8")),
      remoteSources,
      frames: Array.from({ length: 60 }, (_, i) => i),
      fps: { num: 30, den: 1 },
      outputRoot: join(dir, "frames"),
      cfg: { ffmpegProcessTimeout: 60_000 },
    });
  }

  return {
    planOf,
    chunkOf,
    perClip,
    get root() {
      return root;
    },
    get clip() {
      return clip;
    },
    set clip(value: Buffer) {
      clip = value;
    },
  };
}
