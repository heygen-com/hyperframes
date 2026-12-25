import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { _setDownloadFetchForTests, ownerFilesOf } from "@hyperframes/engine";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defaultLogger } from "../logger.js";
import { prepareAnimatedGifInputs } from "./animatedGifPrep.js";
import { RenderChunkValidationError } from "./distributed/chunkFrames.js";
import { PlanV2IntegrityError } from "./distributed/planV2Errors.js";
import { prepareHeifImageInputs } from "./heifImagePrep.js";
import { compileForRender, inlineExternalScripts } from "./htmlCompiler.js";
import { resolveEntryHtmlPath } from "./render/stages/compileStage.js";

const FILE = "scenes/hero shot.html";
const page = (inner: string) =>
  `<!doctype html><html><body><div data-composition-id="main" data-width="100" data-height="100" data-start="0" data-duration="1">${inner}</div></body></html>`;

describe("messages from before the page opens, with file names turned off", () => {
  let projectDir: string;
  const lines: string[] = [];

  beforeEach(() => {
    projectDir = mkdtempSync(join(tmpdir(), "hf-names-off-"));
    mkdirSync(join(projectDir, "scenes"));
    lines.length = 0;
    const keep = (message: string, meta?: object) => {
      lines.push(`${message} ${JSON.stringify(meta ?? {})}`);
    };
    for (const level of ["debug", "info", "warn", "error"] as const) {
      vi.spyOn(defaultLogger, level).mockImplementation(keep);
    }
    vi.stubEnv("PRODUCER_FILE_NAMES_IN_ERRORS", "false");
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    _setDownloadFetchForTests();
    rmSync(projectDir, { recursive: true, force: true });
  });

  const write = (name: string, body: string | Buffer) =>
    writeFileSync(join(projectDir, name), body);
  const compile = (html: string) => {
    write("index.html", html);
    return compileForRender(projectDir, join(projectDir, "index.html"), join(projectDir, "dl"));
  };
  const entry = () =>
    resolveEntryHtmlPath({
      projectDir,
      workDir: join(projectDir, "scenes"),
      entryFile: FILE,
      log: defaultLogger,
    });
  const errorOf = async (run: () => unknown): Promise<Error> => {
    try {
      await run();
    } catch (error) {
      if (error instanceof Error) return error;
    }
    throw new Error("nothing was thrown");
  };

  it("keeps a broken scene's name beside the error, and in it only when names are on", async () => {
    const run = () => compile(page(`<div data-composition-src="${FILE}"></div>`));
    const off = await errorOf(run);
    expect(off.message).toContain("- ….html: the file does not exist");
    expect(JSON.stringify(off)).not.toContain("hero");
    expect(ownerFilesOf(off)).toEqual([FILE]);

    vi.stubEnv("PRODUCER_FILE_NAMES_IN_ERRORS", "true");
    const on = await errorOf(run);
    expect(on.message).toContain(`- ${FILE}: the file does not exist`);
    expect(ownerFilesOf(on)).toEqual([FILE]);
  });

  it.each([
    ["written as an address", "./scenes/hero%20shot.html?v=2", [FILE]],
    ["outside the project", "../private/hero.html", []],
    ["at a web address", "https://cdn.test/kit/hero.html", []],
  ])("has the project path of a broken scene %s", async (_, src, files) => {
    write(
      "scenes/a.html",
      `<div data-composition-id="a"><div data-composition-src="${src}"></div></div>`,
    );
    const error = await errorOf(() =>
      compile(page('<div data-composition-src="scenes/a.html"></div>')),
    );
    expect(error.name).toBe("EmptyCompositionError");
    expect(error.message).not.toContain("hero");
    expect(ownerFilesOf(error)).toEqual(files);
  });

  it("has the project file behind an error about a plan, and no file only the plan has", () => {
    const about = (path: string) => [
      new PlanV2IntegrityError("artifact hash mismatch", path),
      new RenderChunkValidationError("MISSING_PLAN_ARTIFACT", "no source", path),
    ];
    for (const error of about("compiled/clips/hero.mp4"))
      expect(ownerFilesOf(error)).toEqual(["clips/hero.mp4"]);
    for (const path of [
      "plan.json",
      "video-frames/v/1.png",
      "compiled/index.html",
      "compiled/_remote_media/a.mp4",
      "compiled/hf-ext/home/x/a.mp4",
    ])
      for (const error of about(path)) expect(ownerFilesOf(error)).toEqual([]);
  });

  it.each([
    ["has no index.html to stand in", null, 'Template entry file "….html" requires'],
    ["is not mounted", page(""), 'Entry file "….html" is not mounted from index.html'],
  ])("cuts the entry file that %s", async (_, index, said) => {
    write(FILE, '<template><div data-composition-id="scene"></div></template>');
    if (index !== null) write("index.html", index);
    const error = await errorOf(entry);
    expect(error.message).toContain(said);
    expect(ownerFilesOf(error)).toEqual([FILE]);
  });

  it("cuts a font's name and path from the lines about it", async () => {
    mkdirSync(join(projectDir, "hero folder.woff2"));
    write("hero font.woff2", "not a font");
    const face = (name: string) => `@font-face{font-family:"${name}";src:url("${name}")}`;
    await compile(
      page(`<style>${face("hero folder.woff2")}${face("hero font.woff2")}</style><p>x</p>`),
    );
    const said = lines.filter((line) => line.includes("local font"));
    expect(said.join("\n")).toContain("….woff2");
    expect(said.join("\n")).not.toMatch(/hero|hf-names-off/);
  });

  it("cuts a photo's name and path when it cannot be converted", async () => {
    const heic = readFileSync(
      new URL("../../tests/fixtures/heic/rotated-grid.heic", import.meta.url),
    );
    write("hero shot.heic", heic);
    const error = await errorOf(() =>
      prepareHeifImageInputs('<img src="hero shot.heic">', {
        projectDir,
        downloadDir: join(projectDir, "dl"),
        cacheDir: join(projectDir, "cache"),
        transcode: ({ inputPath }) => Promise.reject(new Error(`cannot read ${inputPath}`)),
      }),
    );
    expect(error.message).toContain('image "….heic" to JPEG: cannot read ….heic.');
    expect(ownerFilesOf(error)).toEqual(["hero shot.heic"]);
  });

  it("has no owner's file for a downloaded photo that cannot be converted", async () => {
    const copy = join(projectDir, "dl", "_remote_media", "hero.heic");
    mkdirSync(join(projectDir, "dl", "_remote_media"), { recursive: true });
    writeFileSync(
      copy,
      readFileSync(new URL("../../tests/fixtures/heic/rotated-grid.heic", import.meta.url)),
    );
    const failed = (dir: string) =>
      errorOf(() =>
        prepareHeifImageInputs('<img src="_remote_media/hero.heic">', {
          projectDir: dir,
          downloadDir: join(projectDir, "dl"),
          cacheDir: join(projectDir, "cache"),
          transcode: () => Promise.reject(new Error("cannot read")),
        }),
      );
    expect(ownerFilesOf(await failed(join(projectDir, "scenes")))).toEqual([]);
    expect(ownerFilesOf(await failed(join(projectDir, "dl")))).toEqual([]);
  });

  it("names a video that cannot be read by its project path, not as the page wrote it", async () => {
    mkdirSync(join(projectDir, "clips"));
    write("clips/hero shot.mp4", Buffer.alloc(4096, 7));
    const error = await errorOf(() =>
      compile(
        page(
          '<video id="v" src="./clips/hero%20shot.mp4?v=2" data-start="0" muted playsinline></video>',
        ),
      ),
    );
    expect(error.message).toContain("[src=[file]]");
    expect(error.message).not.toContain("hero");
    expect(ownerFilesOf(error)).toEqual(["clips/hero shot.mp4"]);
  });

  it.skipIf(process.platform === "win32")("cuts a GIF's name out of what ffmpeg said", async () => {
    // One pixel, two frames. The stand-in ffmpeg fails saying its arguments, the GIF's path among them.
    const frame = [0x21, 0xf9, 4, 0, 5, 0, 0, 0, 0x2c, 0, 0, 0, 0, 1, 0, 1, 0, 0, 2, 2, 0x44, 1, 0];
    const head = [...Buffer.from("GIF89a"), 1, 0, 1, 0, 0x80, 0, 0, 0, 0, 0, 255, 255, 255];
    write("hero loop.gif", Buffer.from([...head, ...frame, ...frame, 0x3b]));
    writeFileSync(join(projectDir, "ffmpeg"), '#!/bin/sh\necho "$*" >&2\nexit 1\n', {
      mode: 0o755,
    });
    vi.stubEnv("HYPERFRAMES_FFMPEG_PATH", join(projectDir, "ffmpeg"));
    const error = await errorOf(() =>
      prepareAnimatedGifInputs('<img src="hero loop.gif">', {
        projectDir,
        downloadDir: join(projectDir, "dl"),
      }),
    );
    expect(error.message).toMatch(/^Animated GIF transcode failed \(1\): .*-i ….gif /);
    expect(error.message).not.toContain("hero");
    expect(ownerFilesOf(error)).toEqual(["hero loop.gif"]);
  });

  it.each([
    ["is not an .html file", "hero shot.txt"],
    ["leads outside the project folder", "hero link.html"],
  ])("cuts an entry file that %s", async (why, file) => {
    if (file.endsWith(".txt")) write(file, page(""));
    else symlinkSync(import.meta.filename, join(projectDir, file));
    const error = await errorOf(() =>
      compileForRender(projectDir, join(projectDir, file), join(projectDir, "dl")),
    );
    expect(error.message).toBe(
      `Entry file ….${file.split(".")[1]} ${why}${file.endsWith(".txt") ? ", so it is refused" : ""}`,
    );
    expect(ownerFilesOf(error)).toEqual([file]);
  });

  it("cuts the address of a script whose bytes are not the pinned ones", async () => {
    _setDownloadFetchForTests(() => Promise.resolve(new Response("changed")));
    const html = page(
      `<script src="https://cdn.test/kit/hero.js?token=abc" integrity="sha384-YQ=="></script>`,
    );
    const error = await errorOf(() => inlineExternalScripts(html));
    expect(error.message).toBe("Subresource integrity mismatch for https://cdn.test/….js");
  });
});
