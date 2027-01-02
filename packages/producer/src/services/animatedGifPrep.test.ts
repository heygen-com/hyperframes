import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { parseAnimatedGifMetadata } from "@hyperframes/core";
import { parseHTML } from "linkedom";
import {
  buildAnimatedGifJoinArgs,
  buildAnimatedGifTranscodeArgs,
  prepareAnimatedGifInputs,
  resolveLocalImageSourcePath,
  type AnimatedGifTranscodeRequest,
} from "./animatedGifPrep.js";

function u16(value: number): number[] {
  return [value & 0xff, (value >> 8) & 0xff];
}

function ascii(value: string): number[] {
  return Array.from(value).map((char) => char.charCodeAt(0));
}

function frame(delayCentiseconds: number): number[] {
  return [
    0x21,
    0xf9,
    0x04,
    0x00,
    ...u16(delayCentiseconds),
    0x00,
    0x00,
    0x2c,
    0x00,
    0x00,
    0x00,
    0x00,
    0x01,
    0x00,
    0x01,
    0x00,
    0x00,
    0x02,
    0x02,
    0x4c,
    0x01,
    0x00,
  ];
}

function gif(frames: number[], loopCount?: number): Uint8Array {
  const loop =
    loopCount === undefined
      ? []
      : [0x21, 0xff, 0x0b, ...ascii("NETSCAPE2.0"), 0x03, 0x01, ...u16(loopCount), 0x00];
  return Uint8Array.from([
    ...ascii("GIF89a"),
    ...u16(1),
    ...u16(1),
    0x00,
    0x00,
    0x00,
    ...loop,
    ...frames,
    0x3b,
  ]);
}

function makeProject(): string {
  return mkdtempSync(join(tmpdir(), "hf-gif-prep-"));
}

function packetTimes(file: string): number[] {
  return spawnSync(
    "ffprobe",
    ["-v", "error", "-show_entries", "packet=pts_time", "-of", "csv=p=0", "--", file],
    { encoding: "utf8" },
  )
    .stdout.trim()
    .split("\n")
    .map((line) => Math.round(parseFloat(line) * 1000));
}

describe("buildAnimatedGifTranscodeArgs", () => {
  it("bounds the transcode inside ffmpeg itself, by CPU time and output size", () => {
    const args = buildAnimatedGifTranscodeArgs({
      inputPath: "/in/reaction.gif",
      outputPath: "/out/reaction.webm.tmp-1-2",
      padSeconds: 3_600,
    });
    // -timelimit is a global option, so it has to come before the input to apply at all.
    expect(args.indexOf("-timelimit")).toBeGreaterThan(-1);
    expect(args.indexOf("-timelimit")).toBeLessThan(args.indexOf("-i"));
    expect(Number(args[args.indexOf("-timelimit") + 1])).toBe(3_600);
    expect(Number(args[args.indexOf("-fs") + 1])).toBe(1024 * 1024 * 1024);
    expect(args.indexOf("-fs")).toBeGreaterThan(args.indexOf("-i"));
  });

  it("builds VP9 WebM args with alpha for one pass", () => {
    const args = buildAnimatedGifTranscodeArgs({
      inputPath: "/in/reaction.gif",
      outputPath: "/out/reaction.webm",
    });

    expect(args).not.toContain("-stream_loop");
    expect(args).toContain("libvpx-vp9");
    expect(args).toContain("yuva420p");
    expect(args[args.indexOf("-cpu-used") + 1]).toBe("4");
    expect(args).toContain("-ignore_loop");
    // Output goes to an extension-less tmp path; the muxer must be explicit.
    expect(args.join(" ")).toContain("-f webm");
  });

  it("clone-pads the tail when the clip window outlives the looped source", () => {
    const args = buildAnimatedGifTranscodeArgs({
      inputPath: "/in/reaction.gif",
      outputPath: "/out/reaction.webm",
      padSeconds: 1.5,
    });

    expect(args.join(" ")).toContain("tpad=stop_mode=clone:stop_duration=1.5");
  });

  it("joins passes by copying them, inside the same bounds", () => {
    const args = buildAnimatedGifJoinArgs({ listPath: "/out/a.list", outputPath: "/out/a.webm" });

    expect(args[args.indexOf("-c") + 1]).toBe("copy");
    expect(args).not.toContain("libvpx-vp9");
    expect(args.indexOf("-timelimit")).toBeLessThan(args.indexOf("-i"));
    expect(Number(args[args.indexOf("-fs") + 1])).toBe(1024 * 1024 * 1024);
  });
});

