import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  chmodSync,
  createReadStream,
  existsSync,
  fstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  truncateSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, extname, join } from "node:path";
import { buildPublishFileMap, stagePublishFiles } from "../utils/publishProject.js";
import {
  CACHE_CHECK_TIMEOUT_MS,
  type GifPrep,
  OFFLOAD_MIN_BYTES,
  offloadHeavyMedia,
  type Reencoder,
  scriptInputs,
  type UploadableFile,
} from "./offload.js";
import { bytesMatchExtension } from "./offloadSniff.js";
import { MEDIA_INPUT_ARGS } from "@hyperframes/studio-server/outside-file";

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    createReadStream: vi.fn(actual.createReadStream),
    fstatSync: vi.fn(actual.fstatSync),
    readFileSync: vi.fn(actual.readFileSync),
  };
});

const HEAVY = Buffer.alloc(OFFLOAD_MIN_BYTES, 1);
// A zip budget only HEAVY stand-ins are over: the tiny files beside them stay in the zip.
const ONE_MIB = 1024 * 1024;
const dirs: string[] = [];

beforeEach(() => {
  vi.mocked(createReadStream).mockClear();
  vi.mocked(fstatSync).mockClear();
  vi.mocked(readFileSync).mockClear();
});

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

// The first bytes a real file of each extension starts with; HEAVY stands in for an honest file.
const HEADERS: Record<string, Buffer> = {
  ".mp4": Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from("ftypisom")]),
  ".mov": Buffer.concat([Buffer.from([0, 0, 0, 20]), Buffer.from("ftypqt  ")]),
  ".png": Buffer.from([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10]),
  ".mp3": Buffer.from("ID3\u0004\u0000"),
  ".webm": Buffer.from([0x1a, 0x45, 0xdf, 0xa3]),
};

function honest(path: string): Buffer {
  const header = HEADERS[extname(path).toLowerCase()] ?? Buffer.alloc(0);
  return Buffer.concat([header, HEAVY.subarray(header.length)]);
}

function project(files: Record<string, string | Buffer>): string {
  const dir = mkdtempSync(join(tmpdir(), "hf-offload-test-"));
  dirs.push(dir);
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    const header = content === HEAVY ? HEADERS[extname(path).toLowerCase()] : undefined;
    writeFileSync(
      join(dir, path),
      header ? Buffer.concat([header, HEAVY.subarray(header.length)]) : content,
    );
  }
  return dir;
}

function cachePath(): string {
  const dir = mkdtempSync(join(tmpdir(), "hf-offload-cache-"));
  dirs.push(dir);
  return join(dir, "cloud-assets.json");
}

function fakeUpload() {
  let n = 0;
  return vi.fn(async (file: UploadableFile) => {
    n += 1;
    return { asset_id: `asset_${n}`, url: `https://assets.example/${n}/${file.filename}` };
  });
}

// HEAD answers like the asset CDN: the stored size, or 404 once the asset is gone.
function fakeHead(status: number, size: number): typeof fetch {
  return vi.fn(
    async () => new Response(null, { status, headers: { "content-length": String(size) } }),
  ) as unknown as typeof fetch;
}

// Encoders read a temp snapshot of the staged bytes, never the project file.
const staged = (name: string) =>
  expect.stringMatching(new RegExp(`hf-offload-src-[^/\\\\]+[/\\\\]${name}$`));

const html = (body: string) => `<!doctype html><html><head></head><body>${body}</body></html>`;

it("reads a project script through the file it checked", () => {
  const dir = project({ "main.js": 'video.src = "take.mp4";', "take.mp4": "clip" });
  const script = join(dir, "main.js");

  expect(scriptInputs(dir, [script])).toEqual(new Set([join(dir, "take.mp4")]));
  expect(readFileSync).toHaveBeenCalledExactlyOnceWith(expect.any(Number));
  expect(fstatSync).toHaveBeenCalledWith(vi.mocked(readFileSync).mock.calls[0]![0]);

  const folder = join(dir, "folder.js");
  mkdirSync(folder);
  expect(scriptInputs(dir, [folder, join(dir, "missing.js")])).toEqual(new Set());
});

