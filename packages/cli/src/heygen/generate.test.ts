import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { configDir } from "../auth/paths.js";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FFMPEG_PATH_ENV, findFFmpeg } from "../browser/ffmpeg.js";
import { loadSharp } from "../utils/optionalPackages.js";
import { Fix, probeVideo, streamTypes } from "../measure/media.js";

vi.mock("../cloud/auth.js", () => ({
  resolveCloudAuthHeaders: async () => ({ "x-api-key": "k" }),
  refreshIfNeeded: async <T>(credential: T) => credential,
  resolveCloudBaseUrl: () => "https://api.test",
}));

vi.mock("../cloud/index.js", () => ({ createCloudClient: async () => ({}) }));
const uploads = vi.hoisted(() => [] as { filename: string; contentType: string }[]);
vi.mock("../cloud/upload.js", () => ({
  uploadAssetViaDirectUpload: async (u: { filename: string; contentType: string }) => {
    uploads.push({ filename: u.filename, contentType: u.contentType });
    return { asset_id: `asset-${u.filename}` };
  },
}));

const sharpGone = vi.hoisted(() => ({ on: false }));
vi.mock("../utils/optionalPackages.js", async (load) => {
  const real = await load<typeof import("../utils/optionalPackages.js")>();
  return {
    ...real,
    loadSharp: (feature: string) =>
      sharpGone.on ? Promise.reject(new Error("no sharp here")) : real.loadSharp(feature),
  };
});

vi.stubEnv("HEYGEN_API_KEY", "k");
vi.stubEnv("HEYGEN_API_URL", "https://api.test");

const account = vi.hoisted(() => ({ scope: "acct" as string | null }));
vi.mock("./v3.js", async (load) => ({
  ...(await load<typeof import("./v3.js")>()),
  senderScope: async () => account.scope,
}));

const {
  avatar6Refusal,
  avatarModel,
  checkOutInside,
  checkRequest,
  dropStrayStreams,
  foldShort,
  generate,
  isVendorPriced,
  parseMask,
  pickVoice,
  ringChange,
  strayStreamRemux,
  structureRatio,
  urlOf,
  videoSeconds,
} = await import("./generate.js");
const { checkLimit, creditsOf, priceOf } = await import("./pricing.js");
const { idempotencyKey } = await import("./v3.js");
type GenerateRequest = import("./generate.js").GenerateRequest;
const ffmpeg = findFFmpeg();
const project = mkdtempSync(join(tmpdir(), "hf-generate-test-"));
writeFileSync(join(project, "index.html"), "<html></html>");
afterAll(() => rmSync(project, { recursive: true, force: true }));
afterEach(() => vi.unstubAllGlobals());

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });

/** Runs `work` to the end with the poll interval's timers fast-forwarded. */
async function settled<T>(work: Promise<T>): Promise<T> {
  vi.useFakeTimers({ toFake: ["setTimeout"] });
  let done = false;
  const run = work.finally(() => (done = true));
  try {
    while (!done) {
      await new Promise((r) => setImmediate(r));
      await vi.advanceTimersByTimeAsync(5000);
    }
    return await run;
  } finally {
    vi.useRealTimers();
  }
}

/** A 30 fps clip of these lavfi sources one after another: each new source is a cut. */
function shots(name: string, sources: string[], size = "180x320"): string {
  const path = join(project, name);
  execFileSync(ffmpeg!, [
    ...["-v", "error", "-y"],
    ...sources.flatMap((src) => ["-f", "lavfi", "-i", `${src}:s=${size}:r=30`]),
    ...[
      "-filter_complex",
      `concat=n=${sources.length}:v=1`,
      "-c:v",
      "libx264",
      "-preset",
      "ultrafast",
      "-pix_fmt",
      "yuv420p",
      path,
    ],
  ]);
  return path;
}

