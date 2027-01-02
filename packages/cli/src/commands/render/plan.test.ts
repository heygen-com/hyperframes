import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  linkSync,
  symlinkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, parse, resolve } from "node:path";
import { CliUsageError } from "../../utils/commandResult.js";
import { createRenderPlan } from "./plan.js";

describe("createRenderPlan", () => {
  let projectDir: string;

  beforeEach(() => {
    projectDir = mkdtempSync(join(tmpdir(), "hf-render-plan-"));
    writeFileSync(
      join(projectDir, "index.html"),
      '<main data-composition-id="main" data-width="1920" data-height="1080" data-fps="24"></main>',
    );
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(projectDir, { recursive: true, force: true });
  });

  it("refuses a PNG sequence over its source pictures before starting a render", () => {
    const output = join(projectDir, "frames");
    mkdirSync(output);
    const picture = join(output, "frame_000001.png");
    writeFileSync(picture, "original");
    writeFileSync(join(projectDir, "index.html"), '<img src="frames/frame_000001.png">');

    expect(() => createRenderPlan({ dir: projectDir, format: "png-sequence", output })).toThrow(
      CliUsageError,
    );
    expect(console.error).toHaveBeenCalledWith(expect.stringMatching(/choose|output folder/i));
    expect(readFileSync(picture, "utf8")).toBe("original");
    expect(readdirSync(output)).toEqual(["frame_000001.png"]);
  });

  it.each(["same", "hard link", "symlink", "nested composition"])(
    "rejects a render over a project input through %s",
    (kind) => {
      const clip = join(projectDir, "original video.mp4");
      const output = kind === "same" ? clip : join(projectDir, "output.mp4");
      writeFileSync(clip, "original");
      if (kind === "hard link") linkSync(clip, output);
      else if (kind !== "same") symlinkSync(clip, output);
      const page = '<video src="./original%20video.mp4?x=1"></video>';
      const index = join(projectDir, "index.html");
      if (kind === "nested composition") {
        writeFileSync(index, '<div data-composition-src="scene.html"></div>');
        writeFileSync(join(projectDir, "scene.html"), page);
      } else writeFileSync(index, page);
      expect(() => createRenderPlan({ dir: projectDir, output })).toThrow(CliUsageError);
      expect(console.error).toHaveBeenCalledWith(expect.stringMatching(/input|project uses/i));
      expect(readFileSync(clip, "utf8")).toBe("original");
      expect(readFileSync(output, "utf8")).toBe("original");
    },
  );

  it.each(["nested fallback", "bound default", "root URL", "host value"])(
    "keeps a render source selected by %s",
    (kind) => {
      const output = join(projectDir, "live clip.mp4");
      writeFileSync(output, "first clip");
      const index = join(projectDir, "index.html");
      const video = '<video data-var-src="clip" src="other.mp4"></video>';
      if (kind === "nested fallback") {
        mkdirSync(join(projectDir, "parts"));
        writeFileSync(index, '<main data-composition-src="parts/one.html"></main>');
        writeFileSync(join(projectDir, "parts/one.html"), '<video src="live clip.mp4"></video>');
      } else if (kind === "bound default") {
        writeFileSync(
          index,
          `<main data-composition-variables='[{"id":"clip","type":"string","default":"live clip.mp4"}]'>${video}</main>`,
        );
      } else if (kind === "root URL") {
        writeFileSync(index, '<video src="/live%20clip.mp4"></video>');
      } else {
        writeFileSync(
          index,
          `<main data-variable-values='{"clip":"live clip.mp4"}'>${video}</main>`,
        );
      }
      expect(() => createRenderPlan({ dir: projectDir, output })).toThrow(CliUsageError);
      expect(console.error).toHaveBeenCalledWith(expect.stringMatching(/input|project uses/i));
      expect(readFileSync(output, "utf8")).toBe("first clip");
    },
  );

  it.each([
    ["draft (1).gif", 'URL("draft (1).gif")'],
    ["draft 1.gif", String.raw`url(draft\ 1.gif)`],
  ])("protects a CSS background named %s", (name, value) => {
    const output = join(projectDir, name);
    writeFileSync(output, "original");
    writeFileSync(join(projectDir, "index.html"), `<style>body{background:${value}}</style>`);
    expect(() => createRenderPlan({ dir: projectDir, format: "gif", output })).toThrow(
      CliUsageError,
    );
    expect(console.error).toHaveBeenCalledWith(expect.stringMatching(/input|project uses/i));
    expect(readFileSync(output, "utf8")).toBe("original");
  });

  it.each(["iframe", "template"])("protects video inside an embedded %s", (kind) => {
    const output = join(projectDir, "original.mp4");
    writeFileSync(output, "original");
    const iframe = kind === "iframe";
    writeFileSync(
      join(projectDir, "index.html"),
      iframe
        ? '<iframe src="scene.html"></iframe>'
        : '<div data-composition-src="outer.tpl"></div>',
    );
    if (!iframe)
      writeFileSync(join(projectDir, "outer.tpl"), '<div data-composition-src="inner.tpl"></div>');
    writeFileSync(
      join(projectDir, iframe ? "scene.html" : "inner.tpl"),
      '<video src="original.mp4"></video>',
    );
    expect(() => createRenderPlan({ dir: projectDir, output })).toThrow(CliUsageError);
    expect(console.error).toHaveBeenCalledWith(expect.stringMatching(/input|project uses/i));
    expect(readFileSync(output, "utf8")).toBe("original");
  });

  it("keeps default outputs distinct for two ranges started together", () => {
    const now = new Date("2026-07-10T12:34:56Z");
    const first = createRenderPlan({ dir: projectDir, start: "0", end: "1" }, now);
    const second = createRenderPlan({ dir: projectDir, start: "1", end: "2" }, now);
    expect(first.outputPath).not.toBe(second.outputPath);
  });

  it("resolves defaults once into a frozen execution plan", () => {
    const plan = createRenderPlan(
      { dir: projectDir, output: "result.mp4" },
      new Date("2026-07-10T12:34:56Z"),
    );

    expect(plan.fps).toEqual({ num: 24, den: 1 });
    expect(plan.outputPath).toBe(resolve("result.mp4"));
    expect(plan.hdrMode).toBe("auto");
    expect(plan.bestEffort).toBe(true);
    expect(plan.batchConcurrency).toBe(1);
    expect(Object.isFrozen(plan)).toBe(true);
    expect(Object.isFrozen(plan.environment)).toBe(true);
  });

  it.each([{ docker: true }, { variables: "-" }, { "variables-file": "-" }])(
    "rejects --background with %j",
    (flag) => {
      const args = { dir: projectDir, background: true };
      expect(createRenderPlan(args).project.dir).toBe(projectDir);
      expect(() => createRenderPlan({ ...args, ...flag })).toThrow(CliUsageError);
    },
  );

  it("reads variables from --variables-file and from a path given to --variables", async () => {
    const { resolveVariablesArg } = await import("../../utils/variables.js");
    const file = join(projectDir, "vars.json");
    writeFileSync(file, '{"title":"Hello"}');
    for (const args of [{ "variables-file": file }, { variables: file }]) {
      const plan = createRenderPlan({ dir: projectDir, ...args });
      expect(resolveVariablesArg(plan.variablesArg, plan.variablesFileArg)).toEqual({
        title: "Hello",
      });
    }
  });

  // GIF's Netscape frame-delay field is stored in centiseconds, so fps above
  // 30 rounds to visually-indistinguishable delay values. createRenderPlan
  // clamps and flags it so both the CLI console warning (present.ts) and
  // render telemetry (gif_fps_capped) can report the same decision.
  it("caps fps to 30 and flags it for --format gif above the ceiling", () => {
    const plan = createRenderPlan({
      dir: projectDir,
      output: "result.gif",
      format: "gif",
      fps: "60",
    });
    expect(plan.fps).toEqual({ num: 30, den: 1 });
    expect(plan.gifFpsCapped).toBe(true);
  });

  it("does not flag gifFpsCapped for gif fps at or below the ceiling", () => {
    const plan = createRenderPlan({
      dir: projectDir,
      output: "result.gif",
      format: "gif",
      fps: "24",
    });
    expect(plan.fps).toEqual({ num: 24, den: 1 });
    expect(plan.gifFpsCapped).toBe(false);
  });

  it("does not flag gifFpsCapped for non-gif formats regardless of fps", () => {
    const plan = createRenderPlan({
      dir: projectDir,
      output: "result.mp4",
      format: "mp4",
      fps: "60",
    });
    expect(plan.fps).toEqual({ num: 60, den: 1 });
    expect(plan.gifFpsCapped).toBe(false);
  });

  // The catalog join reaches the render event through the plan, so a plan that
  // silently drops it would leave every render reporting no catalog items.
  it("resolves catalog usage from the project manifest and the render entry", () => {
    writeFileSync(
      join(projectDir, "index.html"),
      '<main data-composition-id="main" data-width="1920" data-height="1080" data-fps="24">' +
        '<div data-composition-src="compositions/kept.html" data-duration="2"></div></main>',
    );
    mkdirSync(join(projectDir, "compositions"), { recursive: true });
    // `<template>`-wrapped, as sub-compositions are actually authored: template
    // content is inert, so a DOM scan of these files would find nothing.
    for (const name of ["kept", "dropped"]) {
      writeFileSync(
        join(projectDir, "compositions", `${name}.html`),
        `<template id="${name}-template"><div data-composition-id="${name}" data-width="1920" data-height="1080"></div></template>`,
      );
    }
    writeFileSync(
      join(projectDir, "hyperframes.json"),
      JSON.stringify({
        registry: "https://example.test",
        registryItems: [
          { name: "kept", type: "hyperframes:block", target: "compositions/kept.html" },
          { name: "dropped", type: "hyperframes:block", target: "compositions/dropped.html" },
        ],
      }),
    );

    const plan = createRenderPlan({ dir: projectDir, output: "result.mp4" });
    expect(plan.catalogUsage).toEqual({
      installed: ["dropped", "kept"],
      usedBlocks: ["kept"],
      manifestUnreadable: false,
    });
  });

  it("preserves an explicit strict-readiness opt-in", () => {
    const plan = createRenderPlan({ dir: projectDir, "best-effort": false });
    expect(plan.bestEffort).toBe(false);
  });

  it("runs outside scripts only with --include-outside-files", () => {
    expect(createRenderPlan({ dir: projectDir }).includeOutsideScripts).toBe(false);
    const included = createRenderPlan({ dir: projectDir, "include-outside-files": true });
    expect(included.includeOutsideScripts).toBe(true);
  });

  it.each([undefined, "off"])("preserves page motion blur override %s", (value) => {
    expect(createRenderPlan({ dir: projectDir, "page-motion-blur": value }).pageMotionBlur).toBe(
      value,
    );
  });

  it.each(["", "on", "false", "OFF"])("rejects unsupported page motion blur value %s", (value) => {
    expect(() => createRenderPlan({ dir: projectDir, "page-motion-blur": value })).toThrow(
      CliUsageError,
    );
  });

  it("preserves an aspect-agnostic resolution alias through the execution plan", () => {
    const plan = createRenderPlan({ dir: projectDir, resolution: "1080p" });
    expect(plan.outputResolution).toBe("landscape");
    expect(plan.outputResolutionAspectAgnostic).toBe(true);
    expect(plan.outputResolutionRaw).toBe("1080p");
  });

  it("classifies malformed command input as a usage error", () => {
    expect(() => createRenderPlan({ dir: projectDir, quality: "maximum" })).toThrow(CliUsageError);
  });

  it("maps looks to standard encode with CRF 16, and delivery to high", () => {
    expect(createRenderPlan({ dir: projectDir, quality: "looks" })).toMatchObject({
      quality: "standard",
      crf: 16,
    });
    expect(createRenderPlan({ dir: projectDir, quality: "delivery" })).toMatchObject({
      quality: "high",
      crf: undefined,
    });
    expect(createRenderPlan({ dir: projectDir })).toMatchObject({ quality: "standard", crf: 16 });
  });

  it("does not inject looks CRF when --crf or MOV is already set", () => {
    expect(createRenderPlan({ dir: projectDir, quality: "looks", crf: "20" }).crf).toBe(20);
    expect(
      createRenderPlan({ dir: projectDir, format: "mov", quality: "looks" }).crf,
    ).toBeUndefined();
  });

  it.each([
    ["--crf", { crf: "18" }],
    ["--video-bitrate", { "video-bitrate": "78M" }],
  ])("rejects unsupported %s rate control for ProRes MOV", (flag, encoderArgs) => {
    expect(() => createRenderPlan({ dir: projectDir, format: "mov", ...encoderArgs })).toThrow(
      CliUsageError,
    );
    expect(vi.mocked(console.error).mock.calls.flat().join("\n")).toContain(flag);
    expect(vi.mocked(console.error).mock.calls.flat().join("\n")).toContain(
      "MOV rate is set by the ProRes profile",
    );
  });

  it("takes --prores-profile on MOV only", () => {
    expect(
      createRenderPlan({ dir: projectDir, format: "mov", "prores-profile": "hq" }).proresProfile,
    ).toBe("hq");
    expect(() =>
      createRenderPlan({ dir: projectDir, format: "mp4", "prores-profile": "hq" }),
    ).toThrow(CliUsageError);
    expect(vi.mocked(console.error).mock.calls.flat().join("\n")).toContain(
      "ProRes profile applies to MOV",
    );
  });

  it("keeps MOV quality tiers on the fixed alpha-preserving profile", () => {
    const plan = createRenderPlan({ dir: projectDir, format: "mov", quality: "high" });

    expect(plan).toMatchObject({ format: "mov", quality: "high" });
    expect(plan.crf).toBeUndefined();
    expect(plan.videoBitrate).toBeUndefined();
  });

  it("plans HLS as directory output with the default segment length", () => {
    const plan = createRenderPlan({ dir: projectDir, format: "hls" });

    expect(plan.format).toBe("hls");
    expect(plan.hlsSegmentSeconds).toBe(4);
    // No extension: outputPath is the directory the playlists are written into.
    expect(plan.outputPath.startsWith(join(projectDir, "renders", plan.project.name))).toBe(true);
    expect(basename(plan.outputPath)).not.toContain(".");
  });

  it("writes the default output under the project's renders folder whatever the cwd is", () => {
    vi.spyOn(process, "cwd").mockReturnValue(parse(projectDir).root);
    const plan = createRenderPlan({ dir: projectDir });

    expect(dirname(plan.outputPath)).toBe(join(projectDir, "renders"));
  });

  it("carries an explicit --hls-segment-seconds and rejects a fractional one", () => {
    expect(
      createRenderPlan({ dir: projectDir, format: "hls", "hls-segment-seconds": "6" })
        .hlsSegmentSeconds,
    ).toBe(6);
    expect(() =>
      createRenderPlan({ dir: projectDir, format: "hls", "hls-segment-seconds": "2.5" }),
    ).toThrow(CliUsageError);
  });

  it("leaves hlsSegmentSeconds unset for other formats", () => {
    expect(
      createRenderPlan({ dir: projectDir, format: "mp4", "hls-segment-seconds": "6" })
        .hlsSegmentSeconds,
    ).toBeUndefined();
  });

  it.each([
    ["--hdr", { hdr: true }],
    ["--gpu", { gpu: true }],
  ])("rejects %s with HLS output", (flag, conflicting) => {
    expect(() => createRenderPlan({ dir: projectDir, format: "hls", ...conflicting })).toThrow(
      CliUsageError,
    );
    expect(vi.mocked(console.error).mock.calls.flat().join("\n")).toContain(flag);
  });

  it("defaults chroma subsampling to 4:2:0 and accepts 4:4:4 for SDR mp4", () => {
    expect(createRenderPlan({ dir: projectDir }).chromaSubsampling).toBe("420");
    expect(
      createRenderPlan({ dir: projectDir, "chroma-subsampling": "444" }).chromaSubsampling,
    ).toBe("444");
    expect(
      createRenderPlan({ dir: projectDir, "chroma-subsampling": "444", sdr: true })
        .chromaSubsampling,
    ).toBe("444");
  });

  it("rejects an unknown chroma-subsampling value", () => {
    expect(() => createRenderPlan({ dir: projectDir, "chroma-subsampling": "422" })).toThrow(
      CliUsageError,
    );
    expect(vi.mocked(console.error).mock.calls.flat().join("\n")).toContain("Must be 420 or 444");
  });

  it.each([
    ["--format webm", { format: "webm" }],
    ["--format mov", { format: "mov" }],
    ["--format gif", { format: "gif" }],
    ["--format png-sequence", { format: "png-sequence" }],
    ["--format hls", { format: "hls" }],
    ["--gpu", { gpu: true }],
    ["--hdr", { hdr: true }],
  ])("rejects --chroma-subsampling 444 with %s", (flag, conflicting) => {
    expect(() =>
      createRenderPlan({ dir: projectDir, "chroma-subsampling": "444", ...conflicting }),
    ).toThrow(CliUsageError);
    expect(vi.mocked(console.error).mock.calls.flat().join("\n")).toContain(flag);
  });

  it("keeps MP4 and WebM rate controls available", () => {
    expect(createRenderPlan({ dir: projectDir, format: "mp4", crf: "18" }).crf).toBe(18);
    expect(
      createRenderPlan({ dir: projectDir, format: "webm", "video-bitrate": "10M" }).videoBitrate,
    ).toBe("10M");
  });

  it("carries the delivery options into the plan for MP4 and refuses them for other formats", () => {
    const flags = { "keyframe-interval": "2", "max-bitrate": "8M", "buffer-size": "12M" };
    expect(createRenderPlan({ dir: projectDir, format: "mp4", ...flags })).toMatchObject({
      keyframeIntervalSeconds: 2,
      maxBitrate: "8M",
      bufferSize: "12M",
    });
    expect(createRenderPlan({ dir: projectDir }).maxBitrate).toBeUndefined();
    for (const format of ["webm", "mov", "gif", "hls"]) {
      expect(() => createRenderPlan({ dir: projectDir, format, ...flags })).toThrow(CliUsageError);
    }
  });

  it("carries --start and --end into the plan for any format, frame rate and HDR, and refuses a bad span", () => {
    expect(createRenderPlan({ dir: projectDir, start: "2.5", end: "6" }).range).toEqual({
      startSeconds: 2.5,
      endSeconds: 6,
    });
    expect(createRenderPlan({ dir: projectDir, end: "4" }).range).toEqual({
      startSeconds: 0,
      endSeconds: 4,
    });
    expect(createRenderPlan({ dir: projectDir }).range).toBeUndefined();
    for (const flags of [{ format: "webm" }, { fps: "30000/1001" }, { fps: "50" }, { hdr: true }]) {
      expect(createRenderPlan({ dir: projectDir, start: "1", ...flags }).range).toEqual({
        startSeconds: 1,
        endSeconds: undefined,
      });
    }
    const refused: Array<Record<string, string | boolean>> = [
      { start: "-1" },
      { start: "abc" },
      { start: "5", end: "5" },
    ];
    for (const flags of refused) {
      expect(() => createRenderPlan({ dir: projectDir, ...flags })).toThrow(CliUsageError);
    }
  });

  it("rejects batch and single-render variables before execution", () => {
    expect(() =>
      createRenderPlan({ dir: projectDir, batch: "rows.json", variables: '{"name":"Ada"}' }),
    ).toThrow(CliUsageError);
  });

  it("keeps environment changes declarative until execution", () => {
    const previous = process.env.PRODUCER_LOW_MEMORY_MODE;
    delete process.env.PRODUCER_LOW_MEMORY_MODE;
    try {
      const plan = createRenderPlan({ dir: projectDir, "low-memory-mode": true });
      expect(plan.environment).toEqual({ PRODUCER_LOW_MEMORY_MODE: "true" });
      expect(process.env.PRODUCER_LOW_MEMORY_MODE).toBeUndefined();
    } finally {
      if (previous === undefined) delete process.env.PRODUCER_LOW_MEMORY_MODE;
      else process.env.PRODUCER_LOW_MEMORY_MODE = previous;
    }
  });

  it("resolves a relative frame-cache directory into the execution environment", () => {
    const plan = createRenderPlan({ dir: projectDir, "frames-cache-dir": "./frame-cache" });
    expect(plan.environment.HYPERFRAMES_EXTRACT_CACHE_DIR).toBe(resolve("./frame-cache"));
  });

  it("preserves frame-cache disable aliases for engine normalization", () => {
    const plan = createRenderPlan({ dir: projectDir, "frames-cache-dir": "OFF" });
    expect(plan.environment.HYPERFRAMES_EXTRACT_CACHE_DIR).toBe("OFF");
  });

  it("attributes a flag-less render to the skill persisted in hyperframes.json", () => {
    writeFileSync(
      join(projectDir, "hyperframes.json"),
      JSON.stringify({ authoringSkill: "product-launch-video" }),
    );
    const plan = createRenderPlan({ dir: projectDir });
    expect(plan.authoringSkill).toBe("product-launch-video");
    expect(plan.authoringSkillSource).toBe("project-config");
    expect(plan.invalidAuthoringSkill).toBeUndefined();
  });

  it("lets an explicit --skill flag override the persisted project owner", () => {
    writeFileSync(
      join(projectDir, "hyperframes.json"),
      JSON.stringify({ authoringSkill: "product-launch-video" }),
    );
    const plan = createRenderPlan({ dir: projectDir, skill: "motion-graphics" });
    expect(plan.authoringSkill).toBe("motion-graphics");
    expect(plan.authoringSkillSource).toBe("flag");
  });

  it("reports no authoring skill source when neither a flag nor a project config resolved one", () => {
    const plan = createRenderPlan({ dir: projectDir });
    expect(plan.authoringSkill).toBeUndefined();
    expect(plan.authoringSkillSource).toBeUndefined();
  });

  it("preserves a malformed --skill value for telemetry without adopting it as authoringSkill", () => {
    writeFileSync(
      join(projectDir, "hyperframes.json"),
      JSON.stringify({ authoringSkill: "product-launch-video" }),
    );
    // Fails SKILL_SLUG (spaces, uppercase): normalizeSkillSlug rejects the shape,
    // not a registry of known skill names.
    const plan = createRenderPlan({ dir: projectDir, skill: "Not A Skill!" });
    expect(plan.invalidAuthoringSkill).toBe("Not A Skill!");
    // The invalid flag never wins attribution: the project's own config still does.
    expect(plan.authoringSkill).toBe("product-launch-video");
    expect(plan.authoringSkillSource).toBe("project-config");
  });

  describe("hfEnvOverrides", () => {
    const savedEnv: Record<string, string | undefined> = {};
    const OVERRIDE_KEYS = [
      "HF_DE_VERIFY",
      "HF_TEST_ENV_INT",
      "HYPERFRAMES_ZZZ_TEST_OVERRIDE",
      "HYPERFRAMES_AAA_TEST_OVERRIDE",
      "HF_SHADER_WORKER_ENTRY",
    ];

    beforeEach(() => {
      for (const key of OVERRIDE_KEYS) savedEnv[key] = process.env[key];
    });

    afterEach(() => {
      for (const key of OVERRIDE_KEYS) {
        if (savedEnv[key] === undefined) delete process.env[key];
        else process.env[key] = savedEnv[key];
      }
    });

    it("reports an array (never absent) and never includes a key this test didn't set", () => {
      for (const key of OVERRIDE_KEYS) delete process.env[key];
      const plan = createRenderPlan({ dir: projectDir });
      expect(Array.isArray(plan.hfEnvOverrides)).toBe(true);
      for (const key of OVERRIDE_KEYS) expect(plan.hfEnvOverrides).not.toContain(key);
    });

    it("reports the sorted names (never values) of set HF_/HYPERFRAMES_ env vars", () => {
      process.env.HF_TEST_ENV_INT = "some-path-that-must-not-leak";
      process.env.HYPERFRAMES_ZZZ_TEST_OVERRIDE = "another-secret-looking-value";
      const plan = createRenderPlan({ dir: projectDir });
      expect(plan.hfEnvOverrides).toContain("HF_TEST_ENV_INT");
      expect(plan.hfEnvOverrides).toContain("HYPERFRAMES_ZZZ_TEST_OVERRIDE");
      expect(plan.hfEnvOverrides.join(" ")).not.toContain("some-path-that-must-not-leak");
      expect(plan.hfEnvOverrides.join(" ")).not.toContain("another-secret-looking-value");
    });

    it("sorts names rather than reporting them in process.env's insertion order", () => {
      process.env.HYPERFRAMES_ZZZ_TEST_OVERRIDE = "1";
      process.env.HYPERFRAMES_AAA_TEST_OVERRIDE = "1";
      const plan = createRenderPlan({ dir: projectDir });
      const indexOfAaa = plan.hfEnvOverrides.indexOf("HYPERFRAMES_AAA_TEST_OVERRIDE");
      const indexOfZzz = plan.hfEnvOverrides.indexOf("HYPERFRAMES_ZZZ_TEST_OVERRIDE");
      expect(indexOfAaa).toBeGreaterThanOrEqual(0);
      expect(indexOfAaa).toBeLessThan(indexOfZzz);
    });

    it("never reports the CLI's own shader-worker bootstrap key as an operator override", () => {
      // A real CLI run reaches this point with the key already set by cli.ts's bootstrap;
      // no test in this file goes through that bootstrap, so set it here.
      process.env.HF_SHADER_WORKER_ENTRY = "/some/dist/shaderTransitionWorker.js";
      const plan = createRenderPlan({ dir: projectDir });
      expect(plan.hfEnvOverrides).not.toContain("HF_SHADER_WORKER_ENTRY");
    });
  });

  it("defaults the segmented resume flags off and reads --resume / --keep-segments", () => {
    const off = createRenderPlan({ dir: projectDir });
    expect(off.resumeSegments).toBe(false);
    expect(off.keepSegments).toBe(false);
    const on = createRenderPlan({ dir: projectDir, resume: true, "keep-segments": true });
    expect(on.resumeSegments).toBe(true);
    expect(on.keepSegments).toBe(true);
  });
});
