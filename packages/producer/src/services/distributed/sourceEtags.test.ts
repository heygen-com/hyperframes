import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FFMPEG, NO_FFMPEG } from "../../__test_utils__/ffmpeg.js";
import { extractDeferredVideoFramesForChunk } from "./chunkFrames.js";
import {
  isPlanV2DeferredSourceArtifact,
  materializePlanV2Target,
  PLAN_V2_MATERIALIZATION_MARKER,
  type PlanV2Manifest,
  planV2WithPublisher,
} from "./planV2.js";
import { planV2BlobPath } from "./planV2Layout.js";
import type { PlanV2ArtifactPublisher, PlanV2PublishBlob } from "./planV2Publisher.js";

const ETAG = '"9b2cf535f27731c974343645a3985328-3"';
const AUDIO_ETAG = '"0cc175b9c0f1b6a831c399e269772661"';
const CONFIG = { fps: 30, width: 160, height: 90, format: "mp4" } as const;

let root: string;
let clip: Buffer;
let sha256: string;
let server: Server;
let origin: string;
/** What the store answers in place of the file, and from which request on. */
let refusal: { status: number; from: number } | undefined;
let requests: { url?: string; method?: string; ifMatch?: string; agent?: string }[] = [];

function sendRange(res: ServerResponse, range: string): void {
  const [start = 0, last] = (range.match(/\d+/g) ?? []).map(Number);
  const end = last ?? clip.length - 1;
  res.writeHead(206, {
    "Accept-Ranges": "bytes",
    "Content-Length": end - start + 1,
    "Content-Range": `bytes ${start}-${end}/${clip.length}`,
  });
  res.end(clip.subarray(start, end + 1));
}

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "hf-source-etag-"));
  if (NO_FFMPEG) return;
  const path = join(root, "clip.mp4");
  const lavfi = (graph: string) => ["-f", "lavfi", "-i", graph];
  const made = spawnSync(FFMPEG, [
    ...["-nostdin", "-v", "error"],
    ...lavfi("testsrc2=size=160x90:rate=30:duration=2"),
    ...lavfi("sine=duration=2"),
    ...["-c:v", "libx264", "-pix_fmt", "yuv420p", "-g", "30", "-c:a", "aac", path],
  ]);
  if (made.status !== 0) throw new Error(made.stderr.toString());
  clip = readFileSync(path);
  sha256 = createHash("sha256").update(clip).digest("hex");
  // Answers like a store whose URL was signed for a GET with exactly this If-Match.
  server = createServer((req, res) => {
    const ifMatch = req.headers["if-match"];
    const expected = req.url?.startsWith("/audio") ? AUDIO_ETAG : ETAG;
    requests.push({ url: req.url, method: req.method, ifMatch, agent: req.headers["user-agent"] });
    const refused = refusal && requests.length >= refusal.from ? refusal.status : undefined;
    const status = refused ?? (req.method === "GET" && ifMatch === expected ? 206 : 403);
    if (status !== 206) return void res.writeHead(status).end();
    sendRange(res, req.headers.range ?? "bytes=0-");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => {
  server?.close();
  rmSync(root, { recursive: true, force: true });
});

/** Stores plan files as a v2 plan directory; the linked clip is only named. */
class DirectoryPublisher implements PlanV2ArtifactPublisher {
  committed = false;
  constructor(readonly dir: string) {}
  async putBlob(blob: Readonly<PlanV2PublishBlob>): Promise<void> {
    const path = planV2BlobPath(this.dir, blob.sha256);
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, readFileSync(blob.sourcePath));
  }
  async referenceStoredBlob(): Promise<void> {}
  async commitManifest(manifest: string): Promise<void> {
    writeFileSync(join(this.dir, "plan.json"), manifest);
    this.committed = true;
  }
  async abort(): Promise<void> {}
}

let runs = 0;
async function planLinkedClip(
  etag: string | undefined,
  refuse?: typeof refusal,
  audio?: { audioSidecarUrl: string; audioSidecarEtag: string },
) {
  const dir = join(root, `run-${++runs}`);
  const projectDir = join(dir, "project");
  mkdirSync(projectDir, { recursive: true });
  writeFileSync(
    join(projectDir, "index.html"),
    `<!doctype html><html><body><div data-composition-id="root" data-no-timeline data-width="160" data-height="90" data-duration="2">
      <video id="v" src="clip.mp4" data-has-audio="true" data-start="0" data-duration="2"></video></div></body></html>`,
  );
  const publisher = new DirectoryPublisher(join(dir, "v2"));
  const url = `${origin}/clip-${runs}.mp4?X=a%2Fb%20c&signature=secret+/==`;
  requests = [];
  refusal = refuse;
  const planned = planV2WithPublisher(projectDir, CONFIG, publisher, {
    stagingParentDir: dir,
    remoteFiles: { "clip.mp4": { url, sha256, sizeBytes: clip.length, etag, ...audio } },
  });
  return { dir, url, publisher, planned };
}