describe("generate", () => {
  it("finds the file URL wherever the route keeps it", () => {
    expect(
      urlOf({ id: "a", status: "completed", images: [{ url: "https://x/i.png" }] }, [
        "images.0.url",
      ]),
    ).toBe("https://x/i.png");
    expect(
      urlOf({ id: "a", status: "completed", video_url: "ftp://no" }, ["video_url"]),
    ).toBeNull();
  });

  it.each(["manifest.jsonl", "index.md"])(
    "protects the reference when %s is a hard link to it",
    (name) => {
      const dir = mkdtempSync(join(tmpdir(), "hf-generate-record-"));
      try {
        const ref = join(dir, "source.png");
        writeFileSync(join(dir, "index.html"), "<html></html>");
        writeFileSync(ref, "original");
        mkdirSync(join(dir, ".media"));
        linkSync(ref, join(dir, ".media", name));
        expect(() =>
          checkRequest({
            type: "image",
            prompt: "dot",
            references: [ref],
            out: join(dir, "output.png"),
          }),
        ).toThrow(/input/);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it("normalizes the output before pricing a request", () => {
    const ref = join(project, "input.png");
    writeFileSync(ref, "original");
    expect(() =>
      checkRequest({
        type: "image",
        prompt: "dot",
        references: [ref],
        out: ref.replace("input.png", "missing/../input.png"),
      }),
    ).toThrow(/--out/);
  });

  it.each([
    ["video", "video", "source.mp4"],
    ["photo", "image", "portrait.png"],
    ["firstFrame", "image", "frame.png"],
    ["references", "music", "source.mp3"],
  ] as const)(
    "protects a supplied %s even when the route only uses the prompt",
    (field, type, name) => {
      const out = join(project, name);
      writeFileSync(out, "original");
      const media = field === "references" ? [out] : out;
      expect(() => checkRequest({ type, prompt: "dot", [field]: media, out })).toThrow(/--out/);
    },
  );

  it("protects a motion guide from the generated video", () => {
    const video = join(project, "source.mp4");
    const audio = join(project, "speech.mp3");
    const motion = join(project, "guide.mp4");
    for (const file of [video, audio, motion]) writeFileSync(file, "original");
    expect(() => checkRequest({ type: "lipsync", video, audio, motion, out: motion })).toThrow(
      /--out/,
    );
  });

  it("preserves a reference picture when it is also the output", async () => {
    const ref = join(project, "original.png");
    const sharp = await loadSharp("test");
    const original = await sharp({
      create: { width: 16, height: 16, channels: 3, background: "#ded" },
    })
      .png()
      .toBuffer();
    writeFileSync(ref, original);
    const request = vi.fn(async () =>
      json({
        data: { id: "img", status: "completed", images: [{ url: "https://files.test/new.png" }] },
      }),
    );
    vi.stubGlobal("fetch", request);
    await expect
      .soft(generate({ type: "image", prompt: "dot", references: [ref], out: ref }))
      .rejects.toThrow(/--out/);
    expect.soft(request).not.toHaveBeenCalled();
    expect(readFileSync(ref)).toEqual(original);
  });

  it.skipIf(!ffmpeg)("edits a picture from a reference, downloads it and records it", async () => {
    const ref = join(project, "ref.png");
    execFileSync(ffmpeg!, [
      "-v",
      "error",
      "-y",
      "-f",
      "lavfi",
      "-i",
      "color=c=red:s=64x36",
      "-frames:v",
      "1",
      ref,
    ]);
    const sent: { url: string; body?: Record<string, unknown> }[] = [];
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      sent.push({ url, ...(init?.body ? { body: JSON.parse(String(init.body)) } : {}) });
      if (url === "https://files.test/plate.png") return new Response(new Uint8Array([1, 2, 3]));
      return json({
        data: {
          id: "img1",
          status: "completed",
          images: [{ url: "https://files.test/plate.png" }],
        },
      });
    });
    const r = await generate({
      type: "image",
      out: join(project, "assets/plate.png"),
      prompt: "empty room",
      references: [ref],
    });
    expect(sent[0]!.body).toMatchObject({
      model: "nano-banana-2.1",
      prompt: "empty room",
      reference_images: [{ type: "base64", media_type: "image/jpeg" }],
    });
    expect(readFileSync(r.out)).toEqual(Buffer.from([1, 2, 3]));
    const ledger = readFileSync(join(project, ".media/manifest.jsonl"), "utf8");
    expect(ledger).toContain('"source":"generated"');
    expect(ledger).toContain('"references":["ref.png"]');
  });

  it("reports and records the credits HeyGen says it charged", async () => {
    vi.stubGlobal("fetch", async (url: string) =>
      url === "https://files.test/charged.png"
        ? new Response(new Uint8Array([1]))
        : json({
            data: {
              id: "img2",
              status: "completed",
              images: [{ url: "https://files.test/charged.png" }],
              charged: { amount: 41, pool: "hyperframes_credits" },
            },
          }),
    );
    const r = await generate({
      type: "image",
      out: join(project, "assets/charged.png"),
      prompt: "a charged picture",
      model: "gpt-image-2.6",
    });
    expect(r.charged_credits).toBe(41);
    expect(readFileSync(join(project, ".media/manifest.jsonl"), "utf8")).toContain(
      '"charged_credits":41',
    );
  });

  it("keeps 10% headroom under the run's credit limit for an image charged on the vendor's bill", async () => {
    const run = (limit: number) => {
      const dir = mkdtempSync(join(tmpdir(), "hf-generate-limit-"));
      writeFileSync(join(dir, "index.html"), "<html></html>");
      mkdirSync(join(dir, ".hyperframes"));
      writeFileSync(
        join(dir, ".hyperframes/credit-limit.json"),
        JSON.stringify({ credits: limit }),
      );
      const request = {
        type: "image",
        out: join(dir, "assets/limited.png"),
        prompt: "a limited picture",
        model: "gpt-image-2.6",
        aspect: "16:9",
      } as const;
      return generate(request, undefined, creditsOf(priceOf(request)) ?? undefined);
    };
    vi.stubGlobal("fetch", async (url: string) =>
      url === "https://files.test/limited.png"
        ? new Response(new Uint8Array([1]))
        : json({
            data: {
              id: "img4",
              status: "completed",
              images: [{ url: "https://files.test/limited.png" }],
            },
          }),
    );
    await expect(run(72)).rejects.toThrow(
      "about 66 credits, 73 with 10% headroom because it is charged on the vendor's bill and the run's credit limit of 72 leaves 72",
    );
    await expect(run(73)).resolves.toMatchObject({ job: "img4" });
  });

  // fails without the fix: an index.html nearer the output moved the project, so its credit limit was never read.
  it("reads the credit limit in the project the command names, whatever index.html sits nearer the output", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hf-generate-root-"));
    writeFileSync(join(dir, "index.html"), "<html></html>");
    mkdirSync(join(dir, ".hyperframes"));
    writeFileSync(join(dir, ".hyperframes/credit-limit.json"), JSON.stringify({ credits: 10 }));
    writeFileSync(join(dir, ".hyperframes/index.html"), "<html></html>");
    const request = {
      type: "image",
      out: join(dir, ".hyperframes/picked/rooted.png"),
      prompt: "a rooted picture",
      model: "gpt-image-2.6",
      aspect: "16:9",
      project: dir,
    } as const;
    const sent: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => {
      sent.push(url);
      return json({ data: { id: "img9", status: "completed", images: [] } });
    });
    await expect(
      generate(request, undefined, creditsOf(priceOf(request)) ?? undefined),
    ).rejects.toThrow("the run's credit limit of 10 leaves 10");
    expect(sent).toEqual([]);
  });

  // fails without the fix: only the project's own limit was read, so one set in the folder resolve names was skipped.
  it("applies the smallest credit limit from the project down to the output's folder", async () => {
    for (const [root, sub] of [
      [undefined, 10],
      [10, 1000],
    ]) {
      const dir = mkdtempSync(join(tmpdir(), "hf-generate-strictest-"));
      writeFileSync(join(dir, "index.html"), "<html></html>");
      const limit = (folder: string, credits: number | undefined) => {
        if (credits === undefined) return;
        mkdirSync(join(folder, ".hyperframes"), { recursive: true });
        writeFileSync(join(folder, ".hyperframes/credit-limit.json"), JSON.stringify({ credits }));
      };
      limit(dir, root);
      limit(join(dir, "scene"), sub);
      const request = {
        type: "image",
        out: join(dir, "scene/.hyperframes/made/cup.png"),
        prompt: "a cup",
        model: "gpt-image-2.6",
        aspect: "16:9",
        project: dir,
      } as const;
      const sent: string[] = [];
      vi.stubGlobal("fetch", async (url: string) => {
        sent.push(url);
        return json({ data: { id: "img9", status: "completed", images: [] } });
      });
      await expect(
        generate(request, undefined, creditsOf(priceOf(request)) ?? undefined),
      ).rejects.toThrow("the run's credit limit of 10 leaves 10");
      expect(sent).toEqual([]);
    }
  });

  it("sends a MiniMax H3 image one picture at its aspect, with no seed", async () => {
    const sent: Record<string, unknown>[] = [];
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      if (init?.body) sent.push(JSON.parse(String(init.body)));
      return url === "https://files.test/h3.png"
        ? new Response(new Uint8Array([1]))
        : json({
            data: {
              id: "img6",
              status: "completed",
              images: [{ url: "https://files.test/h3.png" }],
            },
          });
    });
    await generate({
      type: "image",
      out: join(project, "assets/h3.png"),
      prompt: "a wide desk",
      model: "minimax-h3-image-4k",
      aspect: "21:9",
    });
    expect(sent[0]).toEqual({
      model: "minimax-h3-image-4k",
      prompt: "a wide desk",
      num_images: 1,
      aspect_ratio: "21:9",
    });
  });

  it("reports no charge in HyperFrames credits for a charge to another pool", async () => {
    vi.stubGlobal("fetch", async (url: string) =>
      url === "https://files.test/api-charged.png"
        ? new Response(new Uint8Array([1]))
        : json({
            data: {
              id: "img5",
              status: "completed",
              images: [{ url: "https://files.test/api-charged.png" }],
              charged: { amount: 2.46, pool: "api_credits" },
            },
          }),
    );
    const r = await generate({
      type: "image",
      out: join(project, "assets/api-charged.png"),
      prompt: "an api-charged picture",
      model: "gpt-image-2.6",
    });
    expect(r).not.toHaveProperty("charged_credits");
  });

  it("reports no charge when HeyGen does not say one", async () => {
    vi.stubGlobal("fetch", async (url: string) =>
      url === "https://files.test/uncharged.png"
        ? new Response(new Uint8Array([1]))
        : json({
            data: {
              id: "img3",
              status: "completed",
              images: [{ url: "https://files.test/uncharged.png" }],
              charged: null,
            },
          }),
    );
    const r = await generate({
      type: "image",
      out: join(project, "assets/uncharged.png"),
      prompt: "an uncharged picture",
    });
    expect(r).not.toHaveProperty("charged_credits");
  });

  it("sends a picture with no ffmpeg on the machine, shrunk to 2048 px", async () => {
    const big = join(project, "big.png");
    const sharp = await loadSharp("test");
    await sharp({ create: { width: 3000, height: 1000, channels: 3, background: "#c33" } })
      .png()
      .toFile(big);
    const before = process.env[FFMPEG_PATH_ENV];
    process.env[FFMPEG_PATH_ENV] = join(project, "no-ffmpeg");
    const sent: Record<string, unknown>[] = [];
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      if (init?.body) sent.push(JSON.parse(String(init.body)));
      if (url === "https://files.test/big.png") return new Response(new Uint8Array([1]));
      return json({
        data: { id: "img2", status: "completed", images: [{ url: "https://files.test/big.png" }] },
      });
    });
    try {
      await generate({
        type: "image",
        out: join(project, "assets/big-out.png"),
        prompt: "p",
        references: [big],
      });
    } finally {
      if (before === undefined) delete process.env[FFMPEG_PATH_ENV];
      else process.env[FFMPEG_PATH_ENV] = before;
    }
    const [picture] = (sent[0]!.reference_images as { media_type: string; data: string }[])!;
    expect(picture!.media_type).toBe("image/jpeg");
    const { width, height, format } = await sharp(Buffer.from(picture!.data, "base64")).metadata();
    expect([format, width, height]).toEqual(["jpeg", 2048, 683]);
  });

  it.skipIf(!ffmpeg)("sends a picture sharp cannot read through ffmpeg", async () => {
    const bmp = join(project, "still.bmp");
    execFileSync(ffmpeg!, [
      ...["-v", "error", "-y", "-f", "lavfi", "-i", "color=c=blue:s=40x30", "-frames:v", "1", bmp],
    ]);
    const sent: Record<string, unknown>[] = [];
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      if (init?.body) sent.push(JSON.parse(String(init.body)));
      if (url === "https://files.test/bmp.png") return new Response(new Uint8Array([1]));
      return json({
        data: { id: "img3", status: "completed", images: [{ url: "https://files.test/bmp.png" }] },
      });
    });
    await generate({
      type: "image",
      out: join(project, "assets/bmp-out.png"),
      prompt: "p",
      references: [bmp],
    });
    const [picture] = sent[0]!.reference_images as { data: string }[];
    const sharp = await loadSharp("test");
    const { width, height, format } = await sharp(Buffer.from(picture!.data, "base64")).metadata();
    expect([format, width, height]).toEqual(["jpeg", 40, 30]);
  });

  it.skipIf(!ffmpeg)("sends pictures through ffmpeg when sharp cannot be loaded", async () => {
    answers(textured("no-sharp.mp4", "1344x768", false));
    sharpGone.on = true;
    try {
      const r = await generate({
        type: "video",
        out: join(project, "assets/no-sharp-out.mp4"),
        prompt: "p",
        firstFrame: still("no-sharp.png", "120x90"),
      });
      const { width, height } = probeVideo(r.out);
      expect([width, height]).toEqual([1024, 768]);
    } finally {
      sharpGone.on = false;
    }
  });

  it("prepares only the pictures the route sends: --avatar leaves a stale --photo alone", async () => {
    const sent: Record<string, unknown>[] = [];
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      if (init?.body) sent.push(JSON.parse(String(init.body)));
      if (url === "https://files.test/av.mp4") return new Response(new Uint8Array([1]));
      return json({
        data: { id: "av1", status: "completed", video_url: "https://files.test/av.mp4" },
      });
    });
    await settled(
      generate({
        type: "avatar",
        out: join(project, "assets/av-out.mp4"),
        avatar: "look-1",
        photo: join(project, "gone.png"),
        script: "hi",
        voice: "v1",
      }),
    );
    expect(sent[0]).toMatchObject({ type: "avatar", avatar_id: "look-1" });
  });

  it.skipIf(!ffmpeg)("re-shoots a person speaking a stretch of the original voice", async () => {
    const [face, voice] = [join(project, "face.png"), join(project, "voice.m4a")];
    execFileSync(ffmpeg!, [
      "-v",
      "error",
      "-y",
      "-f",
      "lavfi",
      "-i",
      "color=c=gray:s=36x64",
      "-frames:v",
      "1",
      face,
    ]);
    execFileSync(ffmpeg!, ["-v", "error", "-y", "-f", "lavfi", "-i", "sine=d=1", voice]);
    const guide = join(project, "guide.mp4");
    execFileSync(ffmpeg!, [
      "-v",
      "error",
      "-y",
      "-f",
      "lavfi",
      "-i",
      "testsrc2=d=1:s=180x320",
      "-c:v",
      "libx264",
      "-preset",
      "ultrafast",
      guide,
    ]);
    const sent: Record<string, unknown>[] = [];
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      if (init?.body) sent.push(JSON.parse(String(init.body)));
      if (url === "https://files.test/s.mp4") return new Response(new Uint8Array([7]));
      return json({
        data: { id: "v2", status: "completed", video_url: "https://files.test/s.mp4" },
      });
    });
    await generate({
      type: "video",
      out: join(project, "assets/presenter.mp4"),
      prompt: "talks to camera",
      references: [face],
      audio: voice,
      motion: guide,
      seconds: 8,
      aspect: "9:16",
    });
    expect(sent[0]).toMatchObject({
      mode: "reference_to_video",
      duration: 8,
      aspect_ratio: "9:16",
      reference_images: [{ media_type: "image/jpeg" }],
      reference_audio: [{ media_type: "audio/mpeg" }],
      reference_videos: [{ media_type: "video/mp4" }],
    });
    expect(readFileSync(join(project, ".media/manifest.jsonl"), "utf8")).toContain(
      '"audio":"voice.m4a"',
    );
    await expect(
      generate({ type: "video", out: "x.mp4", prompt: "p", audio: voice, firstFrame: face }),
    ).rejects.toThrow(/--first-frame cannot be used/);
  });

  /** A static sine texture (smooth fills cannot copy it), with a white bar sliding through x 30..150 when `bar`. */
  function textured(name: string, size: string, bar: boolean, seconds = 3): string {
    const path = join(project, name);
    const frames = Math.max(1, Math.round(seconds * 30));
    const slide = bar ? ",drawbox=x='30+t*40':y=100:w=20:h=30:color=white:t=fill" : "";
    execFileSync(ffmpeg!, [
      ...["-v", "error", "-y", "-f", "lavfi", "-i", `color=c=gray:s=${size}:r=30`],
      ...[
        "-vf",
        `trim=end_frame=1,geq=lum='128+100*sin(X/3)*sin(Y/3)':cb=128:cr=128,loop=loop=${frames - 1}:size=1:start=0,setpts=N/(30*TB)${slide}`,
        "-c:v",
        "libx264",
        "-preset",
        "ultrafast",
        "-pix_fmt",
        "yuv420p",
        path,
      ],
    ]);
    return path;
  }

  const answers = (file: string) => {
    const sent: Record<string, unknown>[] = [];
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      if (init?.body) sent.push(JSON.parse(String(init.body)));
      if (url === "https://files.test/r.mp4") return new Response(readFileSync(file));
      return json({
        data: { id: "r1", status: "completed", video_url: "https://files.test/r.mp4" },
      });
    });
    return sent;
  };

  it.skipIf(!ffmpeg)(
    "fills a masked box with the picture behind moving text, not a smear",
    async () => {
      const guide = textured("slide.mp4", "180x320", true);
      const sent = answers(guide);
      await generate({
        type: "video",
        out: join(project, "assets/slide-out.mp4"),
        prompt: "p",
        motion: guide,
        masks: [parseMask("30,90,120,50")],
      });
      const [video] = sent[0]!.reference_videos as { data: string }[];
      const sentClip = join(project, "slide-sent.mp4");
      writeFileSync(sentClip, Buffer.from(video!.data, "base64"));
      const box = (f: string) =>
        execFileSync(ffmpeg!, [
          ...["-v", "error", "-ss", "1.5", "-i", f, "-frames:v", "1"],
          ...["-vf", "crop=120:50:30:90,format=gray", "-f", "rawvideo", "-"],
        ]);
      const [got, clean] = [box(sentClip), box(textured("slide-clean.mp4", "180x320", false))];
      const diff = got.reduce((a, v, i) => a + Math.abs(v - clean[i]!), 0) / got.length;
      expect(diff).toBeLessThan(12);
    },
  );

  it.skipIf(!ffmpeg)(
    "fills a masked box from the current frame while the picture changes",
    async () => {
      const guide = shots("changing.mp4", [
        "color=c=0x202020:d=1.5",
        "color=c=0xc0c0c0:d=0.5",
        "color=c=0x202020:d=1.5",
      ]);
      const sent = answers(guide);
      await generate({
        type: "video",
        out: join(project, "assets/changing-out.mp4"),
        prompt: "p",
        motion: guide,
        allowCuts: true,
        masks: [parseMask("30,90,120,50,1.6-1.9")],
      });
      const [video] = sent[0]!.reference_videos as { data: string }[];
      const sentClip = join(project, "changing-sent.mp4");
      writeFileSync(sentClip, Buffer.from(video!.data, "base64"));
      const box = execFileSync(ffmpeg!, [
        ...["-v", "error", "-ss", "1.75", "-i", sentClip, "-frames:v", "1"],
        ...["-vf", "crop=120:50:30:90,format=gray", "-f", "rawvideo", "-"],
      ]);
      expect(box.reduce((a, v) => a + v, 0) / box.length).toBeGreaterThan(150);
    },
  );

  it.skipIf(!ffmpeg).each([2, 4, 6])(
    "fills a %i px wide box while the picture changes",
    async (width) => {
      const guide = shots(`narrow-${width}.mp4`, [
        "color=c=0x202020:d=1.5",
        "color=c=0xc0c0c0:d=0.5",
        "color=c=0x202020:d=1.5",
      ]);
      const sent = answers(guide);
      await generate({
        type: "video",
        out: join(project, `assets/narrow-${width}-out.mp4`),
        prompt: "p",
        motion: guide,
        allowCuts: true,
        masks: [parseMask(`20,20,${width},20,1.6-1.9`)],
      });
      expect(sent).toHaveLength(1);
    },
  );

  it.skipIf(!ffmpeg)("reads only the seconds of the guide it sends", async () => {
    const guide = join(project, "tail.mp4");
    execFileSync(ffmpeg!, [
      ...["-v", "error", "-y", "-f", "lavfi", "-i", "color=c=gray:s=180x320:r=30"],
      "-vf",
      "trim=end_frame=1,geq=lum='128+100*sin(X/3)*sin(Y/3)':cb=128:cr=128," +
        "loop=loop=479:size=1:start=0,setpts=N/(30*TB)," +
        "drawbox=x='30+t*40':y=100:w=20:h=30:color=white:t=fill," +
        "eq=brightness='if(gt(t,15),0.5,0)':eval=frame",
      ...["-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", guide],
    ]);
    const sent = answers(textured("tail-answer.mp4", "180x320", false));
    await generate({
      type: "video",
      out: join(project, "assets/tail-out.mp4"),
      prompt: "p",
      motion: guide,
      allowCuts: true,
      masks: [parseMask("30,90,120,50")],
    });
    const [video] = sent[0]!.reference_videos as { data: string }[];
    const sentClip = join(project, "tail-sent.mp4");
    writeFileSync(sentClip, Buffer.from(video!.data, "base64"));
    expect(probeVideo(sentClip).duration).toBeLessThanOrEqual(15.1);
    const box = (f: string) =>
      execFileSync(ffmpeg!, [
        ...["-v", "error", "-ss", "1.5", "-i", f, "-frames:v", "1"],
        ...["-vf", "crop=120:50:30:90,format=gray", "-f", "rawvideo", "-"],
      ]);
    const [got, clean] = [box(sentClip), box(textured("tail-clean.mp4", "180x320", false))];
    expect(got.reduce((a, v, i) => a + Math.abs(v - clean[i]!), 0) / got.length).toBeLessThan(12);
  });

  it.skipIf(!ffmpeg)("leaves no streaks in a box filled while the picture changes", async () => {
    const guide = join(project, "stripes.mp4");
    execFileSync(ffmpeg!, [
      ...["-v", "error", "-y", "-f", "lavfi", "-i", "color=c=gray:s=180x320:r=30"],
      "-vf",
      "trim=end_frame=1,geq=lum='if(lt(mod(X,40),20),220,40)':cb=128:cr=128," +
        "loop=loop=89:size=1:start=0,setpts=N/(30*TB)," +
        "eq=brightness='if(gt(t,1.5),0.2,0)':eval=frame",
      ...["-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", guide],
    ]);
    const sent = answers(textured("stripes-answer.mp4", "180x320", false));
    await generate({
      type: "video",
      out: join(project, "assets/stripes-out.mp4"),
      prompt: "p",
      motion: guide,
      allowCuts: true,
      masks: [parseMask("30,90,120,50,1.0-2.0")],
    });
    const [video] = sent[0]!.reference_videos as { data: string }[];
    const sentClip = join(project, "stripes-sent.mp4");
    writeFileSync(sentClip, Buffer.from(video!.data, "base64"));
    const gray = execFileSync(ffmpeg!, [
      ...["-v", "error", "-ss", "1.2", "-i", sentClip, "-frames:v", "1"],
      ...["-vf", "format=gray", "-f", "rawvideo", "-"],
    ]);
    expect(structureRatio(gray, 180, [30, 90, 120, 50]).inside).toBeLessThan(6);
  });

  it("reads how much the picture round a box changed, whatever moves inside it", () => {
    const [a, b] = [new Uint8Array(100 * 100).fill(50), new Uint8Array(100 * 100).fill(50)];
    for (let y = 40; y < 60; y++) for (let x = 40; x < 60; x++) b[y * 100 + x] = 200;
    expect(ringChange(a, b, 100, [40, 40, 20, 20])).toBe(0);
    expect(ringChange(a, b.fill(90), 100, [40, 40, 20, 20])).toBe(40);
  });

  it("reads a box with more edges than its surroundings as structure", () => {
    const flat = new Uint8Array(100 * 100).fill(100);
    expect(structureRatio(flat, 100, [40, 40, 20, 20])).toEqual({ inside: 0, ring: 0 });
    for (let y = 40; y < 60; y++)
      for (let x = 40; x < 60; x++) flat[y * 100 + x] = (x + y) % 2 ? 255 : 0;
    const { inside, ring } = structureRatio(flat, 100, [40, 40, 20, 20]);
    expect(inside).toBeGreaterThan(100);
    expect(inside).toBeGreaterThan(10 * ring);
  });

  it.skipIf(!ffmpeg)(
    "says so when the result still shows structure inside a masked box",
    async () => {
      const guide = textured("flatguide.mp4", "180x320", false);
      const busy = join(project, "busy.mp4");
      execFileSync(ffmpeg!, [
        ...["-v", "error", "-y", "-f", "lavfi", "-i", "color=c=gray:s=180x320:r=30"],
        ...[
          "-vf",
          "trim=end_frame=1,geq=lum='if(between(X,30,150)*between(Y,90,140),128+120*sin(X*2)*sin(Y*2),128)':cb=128:cr=128,loop=loop=29:size=1:start=0,setpts=N/(30*TB)",
        ],
        ...["-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", busy],
      ]);
      answers(busy);
      const flatMask = parseMask("30,90,120,50");
      const r = await generate({
        type: "video",
        out: join(project, "assets/busy-out.mp4"),
        prompt: "p",
        motion: guide,
        masks: [flatMask],
        aspect: "9:16",
      });
      expect(r.notes?.join(" ")).toContain("mask 30,90,120,50 still shows structure");
    },
  );

  it.skipIf(!ffmpeg)(
    "crops a 1344x768 answer to the requested 16:9, never stretches it",
    async () => {
      answers(textured("wide.mp4", "1344x768", false, 0.5));
      const r = await generate({
        type: "video",
        out: join(project, "assets/wide-out.mp4"),
        prompt: "p",
      });
      const { width, height } = probeVideo(r.out);
      expect([width, height]).toEqual([1344, 756]);
      expect(r.notes?.[0]).toBe(
        "HeyGen returned 1344x768 for 16:9; cropped to 1344x756 (centre), not stretched",
      );
    },
  );

  const canLink = (() => {
    const dir = mkdtempSync(join(tmpdir(), "hf-generate-link-"));
    try {
      symlinkSync(join(dir, "nowhere"), join(dir, "link"));
      return true;
    } catch {
      return false;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  })();

  it.skipIf(!canLink)(
    "replaces a live or dangling link at --out, never writing through it",
    async () => {
      const outside = mkdtempSync(join(tmpdir(), "hf-generate-outside-"));
      try {
        const kept = join(outside, "kept");
        writeFileSync(kept, "keep me");
        const live = join(project, "assets/linked-live.png");
        const dangling = join(project, "assets/linked-dangling.png");
        mkdirSync(join(project, "assets"), { recursive: true });
        symlinkSync(kept, live);
        symlinkSync(join(outside, "made"), dangling);
        vi.stubGlobal("fetch", async (url: string) =>
          url === "https://files.test/linked.png"
            ? new Response(new Uint8Array([7]))
            : json({
                data: {
                  id: "img-linked",
                  status: "completed",
                  images: [{ url: "https://files.test/linked.png" }],
                },
              }),
        );
        for (const out of [live, dangling]) {
          await generate({ type: "image", out, prompt: "a linked picture" });
          expect(lstatSync(out).isFile()).toBe(true);
          expect(readFileSync(out)).toEqual(Buffer.from([7]));
        }
        expect(readFileSync(kept, "utf8")).toBe("keep me");
        expect(existsSync(join(outside, "made"))).toBe(false);
      } finally {
        rmSync(outside, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(!ffmpeg || !canLink)(
    "crops past a live or dangling link at <out>.fit.mp4, never writing through it",
    async () => {
      const outside = mkdtempSync(join(tmpdir(), "hf-generate-outside-"));
      try {
        const kept = join(outside, "kept");
        writeFileSync(kept, "keep me");
        mkdirSync(join(project, "assets"), { recursive: true });
        answers(textured("wide-linked.mp4", "1344x768", false, 0.5));
        const cases = [
          [join(project, "assets/fit-live.mp4"), kept],
          [join(project, "assets/fit-dangling.mp4"), join(outside, "made")],
        ] as const;
        for (const [out, target] of cases) {
          symlinkSync(target, `${out}.fit.mp4`);
          const r = await generate({ type: "video", out, prompt: "p" });
          expect(lstatSync(r.out).isFile()).toBe(true);
          const { width, height } = probeVideo(r.out);
          expect([width, height]).toEqual([1344, 756]);
          expect(lstatSync(`${out}.fit.mp4`).isSymbolicLink()).toBe(true);
        }
        expect(readFileSync(kept, "utf8")).toBe("keep me");
        expect(existsSync(join(outside, "made"))).toBe(false);
      } finally {
        rmSync(outside, { recursive: true, force: true });
      }
    },
  );

  const still = (name: string, size: string) => {
    const path = join(project, name);
    execFileSync(ffmpeg!, [
      ...["-v", "error", "-y", "-f", "lavfi", "-i", `color=c=red:s=${size}`],
      ...["-frames:v", "1", path],
    ]);
    return path;
  };

  it.skipIf(!ffmpeg)("crops to the first frame's shape when no --aspect is passed", async () => {
    answers(textured("first-wide.mp4", "1344x768", false, 0.5));
    const r = await generate({
      type: "video",
      out: join(project, "assets/first-out.mp4"),
      prompt: "p",
      firstFrame: still("first.png", "120x90"),
    });
    const { width, height } = probeVideo(r.out);
    expect([width, height]).toEqual([1024, 768]);
  });

  it.skipIf(!ffmpeg)("keeps a portrait shot from a phone photo stored sideways", async () => {
    const first = still("phone.jpg", "160x90");
    const jpeg = readFileSync(first);
    // An Exif segment with Orientation=6: the file holds landscape pixels, the picture is portrait.
    const exif = "ffe10022457869660000" + "4d4d002a00000008000101120003000000010006000000000000";
    writeFileSync(
      first,
      Buffer.concat([jpeg.subarray(0, 2), Buffer.from(exif, "hex"), jpeg.subarray(2)]),
    );
    answers(textured("first-tall.mp4", "90x160", false));
    const r = await generate({
      type: "video",
      out: join(project, "assets/phone-out.mp4"),
      prompt: "p",
      firstFrame: first,
    });
    const { width, height } = probeVideo(r.out);
    expect([width, height]).toEqual([90, 160]);
  });

  it.skipIf(!ffmpeg)("blanks the motion clip's masked regions before sending it", async () => {
    // A guide with white letters at 40,100 over a moving picture; the mask covers them for its first 0.5 s.
    const guide = join(project, "titled.mp4");
    execFileSync(ffmpeg!, [
      ...["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=d=1:s=180x320", "-vf"],
      "drawbox=x=40:y=100:w=100:h=10:color=white:t=fill,drawbox=x=40:y=120:w=100:h=10:color=white:t=fill",
      guide,
    ]);
    const face = join(project, "face2.png");
    execFileSync(ffmpeg!, [
      ...["-v", "error", "-y", "-f", "lavfi", "-i", "color=c=gray:s=36x64", "-frames:v", "1"],
      face,
    ]);
    const sent: Record<string, unknown>[] = [];
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      if (init?.body) sent.push(JSON.parse(String(init.body)));
      if (url === "https://files.test/m.mp4") return new Response(new Uint8Array([7]));
      return json({
        data: { id: "v3", status: "completed", video_url: "https://files.test/m.mp4" },
      });
    });
    await generate({
      type: "video",
      out: join(project, "assets/masked.mp4"),
      prompt: "walks",
      references: [face],
      motion: guide,
      masks: [parseMask("30,90,120,50,0-0.5")],
    });
    const [video] = sent[0]!.reference_videos as { data: string }[];
    const sentClip = join(project, "sent.mp4");
    writeFileSync(sentClip, Buffer.from(video!.data, "base64"));
    // The letters are two white rows of bars: the largest step between neighbouring rows' brightness is their edge.
    // Filled from around, no such step is left; after 0.5 s they are back.
    const edge = (t: number) => {
      const px = execFileSync(ffmpeg!, [
        ...["-v", "error", "-ss", String(t), "-i", sentClip, "-frames:v", "1"],
        ...["-vf", "crop=100:40:40:95,format=gray", "-f", "rawvideo", "-"],
      ]);
      const rows = Array.from({ length: 40 }, (_, y) => px.subarray(y * 100, y * 100 + 100));
      const mean = rows.map((r) => r.reduce((a, v) => a + v, 0) / r.length);
      return Math.max(...mean.slice(1).map((m, y) => Math.abs(m - mean[y]!)));
    };
    expect(edge(0.2)).toBeLessThan(30);
    expect(edge(0.8)).toBeGreaterThan(60);
    expect(readFileSync(join(project, ".media/manifest.jsonl"), "utf8")).toContain(
      '"motion_masks":[[30,90,120,50,0,0.5]]',
    );
    expect(() => parseMask("30,90,120")).toThrow(/x,y,w,h/);
    const { repeated } = await import("../commands/media-use/generate.js");
    expect(
      repeated(["--mask", "1,1,2,2", "--out", "a.mp4", "--mask=3,3,4,4,0-1"], "--mask"),
    ).toEqual(["1,1,2,2", "3,3,4,4,0-1"]);
    await expect(
      generate({ type: "video", out: "x.mp4", prompt: "p", masks: [parseMask("1,1,2,2")] }),
    ).rejects.toThrow(/--mask blanks regions of the --motion clip/);
  });

  it.skipIf(!ffmpeg)("refuses a guide with a cut inside before sending anything", async () => {
    const guide = shots("two-shots.mp4", ["color=c=red:d=1", "testsrc2=d=1"]);
    const face = join(project, "face3.png");
    execFileSync(ffmpeg!, [
      ...["-v", "error", "-y", "-f", "lavfi", "-i", "color=c=gray:s=36x64", "-frames:v", "1"],
      face,
    ]);
    const fetched = vi.fn();
    vi.stubGlobal("fetch", fetched);
    const request = {
      type: "video" as const,
      out: join(project, "assets/refused.mp4"),
      prompt: "talks",
      references: [face],
      motion: guide,
    };
    await expect(generate(request)).rejects.toMatchObject({
      message: `--motion ${guide} has a cut at 1.00 s`,
      fix: "guide has a cut at 1.00 s: generate 0–1.00 s and 1.00–2.00 s as two shots, each with its own --motion clip, or pass --allow-cuts for a guide you have checked",
    });
    expect(fetched).not.toHaveBeenCalled();
    expect(existsSync(request.out)).toBe(false);
  });

  it.skipIf(!ffmpeg)("reports where HeyGen cut inside the returned shot", async () => {
    // The guide's last frame is another picture: a cut within a frame of the end is no second shot, so it is sent.
    const guide = shots("stray-frame.mp4", ["testsrc2=d=1", "color=c=blue:d=0.02"]);
    const made = shots("heygen-cut.mp4", ["testsrc2=d=1", "color=c=red:d=1"]);
    const clean = shots("heygen-clean.mp4", ["testsrc2=d=2"]);
    const face = join(project, "face4.png");
    execFileSync(ffmpeg!, [
      ...["-v", "error", "-y", "-f", "lavfi", "-i", "color=c=gray:s=36x64", "-frames:v", "1"],
      face,
    ]);
    let file = made;
    const sent: Record<string, unknown>[] = [];
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      if (init?.body) sent.push(JSON.parse(String(init.body)));
      if (url === "https://files.test/c.mp4") return new Response(readFileSync(file));
      return json({
        data: { id: `c${sent.length}`, status: "completed", video_url: "https://files.test/c.mp4" },
      });
    });
    const request = { type: "video" as const, prompt: "walks", references: [face], motion: guide };
    const cut = await generate({ ...request, out: join(project, "assets/cut.mp4") });
    expect(sent).toHaveLength(1);
    expect(cut.cuts_inside).toEqual([1]);
    expect(readFileSync(join(project, ".media/manifest.jsonl"), "utf8")).toContain(
      '"cuts_inside":[1]',
    );
    file = clean;
    const one = await generate({ ...request, out: join(project, "assets/one.mp4"), seconds: 6 });
    expect(one.cuts_inside).toEqual([]);
  });

  it.skipIf(!ffmpeg)(
    "asks for 768p whatever the source's size, as 1080p bills about twice",
    async () => {
      const guide = shots("tall.mp4", ["testsrc2=d=1"], "1080x1920");
      const sent: Record<string, unknown>[] = [];
      vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
        if (init?.body) sent.push(JSON.parse(String(init.body)));
        if (url === "https://files.test/t.mp4") return new Response(new Uint8Array([7]));
        return json({
          data: { id: "t1", status: "completed", video_url: "https://files.test/t.mp4" },
        });
      });
      const r = await generate({
        type: "video",
        out: join(project, "assets/tall.mp4"),
        prompt: "walks",
        motion: guide,
        aspect: "9:16",
      });
      expect(sent[0]).toMatchObject({ resolution: "768p", aspect_ratio: "9:16" });
      // An unreadable download is kept and its cuts reported as unknown.
      expect(r.cuts_inside).toBeNull();
      // A reference shot bills its seconds and the guide's at $0.05: 5 s and the 1 s guide.
      expect(priceOf({ type: "video", out: "a.mp4", motion: guide }).usd).toBe(0.3);
    },
  );

  it("waits for a queued shot and downloads it", async () => {
    const answers = [
      json({ data: { video_id: "v1", status: "pending" } }),
      json({ data: { id: "v1", status: "processing" } }),
      json({ data: { id: "v1", status: "completed", video_url: "https://files.test/v1.mp4" } }),
      new Response(new Uint8Array([9])),
    ];
    const urls: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => {
      urls.push(url);
      return answers.shift()!;
    });
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    const pending = generate({
      type: "video",
      out: join(project, "assets/shot.mp4"),
      prompt: "push in",
      seconds: 6,
    });
    await vi.runAllTimersAsync();
    const r = await pending;
    vi.useRealTimers();
    expect(urls.slice(0, 3)).toEqual([
      "https://api.test/v3/models/videos",
      "https://api.test/v3/models/videos/v1",
      "https://api.test/v3/models/videos/v1",
    ]);
    expect(existsSync(r.out)).toBe(true);
    expect(r.job).toBe("v1");
  });

  it("names its own price when HeyGen refuses for credits without saying how many", async () => {
    vi.stubGlobal(
      "fetch",
      async () =>
        new Response(JSON.stringify({ error: { code: "hf_usage_exhausted" } }), { status: 402 }),
    );
    const request = {
      type: "image",
      out: join(project, "assets/broke.png"),
      prompt: "a desk",
    } as const;
    await expect(
      generate(request, undefined, creditsOf(priceOf(request)) ?? undefined),
    ).rejects.toThrow("this step needs about 56");
  });

  it("prices before making", () => {
    expect(priceOf({ type: "video", out: "a.mp4", seconds: 6 }).usd).toBe(0.12);
    expect(priceOf({ type: "music", out: "a.mp3" }).usd).toBe(0.09);
    expect(
      priceOf({
        type: "image",
        out: "a.png",
        model: "gpt-image-2.6",
        aspect: "1:1",
        references: ["a", "b"],
      }).usd,
    ).toBe(0.12);
    expect(priceOf({ type: "voice", out: "a.mp3" }).usd).toBeNull();
    expect(creditsOf(priceOf({ type: "voice", out: "a.mp3", script: "今天聊黄金" }))).toBe(1);
  });

  it("prices every reference picture of a GPT Image edit, on each GPT Image model", () => {
    const edit = (model: string, references: string[]) =>
      creditsOf(priceOf({ type: "image", out: "a.png", model, aspect: "16:9", references }));
    for (const model of ["gpt-image-2.6", "gpt-image-2.6-flare"]) {
      expect(edit(model, [])).toBe(66);
      expect(edit(model, ["a"])).toBe(87);
      expect(
        edit(
          model,
          Array.from({ length: 16 }, (_, i) => `r${i}`),
        ),
      ).toBe(397);
    }
    expect(
      creditsOf(
        priceOf({ type: "image", out: "a.png", model: "nano-banana-2.1", references: ["a", "b"] }),
      ),
    ).toBe(62);
    expect(priceOf({ type: "image", out: "a.png", model: "some-new-model" }).credits).toBeNull();
  });

  it("says a GPT Image price is an estimate charged on the vendor's bill, and a Nano Banana one is not", () => {
    expect(
      priceOf({ type: "image", out: "a.png", model: "gpt-image-2.6", aspect: "16:9" }).basis,
    ).toBe(
      "gpt-image-2.6 at 16:9, about 66 credits (charged on the vendor's bill), with about $0.0125 a reference; vendor price x1.5 on an API key, x1.6545 in HyperFrames credits",
    );
    expect(priceOf({ type: "image", out: "a.png" }).basis).toBe(
      "nano-banana-2.1, $0.0336 an image and $0.00168 a reference; vendor price x1.5 on an API key, x1.6545 in HyperFrames credits",
    );
  });

  it("prices a MiniMax H3 image at 2K and 4K, with references, for an API key and a plan", () => {
    const h3 = (model: string, references: number, aspect = "16:9") =>
      priceOf({
        type: "image",
        out: "a.png",
        model,
        aspect,
        references: Array.from({ length: references }, (_, i) => `r${i}`),
      });
    // The hf_image rows: 41.3625 a 2K output, 115.815 a 4K output, 24.8175 a reference.
    expect(h3("minimax-h3-image", 0).credits).toBeCloseTo(41.3625, 6);
    expect(h3("minimax-h3-image-4k", 0).credits).toBeCloseTo(115.815, 6);
    expect(h3("minimax-h3-image", 1).credits! - h3("minimax-h3-image", 0).credits!).toBeCloseTo(
      24.8175,
      6,
    );
    expect(
      h3("minimax-h3-image-4k", 1).credits! - h3("minimax-h3-image-4k", 0).credits!,
    ).toBeCloseTo(24.8175, 6);
    const both = (p: ReturnType<typeof h3>) => [p.list, p.usd, creditsOf(p)];
    expect(both(h3("minimax-h3-image", 0))).toEqual([expect.closeTo(0.0375, 9), 0.05, 42]);
    expect(both(h3("minimax-h3-image", 2))).toEqual([expect.closeTo(0.0825, 9), 0.09, 91]);
    expect(both(h3("minimax-h3-image-4k", 0))).toEqual([expect.closeTo(0.105, 9), 0.12, 116]);
    expect(both(h3("minimax-h3-image-4k", 1))).toEqual([expect.closeTo(0.1275, 9), 0.14, 141]);
    expect(creditsOf(h3("minimax-h3-image", 16))).toBe(439);
    // One price at every aspect: H3 bills by area tier, not shape.
    expect(h3("minimax-h3-image", 0, "21:9").credits).toBe(
      h3("minimax-h3-image", 0, "1:1").credits,
    );
    expect(h3("minimax-h3-image-4k", 0, "21:9").basis).toBe(
      "minimax-h3-image-4k at 21:9, about 116 credits (charged on the vendor's bill), with about $0.015 a reference; vendor price x1.5 on an API key, x1.6545 in HyperFrames credits",
    );
    for (const model of ["minimax-h3-image", "minimax-h3-image-4k"])
      expect(isVendorPriced({ type: "image", out: "a.png", model })).toBe(true);
  });

  it("prices every image model at its hf_image row for a plan and 1.5x its vendor price for an API key", () => {
    const image = (model: string, aspect: string, references = 0) =>
      priceOf({
        type: "image",
        out: "a.png",
        model,
        aspect,
        references: Array.from({ length: references }, (_, i) => `r${i}`),
      });
    const rows: [string, string, number][] = [
      ["gpt-image-2.6", "1:1", 87.15906],
      ["gpt-image-2.6-flare", "16:9", 65.5182],
      ["gpt-image-2.6", "4:3", 59.76054],
      ["nano-banana-2.1", "3:2", 55.5912],
    ];
    for (const [model, aspect, row] of rows)
      expect(image(model, aspect).credits).toBeCloseTo(row, 6);
    expect(
      image("gpt-image-2.6", "16:9", 1).credits! - image("gpt-image-2.6", "16:9").credits!,
    ).toBeCloseTo(20.68125, 6);
    expect(
      image("nano-banana-2.1", "1:1", 1).credits! - image("nano-banana-2.1", "1:1").credits!,
    ).toBeCloseTo(2.77956, 6);
    expect(image("gpt-image-2.6", "16:9").list).toBeCloseTo(0.0594, 9);
    expect(image("gpt-image-2.6", "16:9").usd).toBe(0.07);
    expect(image("nano-banana-2.1", "16:9", 2).list).toBeCloseTo((0.0336 + 2 * 0.00168) * 1.5, 9);
  });

  it("refuses an aspect ratio or a reference count the model does not take", () => {
    const check =
      (model: string, aspect?: string, references = 0) =>
      () =>
        checkRequest({
          type: "image",
          out: join(project, "assets/limits.png"),
          prompt: "a desk",
          model,
          ...(aspect ? { aspect } : {}),
          references: Array.from({ length: references }, (_, i) =>
            join(project, `missing-${i}.png`),
          ),
        });
    for (const model of ["minimax-h3-image", "minimax-h3-image-4k"]) {
      for (const aspect of ["1:1", "16:9", "9:16", "4:3", "3:4", "21:9"])
        expect(check(model, aspect)).not.toThrow();
      expect(check(model, "3:2")).toThrow(`${model} does not make 3:2`);
      expect(check(model, undefined, 17)).toThrow(
        `${model} takes at most 16 --reference pictures, not 17`,
      );
      expect(check(model, undefined, 16)).toThrow("no file at");
    }
    expect(check("gpt-image-2.6", "21:9")).toThrow("gpt-image-2.6 does not make 21:9");
    expect(check("nano-banana-2.1", "21:9")).not.toThrow();
    expect(check("nano-banana-2.1", undefined, 15)).toThrow("at most 14 --reference pictures");
    expect(check("nano-banana-2")).toThrow("nano-banana-2 is no longer offered here");
    expect(check("gpt-image-2.5", "16:9")).toThrow("gpt-image-2.5 is no longer offered here");
    // An image model this build does not know is refused with the ones it does, before anything is sent.
    const known =
      "--model nano-banana-2.1|gpt-image-2.6|gpt-image-2.6-flare|minimax-h3-image|minimax-h3-image-4k";
    for (const model of ["dall-e-9", "constructor", "toString", "__proto__", "hasOwnProperty"]) {
      expect(check(model, "7:5")).toThrow(`--model ${model} is not an image model here`);
      expect(() => checkRequest({ type: "image", out: "a.png", prompt: "p", model })).toThrow(
        expect.objectContaining({ fix: known }),
      );
    }
  });

  it("prices only a request the real call would accept", () => {
    // --plan runs the same checks as the real call, so it never prices a request the call would refuse.
    const [plate, voice] = [join(project, "plate.png"), join(project, "voice.m4a")];
    writeFileSync(plate, "");
    writeFileSync(voice, "");
    const shot = { type: "video" as const, out: "a.mp4", references: [plate], audio: voice };
    expect(() => checkRequest(shot)).toThrow("--prompt is required for this type");
    expect(() =>
      checkRequest({ ...shot, prompt: "x", audio: join(project, "missing.m4a") }),
    ).toThrow("no file at");
    expect(() => checkRequest({ ...shot, prompt: "she talks to the camera" })).not.toThrow();
    expect(() => checkRequest({ ...shot, prompt: "x", firstFrame: "f.png" })).toThrow(
      "--first-frame cannot be used",
    );
    expect(() => checkRequest({ ...shot, prompt: "x", out: "a.png" })).toThrow(
      "--out a.png does not fit a video",
    );
    expect(() => checkRequest({ ...shot, prompt: "x", masks: [parseMask("1,1,2,2")] })).toThrow(
      "--mask blanks regions of the --motion clip",
    );
  });

  it.skipIf(!ffmpeg)("redoes a shot's mouth to the exact voice", async () => {
    const video = shots("lips-shot.mp4", ["color=c=red:d=2"]);
    const audio = join(project, "lips-voice.mp3");
    writeFileSync(audio, "voice");
    const sent: { url: string; body?: Record<string, unknown> }[] = [];
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      sent.push({ url, ...(init?.body ? { body: JSON.parse(String(init.body)) } : {}) });
      if (url === "https://files.test/lips.mp4") return new Response(new Uint8Array([1, 2, 3]));
      if (init?.method === "POST") return json({ data: { lipsync_id: "lip1" } });
      return json({
        data: { id: "lip1", status: "completed", video_url: "https://files.test/lips.mp4" },
      });
    });
    const out = join(project, "lips-out.mp4");
    const request = { type: "lipsync" as const, video, audio, out };
    const made = await settled(generate(request));
    expect(made.job).toBe("lip1");
    expect(sent[0]!.url).toBe("https://api.test/v3/lipsyncs");
    expect(sent[0]!.body).toMatchObject({
      video: { type: "asset_id", asset_id: "asset-lips-shot.mp4" },
      audio: { type: "asset_id", asset_id: "asset-lips-voice.mp3" },
      mode: "speed",
      enable_dynamic_duration: false,
    });
    expect(sent[1]!.url).toBe("https://api.test/v3/lipsyncs/lip1");
    expect(existsSync(out)).toBe(true);
    expect(creditsOf(priceOf(request))).toBe(14);
    expect(() => checkRequest({ type: "lipsync", audio, out })).toThrow("--video");
  });

  it.skipIf(!ffmpeg)("remuxes only a file with streams beyond picture and sound, by copy", () => {
    expect(strayStreamRemux("in.mp4", ["video", "audio"])).toBeUndefined();
    expect(strayStreamRemux("in.mp4", ["video"])).toBeUndefined();
    for (const types of [
      ["video", "audio", "subtitle"],
      ["video", "data"],
    ]) {
      const args = strayStreamRemux("in.mp4", types)!;
      expect(args.join(" ")).toMatch(/-i in\.mp4 -map 0:v -map 0:a\? -c copy$/);
      expect(args).not.toContain("-c:v");
      expect(args).not.toContain("-vf");
    }
  });

  it.skipIf(!ffmpeg)("drops the empty subtitle stream HeyGen adds to a lipsync", async () => {
    const srt = join(project, "empty.srt");
    writeFileSync(srt, "1\n00:00:00,000 --> 00:00:00,001\n \n");
    const served = join(project, "lips-served.mp4");
    execFileSync(ffmpeg!, [
      ...["-v", "error", "-y", "-f", "lavfi", "-i", "color=c=red:s=64x64:r=25:d=2"],
      ...["-f", "lavfi", "-i", "sine=d=2", "-i", srt],
      ...["-map", "0", "-map", "1", "-map", "2", "-c:v", "libx264", "-c:a", "aac"],
      ...["-c:s", "mov_text", "-pix_fmt", "yuv420p", served],
    ]);
    expect(streamTypes(served)).toEqual(["video", "audio", "subtitle"]);
    const video = shots("lips-sub-shot.mp4", ["color=c=red:d=2"]);
    const audio = join(project, "lips-sub-voice.mp3");
    writeFileSync(audio, "voice");
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      if (url === "https://files.test/lips-sub.mp4") return new Response(readFileSync(served));
      if (init?.method === "POST") return json({ data: { lipsync_id: "lip2" } });
      return json({
        data: { id: "lip2", status: "completed", video_url: "https://files.test/lips-sub.mp4" },
      });
    });
    const made = await settled(
      generate({ type: "lipsync", video, audio, out: join(project, "assets/lips-sub-out.mp4") }),
    );
    expect(streamTypes(made.out)).toEqual(["video", "audio"]);
    expect(made.notes).toEqual([
      "dropped 1 subtitle stream HeyGen added; picture and sound copied as they were",
    ]);
    expect(probeVideo(made.out).duration).toBeCloseTo(probeVideo(served).duration, 2);
    expect(probeVideo(made.out).codec).toBe("h264");
    // Nothing to drop: the file is left alone; an unreadable download is not this step's to report.
    expect(dropStrayStreams(made.out)).toBeUndefined();
    const junk = join(project, "junk.mp4");
    writeFileSync(junk, new Uint8Array([1, 2, 3]));
    expect(dropStrayStreams(junk)).toBeUndefined();
  });

  it.skipIf(!ffmpeg)("cuts out a WebM or MOV shot as video, with its key in the body", async () => {
    const posts: Record<string, unknown>[] = [];
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      if (url === "https://files.test/fg.webm") return new Response(new Uint8Array([1, 2, 3]));
      if (init?.method === "POST") posts.push(JSON.parse(String(init.body)));
      return json({
        data: {
          id: "bg1",
          status: "completed",
          layers: { foreground: "https://files.test/fg.webm" },
        },
      });
    });
    uploads.length = 0;
    for (const ext of ["webm", "mov"]) {
      const video = join(project, `cut-shot.${ext}`);
      execFileSync(ffmpeg!, [
        "-v",
        "error",
        "-y",
        "-f",
        "lavfi",
        "-i",
        "color=c=red:s=64x36:d=1",
        video,
      ]);
      const out = join(project, `cut-${ext}.webm`);
      await generate({ type: "cutout", video, out });
      await generate({ type: "cutout", video, out });
    }
    expect(uploads.map((u) => u.contentType)).toEqual([
      "video/webm",
      "video/webm",
      "video/quicktime",
      "video/quicktime",
    ]);
    // the route dedupes on the body's request_id alone, so a re-run must send the same one
    const ids = posts.map((p) => p.request_id);
    expect(ids[0]).toMatch(/\S/);
    expect(ids[1]).toBe(ids[0]);
    expect(ids[2]).toBe(ids[3]);
    expect(ids[2]).not.toBe(ids[0]);
  });

  it.skipIf(!ffmpeg)("speaks a finished voice as it is, from a photo or a look", async () => {
    const photo = join(project, "avatar-photo.png");
    execFileSync(ffmpeg!, [
      ...["-v", "error", "-y", "-f", "lavfi", "-i", "color=c=red:s=64x36"],
      ...["-frames:v", "1", photo],
    ]);
    const audio = join(project, "avatar-voice.wav");
    execFileSync(ffmpeg!, [
      ...["-v", "error", "-y", "-f", "lavfi", "-i", "sine=frequency=440:duration=6", audio],
    ]);
    const sent: Record<string, unknown>[] = [];
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      if (url === "https://files.test/a.mp4") return new Response(new Uint8Array([1]));
      if (init?.body) sent.push(JSON.parse(String(init.body)));
      return json({
        data: { id: "v1", status: "completed", video_url: "https://files.test/a.mp4" },
      });
    });
    const out = join(project, "avatar-out.mp4");
    await generate({ type: "avatar", photo, audio, prompt: "talks with both hands", out });
    await generate({ type: "avatar", avatar: "look1", audio, out });
    await generate({ type: "avatar", photo, audio, model: "heygen-avatar-6-turbo", out });
    await generate({ type: "avatar", photo, audio, model: "avatar_iv", out });
    expect(sent[0]).toMatchObject({ engine: { type: "heygen-avatar-6" } });
    expect(sent[3]).not.toHaveProperty("engine");
    expect(sent[2]).toMatchObject({ type: "image", engine: { type: "heygen-avatar-6-turbo" } });
    expect(sent[0]).toMatchObject({
      type: "image",
      audio_asset_id: "asset-avatar-voice.wav",
      motion_prompt: "talks with both hands",
    });
    expect(sent[0]).not.toHaveProperty("script");
    expect(sent[1]).toMatchObject({ type: "avatar", avatar_id: "look1" });
    expect(creditsOf(priceOf({ type: "avatar", photo, audio, out }))).toBe(300);
    expect(creditsOf(priceOf({ type: "avatar", photo, audio, model: "avatar_iv", out }))).toBe(116);
    expect(() => checkRequest({ type: "avatar", photo, out })).toThrow("--script");
  });

  it("renders a look on Avatar 6 by default, with its motion prompt", async () => {
    const sent: Record<string, unknown>[] = [];
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      if (init?.body) sent.push(JSON.parse(String(init.body)));
      if (url === "https://files.test/a6.mp4") return new Response(new Uint8Array([1]));
      return json({
        data: { id: "a6", status: "completed", video_url: "https://files.test/a6.mp4" },
      });
    });
    const look = { type: "avatar", avatar: "look-6", script: "hi there", voice: "v1" } as const;
    const prompt = "warm, small open-hand gestures";
    await settled(
      generate({
        ...look,
        prompt,
        out: join(project, "assets/a6-pro.mp4"),
      }),
    );
    await settled(
      generate({
        ...look,
        model: "heygen-avatar-6-turbo",
        out: join(project, "assets/a6-turbo.mp4"),
      }),
    );
    await settled(
      generate({ ...look, prompt, model: "avatar_iv", out: join(project, "assets/a6-iv.mp4") }),
    );
    expect(sent[0]).toMatchObject({
      type: "avatar",
      avatar_id: "look-6",
      engine: { type: "heygen-avatar-6" },
      motion_prompt: prompt,
      resolution: "1080p",
    });
    expect(sent[1]).toMatchObject({ engine: { type: "heygen-avatar-6-turbo" } });
    expect(sent[2]).toMatchObject({ type: "avatar", avatar_id: "look-6" });
    expect(sent[2]).not.toHaveProperty("engine");
    expect(sent[2]).not.toHaveProperty("motion_prompt");
  });

  it("sends an avatar to Avatar 6 unless --model names another engine, and names the engines it takes", () => {
    expect(avatarModel({})).toBe("heygen-avatar-6");
    expect(avatarModel({ model: "avatar_iv" })).toBe("avatar_iv");
    expect(avatarModel({ model: "heygen-avatar-6" })).toBe("heygen-avatar-6");
    expect(() => avatarModel({ model: "avatar_v" })).toThrow("not an avatar engine");
  });

  it("turns HeyGen's 404 on an Avatar 6 render into the Avatar IV rerun", () => {
    const look: GenerateRequest = {
      type: "avatar",
      avatar: "look-6",
      model: "heygen-avatar-6",
      out: "a.mp4",
    };
    const notFound = Object.assign(new Fix("HeyGen 404", "fix the request"), { status: 404 });
    expect(avatar6Refusal(look, notFound)?.fix).toBe("run the same command with --model avatar_iv");
    const photo = {
      type: "avatar",
      photo: "p.png",
      model: "heygen-avatar-6",
      out: "a.mp4",
    } as const;
    expect(avatar6Refusal(photo, notFound)).toBeInstanceOf(Fix);
    expect(avatar6Refusal({ ...look, model: "avatar_iv" }, notFound)).toBeUndefined();
    const named = Object.assign(new Fix("HeyGen 404 avatar_not_found", "fix the request"), {
      status: 404,
      code: "avatar_not_found",
    });
    expect(avatar6Refusal(look, named)).toBeUndefined();
    for (const code of ["voice_not_found", "asset_not_found"])
      expect(avatar6Refusal(look, Object.assign(named, { code }))).toBeUndefined();
    expect(avatar6Refusal(look, Object.assign(notFound, { status: 402 }))).toBeUndefined();
  });

  it("keeps HeyGen's own words for a look id it does not know, on Avatar 6 too", async () => {
    vi.stubGlobal(
      "fetch",
      async () =>
        new Response(
          JSON.stringify({
            error: { code: "avatar_not_found", message: "Avatar not found: typo" },
          }),
          { status: 404 },
        ),
    );
    await expect(
      generate({
        type: "avatar",
        avatar: "typo",
        model: "heygen-avatar-6",
        script: "hi",
        voice: "v1",
        out: join(project, "assets/typo.mp4"),
      }),
    ).rejects.toThrow("Avatar not found: typo");
  });

  describe("a 404 on an Avatar 6 render", () => {
    const refused = () =>
      new Response(JSON.stringify({ error: { code: "not_found", message: "Not found" } }), {
        status: 404,
      });
    const render = (model: string, start: () => Response, keys: (string | null)[] = []) => {
      vi.stubGlobal("fetch", async (_url: string, init?: RequestInit) => {
        if (init?.method !== "POST") return refused();
        keys.push(new Headers(init.headers).get("idempotency-key"));
        return start();
      });
      const look = { type: "avatar", avatar: "look-6", script: "hi", voice: "v1" } as const;
      const out = join(project, "assets/a6-404.mp4");
      return settled(generate({ ...look, model, out }).catch((err: unknown) => err));
    };
    beforeEach(() => {
      vi.stubEnv("HYPERFRAMES_CONFIG_DIR", mkdtempSync(join(tmpdir(), "hf-a6-404-test-")));
    });

    it.each(["heygen-avatar-6", "heygen-avatar-6-turbo"])(
      "never says a started %s job was not charged, and a re-run resumes it",
      async (model) => {
        const keys: (string | null)[] = [];
        const started = () => json({ data: { video_id: "v1", status: "pending" } });
        const err = await render(model, started, keys);
        expect(err).toBeInstanceOf(Fix);
        expect(`${err}`).toContain("v1");
        expect(`${err}`).not.toContain("nothing was charged");
        expect((err as Fix).fix).toContain("run the same command again");
        await render(model, started, keys);
        expect(keys).toEqual([expect.any(String), keys[0]]);
      },
    );

    it.each(["heygen-avatar-6", "heygen-avatar-6-turbo"])(
      "says a %s job refused at its start was not charged, and to use Avatar IV",
      async (model) => {
        const err = await render(model, refused);
        expect(`${err}`).toContain("nothing was charged");
        expect((err as Fix).fix).toBe("run the same command with --model avatar_iv");
      },
    );
  });

  it("prices a Chinese, Japanese or Korean script by its syllables, not by its spaces", () => {
    const look = {
      type: "avatar",
      avatar: "look-6",
      out: "a.mp4",
      model: "heygen-avatar-6",
    } as const;
    const zh = "今天我们来聊一聊黄金价格为什么一直上涨。".repeat(3).slice(0, 50);
    const ja = "きょうはきんのかかくについてはなします。".repeat(3).slice(0, 50);
    const ko = "오늘은 금값이 왜 계속 오르는지 이야기해 볼게요";
    const zhPrice = priceOf({ ...look, script: zh });
    expect(creditsOf(zhPrice)).toBe(450);
    expect(zhPrice.basis).toContain("about 9 s from 48 syllables");
    expect(creditsOf(priceOf({ ...look, script: ja }))).toBe(450);
    const longMarks = priceOf({ ...look, script: "スーパーのコーヒー" });
    expect(longMarks.basis).toContain("about 1 s from 9 syllables");
    expect(creditsOf(longMarks)).toBe(50);
    expect(priceOf({ ...look, script: `${ko} OK` }).basis).toContain(
      "from 1 words and 20 syllables",
    );
    expect(creditsOf(priceOf({ type: "voice", out: "a.mp3", script: ko }))).toBe(5);
  });

  it("prices an avatar at the engine it sends", () => {
    const script = Array.from({ length: 30 }, () => "word").join(" ");
    const look = { type: "avatar", avatar: "look-6", out: "a.mp4", script } as const;
    const pro = priceOf({ ...look, model: "heygen-avatar-6" });
    expect(creditsOf(pro)).toBe(750);
    expect(pro.list).toBeCloseTo(1.5);
    expect(creditsOf(priceOf({ ...look, model: "heygen-avatar-6-turbo" }))).toBe(375);
    const photo = { type: "avatar", photo: "p.png", out: "a.mp4", script } as const;
    expect(priceOf({ ...photo, model: "heygen-avatar-6-turbo" }).list).toBeCloseTo(0.75);
    expect(priceOf(photo).list).toBeCloseTo(1.5);
    expect(creditsOf(priceOf(look))).toBe(750);
    const older = priceOf({ ...look, model: "avatar_iv" });
    expect(creditsOf(older)).toBe(604);
    expect(older.list).toBeCloseTo(1.2075);
  });

  it("prices an avatar on the plan's avatar rows, not its API price", () => {
    const script = Array.from({ length: 30 }, () => "word").join(" ");
    const avatar = priceOf({ type: "avatar", out: "a.mp4", script, model: "avatar_iv" });
    expect(creditsOf(avatar)).toBe(289);
    expect(avatar.list).toBeCloseTo(0.5775);
    expect(() => checkLimit(creditsOf(avatar), 300)).not.toThrow();
  });

  it("charges a reference shot's pictures after the first two", () => {
    const shot = (pictures: number) => ({
      type: "video" as const,
      out: "a.mp4",
      seconds: 5,
      references: Array.from({ length: pictures }, (_, i) => `${i}.png`),
    });
    const credits = [1, 2, 3, 9].map((n) => creditsOf(priceOf(shot(n))));
    expect(credits).toEqual([250, 250, 270, 390]);
    expect(priceOf(shot(9)).list).toBeCloseTo(0.39);
    expect(() => checkLimit(credits[3]!, 380)).toThrow("about 390 credits, over --max-credits 380");
    expect(() => checkLimit(credits[3]!, 390)).not.toThrow();
  });

  it("keeps a call under the person's credit limit, or refuses it before sending", () => {
    const shot = creditsOf(priceOf({ type: "video", out: "a.mp4", seconds: 6 }));
    expect(shot).toBe(108);
    expect(creditsOf(priceOf({ type: "image", out: "a.png" }))).toBe(56);
    expect(() => checkLimit(shot, 108)).not.toThrow();
    expect(() => checkLimit(shot, 30)).toThrow("about 108 credits, over --max-credits 30");
    expect(() => checkLimit(null, 30)).toThrow("cannot be priced ahead");
    expect(() => checkLimit(null, undefined)).not.toThrow();
  });

  it("keeps 10% headroom under the limit for an image charged on the vendor's bill", () => {
    const limited = (request: GenerateRequest, limit: number) => () =>
      checkLimit(creditsOf(priceOf(request)), limit, isVendorPriced(request));
    const gpt = { type: "image", out: "a.png", model: "gpt-image-2.6", aspect: "16:9" } as const;
    expect(creditsOf(priceOf(gpt))).toBe(66);
    expect(limited(gpt, 66)).toThrow(
      "about 66 credits, 73 with 10% headroom because it is charged on the vendor's bill, over --max-credits 66",
    );
    expect(limited(gpt, 72)).toThrow("73 with 10% headroom");
    expect(limited(gpt, 73)).not.toThrow();
    const nano = { type: "image", out: "a.png", model: "nano-banana-2.1" } as const;
    expect(isVendorPriced(nano)).toBe(false);
    expect(limited(nano, 56)).not.toThrow();
  });
});

