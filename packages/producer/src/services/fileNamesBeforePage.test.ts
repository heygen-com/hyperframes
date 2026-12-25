import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ownerFilesOf } from "@hyperframes/engine";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defaultLogger } from "../logger.js";
import { prepareHeifImageInputs } from "./heifImagePrep.js";
import { compileForRender } from "./htmlCompiler.js";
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
});