describe("prepareAnimatedGifInputs", () => {
  it("prefers the decoded image URL but still finds a literal percent escape", () => {
    const projectDir = makeProject();
    try {
      const options = { projectDir, downloadDir: join(projectDir, "downloads") };
      const literal = join(projectDir, "take%201.gif");
      const decoded = join(projectDir, "take 1.gif");
      writeFileSync(literal, "literal");
      expect(resolveLocalImageSourcePath("take%201.gif", options)).toBe(literal);
      writeFileSync(decoded, "decoded");
      expect(resolveLocalImageSourcePath("take%201.gif?v=2#clip", options)).toBe(decoded);
      expect(resolveLocalImageSourcePath("/take%201.gif", options)).toBe(decoded);
    } finally {
      rmSync(projectDir, { recursive: true, force: true });
    }
  });

  it.each([".git/sticker.gif", ".hyperframes/sticker.gif", ".claude/sticker.gif"])(
    "never transcodes the private project file %s",
    async (src) => {
      const projectDir = makeProject();
      try {
        mkdirSync(dirname(join(projectDir, src)), { recursive: true });
        writeFileSync(join(projectDir, src), gif([...frame(5), ...frame(15)], 0));
        const calls: AnimatedGifTranscodeRequest[] = [];
        const result = await prepareAnimatedGifInputs(
          `<img data-start="0" data-duration="2" src="${src}" />`,
          {
            projectDir,
            downloadDir: projectDir,
            transcode: async (request) => {
              calls.push(request);
              writeFileSync(request.outputPath, "webm");
            },
          },
        );
        expect(calls).toEqual([]);
        expect(result.preparedGifs).toEqual([]);
        expect(
          resolveLocalImageSourcePath(src, { projectDir, downloadDir: projectDir }),
        ).toBeNull();
      } finally {
        rmSync(projectDir, { recursive: true, force: true });
      }
    },
  );

  it("resolves an image the disk names in another Unicode form, and refuses one that leads out", () => {
    const projectDir = makeProject();
    const outside = mkdtempSync(join(tmpdir(), "hf-gif-unicode-outside-"));
    try {
      const named = "Pegatína.gif";
      writeFileSync(join(projectDir, named.normalize("NFD")), "gif");
      writeFileSync(join(outside, "secret.gif"), "gif");
      symlinkSync(join(outside, "secret.gif"), join(projectDir, "Salída.gif".normalize("NFD")));
      const options = { projectDir, downloadDir: projectDir };
      expect(resolveLocalImageSourcePath(named.normalize("NFC"), options)).toBe(
        join(projectDir, named.normalize("NFD")),
      );
      expect(resolveLocalImageSourcePath("Salída.gif".normalize("NFC"), options)).toBeNull();
    } finally {
      rmSync(outside, { recursive: true, force: true });
      rmSync(projectDir, { recursive: true, force: true });
    }
  });

  it("never resolves a private project file named by a path spelled outside the project", () => {
    const projectDir = makeProject();
    const alias = `${projectDir}-alias`;
    try {
      symlinkSync(projectDir, alias);
      for (const folder of [".git", "media"]) {
        mkdirSync(join(projectDir, folder), { recursive: true });
        writeFileSync(join(projectDir, folder, "sticker.gif"), gif([...frame(5), ...frame(15)], 0));
      }
      const options = { projectDir, downloadDir: projectDir, allowOutsideFiles: true };
      const named = (folder: string) => join(alias, folder, "sticker.gif");
      expect(resolveLocalImageSourcePath(named(".git"), options)).toBeNull();
      expect(resolveLocalImageSourcePath(named("media"), options)).toBe(named("media"));
    } finally {
      rmSync(alias, { force: true });
      rmSync(projectDir, { recursive: true, force: true });
    }
  });

  it("does not cache a transcode that ffmpeg cut off at its output size limit", async () => {
    const projectDir = makeProject();
    try {
      writeFileSync(join(projectDir, "sticker.gif"), gif([...frame(5), ...frame(15)], 0));
      const cacheDir = join(projectDir, "cache");
      await expect(
        prepareAnimatedGifInputs('<img data-start="0" data-duration="2" src="sticker.gif" />', {
          projectDir,
          downloadDir: projectDir,
          cacheDir,
          // Sparse, so the test writes nothing to disk.
          transcode: async (request) => {
            writeFileSync(request.outputPath, "");
            truncateSync(request.outputPath, 1024 * 1024 * 1024);
          },
        }),
      ).rejects.toThrow(/output size limit/);
      expect(existsSync(cacheDir) ? readdirSync(cacheDir) : []).toEqual([]);
    } finally {
      rmSync(projectDir, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === "win32")(
    "never takes a link in the cache folder for a prepared GIF",
    async () => {
      const projectDir = makeProject();
      const secret = `${projectDir}-secret`;
      try {
        writeFileSync(join(projectDir, "sticker.gif"), gif([...frame(5), ...frame(15)], 0));
        writeFileSync(secret, "not the prepared video");
        const cacheDir = join(projectDir, "cache");
        let transcodes = 0;
        const prepare = (outputDir: string) =>
          prepareAnimatedGifInputs('<img data-start="0" data-duration="2" src="sticker.gif" />', {
            projectDir,
            downloadDir: projectDir,
            cacheDir,
            outputDir,
            transcode: async (request) => {
              if (request.args.includes("libvpx-vp9")) transcodes += 1;
              writeFileSync(request.outputPath, "webm");
            },
          });
        await prepare(join(projectDir, "first"));
        const [cached] = readdirSync(cacheDir);
        rmSync(join(cacheDir, cached!));
        symlinkSync(secret, join(cacheDir, cached!));
        const second = await prepare(join(projectDir, "second"));
        expect(transcodes).toBe(2);
        expect(readFileSync(second.preparedGifs[0]!.outputPath, "utf8")).toBe("webm");
        expect(readFileSync(secret, "utf8")).toBe("not the prepared video");
      } finally {
        rmSync(secret, { force: true });
        rmSync(projectDir, { recursive: true, force: true });
      }
    },
  );

  it("forwards the compile abort signal to the transcode", async () => {
    const projectDir = makeProject();
    try {
      writeFileSync(join(projectDir, "sticker.gif"), gif([...frame(5), ...frame(15)], 0));
      const controller = new AbortController();
      const calls: AnimatedGifTranscodeRequest[] = [];

      await prepareAnimatedGifInputs('<img data-start="0" data-duration="2" src="sticker.gif" />', {
        projectDir,
        downloadDir: projectDir,
        signal: controller.signal,
        transcode: async (request) => {
          calls.push(request);
          writeFileSync(request.outputPath, "webm");
        },
      });

      expect(calls[0]?.signal).toBe(controller.signal);
    } finally {
      rmSync(projectDir, { recursive: true, force: true });
    }
  });

  it("rewrites animated GIF images to muted looped videos", async () => {
    const projectDir = makeProject();
    writeFileSync(join(projectDir, "sticker.gif"), gif([...frame(5), ...frame(15)], 0));
    const calls: AnimatedGifTranscodeRequest[] = [];
    let list = "";

    const result = await prepareAnimatedGifInputs(
      `<img class="clip badge" data-start="1" data-duration="4" src="sticker.gif" alt="sticker" />`,
      {
        projectDir,
        downloadDir: projectDir,
        transcode: async (request) => {
          calls.push(request);
          if (request.args.includes("concat")) {
            list = readFileSync(request.args[request.args.indexOf("-i") + 1]!, "utf8");
          }
          writeFileSync(request.outputPath, "webm");
        },
      },
    );

    const { document } = parseHTML(result.html);
    const video = document.querySelector("video");
    expect(video?.getAttribute("src")).toMatch(/^_animated_gif\/hfgif-v2-/);
    expect(video?.getAttribute("class")).toBe("clip badge");
    expect(video?.hasAttribute("loop")).toBe(true);
    expect(video?.hasAttribute("muted")).toBe(true);
    expect(video?.getAttribute("data-has-audio")).toBe("false");
    expect(video?.getAttribute("data-end")).toBe("5");
    expect(document.querySelector("img")).toBeNull();
    expect(result.preparedAssets.size).toBe(1);
    expect(result.preparedGifs[0]?.metadata.delaysCentiseconds).toEqual([5, 15]);
    // 0.2s source looped to cover the 4s clip window: one pass encoded, then joined 20 times.
    expect(result.preparedGifs[0]?.loopIterations).toBe(20);
    expect(calls.filter(({ args }) => args.includes("libvpx-vp9"))).toHaveLength(1);
    expect(calls).toHaveLength(2);
    // Older ffmpeg loses the last picture's delay, so every copy but the last states the GIF's length.
    const lines = list.trim().split("\n");
    expect(lines.filter((line) => line.startsWith("file "))).toHaveLength(20);
    expect(lines.filter((line, i) => i % 2 === 1)).toEqual(Array(19).fill("duration 0.2"));
    expect(readdirSync(dirname(result.preparedGifs[0]!.outputPath))).toHaveLength(1);
  });

  for (const { name, loopCount, expectedLoops, expectedPad } of [
    { name: "looping", loopCount: 0, expectedLoops: 10, expectedPad: 0 },
    { name: "held", loopCount: undefined, expectedLoops: 1, expectedPad: 1.8 },
  ]) {
    it(`plans ${name} playback from image delays rather than trailing controls`, async () => {
      const projectDir = makeProject();
      try {
        writeFileSync(
          join(projectDir, "reaction.gif"),
          gif([...frame(5), ...frame(15), ...frame(200).slice(0, 8)], loopCount),
        );
        const calls: AnimatedGifTranscodeRequest[] = [];
        const result = await prepareAnimatedGifInputs(
          '<img data-start="0" data-duration="2" src="reaction.gif" />',
          {
            projectDir,
            downloadDir: projectDir,
            transcode: async (request) => {
              calls.push(request);
              writeFileSync(request.outputPath, "webm");
            },
          },
        );
        const prepared = result.preparedGifs[0];
        expect(prepared?.metadata.durationSeconds).toBe(0.2);
        expect(prepared?.loopIterations).toBe(expectedLoops);
        expect(prepared?.padSeconds).toBe(expectedPad);
        if (loopCount === 0) expect(calls).toHaveLength(2);
        else expect(calls[0]?.args.join(" ")).toContain("tpad=stop_mode=clone:stop_duration=1.8");
      } finally {
        rmSync(projectDir, { recursive: true, force: true });
      }
    });
  }

  it("leaves single-frame GIF images unchanged", async () => {
    const projectDir = makeProject();
    writeFileSync(join(projectDir, "still.gif"), gif(frame(10)));
    const result = await prepareAnimatedGifInputs(`<img src="still.gif" />`, {
      projectDir,
      downloadDir: projectDir,
      transcode: async () => {
        throw new Error("should not transcode");
      },
    });

    expect(result.html).toContain("<img");
    expect(result.preparedAssets.size).toBe(0);
  });

  it.each([0, 3])("lets data-loop=false override GIF loop count %i", async (loopCount) => {
    const projectDir = makeProject();
    writeFileSync(join(projectDir, "reaction.gif"), gif([...frame(10), ...frame(10)], loopCount));
    const calls: AnimatedGifTranscodeRequest[] = [];
    const result = await prepareAnimatedGifInputs(
      `<img data-start="0" data-duration="2" data-loop="false" src="reaction.gif" />`,
      {
        projectDir,
        downloadDir: projectDir,
        transcode: async (request) => {
          calls.push(request);
          writeFileSync(request.outputPath, "webm");
        },
      },
    );

    const { document } = parseHTML(result.html);
    expect(document.querySelector("video")?.hasAttribute("loop")).toBe(false);
    expect(result.preparedGifs[0]?.loopIterations).toBe(1);
    expect(result.preparedGifs[0]?.padSeconds).toBe(1.8);
    expect(calls[0]?.args).not.toContain("-stream_loop");
  });

  it("expands finite loop metadata into the transcoded source", async () => {
    const projectDir = makeProject();
    writeFileSync(join(projectDir, "finite.gif"), gif([...frame(10), ...frame(10)], 3));
    const calls: AnimatedGifTranscodeRequest[] = [];

    const result = await prepareAnimatedGifInputs(`<img src="finite.gif" />`, {
      projectDir,
      downloadDir: projectDir,
      transcode: async (request) => {
        calls.push(request);
        writeFileSync(request.outputPath, "webm");
      },
    });

    expect(result.preparedGifs[0]?.loop).toBe(false);
    expect(result.preparedGifs[0]?.loopIterations).toBe(3);
    expect(calls).toHaveLength(2);
  });

  it("shows a frame with a 1/100 s delay for 100 ms, like a browser", async () => {
    const projectDir = makeProject();
    const path = join(projectDir, "short.gif");
    const source = "testsrc=size=64x64:rate=10:duration=0.6";
    const made = spawnSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", source, path]);
    expect(made.status).toBe(0);
    const bytes = new Uint8Array(readFileSync(path));
    const delays = [1, 0, 5, 1, 257, 20];
    parseAnimatedGifMetadata(bytes, ({ controlPackedOffset }) => {
      bytes.set(u16(delays.shift()!), controlPackedOffset! + 1);
    });
    expect(delays).toHaveLength(0);
    writeFileSync(path, bytes);

    const result = await prepareAnimatedGifInputs(`<img src="short.gif" data-duration="6.5" />`, {
      projectDir,
      downloadDir: projectDir,
    });

    const pass = [0, 100, 200, 250, 350, 2920];
    const { outputPath } = result.preparedGifs[0]!;
    expect(packetTimes(outputPath)).toEqual(
      [0, 3120, 6240].flatMap((t) => pass.map((at) => t + at)),
    );
    expect(new Uint8Array(readFileSync(path))).toEqual(bytes);
    expect(readdirSync(dirname(outputPath))).toHaveLength(1);
  });

  it("encodes from a copy only for a 1/100 s delay, and removes the copy on success, failure and cancel", async () => {
    const projectDir = makeProject();
    const short = gif([...frame(1), ...frame(7)], 0);
    const expected = Uint8Array.from(gif([...frame(10), ...frame(7)], 0));
    writeFileSync(join(projectDir, "short.gif"), short);
    writeFileSync(join(projectDir, "zero.gif"), gif([...frame(0), ...frame(2)], 0));
    const run = async (name: string, end: "done" | "fails" | "cancelled") => {
      const outputDir = join(projectDir, `${name}-${end}`);
      const abort = new AbortController();
      const inputs: string[] = [];
      const prepared = prepareAnimatedGifInputs(`<img src="${name}.gif" data-duration="0.1" />`, {
        projectDir,
        downloadDir: projectDir,
        outputDir,
        signal: abort.signal,
        transcode: async ({ args, inputPath, outputPath }) => {
          inputs.push(inputPath);
          expect(args).toContain(inputPath);
          if (name === "short") {
            expect(new Uint8Array(readFileSync(inputPath))).toEqual(expected);
          }
          if (end === "cancelled") abort.abort();
          if (end !== "done") throw new Error(end);
          writeFileSync(outputPath, "webm");
        },
      });
      if (end === "done") await prepared;
      else await expect(prepared).rejects.toThrow(end);
      return {
        copied: inputs[0] !== join(projectDir, `${name}.gif`),
        left: readdirSync(outputDir),
      };
    };

    expect((await run("zero", "done")).copied).toBe(false);
    const done = await run("short", "done");
    expect(done.copied).toBe(true);
    expect(done.left).toEqual([expect.stringMatching(/\.webm$/)]);
    expect(await run("short", "fails")).toEqual({ copied: true, left: [] });
    expect(await run("short", "cancelled")).toEqual({ copied: true, left: [] });
    expect(new Uint8Array(readFileSync(join(projectDir, "short.gif")))).toEqual(short);
  });

  it("keeps the GIF's own picture times in every loop", async () => {
    const projectDir = makeProject();
    const path = join(projectDir, "fifteen.gif");
    const source = "testsrc=size=64x64:rate=15:duration=1";
    const made = spawnSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", source, path]);
    expect(made.status).toBe(0);
    const result = await prepareAnimatedGifInputs(`<img src="fifteen.gif" data-duration="3" />`, {
      projectDir,
      downloadDir: projectDir,
    });

    const pass = packetTimes(path);
    expect(pass.slice(0, 4)).toEqual([0, 70, 130, 200]);
    expect(packetTimes(result.preparedGifs[0]!.outputPath)).toEqual(
      [0, 1000, 2000].flatMap((start) => pass.map((at) => start + at)),
    );
  });

  it("encodes every loop when joined passes would pass the output size limit", async () => {
    const projectDir = makeProject();
    writeFileSync(join(projectDir, "large.gif"), gif([...frame(50), ...frame(50)], 0));
    const kinds = async (passBytes: number) => {
      const ran: string[] = [];
      await prepareAnimatedGifInputs(`<img src="large.gif" data-duration="4" />`, {
        projectDir,
        downloadDir: projectDir,
        outputDir: join(projectDir, String(passBytes)),
        transcode: async ({ args, outputPath }) => {
          ran.push(
            args.includes("concat") ? "join" : args.includes("-stream_loop") ? "loops" : "pass",
          );
          writeFileSync(outputPath, "webm");
          truncateSync(outputPath, ran.at(-1) === "pass" ? passBytes : 4);
        },
      });
      return ran;
    };

    expect(await kinds(256 * 1024 * 1024 - 1)).toEqual(["pass", "join"]);
    expect(await kinds(256 * 1024 * 1024)).toEqual(["pass", "loops"]);
  });

  it("repeats a counted loop only as often as its clip shows it", async () => {
    const projectDir = makeProject();
    writeFileSync(join(projectDir, "counted.gif"), gif([...frame(10), ...frame(10)], 400));

    const result = await prepareAnimatedGifInputs(`<img src="counted.gif" data-duration="1" />`, {
      projectDir,
      downloadDir: projectDir,
      transcode: async (request) => writeFileSync(request.outputPath, "webm"),
    });

    expect(result.preparedGifs[0]?.loopIterations).toBe(5);
    expect(result.preparedGifs[0]?.padSeconds).toBe(0);
  });

  it("reads no GIF outside the project unless the caller allows outside files", async () => {
    const root = makeProject();
    const projectDir = join(root, "project");
    const outside = join(root, "Downloads", "reaction.gif");
    mkdirSync(projectDir);
    mkdirSync(dirname(outside));
    writeFileSync(outside, gif([...frame(10), ...frame(10)], 0));
    const html = `<img data-start="0" data-duration="1" src="../Downloads/reaction.gif"><img data-start="0" data-duration="1" src="${outside}">`;
    const calls: AnimatedGifTranscodeRequest[] = [];
    const options = {
      projectDir,
      downloadDir: join(projectDir, "downloads"),
      transcode: async (request: AnimatedGifTranscodeRequest) => {
        calls.push(request);
        writeFileSync(request.outputPath, "webm");
      },
    };

    for (const src of ["../Downloads/reaction.gif", outside]) {
      expect(resolveLocalImageSourcePath(src, options)).toBeNull();
    }
    const contained = await prepareAnimatedGifInputs(html, options);
    expect(contained.preparedGifs).toHaveLength(0);
    expect(contained.html).not.toContain("<video");
    expect(calls).toHaveLength(0);

    const trusted = await prepareAnimatedGifInputs(html, { ...options, allowOutsideFiles: true });
    expect(trusted.preparedGifs).toHaveLength(2);
    expect(calls).toHaveLength(2);
  });

  it("reads a remote GIF that Studio saved in the private downloads folder", async () => {
    const projectDir = makeProject();
    const downloadDir = join(projectDir, ".hyperframes", "prepared-assets", "downloads");
    const sourceUrl = "https://cdn.example.com/loop.gif";
    const sourcePath = join(downloadDir, "download_0123456789ab.gif");
    mkdirSync(downloadDir, { recursive: true });
    writeFileSync(sourcePath, gif([...frame(10), ...frame(10)], 0));
    const options = { projectDir, downloadDir, sourceAssets: new Map([[sourceUrl, sourcePath]]) };
    try {
      expect(resolveLocalImageSourcePath(sourceUrl, options)).toBe(sourcePath);
      const result = await prepareAnimatedGifInputs(
        `<img data-start="0" data-duration="2" src="${sourceUrl}" />`,
        { ...options, transcode: async (request) => writeFileSync(request.outputPath, "webm") },
      );
      expect(result.preparedGifs[0]?.sourceSrc).toBe(sourceUrl);
    } finally {
      rmSync(projectDir, { recursive: true, force: true });
    }
  });

  it("uses source asset mappings for remote GIF URLs", async () => {
    const projectDir = makeProject();
    const sourceUrl = "https://cdn.example.com/reaction.gif";
    const sourcePath = join(projectDir, "downloaded.gif");
    writeFileSync(sourcePath, gif([...frame(10), ...frame(10)], 0));

    const result = await prepareAnimatedGifInputs(
      `<img data-start="0" data-duration="2" src="${sourceUrl}" />`,
      {
        projectDir,
        downloadDir: projectDir,
        sourceAssets: new Map([[sourceUrl, sourcePath]]),
        transcode: async (request) => {
          writeFileSync(request.outputPath, "webm");
        },
      },
    );

    const { document } = parseHTML(result.html);
    expect(document.querySelector("video")?.getAttribute("src")).toMatch(
      /^_animated_gif\/hfgif-v2-/,
    );
    expect(result.preparedGifs[0]?.sourceSrc).toBe(sourceUrl);
  });

  it("propagates actionable transcode failure messages", async () => {
    const projectDir = makeProject();
    const sourcePath = join(projectDir, "broken.gif");
    writeFileSync(sourcePath, gif([...frame(10), ...frame(10)], 0));

    await expect(
      prepareAnimatedGifInputs(`<img src="broken.gif" />`, {
        projectDir,
        downloadDir: projectDir,
        transcode: async (request) => {
          throw new Error(
            `ffmpeg failed for ${request.inputPath}: Invalid data found when processing input`,
          );
        },
      }),
    ).rejects.toThrow(`ffmpeg failed for ${sourcePath}: Invalid data found`);
  });
});