describe("each route through the generated client", () => {
  // Keys an earlier refusal in this file marked failed would move this file's keys on.
  beforeEach(() => {
    vi.stubEnv("HYPERFRAMES_CONFIG_DIR", mkdtempSync(join(tmpdir(), "hf-route-test-")));
  });
  const file = "https://files.test/route-result";
  const routes = [
    { type: "image", path: "/v3/images", ext: "png", done: { images: [{ url: file }] } },
    { type: "video", path: "/v3/models/videos", ext: "mp4", done: { video_url: file } },
    { type: "avatar", path: "/v3/videos", ext: "mp4", done: { video_url: file } },
    { type: "voice", path: "/v3/voices/speech", ext: "mp3", done: { audio_url: file } },
    { type: "music", path: "/v3/audio/music", ext: "mp3", done: { audio_url: file } },
  ] as const;
  const request = (type: GenerateRequest["type"], ext: string): GenerateRequest => {
    const photo = join(project, "route-photo.png");
    if (type === "avatar")
      execFileSync(ffmpeg!, [
        ...["-v", "error", "-y", "-f", "lavfi", "-i", "color=c=red:s=64x64"],
        ...["-frames:v", "1", photo],
      ]);
    return {
      type,
      out: join(project, `assets/route-${type}.${ext}`),
      prompt: "a desk",
      script: "Hello",
      voice: "c".repeat(32),
      ...(type === "avatar" ? { photo } : {}),
    };
  };

  for (const { type, path, ext, done } of routes) {
    const polled = type !== "voice";
    it.skipIf(!ffmpeg && type === "avatar")(
      `${type}: posts ${path}${polled ? ", keyed, and polls it to completion" : " once, unkeyed"}`,
      async () => {
        const calls: { url: string; method?: string; key: string | null; body?: unknown }[] = [];
        const answers = polled
          ? [
              json({ data: { id: "j/1", status: "pending" } }),
              json({ data: { id: "j/1", status: "completed", ...done } }),
            ]
          : [json({ data: { ...done, duration: 1 } })];
        vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
          calls.push({
            url,
            method: init?.method,
            key: new Headers(init?.headers).get("Idempotency-Key"),
            ...(init?.body ? { body: JSON.parse(String(init.body)) } : {}),
          });
          if (url === file) return new Response(new Uint8Array([1]));
          return answers.shift()!;
        });
        const r = await settled(generate(request(type, ext)));
        const [post, ...rest] = calls;
        expect(post).toMatchObject({ url: `https://api.test${path}`, method: "POST" });
        expect(post!.key).toEqual(polled ? expect.stringMatching(/^hf-[0-9a-f]{40}$/) : null);
        expect(post!.body).toBeTypeOf("object");
        expect(rest.map((c) => [c.url, c.method])).toEqual([
          ...(polled ? [[`https://api.test${path}/j%2F1`, "GET"]] : []),
          [file, undefined],
        ]);
        expect(r).toMatchObject({ route: path, job: polled ? "j/1" : "" });
        expect(r).not.toHaveProperty("charged_credits");
      },
    );

    it.skipIf(!ffmpeg && type === "avatar")(`${type}: says what a refusal needs`, async () => {
      vi.stubGlobal(
        "fetch",
        async () =>
          new Response(JSON.stringify({ error: { code: "hf_usage_exhausted" } }), { status: 402 }),
      );
      await expect(generate(request(type, ext))).rejects.toThrow("out of HyperFrames credits");
    });
  }
});