describe("offloadHeavyMedia", () => {
  it("rewrites every reference in the staged copy and drops the file from the zip", async () => {
    const indexHtml = html(
      `<style>.bg { background: url("media/bg.png"); }</style>` +
        `<video src="media/clip.mp4" poster="media/bg.png"><source src="./media/clip.mp4" /></video>` +
        `<img srcset="media/bg.png 1x, media/small.png 2x" />` +
        `<template><img SRCSET="media/a,b.png 1x, media/bg.png 2x"></template>` +
        `<div style="background-image: url(media/bg.png)"></div>` +
        `<audio src="/media/voice.mp3#t=2"></audio>` +
        `<div data-composition-src="compositions/scene.html"></div>`,
    );
    const dir = project({
      "index.html": indexHtml,
      // Sub-compositions are inlined into the root, so a root-relative src resolves from the project root.
      "compositions/scene.html": html(
        `<video src="media/clip.mp4"></video><img src="../media/bg.png" />`,
      ),
      "styles/main.css": `.x { background: url('../media/bg.png'); }`,
      "media/clip.mp4": HEAVY,
      "media/bg.png": HEAVY,
      "media/voice.mp3": HEAVY,
      "media/small.png": "tiny",
      "media/a,b.png": "small",
    });
    const fileMap = buildPublishFileMap(dir);
    const upload = fakeUpload();

    const report = await offloadHeavyMedia(dir, fileMap, {
      apiBaseUrl: "https://api.example",
      zipBudgetBytes: ONE_MIB,
      upload,
      cachePath: cachePath(),
    });

    const url = (path: string) => report.find((item) => item.path === path)!.url!;
    expect(report.map((item) => [item.path, item.action])).toEqual([
      ["media/bg.png", "upload"],
      ["media/clip.mp4", "upload"],
      ["media/voice.mp3", "upload"],
    ]);
    // Uploads run together, so which file got which asset number is a race; each got its own.
    expect(report.map((item) => item.asset_id).sort()).toEqual(["asset_1", "asset_2", "asset_3"]);
    const index = fileMap.get("index.html")!.toString();
    expect(index).toContain(`url("${url("media/bg.png")}")`);
    expect(index).toContain(`src="${url("media/clip.mp4")}" poster="${url("media/bg.png")}"`);
    expect(index).toContain(`<source src="${url("media/clip.mp4")}"`);
    expect(index).toContain(`SRCSET="media/a,b.png 1x, ${url("media/bg.png")} 2x"`);
    expect(index).toContain(`srcset="${url("media/bg.png")} 1x, media/small.png 2x"`);
    expect(index).toContain(`url(${url("media/bg.png")})`);
    expect(index).toContain(`<audio src="${url("media/voice.mp3")}#t=2"`);
    const scene = fileMap.get("compositions/scene.html")!.toString();
    expect(scene).toContain(`<video src="${url("media/clip.mp4")}"`);
    expect(scene).toContain(`<img src="${url("media/bg.png")}"`);
    expect(fileMap.get("styles/main.css")!.toString()).toContain(`url('${url("media/bg.png")}')`);
    expect([...fileMap.keys()].sort()).toEqual([
      "compositions/scene.html",
      "index.html",
      "media/a,b.png",
      "media/small.png",
      "styles/main.css",
    ]);
    expect(readFileSync(join(dir, "index.html"), "utf-8")).toBe(indexHtml);
  });

  it("reuses a cached asset that is still served, without uploading again", async () => {
    const dir = project({
      "index.html": html(`<video src="clip.mp4"></video>`),
      "clip.mp4": HEAVY,
    });
    const cache = cachePath();
    const upload = fakeUpload();
    const opts = { apiBaseUrl: "https://api.example", upload, cachePath: cache };

    await offloadHeavyMedia(dir, buildPublishFileMap(dir), opts);
    const second = buildPublishFileMap(dir);
    const report = await offloadHeavyMedia(dir, second, {
      ...opts,
      fetchImpl: fakeHead(200, HEAVY.byteLength),
    });

    expect(upload).toHaveBeenCalledOnce();
    expect(report).toEqual([
      expect.objectContaining({
        path: "clip.mp4",
        action: "cached",
        url: "https://assets.example/1/clip.mp4",
        asset_id: "asset_1",
      }),
    ]);
    expect(second.get("index.html")!.toString()).toContain("https://assets.example/1/clip.mp4");
  });

  it.skipIf(process.platform === "win32")(
    "never reuses a cached asset from a cache folder another account can write",
    async () => {
      const dir = project({
        "index.html": html(`<video src="clip.mp4"></video>`),
        "clip.mp4": HEAVY,
      });
      const planted = cachePath();
      const opts = {
        apiBaseUrl: "https://api.example",
        fetchImpl: fakeHead(200, HEAVY.byteLength),
      };
      await offloadHeavyMedia(dir, buildPublishFileMap(dir), {
        ...opts,
        upload: fakeUpload(),
        cachePath: planted,
      });
      const shared = mkdtempSync(join(tmpdir(), "hf-offload-shared-"));
      dirs.push(shared);
      writeFileSync(join(shared, "cloud-assets.json"), readFileSync(planted));
      vi.stubEnv("HYPERFRAMES_CACHE_DIR", shared);
      try {
        chmodSync(shared, 0o700);
        const ownUpload = fakeUpload();
        await offloadHeavyMedia(dir, buildPublishFileMap(dir), { ...opts, upload: ownUpload });
        expect(ownUpload).not.toHaveBeenCalled();

        chmodSync(shared, 0o777);
        const upload = fakeUpload();
        await offloadHeavyMedia(dir, buildPublishFileMap(dir), { ...opts, upload });
        expect(upload).toHaveBeenCalledOnce();
      } finally {
        chmodSync(shared, 0o700);
        vi.unstubAllEnvs();
      }
    },
  );

  it("with no zip budget, uploads every media file a page uses whatever its size, and keeps unmatched media in the zip", async () => {
    // A film cut from many short clips: each clip is far under the old 5 MB floor, together over the upload limit.
    const small = (name: string) => honest(name).subarray(0, 64 * 1024);
    const clips = Array.from({ length: 6 }, (_, i) => `assets/clip-${i}.mp4`);
    const dir = project({
      "index.html": html(
        clips.map((clip) => `<video src="${clip}"></video>`).join("") +
          `<img src="assets/still.png" /><audio src="assets/bed.mp3"></audio>`,
      ),
      ...Object.fromEntries(clips.map((clip) => [clip, small(clip)])),
      "assets/still.png": small("still.png"),
      "assets/bed.mp3": small("bed.mp3"),
      "assets/unused-take.mp4": small("unused-take.mp4"),
      "assets/notes.txt": "notes",
    });
    const fileMap = stagePublishFiles(dir, OFFLOAD_MIN_BYTES);

    const report = await offloadHeavyMedia(dir, fileMap, {
      apiBaseUrl: "https://api.example",
      upload: fakeUpload(),
      cachePath: cachePath(),
    });

    expect(report.map((item) => item.path).sort()).toEqual(
      [...clips, "assets/still.png", "assets/bed.mp3"].sort(),
    );
    expect([...fileMap.keys()].sort()).toEqual([
      "assets/notes.txt",
      "assets/unused-take.mp4",
      "index.html",
    ]);
  });

  it("uploads up to eight files at once", async () => {
    const clips = Array.from(
      { length: 12 },
      (_, i) => `assets/clip-${String(i).padStart(2, "0")}.mp4`,
    );
    const dir = project({
      "index.html": html(clips.map((clip) => `<video src="${clip}"></video>`).join("")),
      // Each clip's bytes differ by its index, so none is another's cached copy.
      ...Object.fromEntries(
        clips.map((clip, i) => [
          clip,
          Buffer.concat([honest(clip).subarray(0, 4096), Buffer.from([i])]),
        ]),
      ),
    });
    let inFlight = 0;
    let peak = 0;
    let started = 0;
    let parked: (() => void)[] = [];
    // Uploads wait until eight are in flight or every file has started, so reaching eight never depends on timing.
    const upload = vi.fn(async (file: UploadableFile) => {
      inFlight += 1;
      started += 1;
      peak = Math.max(peak, inFlight);
      const turn = new Promise<void>((resolve) => parked.push(resolve));
      if (inFlight === 8 || started === clips.length) {
        const release = parked;
        parked = [];
        // Held a moment first: an upload past the eighth would start now and raise the peak.
        setTimeout(() => release.forEach((go) => go()), 50);
      }
      await turn;
      inFlight -= 1;
      return { asset_id: file.filename, url: `https://assets.example/${file.filename}` };
    });

    const report = await offloadHeavyMedia(dir, stagePublishFiles(dir, OFFLOAD_MIN_BYTES), {
      apiBaseUrl: "https://api.example",
      upload,
      cachePath: cachePath(),
    });

    expect(peak).toBe(8);
    expect(upload).toHaveBeenCalledTimes(12);
    expect(report.map((item) => item.path)).toEqual(clips);
  });

  it("uploads two files with the same bytes once when both start together", async () => {
    const same = honest("a.mp4").subarray(0, 4096);
    const dir = project({
      "index.html": html(`<video src="a.mp4"></video><video src="b.mp4"></video>`),
      "a.mp4": same,
      "b.mp4": same,
    });
    const upload = fakeUpload();

    const report = await offloadHeavyMedia(dir, stagePublishFiles(dir, OFFLOAD_MIN_BYTES), {
      apiBaseUrl: "https://api.example",
      upload,
      cachePath: cachePath(),
    });

    expect(upload).toHaveBeenCalledOnce();
    expect(report.map((item) => item.url)).toEqual([report[0]!.url, report[0]!.url]);
  });

  describe("with a zip budget", () => {
    // Clips of 1, 2, 3 and 4 KiB a page plays, a 3 KiB take no page plays, and the page itself.
    const sized = (name: string, kib: number) => honest(name).subarray(0, kib * 1024);
    const files = () => ({
      "index.html": html(
        [1, 2, 3, 4].map((kib) => `<video src="assets/clip-${kib}.mp4"></video>`).join(""),
      ),
      ...Object.fromEntries(
        [1, 2, 3, 4].map((kib) => [`assets/clip-${kib}.mp4`, sized("a.mp4", kib)]),
      ),
      "assets/unused-take.mp4": sized("a.mp4", 3),
    });
    const offload = async (zipBudgetBytes: number) => {
      const dir = project(files());
      const fileMap = stagePublishFiles(dir, OFFLOAD_MIN_BYTES);
      const upload = fakeUpload();
      const report = await offloadHeavyMedia(dir, fileMap, {
        apiBaseUrl: "https://api.example",
        upload,
        cachePath: cachePath(),
        zipBudgetBytes,
      });
      return {
        uploaded: report.map((item) => item.path),
        zipped: [...fileMap.keys()].sort(),
        upload,
      };
    };

    it("uploads nothing and keeps every file when the zip fits", async () => {
      const { upload, zipped } = await offload(14 * 1024);
      expect(upload).not.toHaveBeenCalled();
      expect(zipped).toEqual(
        ["assets/unused-take.mp4", "index.html"]
          .concat([1, 2, 3, 4].map((kib) => `assets/clip-${kib}.mp4`))
          .sort(),
      );
    });

    it("moves a known reference instead of dropping an unmatched file", async () => {
      const { uploaded, zipped } = await offload(11 * 1024);
      expect(uploaded).toEqual(["assets/clip-4.mp4"]);
      expect(zipped).toContain("assets/unused-take.mp4");
    });

    it("keeps frames a script loads by a built path when the zip fits", async () => {
      const dir = project({
        "index.html": html(
          `<script>for (let i = 1; i <= 3; i++) new Image().src = "frames/frame_" + i + ".png";</script>`,
        ),
        ...Object.fromEntries([1, 2, 3].map((i) => [`frames/frame_${i}.png`, sized("f.png", 1)])),
      });
      const fileMap = stagePublishFiles(dir, OFFLOAD_MIN_BYTES);
      await offloadHeavyMedia(dir, fileMap, {
        apiBaseUrl: "https://api.example",
        upload: fakeUpload(),
        cachePath: cachePath(),
        zipBudgetBytes: 190 * 1024 * 1024,
      });
      expect([...fileMap.keys()].sort()).toEqual([
        "frames/frame_1.png",
        "frames/frame_2.png",
        "frames/frame_3.png",
        "index.html",
      ]);
    });

    it("uploads the largest files first, only until the rest fits", async () => {
      const { uploaded, zipped } = await offload(8 * 1024);
      expect(uploaded).toEqual(["assets/clip-3.mp4", "assets/clip-4.mp4"]);
      expect(zipped).toEqual([
        "assets/clip-1.mp4",
        "assets/clip-2.mp4",
        "assets/unused-take.mp4",
        "index.html",
      ]);
    });
  });

  it("keeps unmatched files alongside the rewritten page", async () => {
    const dir = project({
      "index.html": html(`<video src="clip.mp4"></video>`),
      "clip.mp4": HEAVY,
      "assets/guide.mov": HEAVY,
      "assets/plate.png": HEAVY,
      "assets/small.txt": "notes",
    });
    const fileMap = stagePublishFiles(dir, OFFLOAD_MIN_BYTES);

    await offloadHeavyMedia(dir, fileMap, {
      apiBaseUrl: "https://api.example",
      upload: fakeUpload(),
      cachePath: cachePath(),
    });

    expect([...fileMap.keys()].sort()).toEqual([
      "assets/guide.mov",
      "assets/plate.png",
      "assets/small.txt",
      "index.html",
    ]);
  });

  describe("a dry run (no upload)", () => {
    const opts = { apiBaseUrl: "https://api.example" };
    const files = { "index.html": html(`<video src="clip.mp4"></video>`), "clip.mp4": HEAVY };

    it("reads no media when nothing was uploaded before", async () => {
      const dir = project(files);
      const report = await offloadHeavyMedia(dir, stagePublishFiles(dir, OFFLOAD_MIN_BYTES), {
        ...opts,
        cachePath: cachePath(),
      });

      expect(report).toEqual([expect.objectContaining({ path: "clip.mp4", action: "upload" })]);
      expect(report[0]).not.toHaveProperty("asset_id");
      expect(createReadStream).not.toHaveBeenCalled();
    });

    it("reads no media when no cached asset has its size", async () => {
      const dir = project(files);
      const cache = cachePath();
      writeFileSync(
        cache,
        JSON.stringify({
          "https://api.example abc as-is": {
            asset_id: "a",
            url: "https://assets.example/a",
            size_bytes: 1,
          },
        }),
      );
      await offloadHeavyMedia(dir, stagePublishFiles(dir, OFFLOAD_MIN_BYTES), {
        ...opts,
        cachePath: cache,
      });

      expect(createReadStream).not.toHaveBeenCalled();
    });

    it("still reports a file an earlier upload holds as cached", async () => {
      const dir = project(files);
      const cache = cachePath();
      await offloadHeavyMedia(dir, stagePublishFiles(dir, OFFLOAD_MIN_BYTES), {
        ...opts,
        upload: fakeUpload(),
        cachePath: cache,
      });
      vi.mocked(createReadStream).mockClear();

      const report = await offloadHeavyMedia(dir, stagePublishFiles(dir, OFFLOAD_MIN_BYTES), {
        ...opts,
        cachePath: cache,
      });

      expect(report).toEqual([
        expect.objectContaining({ path: "clip.mp4", action: "cached", asset_id: "asset_1" }),
      ]);
      expect(createReadStream).toHaveBeenCalledOnce();
    });
  });

  it("treats a cache file holding null as empty", async () => {
    const dir = project({
      "index.html": html(`<video src="clip.mp4"></video>`),
      "clip.mp4": HEAVY,
    });
    const cache = cachePath();
    writeFileSync(cache, "null");

    await expect(
      offloadHeavyMedia(dir, buildPublishFileMap(dir), {
        apiBaseUrl: "https://api.example",
        upload: fakeUpload(),
        cachePath: cache,
      }),
    ).resolves.toHaveLength(1);
  });

  it("uploads again when the cached asset URL no longer serves the file", async () => {
    const dir = project({
      "index.html": html(`<video src="clip.mp4"></video>`),
      "clip.mp4": HEAVY,
    });
    const opts = {
      apiBaseUrl: "https://api.example",
      upload: fakeUpload(),
      cachePath: cachePath(),
    };

    await offloadHeavyMedia(dir, buildPublishFileMap(dir), opts);
    const report = await offloadHeavyMedia(dir, buildPublishFileMap(dir), {
      ...opts,
      fetchImpl: fakeHead(404, 0),
    });
    // Served, but at a size other than the one uploaded.
    await offloadHeavyMedia(dir, buildPublishFileMap(dir), {
      ...opts,
      fetchImpl: fakeHead(200, HEAVY.byteLength - 1),
    });

    expect(opts.upload).toHaveBeenCalledTimes(3);
    expect(report[0]).toMatchObject({ action: "upload", url: "https://assets.example/2/clip.mp4" });
  });

  it("uploads again when the cached asset URL never answers", async () => {
    const dir = project({
      "index.html": html(`<video src="clip.mp4"></video>`),
      "clip.mp4": HEAVY,
    });
    const opts = {
      apiBaseUrl: "https://api.example",
      upload: fakeUpload(),
      cachePath: cachePath(),
    };
    await offloadHeavyMedia(dir, buildPublishFileMap(dir), opts);
    const silentHead = vi.fn(
      (_url: string, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) =>
          init?.signal?.addEventListener("abort", () => reject(init.signal!.reason)),
        ),
    ) as unknown as typeof fetch;

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const pending = offloadHeavyMedia(dir, buildPublishFileMap(dir), {
        ...opts,
        fetchImpl: silentHead,
      });
      while (vi.mocked(silentHead).mock.calls.length === 0) {
        await new Promise((resolve) => setImmediate(resolve));
      }
      await vi.advanceTimersByTimeAsync(CACHE_CHECK_TIMEOUT_MS);
      const report = await pending;

      expect(report[0]).toMatchObject({ action: "upload" });
      expect(opts.upload).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("re-encodes media the asset API refuses and uploads the accepted format", async () => {
    const dir = project({
      "index.html": html(`<video src="take.mkv"></video>`),
      "take.mkv": HEAVY,
    });
    const reencoder: Reencoder = {
      choose: vi.fn(async () => "video" as const),
      run: vi.fn(async () => ({
        bytes: Buffer.from("h264"),
        filename: "take.mp4",
        contentType: "video/mp4",
      })),
    };
    const upload = fakeUpload();
    const fileMap = buildPublishFileMap(dir);

    const report = await offloadHeavyMedia(dir, fileMap, {
      apiBaseUrl: "https://api.example",
      upload,
      reencoder,
      cachePath: cachePath(),
    });

    expect(reencoder.run).toHaveBeenCalledWith(staged("take.mkv"), "video", undefined, undefined);
    expect(upload.mock.calls[0]![0]).toMatchObject({
      filename: "take.mp4",
      contentType: "video/mp4",
    });
    expect(report[0]).toMatchObject({ path: "take.mkv", action: "reencode" });
    expect(fileMap.get("index.html")!.toString()).toContain("https://assets.example/1/take.mp4");
    expect(fileMap.has("take.mkv")).toBe(false);
  });

  it("re-encodes an AAC file named .mp3 instead of uploading it as audio/mpeg", async () => {
    const m4a = Buffer.concat([
      Buffer.from([0, 0, 0, 28]),
      Buffer.from("ftypM4A "),
      Buffer.alloc(OFFLOAD_MIN_BYTES, 1),
    ]);
    const dir = project({
      "index.html": html(`<audio src="song.mp3"></audio>`),
      "song.mp3": m4a,
    });
    const reencoder: Reencoder = {
      choose: vi.fn(async () => "audio" as const),
      run: vi.fn(async () => ({
        bytes: Buffer.from("wav"),
        filename: "song.wav",
        contentType: "audio/wav",
      })),
    };
    const upload = fakeUpload();

    const report = await offloadHeavyMedia(dir, buildPublishFileMap(dir), {
      apiBaseUrl: "https://api.example",
      upload,
      reencoder,
      cachePath: cachePath(),
    });

    expect(report[0]).toMatchObject({ path: "song.mp3", action: "reencode" });
    expect(upload.mock.calls[0]![0]).toMatchObject({
      filename: "song.wav",
      contentType: "audio/wav",
    });
  });

  it.each([
    ["an HLS playlist", "#EXTM3U\n#EXT-X-TARGETDURATION:10\n"],
    ["a DASH manifest", '<?xml version="1.0"?><MPD>'],
    ["a concat script", "ffconcat version 1.0\nfile clip.mp4\n"],
  ])("leaves %s named as media in the zip without probing it", async (_name, text) => {
    const playlist = Buffer.concat([Buffer.from(text), Buffer.alloc(OFFLOAD_MIN_BYTES, 0x20)]);
    const dir = project({
      "index.html": html(`<video src="clip.mp4"></video>`),
      "clip.mp4": playlist,
    });
    const reencoder: Reencoder = { hasVideo: vi.fn(), choose: vi.fn(), run: vi.fn() };
    const fileMap = buildPublishFileMap(dir);

    const report = await offloadHeavyMedia(dir, fileMap, {
      apiBaseUrl: "https://api.example",
      upload: fakeUpload(),
      reencoder,
      cachePath: cachePath(),
    });

    expect(report).toEqual([]);
    expect(reencoder.hasVideo).not.toHaveBeenCalled();
    expect(reencoder.choose).not.toHaveBeenCalled();
    expect(fileMap.has("clip.mp4")).toBe(true);
  });

  it.skipIf(process.platform === "win32")(
    "opens media in ffprobe and ffmpeg only through the self-contained media demuxers",
    async () => {
      const bin = mkdtempSync(join(tmpdir(), "hf-offload-bin-"));
      dirs.push(bin);
      const log = join(bin, "calls.log");
      const fake = join(bin, "ff");
      writeFileSync(
        fake,
        [
          "#!/bin/sh",
          `printf '%s\\n' "$*" >> '${log}'`,
          "for last; do :; done",
          'case " $* " in *" -y "*) printf data > "$last" ;; *) printf "{}" ;; esac',
        ].join("\n"),
      );
      chmodSync(fake, 0o755);
      vi.stubEnv("HYPERFRAMES_FFPROBE_PATH", fake);
      vi.stubEnv("HYPERFRAMES_FFMPEG_PATH", fake);
      try {
        const dir = project({
          "index.html": html(`<video src="clip.mkv"></video>`),
          "clip.mkv": HEAVY,
        });
        await offloadHeavyMedia(dir, buildPublishFileMap(dir), {
          apiBaseUrl: "https://api.example",
          upload: fakeUpload(),
          cachePath: cachePath(),
        }).catch(() => undefined);
      } finally {
        vi.unstubAllEnvs();
      }
      const calls = readFileSync(log, "utf8").trim().split("\n");
      expect(calls.some((call) => call.includes(" -y "))).toBe(true);
      for (const call of calls) expect(call).toContain(MEDIA_INPUT_ARGS.join(" "));
    },
  );

  it("treats an audio-only MP4 named .mp4 as audio, whatever brand its ftyp box has", async () => {
    const audioOnly = Buffer.concat([
      HEADERS[".mp4"]!,
      Buffer.alloc(OFFLOAD_MIN_BYTES - HEADERS[".mp4"]!.length, 1),
    ]);
    const dir = project({
      "index.html": html(`<audio src="voice.mp4"></audio>`),
      "voice.mp4": audioOnly,
    });
    const reencoder: Reencoder = {
      hasVideo: async () => false,
      choose: vi.fn(async (_path, kind) => (kind === "audio" ? ("audio" as const) : null)),
      run: vi.fn(async () => ({
        bytes: Buffer.from("wav"),
        filename: "voice.wav",
        contentType: "audio/wav",
      })),
    };
    const upload = fakeUpload();

    const report = await offloadHeavyMedia(dir, buildPublishFileMap(dir), {
      apiBaseUrl: "https://api.example",
      upload,
      reencoder,
      cachePath: cachePath(),
    });

    expect(reencoder.choose).toHaveBeenCalledWith(expect.any(String), "audio");
    expect(report[0]).toMatchObject({ path: "voice.mp4", action: "reencode" });
    expect(upload.mock.calls[0]![0]).toMatchObject({ filename: "voice.wav" });
  });

  it("only takes bytes as-is when they are the container the extension names", () => {
    const wave = Buffer.from("RIFF\0\0\0\0WAVEfmt ");
    expect(bytesMatchExtension(".wav", wave)).toBe(true);
    expect(bytesMatchExtension(".mp3", wave)).toBe(false);
    expect(bytesMatchExtension(".mp3", Buffer.from([0xff, 0xfb, 0x90, 0x00]))).toBe(true);
    expect(bytesMatchExtension(".mp4", HEADERS[".mp4"]!)).toBe(true);
    expect(bytesMatchExtension(".mp4", Buffer.from("\0\0\0\x1cftypM4A "))).toBe(false);
    expect(bytesMatchExtension(".jpg", HEADERS[".png"]!)).toBe(false);
  });

  it.each(["mp4", "mp3"])("uploads a %s at the 2 GiB limit without converting it", async (ext) => {
    const name = "long." + ext;
    const dir = project({
      "index.html": html(
        `<${ext === "mp4" ? "video" : "audio"} src="${name}"></${ext === "mp4" ? "video" : "audio"}>`,
      ),
      [name]: HEAVY,
    });
    truncateSync(join(dir, name), 2 ** 31);
    const report = await offloadHeavyMedia(dir, stagePublishFiles(dir, OFFLOAD_MIN_BYTES), {
      apiBaseUrl: "https://api.example",
      cachePath: cachePath(),
      reencoder: { choose: async () => null, run: vi.fn() },
    });
    expect(report).toMatchObject([{ path: name, action: "upload" }]);
  });

  it("fails naming the file when a re-encode is still over the asset cap", async () => {
    const dir = project({
      "index.html": html(`<video src="long.mkv"></video>`),
      "long.mkv": HEAVY,
    });
    const reencoder: Reencoder = {
      choose: async () => "video",
      run: async () => ({
        bytes: { byteLength: 2049 * 1024 * 1024 } as Uint8Array,
        filename: "long.mp4",
        contentType: "video/mp4",
      }),
    };
    const upload = fakeUpload();

    await expect(
      offloadHeavyMedia(dir, buildPublishFileMap(dir), {
        apiBaseUrl: "https://api.example",
        upload,
        reencoder,
        cachePath: cachePath(),
      }),
    ).rejects.toThrow(
      /^long\.mkv is 2049\.0 MB after re-encoding .*, over the 2048\.0 MB a HeyGen/,
    );
    expect(upload).not.toHaveBeenCalled();
  });

  it("rewrites plain string literals in scripts and data, keeping a copy of a path a script builds", async () => {
    const dir = project({
      "index.html": html(
        `<script src="main.js"></script>` +
          `<script>fetch('./media/clip.mp4'); video.src = \`media/clip.mp4\`;</script>`,
      ),
      "main.js": `new Audio("music.mp3").play(); const voice = \`media/\${name}\`; // voice.mp3`,
      "data/cues.json": `{"track": "music.mp3"}`,
      "media/clip.mp4": HEAVY,
      "music.mp3": HEAVY,
      "voice.mp3": HEAVY,
    });
    const fileMap = buildPublishFileMap(dir);

    const report = await offloadHeavyMedia(dir, fileMap, {
      apiBaseUrl: "https://api.example",
      upload: fakeUpload(),
      cachePath: cachePath(),
    });

    const url = (path: string) => report.find((item) => item.path === path)!.url!;
    const index = fileMap.get("index.html")!.toString();
    expect(index).toContain(`fetch('${url("media/clip.mp4")}')`);
    expect(index).toContain(`video.src = \`${url("media/clip.mp4")}\``);
    expect(fileMap.get("main.js")!.toString()).toContain(`new Audio("${url("music.mp3")}")`);
    expect(fileMap.get("data/cues.json")!.toString()).toBe(`{"track": "${url("music.mp3")}"}`);
    expect(report.find((item) => item.path === "voice.mp3")).toBeUndefined();
    expect(fileMap.has("voice.mp3")).toBe(true);
    expect(fileMap.has("music.mp3")).toBe(false);
    expect(fileMap.has("media/clip.mp4")).toBe(false);
  });

  it("converts a still image the API refuses and leaves an animated one in the zip", async () => {
    const dir = project({
      "index.html": html(`<img src="still.avif" /><img src="moving.avif" />`),
      "still.avif": HEAVY,
      "moving.avif": Buffer.alloc(OFFLOAD_MIN_BYTES, 2),
    });
    const reencoder: Reencoder = {
      choose: async (sourcePath) => (sourcePath.endsWith("still.avif") ? "image" : null),
      run: async () => ({
        bytes: Buffer.from("png"),
        filename: "still.png",
        contentType: "image/png",
      }),
    };
    const upload = fakeUpload();
    const fileMap = buildPublishFileMap(dir);

    const report = await offloadHeavyMedia(dir, fileMap, {
      apiBaseUrl: "https://api.example",
      upload,
      reencoder,
      cachePath: cachePath(),
    });

    expect(report).toEqual([expect.objectContaining({ path: "still.avif", action: "reencode" })]);
    expect(upload.mock.calls[0]![0]).toMatchObject({ contentType: "image/png" });
    expect(fileMap.has("still.avif")).toBe(false);
    expect(fileMap.has("moving.avif")).toBe(true);
    expect(fileMap.get("index.html")!.toString()).toContain(`<img src="moving.avif">`);
  });

  it("prepares only staged GIFs, never one staging left out", async () => {
    const root = mkdtempSync(join(tmpdir(), "hf-offload-test-"));
    dirs.push(root);
    const frame = [0x21, 0xf9, 4, 0, 5, 0, 0, 0, 0x2c, 0, 0, 0, 0, 1, 0, 1, 0, 0, 2, 2, 0x4c, 1, 0];
    const animated = Buffer.from([
      ...Buffer.from("GIF89a"),
      1,
      0,
      1,
      0,
      0,
      0,
      0,
      ...frame,
      ...frame,
      0x3b,
    ]);
    mkdirSync(join(root, "outside"));
    writeFileSync(join(root, "outside", "clip.gif"), animated);
    const dir = join(root, "p");
    mkdirSync(join(dir, "media"), { recursive: true });
    mkdirSync(join(dir, ".hyperframes"));
    writeFileSync(join(dir, "media", "loop.gif"), Buffer.concat([animated, HEAVY]));
    writeFileSync(
      join(dir, "index.html"),
      html(`<img src="media/loop.gif" /><img src="../outside/clip.gif" />`),
    );
    writeFileSync(
      join(dir, ".hyperframes", "received-files.json"),
      JSON.stringify({ files: ["index.html"] }),
    );
    const { prepareAnimatedGifInputs } = await import("@hyperframes/producer");
    const transcoded: string[] = [];
    const gifPrep: GifPrep = (input, options) =>
      prepareAnimatedGifInputs(input, {
        ...options,
        cacheDir: options.outputDir,
        transcode: async (request) => {
          transcoded.push(
            readFileSync(request.inputPath).length === animated.length ? "outside" : "staged",
          );
          writeFileSync(request.outputPath, honest(".webm"));
        },
      });
    const fileMap = stagePublishFiles(dir, Infinity);

    await offloadHeavyMedia(dir, fileMap, {
      apiBaseUrl: "https://api.example",
      gifPrep,
      reencoder: { choose: async () => null, run: vi.fn() },
      cachePath: cachePath(),
    });

    expect(transcoded).toEqual(["staged"]);
    expect(fileMap.get("index.html")!.toString()).toContain(`src="../outside/clip.gif"`);
  });

  it("offloads the video the renderer's GIF prep makes from an entry GIF, and drops the GIF", async () => {
    const dir = project({
      "index.html": html(`<img src="media/loop.gif" data-loop="true" data-duration="4" />`),
      "compositions/scene.html": html(`<img src="media/other.gif" />`),
      "media/loop.gif": HEAVY,
      "media/other.gif": HEAVY,
    });
    const gifPrep = vi.fn<GifPrep>(async (input, options) => {
      const outputPath = join(options.outputDir, "hfgif-v1-abc.webm");
      writeFileSync(outputPath, honest(outputPath));
      return {
        html: input.replace(
          `<img src="media/loop.gif" data-loop="true" data-duration="4" />`,
          `<video src="${options.outputSrcPrefix}/hfgif-v1-abc.webm" loop></video>`,
        ),
        preparedGifs: [{ sourceSrc: "media/loop.gif", outputPath }],
      };
    });
    const fileMap = buildPublishFileMap(dir);

    const report = await offloadHeavyMedia(dir, fileMap, {
      apiBaseUrl: "https://api.example",
      upload: fakeUpload(),
      gifPrep,
      reencoder: { choose: async () => null, run: vi.fn() },
      cachePath: cachePath(),
    });

    expect(gifPrep.mock.calls[0]![1]).toMatchObject({
      projectDir: dir,
      outputSrcPrefix: "_animated_gif",
    });
    expect(report).toEqual([
      expect.objectContaining({ path: "_animated_gif/hfgif-v1-abc.webm", action: "upload" }),
    ]);
    expect(fileMap.get("index.html")!.toString()).toContain(
      `<video src="https://assets.example/1/hfgif-v1-abc.webm" loop>`,
    );
    expect(fileMap.has("media/loop.gif")).toBe(false);
    expect(fileMap.has("_animated_gif/hfgif-v1-abc.webm")).toBe(false);
    // Sub-compositions are prepared by the renderer after inlining, so their GIFs stay in the zip.
    expect(fileMap.has("media/other.gif")).toBe(true);
  });

  it("prepares a nested entry's GIF from the file next to it, as the renderer resolves it", async () => {
    const nested = Buffer.alloc(OFFLOAD_MIN_BYTES, 2);
    const dir = project({
      "index.html": html(""),
      "compositions/scene.html": html(`<img src="logo.gif" />`),
      "compositions/logo.gif": nested,
      "logo.gif": HEAVY,
    });
    let prepared: Buffer | undefined;
    const gifPrep = vi.fn<GifPrep>(async (input, options) => {
      prepared = readFileSync(options.sourceAssets!.get("logo.gif")!);
      const outputPath = join(options.outputDir, "hfgif-v1-abc.webm");
      writeFileSync(outputPath, honest(outputPath));
      return {
        html: input.replace(
          `<img src="logo.gif" />`,
          `<video src="../_animated_gif/hfgif-v1-abc.webm"></video>`,
        ),
        preparedGifs: [{ sourceSrc: "logo.gif", outputPath }],
      };
    });
    const fileMap = buildPublishFileMap(dir);

    await offloadHeavyMedia(dir, fileMap, {
      apiBaseUrl: "https://api.example",
      entryPath: "compositions/scene.html",
      upload: fakeUpload(),
      gifPrep,
      cachePath: cachePath(),
    });

    expect(prepared?.equals(nested)).toBe(true);
    expect(fileMap.has("compositions/logo.gif")).toBe(false);
    expect(fileMap.has("logo.gif")).toBe(true);
  });

  it("hashes and encodes media over 4 GiB from disk, never reading it whole", async () => {
    const dir = project({ "index.html": html(`<video src="take.mov"></video>`), "take.mov": "" });
    truncateSync(join(dir, "take.mov"), 2 ** 32 + 1);
    const fileMap = stagePublishFiles(dir, OFFLOAD_MIN_BYTES);
    const run = vi.fn(async () => ({
      bytes: Buffer.from("mp4"),
      filename: "take.mp4",
      contentType: "video/mp4",
    }));

    const [item] = await offloadHeavyMedia(dir, fileMap, {
      apiBaseUrl: "https://api.example",
      upload: fakeUpload(),
      reencoder: { choose: async () => "video", run },
      cachePath: cachePath(),
    });

    expect(run).toHaveBeenCalledWith(join(dir, "take.mov"), "video", undefined, undefined);
    expect(item).toMatchObject({ path: "take.mov", action: "reencode", size_bytes: 2 ** 32 + 1 });
    expect(fileMap.has("take.mov")).toBe(false);
  }, 60_000);

  it("uploads media staged on disk as a stream of the file", async () => {
    const dir = project({
      "index.html": html(`<video src="clip.mp4"></video>`),
      "clip.mp4": HEAVY,
    });
    const upload = fakeUpload();

    await offloadHeavyMedia(dir, stagePublishFiles(dir, OFFLOAD_MIN_BYTES), {
      apiBaseUrl: "https://api.example",
      upload,
      cachePath: cachePath(),
    });

    expect(upload).toHaveBeenCalledWith(
      {
        path: join(dir, "clip.mp4"),
        size: HEAVY.byteLength,
        filename: "clip.mp4",
        contentType: "video/mp4",
      },
      { relativePath: "clip.mp4" },
    );
  });

  it("stops without caching when media staged on disk changes during its encode", async () => {
    const dir = project({
      "index.html": html(`<audio src="voice.flac"></audio>`),
      "voice.flac": HEAVY,
    });
    const fileMap = stagePublishFiles(dir, OFFLOAD_MIN_BYTES);
    const cache = cachePath();
    const run = vi.fn(async (sourcePath: string) => {
      utimesSync(sourcePath, new Date(), new Date(Date.now() + 5_000));
      return { bytes: Buffer.from("wav"), filename: "voice.wav", contentType: "audio/wav" };
    });

    await expect(
      offloadHeavyMedia(dir, fileMap, {
        apiBaseUrl: "https://api.example",
        upload: fakeUpload(),
        reencoder: { choose: async () => "audio", run },
        cachePath: cache,
      }),
    ).rejects.toThrow(/changed on disk/);
    expect(existsSync(cache)).toBe(false);
  });

  it("re-encodes the staged bytes, not a file saved on disk after staging", async () => {
    const dir = project({
      "index.html": html(`<audio src="voice.flac"></audio>`),
      "voice.flac": HEAVY,
    });
    const fileMap = buildPublishFileMap(dir);
    writeFileSync(join(dir, "voice.flac"), Buffer.alloc(OFFLOAD_MIN_BYTES, 9));
    let encoded: Buffer | undefined;
    const run = vi.fn(async (sourcePath: string) => {
      encoded = readFileSync(sourcePath);
      return { bytes: Buffer.from("wav"), filename: "voice.wav", contentType: "audio/wav" };
    });

    await offloadHeavyMedia(dir, fileMap, {
      apiBaseUrl: "https://api.example",
      upload: fakeUpload(),
      reencoder: { choose: async () => "audio", run },
      cachePath: cachePath(),
    });

    expect(encoded?.equals(HEAVY)).toBe(true);
  });

  it("cuts a re-encoded video to the windows its clips play and shifts their starts to match", async () => {
    const dir = project({
      "index.html": html(
        `<video id="a" src="long.mkv" data-start="0" data-duration="2" data-media-start="10"></video>` +
          `<video id="b" src="long.mkv" data-start="2" data-duration="2" data-media-start="100.5" data-playback-rate="2"></video>`,
      ),
      "long.mkv": HEAVY,
    });
    const run = vi.fn(async () => ({
      bytes: Buffer.from("cut"),
      filename: "long.mp4",
      contentType: "video/mp4",
    }));
    const fileMap = buildPublishFileMap(dir);

    const report = await offloadHeavyMedia(dir, fileMap, {
      apiBaseUrl: "https://api.example",
      upload: fakeUpload(),
      reencoder: { choose: async () => "video", trimGrid: async () => 30, run },
      cachePath: cachePath(),
    });

    expect(run).toHaveBeenCalledWith(
      staged("long.mkv"),
      "video",
      [
        { start: 9.5, end: 12.5 },
        { start: 100, end: 105 },
      ],
      undefined,
    );
    expect(report[0]).toMatchObject({ path: "long.mkv", trimmed_to_seconds: 8 });
    const index = fileMap.get("index.html")!.toString();
    expect(index).toMatch(/id="a"[^>]*data-media-start="0.5"/);
    expect(index).toMatch(/id="b"[^>]*data-media-start="3.5"/);
  });

  it("cuts on the source's own frames at 29.97 fps and re-encodes when the cut changes", async () => {
    const clip = (start: number) =>
      html(`<video src="long.mkv" data-duration="2" data-media-start="${start}"></video>`);
    const dir = project({ "index.html": clip(10), "long.mkv": HEAVY });
    const fps = 30000 / 1001;
    const run = vi.fn(async () => ({
      bytes: Buffer.from("cut"),
      filename: "long.mp4",
      contentType: "video/mp4",
    }));
    const opts = {
      apiBaseUrl: "https://api.example",
      upload: fakeUpload(),
      reencoder: { choose: async () => "video" as const, trimGrid: async () => fps, run },
      // Any cached URL is still served, so only the key decides reuse.
      fetchImpl: fakeHead(200, 3),
      cachePath: cachePath(),
    };

    await offloadHeavyMedia(dir, buildPublishFileMap(dir), opts);
    writeFileSync(join(dir, "index.html"), clip(20));
    await offloadHeavyMedia(dir, buildPublishFileMap(dir), opts);
    await offloadHeavyMedia(dir, buildPublishFileMap(dir), opts);

    expect(run).toHaveBeenCalledTimes(2);
    const calls = run.mock.calls as unknown as Array<[string, string, Array<{ start: number }>]>;
    for (const [, , segments] of calls) {
      const frames = segments[0]!.start * fps;
      expect(Math.abs(frames - Math.round(frames))).toBeLessThan(1e-6);
    }
  });

  it("keeps the whole file when a use is not a bounded clip or a script names it", async () => {
    const looped = project({
      "index.html": html(
        `<video src="long.mkv" data-duration="2" data-media-start="10" loop></video>`,
      ),
      "long.mkv": HEAVY,
    });
    const scripted = project({
      "index.html": html(`<video src="long.mkv" data-duration="2" data-media-start="10"></video>`),
      "main.js": "const name = `long.mkv`.replace('.mkv', '');",
      "long.mkv": HEAVY,
    });
    const variableBound = project({
      "index.html": html(
        `<video data-var-src="clip" src="long.mkv" data-duration="2" data-media-start="10"></video>`,
      ),
      "long.mkv": HEAVY,
    });
    const fragment = project({
      "index.html": html(
        `<video src="long.mkv#t=10,12" data-duration="2" data-media-start="10"></video>`,
      ),
      "long.mkv": HEAVY,
    });
    const automated = project({
      "index.html": html(
        `<video src="long.mkv" data-duration="2" data-media-start="10" data-automation="x"></video>`,
      ),
      "long.mkv": HEAVY,
    });
    const offsetParent = project({
      "index.html": html(
        `<div data-media-start="3"><video src="long.mkv" data-duration="2" data-media-start="10"></video></div>`,
      ),
      "long.mkv": HEAVY,
    });
    const nested = project({
      "index.html": html(
        `<div data-composition-id="root"><div data-composition-id="inner">` +
          `<video src="long.mkv" data-duration="2" data-media-start="10"></video></div></div>`,
      ),
      "long.mkv": HEAVY,
    });
    const retimedById = project({
      "index.html": html(
        `<video id="a" src="long.mkv" data-start="0" data-duration="2" data-media-start="10"></video>` +
          `<script>const a = document.getElementById("a"); a.setAttribute("data-media-start", "100"); a.volume = 0.5;</script>`,
      ),
      "long.mkv": HEAVY,
    });
    const retimedByDataset = project({
      "index.html": html(
        `<video id="a" src="long.mkv" data-duration="2" data-media-start="10"></video><script src="main.js"></script>`,
      ),
      "main.js": `document.getElementById("a").dataset.mediaStart = "100";`,
      "long.mkv": HEAVY,
    });
    const namedInPage = project({
      "index.html": html(
        `<video src="long.mkv" data-duration="2" data-media-start="10"></video><p data-note="long.mkv"></p>`,
      ),
      "long.mkv": HEAVY,
    });
    for (const dir of [
      looped,
      scripted,
      variableBound,
      fragment,
      automated,
      offsetParent,
      nested,
      retimedById,
      retimedByDataset,
      namedInPage,
    ]) {
      const run = vi.fn(async () => ({
        bytes: Buffer.from("full"),
        filename: "long.mp4",
        contentType: "video/mp4",
      }));
      const fileMap = buildPublishFileMap(dir);
      await offloadHeavyMedia(dir, fileMap, {
        apiBaseUrl: "https://api.example",
        upload: fakeUpload(),
        reencoder: { choose: async () => "video", trimGrid: async () => 30, run },
        cachePath: cachePath(),
      });
      expect(run).toHaveBeenCalledWith(staged("long.mkv"), "video", undefined, undefined);
      expect(fileMap.get("index.html")!.toString()).toContain(`data-media-start="10"`);
    }
  });

  it("keeps the alternative clips for a variable video source", async () => {
    const dir = project({
      "index.html": html(`<video data-var-src="clip" src="media/a.mp4"></video>`),
      "media/a.mp4": HEAVY,
      "media/b.mp4": HEAVY,
      "media/c.mp4": HEAVY,
    });
    const fileMap = buildPublishFileMap(dir);
    const upload = fakeUpload();

    const report = await offloadHeavyMedia(dir, fileMap, {
      apiBaseUrl: "https://api.example",
      upload,
      cachePath: cachePath(),
    });

    expect(report.map((item) => item.path)).toEqual(["media/a.mp4"]);
    expect(upload).toHaveBeenCalledTimes(1);
    expect(fileMap.has("media/b.mp4")).toBe(true);
    expect(fileMap.has("media/c.mp4")).toBe(true);
  });

  it("keeps a clip whose name a script assembles even above the offload target", async () => {
    const dir = project({
      "index.html": html(
        `<script>const id = ["pat","tern"].join(""); new Audio("assets/" + id + ".mp4");</script>`,
      ),
      "assets/pattern.mp4": HEAVY,
    });
    truncateSync(join(dir, "assets/pattern.mp4"), 206 * ONE_MIB);
    const files = stagePublishFiles(dir, OFFLOAD_MIN_BYTES);
    const report = await offloadHeavyMedia(dir, files, {
      apiBaseUrl: "https://api.example",
      cachePath: cachePath(),
      zipBudgetBytes: 190 * ONE_MIB,
    });
    expect(report).toEqual([]);
    expect(files.has("assets/pattern.mp4")).toBe(true);
  });

  it("keeps a heavy file a script builds from split strings in the zip", async () => {
    const dir = project({
      "index.html": html(
        `<video id="v" data-start="0" data-duration="2"></video><script>v.src = "media/" + "clip" + ".mp4";</script>`,
      ),
      "media/clip.mp4": HEAVY,
    });
    const fileMap = buildPublishFileMap(dir);
    const upload = fakeUpload();

    const report = await offloadHeavyMedia(dir, fileMap, {
      apiBaseUrl: "https://api.example",
      upload,
      cachePath: cachePath(),
    });

    expect(report).toEqual([]);
    expect(upload).not.toHaveBeenCalled();
    expect(fileMap.has("media/clip.mp4")).toBe(true);
  });

  it("keeps a zip copy of an offloaded file a script can also build from split strings", async () => {
    const dir = project({
      "index.html": html(
        `<video id="v" src="media/clip.mp4"></video>` +
          `<script>document.getElementById("v").src = "media/" + "clip" + ".mp4";</script>`,
      ),
      "media/clip.mp4": HEAVY,
    });
    const fileMap = buildPublishFileMap(dir);

    const report = await offloadHeavyMedia(dir, fileMap, {
      apiBaseUrl: "https://api.example",
      upload: fakeUpload(),
      cachePath: cachePath(),
    });

    expect(report).toEqual([
      expect.objectContaining({ path: "media/clip.mp4", kept_in_archive: true }),
    ]);
    expect(fileMap.has("media/clip.mp4")).toBe(true);
  });

  it("offloads a heavy file only a composition's <template> plays", async () => {
    const dir = project({
      "index.html": html(`<div data-composition-src="compositions/a.html"></div>`),
      "compositions/a.html":
        `<template id="a"><div data-composition-id="a">` +
        `<template><video class="clip" src="media/clip.mp4" data-start="0" data-duration="2"></video></template>` +
        `<p>tail</p></div></template>`,
      "media/clip.mp4": HEAVY,
    });
    const fileMap = buildPublishFileMap(dir);

    const [item] = await offloadHeavyMedia(dir, fileMap, {
      apiBaseUrl: "https://api.example",
      upload: fakeUpload(),
      cachePath: cachePath(),
    });

    const composition = String(fileMap.get("compositions/a.html"));
    expect(composition.startsWith(`<template id="a">`)).toBe(true);
    expect(composition).toContain(`</video></template><p>tail</p></div></template>`);
    expect(composition).toContain(`src="${item?.url}"`);
    expect(fileMap.has("media/clip.mp4")).toBe(false);
  });

  it("keeps a heavy file a script inside a <template> builds from split strings", async () => {
    const dir = project({
      "index.html": html(
        `<video id="v" src="media/clip.mp4"></video>` +
          `<template><script>v.src = "media/" + "clip" + ".mp4";</script></template>`,
      ),
      "media/clip.mp4": HEAVY,
    });
    const fileMap = buildPublishFileMap(dir);

    await offloadHeavyMedia(dir, fileMap, {
      apiBaseUrl: "https://api.example",
      upload: fakeUpload(),
      cachePath: cachePath(),
    });

    expect(fileMap.has("media/clip.mp4")).toBe(true);
  });

  it("drops an offloaded file whose stem is only a word in script code", async () => {
    const dir = project({
      "index.html": html(
        `<video id="v" src="media/host.mp4"></video>` +
          `<script>const host = "video/mp4"; const hosted = host.wave;</script>`,
      ),
      "media/host.mp4": HEAVY,
    });
    const fileMap = buildPublishFileMap(dir);

    const [item] = await offloadHeavyMedia(dir, fileMap, {
      apiBaseUrl: "https://api.example",
      upload: fakeUpload(),
      cachePath: cachePath(),
    });

    expect(item?.kept_in_archive).toBeUndefined();
    expect(fileMap.has("media/host.mp4")).toBe(false);
  });

  it("drops an offloaded file when only another folder's file shares its name", async () => {
    const dir = project({
      "index.html": html(
        `<video id="v" src="media/host.mp4"></video>` +
          `<video id="w" src="media/outro/host.mp4"></video>`,
      ),
      "media/host.mp4": HEAVY,
      "media/outro/host.mp4": Buffer.alloc(16, 2),
    });
    const fileMap = buildPublishFileMap(dir);

    await offloadHeavyMedia(dir, fileMap, {
      apiBaseUrl: "https://api.example",
      zipBudgetBytes: ONE_MIB,
      upload: fakeUpload(),
      cachePath: cachePath(),
    });

    expect(fileMap.has("media/host.mp4")).toBe(false);
    expect(fileMap.has("media/outro/host.mp4")).toBe(true);
  });

  it("keeps a zip copy of an offloaded file another file names by a relative path", async () => {
    const dir = project({
      "index.html": html(`<video id="v" src="media/clip.mp4"></video>`),
      "notes.txt": "see ../media/clip.mp4",
      "media/clip.mp4": HEAVY,
    });
    const fileMap = buildPublishFileMap(dir);

    await offloadHeavyMedia(dir, fileMap, {
      apiBaseUrl: "https://api.example",
      upload: fakeUpload(),
      cachePath: cachePath(),
    });

    expect(fileMap.has("media/clip.mp4")).toBe(true);
  });

  it("prepares an entry GIF staged on disk from a checked private copy", async () => {
    const files = {
      "index.html": html(`<img src="media/loop.gif" />`),
      "media/loop.gif": HEAVY,
    };
    const prepared: Buffer[] = [];
    const gifPrep = vi.fn<GifPrep>(async (input, options) => {
      const source = options.sourceAssets.get("media/loop.gif")!;
      // An edit while the renderer hashes and encodes must not reach what it caches.
      writeFileSync(join(options.projectDir, "media/loop.gif"), Buffer.alloc(9));
      prepared.push(readFileSync(source));
      const outputPath = join(options.outputDir, "hfgif-v1-abc.webm");
      writeFileSync(outputPath, "webm");
      return {
        html: input.replace(
          `<img src="media/loop.gif" />`,
          `<video src="_animated_gif/hfgif-v1-abc.webm"></video>`,
        ),
        preparedGifs: [{ sourceSrc: "media/loop.gif", outputPath }],
      };
    });
    const opts = {
      apiBaseUrl: "https://api.example",
      upload: fakeUpload(),
      gifPrep,
      zipBudgetBytes: ONE_MIB,
    };

    const dir = project(files);
    await offloadHeavyMedia(dir, stagePublishFiles(dir, OFFLOAD_MIN_BYTES), {
      ...opts,
      cachePath: cachePath(),
    });
    expect(prepared[0]?.equals(HEAVY)).toBe(true);

    const edited = project(files);
    const fileMap = stagePublishFiles(edited, OFFLOAD_MIN_BYTES);
    writeFileSync(join(edited, "media/loop.gif"), Buffer.alloc(9));
    await expect(
      offloadHeavyMedia(edited, fileMap, { ...opts, cachePath: cachePath() }),
    ).rejects.toThrow(/changed on disk/);
  });

  it("never decodes a media file as text, since one can exceed the longest string allowed", async () => {
    const dir = project({
      "index.html": html(`<video src="clip.mp4"></video>`),
      "clip.mp4": HEAVY,
    });
    const fileMap = buildPublishFileMap(dir);
    const binary = Buffer.alloc(16);
    binary.toString = () => {
      throw new Error("decoded a binary entry");
    };
    fileMap.set("media/raw.bin", binary);

    await expect(
      offloadHeavyMedia(dir, fileMap, {
        apiBaseUrl: "https://api.example",
        upload: fakeUpload(),
        cachePath: cachePath(),
      }),
    ).resolves.toHaveLength(1);
  });

  it("leaves small media and remote URLs alone", async () => {
    const dir = project({
      "index.html": html(
        `<img src="logo.png" /><img src="spin.gif" /><video src="https://cdn.example/a.mp4"></video>`,
      ),
      "logo.png": "small",
      "spin.gif": "small",
    });
    const fileMap = buildPublishFileMap(dir);
    const upload = fakeUpload();
    const gifPrep = vi.fn<GifPrep>();

    const report = await offloadHeavyMedia(dir, fileMap, {
      apiBaseUrl: "https://api.example",
      zipBudgetBytes: ONE_MIB,
      upload,
      gifPrep,
      cachePath: cachePath(),
    });

    expect(report).toEqual([]);
    expect(upload).not.toHaveBeenCalled();
    expect(gifPrep).not.toHaveBeenCalled();
    expect(fileMap.has("logo.png")).toBe(true);
  });
  it("offloads a file stored decomposed when the page names it composed, and the reverse", async () => {
    const composed = "media/vid\u00e9o.mp4";
    const decomposed = "media/vide\u0301o.mp4";
    const dir = project({
      "index.html": html(`<video src="${composed}"></video>`),
      [decomposed]: HEAVY,
    });
    const fileMap = buildPublishFileMap(dir);
    const report = await offloadHeavyMedia(dir, fileMap, {
      apiBaseUrl: "https://api.example",
      upload: fakeUpload(),
      cachePath: cachePath(),
    });
    expect(report.map((item) => item.path)).toEqual([composed]);
    expect(fileMap.get("index.html")!.toString()).toContain("https://assets.example/");

    const other = project({
      "index.html": html(`<video src="${decomposed}"></video>`),
      [composed]: HEAVY,
    });
    const otherMap = buildPublishFileMap(other);
    await offloadHeavyMedia(other, otherMap, {
      apiBaseUrl: "https://api.example",
      upload: fakeUpload(),
      cachePath: cachePath(),
    });
    expect(otherMap.get("index.html")!.toString()).toContain("https://assets.example/");
  });
});