async function extractInChunk(dir: string, manifest: PlanV2Manifest, url: string, etag?: string) {
  const source = manifest.artifacts.find(isPlanV2DeferredSourceArtifact)!;
  const work = join(dir, "chunk");
  materializePlanV2Target(join(dir, "v2"), { role: "chunk", chunkIndex: 0 }, work, {
    remoteSources: { [source.path]: { url, etag } },
  });
  const marker = JSON.parse(readFileSync(join(work, PLAN_V2_MATERIALIZATION_MARKER), "utf-8"));
  const planVideos = JSON.parse(readFileSync(join(work, "meta/videos.json"), "utf-8"));
  requests = [];
  return extractDeferredVideoFramesForChunk({
    planDir: work,
    planVideos,
    remoteSources: marker.remoteSources,
    frames: [0, 1, 2],
    fps: { num: 30, den: 1 },
    outputRoot: join(dir, "frames"),
    cfg: { ffmpegProcessTimeout: 60_000 },
  });
}

const caught = (work: Promise<unknown>) =>
  work.then(
    () => undefined,
    (error: unknown) => error as Error & { code?: string; retryable?: boolean },
  );

describe.skipIf(NO_FFMPEG)("a linked file with an ETag", () => {
  // fails without the fix: no request carried If-Match, so a store that signed the header refused each one.
  it("sends it on every request of the plan and of a chunk", async () => {
    const { dir, url, planned } = await planLinkedClip(ETAG);
    const manifest = await planned;
    expect(requests.length).toBeGreaterThan(3);
    expect(new Set(requests.map((r) => `${r.method} ${r.ifMatch}`))).toEqual(
      new Set([`GET ${ETAG}`]),
    );
    await extractInChunk(dir, manifest, url, ETAG);
    expect(requests.length).toBeGreaterThan(0);
    expect(new Set(requests.map((r) => `${r.method} ${r.ifMatch}`))).toEqual(
      new Set([`GET ${ETAG}`]),
    );
  });

  // Guards a stored audio file, which has its own version. fails without the fix: it was read with no If-Match.
  it("reads a clip's stored audio file at its own ETag", async () => {
    const audioSidecarUrl = `${origin}/audio.m4a?signature=secret`;
    const audio = { audioSidecarUrl, audioSidecarEtag: AUDIO_ETAG };
    await (
      await planLinkedClip(ETAG, undefined, audio)
    ).planned;
    expect(requests.some((r) => r.url?.startsWith("/audio"))).toBe(true);
    const { planned } = await planLinkedClip(ETAG, undefined, { ...audio, audioSidecarEtag: ETAG });
    expect(await caught(planned)).toMatchObject({
      code: "SOURCE_URL_REFUSED",
      message: "the URL of a source file was refused (HTTP 403): clip.mp4 (audio file)",
    });
  });

  // Guards callers that give no ETag.
  it("sends no If-Match without one", async () => {
    const { planned } = await planLinkedClip(undefined);
    await caught(planned);
    expect(requests.length).toBeGreaterThan(0);
    expect(requests.every((r) => r.ifMatch === undefined)).toBe(true);
  });

  // Guards against a plan or chunk built from two versions of a file, or from none. fails without the fix: a refused
  // read of the sound was reported as retryable, and none of them named the cause.
  it("fails with the reason at whichever request it is refused", async () => {
    const whole = await planLinkedClip(ETAG);
    await whole.planned;
    const last = requests.length;
    for (const [status, code] of [
      [412, "SOURCE_FILE_CHANGED"],
      [404, "SOURCE_FILE_MISSING"],
      [403, "SOURCE_URL_REFUSED"],
    ] as const) {
      for (const from of [1, 2, Math.ceil(last / 2), last]) {
        const { publisher, planned } = await planLinkedClip(ETAG, { status, from });
        const error = await caught(planned);
        expect({ from, code: error?.code, retryable: error?.retryable }).toEqual({
          from,
          code,
          retryable: false,
        });
        expect(error!.message).toContain("clip.mp4");
        expect(`${error!.stack}${String(error!.cause)}`).not.toContain("secret");
        expect(publisher.committed).toBe(false);
      }
    }
  }, 120_000);

  it("fails a chunk the same way", async () => {
    const { dir, url, planned } = await planLinkedClip(ETAG);
    const manifest = await planned;
    refusal = { status: 412, from: 1 };
    const error = await caught(extractInChunk(dir, manifest, url, ETAG));
    expect(error).toMatchObject({ code: "SOURCE_FILE_CHANGED", retryable: false });
    expect(statSync(join(dir, "v2/plan.json")).isFile()).toBe(true);
  });

  it("refuses a weak ETag before reading anything", async () => {
    const { planned } = await planLinkedClip('W/"abc"');
    expect(await caught(planned)).toMatchObject({ code: "INVALID_SOURCE_ETAG" });
    expect(requests).toEqual([]);
  });
});