describe("foldShort", () => {
  it("folds a piece of a few frames into its neighbour", () => {
    expect(foldShort([4, 4.1, 8], 10)).toEqual([4.1, 8]);
    expect(foldShort([0.1, 5], 10)).toEqual([5]);
    expect(foldShort([5, 9.9], 10)).toEqual([5]);
    expect(foldShort([2, 2.05, 2.1, 6], 10)).toEqual([2.1, 6]);
  });

  it("keeps a real cut near the guide's edge, which would land inside a paid shot", () => {
    expect(foldShort([5, 9.7], 10)).toEqual([5, 9.7]);
    expect(foldShort([0.3], 10)).toEqual([0.3]);
  });
});

describe("pickVoice", () => {
  const voice = (id: string, name: string, language?: string) => ({
    voice_id: id.repeat(32),
    name,
    gender: "female",
    language,
  });
  let catalog = [voice("a", "Lin"), voice("b", "Wei")];
  const asked: string[] = [];
  const posts: { key: string | null; body: Record<string, unknown> }[] = [];
  /** Voices GET /v3/voices/{id} knows besides the catalog: a clone's id need not be 32 hex digits. */
  const clones = [
    { voice_id: "07OseBdM0E3mvMIZmrdV", name: "Expert Educator", language: "English" },
  ];
  /** GET /v3/voices/{id}: a catalog voice or a clone, else HeyGen's 404. */
  const voiceById = (url: string, init?: RequestInit): Response | undefined => {
    const one = /\/v3\/voices\/([^/?]+)$/.exec(url)?.[1];
    if (!one || one === "speech" || init?.method) return undefined;
    const id = decodeURIComponent(one);
    const found = [...catalog, ...clones].find((v) => v.voice_id === id);
    return found
      ? json({ data: { name: found.name, language: found.language, gender: "female" } })
      : new Response(JSON.stringify({ error: { code: "voice_not_found" } }), { status: 404 });
  };
  const recordPost = (init?: RequestInit) => {
    if (init?.method !== "POST") return;
    const key = new Headers(init.headers).get("Idempotency-Key");
    posts.push({ key, body: JSON.parse(String(init.body)) });
  };
  const heygen = () =>
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      asked.push(url);
      if (url.includes("/v3/voices?")) return json({ data: catalog });
      const byId = voiceById(url, init);
      if (byId) return byId;
      if (url === "https://files.test/vo.mp3") return new Response(new Uint8Array([1]));
      recordPost(init);
      // Speech answers in the request; a video is a job to poll.
      if (url.endsWith("/v3/voices/speech"))
        return json({ data: { audio_url: "https://files.test/vo.mp3", duration: 1 } });
      return json({ data: { id: "j1", status: "pending" } });
    });
  afterEach(() => {
    vi.useRealTimers();
    account.scope = "acct";
    catalog = [voice("a", "Lin"), voice("b", "Wei")];
    asked.length = 0;
    posts.length = 0;
  });

  /** A project of its own, so no earlier test's pick is kept for it. */
  const fresh = () => {
    const dir = mkdtempSync(join(tmpdir(), "hf-voice-pick-"));
    writeFileSync(join(dir, "index.html"), "<html></html>");
    return dir;
  };
  const ledger = (dir: string) => join(dir, ".hyperframes", "heygen-jobs.jsonl");

  it("looks a voice id up with HeyGen and takes it as given, whatever its shape", async () => {
    heygen();
    catalog = [voice("c", "Cleo", "English")];
    const r = { type: "voice" as const, out: "vo.mp3", voice: "c".repeat(32) };
    expect(await pickVoice(r)).toMatchObject({ voice_id: "c".repeat(32), name: "Cleo" });
    expect(asked).toEqual([`https://api.test/v3/voices/${"c".repeat(32)}`]);
    // An id that is not 32 hex digits (a clone's, or an avatar's default voice) is still an id, never a language.
    const clone = { type: "avatar" as const, out: "a.mp4", voice: "07OseBdM0E3mvMIZmrdV" };
    expect(await pickVoice(clone)).toEqual({
      voice_id: "07OseBdM0E3mvMIZmrdV",
      name: "Expert Educator",
      language: "English",
      gender: "female",
    });
    expect(asked.some((u) => u.includes("/v3/voices?"))).toBe(false);
  });

  it("refuses a --voice that is neither a language nor a voice, instead of picking another one", async () => {
    heygen();
    for (const spelled of ["0123456789abcdef0123456789abcdef", "Annie - Lifelike", "Englsh"]) {
      const r = { type: "voice" as const, out: join(fresh(), "vo.mp3"), voice: spelled };
      await expect(pickVoice(r)).rejects.toMatchObject({
        message: `--voice ${spelled} is neither a language nor a HeyGen voice this account can use; nothing was charged`,
        fix: expect.stringContaining("npx hyperframes media-use voices"),
      });
    }
    expect(asked.some((u) => u.includes("/v3/voices?"))).toBe(false);
    expect(posts).toEqual([]);
  });

  it("picks HeyGen's first public voice for a language, and says it picked it", async () => {
    heygen();
    // A project of its own: a voice kept for Chinese by another test in the shared one would be read back.
    const r = { type: "voice" as const, out: join(fresh(), "a.mp3"), voice: "Chinese" };
    const picked = await pickVoice(r);
    expect(picked.name).toBe("Lin");
    expect(picked.picked).toContain("the first public Chinese voice HeyGen listed");
    expect(asked[0]).toBe("https://api.test/v3/voices?type=public&language=Chinese&limit=1");
  });

  it("keeps one pick per language in a project, whatever else the request says", async () => {
    heygen();
    const dir = fresh();
    const first = {
      type: "voice" as const,
      out: join(dir, "a.mp3"),
      voice: "Chinese",
      script: "一",
    };
    expect((await pickVoice(first)).name).toBe("Lin");
    catalog = [voice("b", "Wei"), voice("a", "Lin")];
    const other = { ...first, out: join(dir, "b.mp3"), voice: "zh", script: "二" };
    expect((await pickVoice(other)).name).toBe("Lin");
    expect(asked.filter((u) => u.includes("/v3/voices?"))).toHaveLength(1);
  });

  // fails without the fix: the pick was read from the folder of the nearest index.html, not the named project.
  it("reads back the voice kept in the project the command names, past an index.html nearer the output", async () => {
    heygen();
    const dir = fresh();
    mkdirSync(join(dir, "scene"));
    writeFileSync(join(dir, "scene/index.html"), "<html></html>");
    const atRoot = { type: "voice" as const, out: join(dir, "a.mp3"), voice: "Chinese" };
    expect((await pickVoice(atRoot)).name).toBe("Lin");
    catalog = [voice("b", "Wei"), voice("a", "Lin")];
    const nested = { ...atRoot, out: join(dir, "scene/b.mp3"), project: dir };
    expect((await pickVoice(nested)).picked).toContain("picked earlier for --voice Chinese");
    expect(asked.filter((u) => u.includes("/v3/voices?"))).toHaveLength(1);
  });

  it("writes no pick with keep: false (--plan), and reads one already kept", async () => {
    heygen();
    const dir = fresh();
    const r = { type: "voice" as const, out: join(dir, "a.mp3"), voice: "Chinese" };
    expect((await pickVoice(r, { keep: false })).name).toBe("Lin");
    expect(existsSync(ledger(dir))).toBe(false);
    await pickVoice(r);
    expect(readFileSync(ledger(dir), "utf8")).toContain("voice_pick");
    catalog = [voice("b", "Wei"), voice("a", "Lin")];
    expect((await pickVoice(r, { keep: false })).name).toBe("Lin");
    expect(readFileSync(ledger(dir), "utf8").trim().split("\n")).toHaveLength(1);
  });

  it("picks from HeyGen whatever voice_pick rows the project's job log holds, and reads past a line that is not JSON", async () => {
    heygen();
    const dir = fresh();
    const sameKey = idempotencyKey("voice-pick", ["voice", "chinese", "acct"]);
    const logged = { voice_id: "f".repeat(32), name: "Logged clone" };
    mkdirSync(join(dir, ".hyperframes"));
    writeFileSync(
      ledger(dir),
      `{not json\n${JSON.stringify({ voice_pick: sameKey, voice: logged })}\n`,
    );
    const r = { type: "voice" as const, out: join(dir, "a.mp3"), voice: "Chinese" };
    const picked = await pickVoice(r);
    expect(picked.voice_id).toBe("a".repeat(32));
    expect(picked.picked).toContain("the first public Chinese voice HeyGen listed");
    expect(asked.filter((u) => u.includes("/v3/voices?"))).toHaveLength(1);
  });

  it("skips a line it cannot read in its own picks, and says a kept pick was kept, not listed", async () => {
    heygen();
    mkdirSync(configDir(), { recursive: true });
    appendFileSync(join(configDir(), "heygen-voice-picks.jsonl"), "{not json\n");
    const r = { type: "voice" as const, out: join(fresh(), "a.mp3"), voice: "Chinese" };
    expect((await pickVoice(r)).picked).toContain("the first public Chinese voice HeyGen listed");
    catalog = [voice("b", "Wei"), voice("a", "Lin")];
    const again = await pickVoice(r);
    expect(again.name).toBe("Lin");
    expect(again.picked).toContain("picked earlier for --voice Chinese");
    expect(again.picked).not.toContain("HeyGen listed");
    expect(asked.filter((u) => u.includes("/v3/voices?"))).toHaveLength(1);
  });

  for (const [spelled, language] of [
    ["en", "English"],
    ["en-US", "English"],
    ["zh-CN", "Chinese"],
    ["cmn", "Chinese"],
  ] as const) {
    it(`asks for ${language} voices when --voice is the language code ${spelled}, not for multilingual ones`, async () => {
      heygen();
      catalog = [voice("a", "Lin", language)];
      const r = {
        type: "voice" as const,
        out: join(fresh(), `${spelled}.mp3`),
        voice: spelled,
      };
      expect((await pickVoice(r)).name).toBe("Lin");
      expect(new URL(asked[0]!).searchParams.get("language")).toBe(language);
    });
  }

  it("refuses the multilingual voice HeyGen offers for a language it does not list, instead of using it", async () => {
    heygen();
    catalog = [voice("g", "Gail in car", "Multilingual")];
    const r = { type: "voice" as const, out: join(fresh(), "m.mp3"), voice: "Welsh" };
    await expect(pickVoice(r)).rejects.toMatchObject({
      message: "HeyGen has no public voice for Welsh (it offered a Multilingual one)",
      fix: expect.stringContaining("English or Chinese"),
    });
  });

  it("takes a multilingual voice when the request names Multilingual", async () => {
    heygen();
    catalog = [voice("g", "Gail in car", "Multilingual")];
    const r = {
      type: "voice" as const,
      out: join(fresh(), "ml.mp3"),
      voice: "Multilingual",
    };
    expect((await pickVoice(r)).name).toBe("Gail in car");
  });

  it("says what to do when HeyGen will not list its voices", async () => {
    vi.stubGlobal(
      "fetch",
      async () =>
        new Response(JSON.stringify({ error: { code: "unauthorized" } }), { status: 401 }),
    );
    await expect(pickVoice({ type: "voice", out: "vo.mp3" })).rejects.toMatchObject({
      message: "HeyGen 401 listing its voices",
      fix: "npx hyperframes auth login",
    });
  });

  it("lists voices to pick from when none is named", async () => {
    heygen();
    await expect(pickVoice({ type: "voice", out: "vo.mp3" })).rejects.toMatchObject({
      message: "--voice is missing",
      fix: expect.stringContaining(`${"a".repeat(32)} (Lin, female)`),
    });
  });

  // The command's own path: pick, then generate; a timeout, a reordered catalog, the same command.
  const runOnce = async (r: GenerateRequest) => {
    const request = { ...r };
    const picked = await pickVoice(request).catch((err: unknown) => err);
    if (picked instanceof Error) return picked;
    request.voice = (picked as { voice_id: string }).voice_id;
    vi.useFakeTimers({ toFake: ["Date", "setTimeout"] });
    let done = false;
    const run = generate(request)
      .catch((err: unknown) => err)
      .finally(() => (done = true));
    // A photo is read before the first poll, so the clock moves until the run ends, not in one jump.
    try {
      while (!done) {
        await new Promise((r) => setImmediate(r));
        await vi.advanceTimersByTimeAsync(60_000);
      }
      return await run;
    } finally {
      vi.useRealTimers();
    }
  };

  for (const [type, extra] of [
    ["voice", "mp3"],
    ["avatar", "mp4"],
  ] as const) {
    it.skipIf(!ffmpeg)(
      `keeps the first voice for a ${type} re-run after the catalog reorders`,
      async () => {
        heygen();
        const face = join(project, "face.png");
        execFileSync(ffmpeg!, [
          "-v",
          "error",
          "-y",
          "-f",
          "lavfi",
          "-i",
          "color=red:s=64x64",
          "-frames:v",
          "1",
          face,
        ]);
        const r: GenerateRequest = {
          type,
          out: join(project, `assets/${type}-retry.${extra}`),
          voice: "Chinese",
          script: "你好",
          ...(type === "avatar" ? { photo: face } : {}),
        };
        expect(await runOnce(r)).toMatchObject(
          type === "voice"
            ? { route: "/v3/voices/speech" }
            : { message: "HeyGen job j1 is still pending" },
        );
        catalog = [voice("b", "Wei"), voice("a", "Lin")];
        await runOnce(r);
        expect(posts).toHaveLength(2);
        expect(posts[1]!.key).toBe(posts[0]!.key);
        expect(posts[1]!.body).toEqual(posts[0]!.body);
        expect(posts[0]!.body.voice_id).toBe("a".repeat(32));
      },
    );
  }
  const shot = (name: string): GenerateRequest => ({
    type: "voice",
    out: join(project, `assets/${name}.mp3`),
    voice: "Chinese",
    script: "你好",
  });

  it("refuses before any pick or POST while the account is unknown, then picks once it is", async () => {
    heygen();
    account.scope = null;
    expect(await runOnce(shot("who-later"))).toMatchObject({
      message: expect.stringContaining("did not say which account"),
    });
    expect(posts).toHaveLength(0);
    expect(asked).toEqual([]);
    account.scope = "acct";
    await runOnce(shot("who-later"));
    expect(posts.map((p) => p.body.voice_id)).toEqual(["a".repeat(32)]);
  });

  it("refuses a re-run while the account is unknown instead of starting another job", async () => {
    heygen();
    await runOnce(shot("who-lost"));
    account.scope = null;
    catalog = [voice("b", "Wei"), voice("a", "Lin")];
    expect(await runOnce(shot("who-lost"))).toMatchObject({
      message: expect.stringContaining("did not say which account"),
    });
    expect(posts).toHaveLength(1);
    account.scope = "acct";
    await runOnce(shot("who-lost"));
    expect(posts[1]!.key).toBe(posts[0]!.key);
    expect(posts[1]!.body).toEqual(posts[0]!.body);
  });
});

describe("generate input checks", () => {
  const face = join(project, "first-check.png");
  writeFileSync(face, "");

  it("refuses a shot length outside 5–15 whole seconds instead of clamping it", () => {
    expect(videoSeconds({})).toBe(5);
    expect(videoSeconds({ seconds: 15 })).toBe(15);
    for (const seconds of [20, 4, 6.5])
      expect(() => videoSeconds({ seconds })).toThrow(`--seconds ${seconds} is not a shot length`);
    expect(() => checkRequest({ type: "video", out: "a.mp4", prompt: "p", seconds: 20 })).toThrow(
      expect.objectContaining({ fix: expect.stringContaining("--seconds 15") }),
    );
    expect(() => priceOf({ type: "video", out: "a.mp4", seconds: 20 })).toThrow(
      "not a shot length",
    );
  });

  it("refuses a music length it would have to snap, naming the lengths it makes", () => {
    const music = (seconds?: number, bpm?: number): GenerateRequest => ({
      type: "music",
      out: "m.mp3",
      prompt: "lo-fi",
      seconds,
      bpm,
    });
    for (const seconds of [30, 60, 120, 180, undefined])
      expect(() => checkRequest(music(seconds))).not.toThrow();
    expect(() => checkRequest(music(45))).toThrow(
      expect.objectContaining({
        message: "--seconds 45 is not a music length: a track is 30, 60, 120, 180 seconds long",
        fix: expect.stringContaining("--seconds 60"),
      }),
    );
  });

  it("refuses a tempo outside the 60–180 bpm --bpm documents", () => {
    const music = (bpm: number): GenerateRequest => ({
      type: "music",
      out: "m.mp3",
      prompt: "p",
      bpm,
    });
    expect(() => checkRequest(music(90))).not.toThrow();
    expect(() => checkRequest(music(60))).not.toThrow();
    for (const bpm of [300, 59, 0, -5])
      expect(() => checkRequest(music(bpm))).toThrow(`--bpm ${bpm} is outside 60–180`);
  });

  it("refuses --aspect with --first-frame, which takes the first frame's shape", () => {
    const shot = { type: "video" as const, out: "a.mp4", prompt: "p", firstFrame: face };
    expect(() => checkRequest(shot)).not.toThrow();
    expect(() => checkRequest({ ...shot, aspect: "9:16" })).toThrow(
      "--aspect 9:16 cannot be used with --first-frame",
    );
  });

  it("refuses an --out that leaves the project", () => {
    const inside = join(project, "assets");
    mkdirSync(inside, { recursive: true });
    expect(() => checkOutInside("assets/a.png", project)).not.toThrow();
    expect(() => checkOutInside("a.png", inside)).not.toThrow();
    expect(() => checkOutInside("../a.png", inside)).not.toThrow();
    for (const out of ["../a.png", "/tmp/elsewhere.png", "assets/../../a.png"])
      expect(() => checkOutInside(out, project)).toThrow(`--out ${out} is outside the project`);
  });

  it("says a cutout is priced only after the job", () => {
    expect(priceOf({ type: "cutout", out: "c.webm" })).toMatchObject({
      usd: null,
      credits: null,
      basis: expect.stringContaining("only after the job"),
    });
  });
});
