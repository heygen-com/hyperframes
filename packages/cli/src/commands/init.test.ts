import { describe, expect, it, vi } from "vitest";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  applyResolutionPreset,
  injectTailwindBrowserScript,
  nameTooLongMessage,
  resolveVideoDurationSeconds,
  transcodeToMp4,
} from "./init.js";

const cliEntry = resolve(fileURLToPath(import.meta.url), "..", "..", "cli.ts");
const initSource = readFileSync(new URL("./init.ts", import.meta.url), "utf-8");
const tailwindScript =
  '<script src="https://cdn.jsdelivr.net/npm/@tailwindcss/browser@4.2.4/dist/index.global.js" integrity="sha384-v5YF9xS+gLRWdvrQ0u/WRbCkjSIH0NjHIPe8tBL1ZRrmI7PiSH6LLdzs0aAIMCuh" crossorigin="anonymous"></script>';

// Spawns `bun` directly because the CLI entry is a .ts file that needs a
// TypeScript-aware runtime. vitest runs under node, so `process.execPath`
// would be node and couldn't load the entry. This repo hard-depends on bun
// (package.json scripts), so assuming it's on PATH is safe.
function runInit(
  args: string[],
  opts: { skillsEnvOptOut?: boolean; env?: Record<string, string> } = {},
): { status: number; stdout: string; stderr: string } {
  const env = { ...process.env, HYPERFRAMES_SKIP_SKILLS: "1", ...opts.env } as Record<
    string,
    string | undefined
  >;
  // Default keeps tests offline and fast; a test passes false to rely on the flag alone.
  if (opts.skillsEnvOptOut === false) delete env.HYPERFRAMES_SKIP_SKILLS;
  const res = spawnSync("bun", ["run", cliEntry, "init", ...args], {
    encoding: "utf-8",
    timeout: 30_000,
    env,
  });
  return {
    status: res.status ?? -1,
    stdout: res.stdout,
    stderr: res.stderr,
  };
}

function expectScaffoldedScripts(target: string): void {
  const pkg = JSON.parse(readFileSync(join(target, "package.json"), "utf-8")) as {
    scripts?: Record<string, string>;
  };
  expect(pkg.scripts).toMatchObject({
    dev: "npx --yes hyperframes preview",
    check: "npx --yes hyperframes check",
    render: "npx --yes hyperframes render",
    share: "npx --yes hyperframes share",
  });
  expect(Object.keys(pkg.scripts ?? {}).sort()).toEqual(["check", "dev", "render", "share"]);
}

describe("hyperframes init flag rename", () => {
  it("selects the language-compatible model before both eager init downloads", () => {
    expect(initSource).toMatch(
      /const initialTranscriptionModel = initialModelForLanguage\(\s*modelFlag \?\? DEFAULT_MODEL,\s*languageFlag,?\s*\);/,
    );
    expect(initSource.match(/await ensureModel\(initialTranscriptionModel/g)).toHaveLength(2);
    expect(initSource).not.toMatch(/await ensureModel\(modelFlag/g);
  });

  it("bare init scaffolds the centered blank without --example", () => {
    const dir = mkdtempSync(join(tmpdir(), "hf-init-test-"));
    const target = join(dir, "proj");
    try {
      const res = runInit([target, "--non-interactive"]);
      expect(res.status).toBe(0);
      const html = readFileSync(join(target, "index.html"), "utf-8");
      expect(html).toContain('data-composition-id="main"');
      expect(html).toContain("display: flex");
      expect(html).toContain("align-items: center");
      expect(html).toContain("font-family: var(--font-display)");
      expect(html).toContain("tl.seek(0)");
      expect(html).not.toMatch(/transform:\s*translate\(-50%/);
      expect(html).toMatch(/#root\s*\{[^}]*width:\s*100%/);
      expect(html).not.toContain("window.__timelines = window.__timelines || {}");
      expect(readFileSync(join(target, "GEMINI.md"), "utf-8").trim()).toBe("@AGENTS.md");
      expectScaffoldedScripts(target);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("warns at the end of init when FFmpeg and FFprobe cannot be found", () => {
    const dir = mkdtempSync(join(tmpdir(), "hf-init-test-"));
    try {
      const missing = runInit([join(dir, "missing"), "--non-interactive"], {
        env: {
          HYPERFRAMES_FFMPEG_PATH: join(dir, "no-ffmpeg"),
          HYPERFRAMES_FFPROBE_PATH: join(dir, "no-ffprobe"),
        },
      });
      expect(missing.status).toBe(0);
      expect(missing.stdout).toContain("FFmpeg and FFprobe not found");
      expect(missing.stdout).toContain("render needs both");

      // Overrides only have to exist to count as found, so the test does not depend on a real install.
      const found = runInit([join(dir, "found"), "--non-interactive"], {
        env: { HYPERFRAMES_FFMPEG_PATH: cliEntry, HYPERFRAMES_FFPROBE_PATH: cliEntry },
      });
      expect(found.status).toBe(0);
      expect(found.stdout).not.toContain("not found");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects a following flag when --example has no value", () => {
    const dir = mkdtempSync(join(tmpdir(), "hf-init-test-"));
    const target = join(dir, "proj");
    try {
      const res = runInit([target, "--example", "--non-interactive"]);
      expect(res.status).toBe(2);
      expect(res.stderr).toContain("Missing value for --example");
      expect(existsSync(target)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each(["../x", "<folder>", "C:x"])(
    "rejects --example %s, which is not a plain name",
    (value) => {
      const dir = mkdtempSync(join(tmpdir(), "hf-init-test-"));
      const target = join(dir, "proj");
      const folder = join(dir, "other");
      try {
        mkdirSync(folder);
        writeFileSync(join(folder, "index.html"), "<html></html>");
        const example = value === "<folder>" ? folder : value;
        const res = runInit([target, "--example", example, "--non-interactive"]);
        expect(res.status).toBe(2);
        expect(res.stderr).toContain(`Invalid --example: "${example}"`);
        expect(existsSync(target)).toBe(false);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it("deprecated --agent still scaffolds the same centered blank", () => {
    const dir = mkdtempSync(join(tmpdir(), "hf-init-test-"));
    const target = join(dir, "proj");
    try {
      const res = runInit([target, "--agent"]);
      expect(res.status).toBe(0);
      const html = readFileSync(join(target, "index.html"), "utf-8");
      expect(html).toContain("font-family: var(--font-display)");
      expect(html).toContain("tl.seek(0)");
      expectScaffoldedScripts(target);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("--example blank scaffolds a bundled project with npm scripts", () => {
    const dir = mkdtempSync(join(tmpdir(), "hf-init-test-"));
    const target = join(dir, "proj");
    try {
      const res = runInit([target, "--example", "blank", "--non-interactive", "--skip-skills"]);
      expect(res.status).toBe(0);
      expect(existsSync(join(target, "index.html"))).toBe(true);
      expect(res.stdout).toContain("npm run dev");
      expect(res.stdout).toContain("npm run check");
      expect(res.stdout).toContain("npm run render");

      const pkg = JSON.parse(readFileSync(join(target, "package.json"), "utf-8")) as {
        private?: boolean;
        type?: string;
      };
      expect(pkg.private).toBe(true);
      expect(pkg.type).toBe("module");
      expectScaffoldedScripts(target);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("lists the new project as the person's own in the CLI's config folder", () => {
    const dir = mkdtempSync(join(tmpdir(), "hf-init-test-"));
    const target = join(dir, "proj");
    const config = join(dir, "config");
    try {
      const res = runInit([target, "--example", "blank", "--non-interactive", "--skip-skills"], {
        env: { HYPERFRAMES_CONFIG_DIR: config },
      });
      expect(res.status).toBe(0);
      const listed = JSON.parse(readFileSync(join(config, "own-projects.json"), "utf-8"));
      expect(Object.keys(listed.projects)).toEqual([realpathSync.native(target)]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("scaffolds into a folder holding only the hyperframes.json reverse start wrote, and keeps it", () => {
    const dir = mkdtempSync(join(tmpdir(), "hf-init-test-"));
    const target = join(dir, "proj");
    try {
      mkdirSync(target);
      const saved = { registry: "https://r.test", reverseSessionId: "rvs_fixture" };
      writeFileSync(join(target, "hyperframes.json"), JSON.stringify(saved));
      const res = runInit([target, "--example", "blank", "--non-interactive", "--skip-skills"]);
      expect(res.status).toBe(0);
      expect(existsSync(join(target, "index.html"))).toBe(true);
      expect(JSON.parse(readFileSync(join(target, "hyperframes.json"), "utf-8"))).toEqual(saved);

      const other = join(dir, "other");
      mkdirSync(other);
      writeFileSync(join(other, "hyperframes.json"), "{}");
      writeFileSync(join(other, "notes.txt"), "mine");
      const refused = runInit([other, "--example", "blank", "--non-interactive", "--skip-skills"]);
      expect(refused.status).not.toBe(0);
      expect(refused.stderr).toContain("not empty");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("--skip-skills alone leaves skills alone, without the env opt-out", () => {
    const dir = mkdtempSync(join(tmpdir(), "hf-init-test-"));
    const target = join(dir, "proj");
    try {
      const res = runInit([target, "--example", "blank", "--non-interactive", "--skip-skills"], {
        skillsEnvOptOut: false,
      });
      expect(res.status).toBe(0);
      expect(res.stdout).not.toContain("Checking AI coding skills");
      expect(res.stdout).not.toContain("temporarily ignored");
      // Installing skills is the person's step, so the hint is addressed to them.
      expect(res.stdout).toContain(
        "For the user: use your HyperFrames plugin, or install standalone skills with:",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("--tailwind enables Tailwind utilities in scaffolded HTML", () => {
    const dir = mkdtempSync(join(tmpdir(), "hf-init-test-"));
    const target = join(dir, "proj");
    try {
      const res = runInit([
        target,
        "--example",
        "blank",
        "--tailwind",
        "--non-interactive",
        "--skip-skills",
      ]);
      expect(res.status).toBe(0);

      const html = readFileSync(join(target, "index.html"), "utf-8");
      expect(html).toContain(tailwindScript);
      expect(html).toContain("window.__tailwindReady");

      expectScaffoldedScripts(target);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("inserts Tailwind before uppercase closing head tags", () => {
    const html = [
      "<!doctype html>",
      "<html>",
      "<head>",
      '  <SCRIPT src="./runtime.global.js"></SCRIPT>',
      "</HEAD>",
      "</html>",
    ].join("\n");

    const injected = injectTailwindBrowserScript(html);
    expect(injected.indexOf('  <SCRIPT src="./runtime.global.js"></SCRIPT>')).toBeLessThan(
      injected.indexOf(tailwindScript),
    );
    expect(injected.indexOf(tailwindScript)).toBeLessThan(injected.indexOf("</HEAD>"));
  });

  it("inserts Tailwind into single-line HTML heads", () => {
    const html = "<!doctype html><html><head><title>x</title></head><body></body></html>";

    expect(injectTailwindBrowserScript(html)).toContain(`${tailwindScript}\n</head>`);
  });

  it("does not duplicate Tailwind support when it is already present", () => {
    const html = ["<!doctype html>", "<html>", "<head>", tailwindScript, "</head>", "</html>"].join(
      "\n",
    );

    expect(injectTailwindBrowserScript(html)).toBe(html);
  });

  it("keeps the readiness shim free of render-loop APIs", () => {
    const html = "<!doctype html><html><head></head><body></body></html>";
    const injected = injectTailwindBrowserScript(html);

    expect(injected).not.toContain("Date.now");
    expect(injected).not.toContain("requestAnimationFrame");
    expect(injected).not.toContain("setTimeout");
  });

  it("packs from-file and wires --video into the composition", () => {
    const copySource = readFileSync(
      new URL("../../scripts/build-copy.mjs", import.meta.url),
      "utf-8",
    );
    expect(copySource).toContain('for (const tmpl of ["blank", "from-file", "_shared"])');
    const dir = mkdtempSync(join(tmpdir(), "hf-init-test-"));
    const target = join(dir, "proj");
    const clip = join(dir, "clip.mp4");
    copyFileSync(
      resolve(
        fileURLToPath(import.meta.url),
        "../../../../studio/tests/e2e/fixtures/design-panel-qa/assets/test.mp4",
      ),
      clip,
    );
    try {
      const res = runInit([target, "--non-interactive", "--skip-transcribe", "--video", clip]);
      expect(res.status).toBe(0);
      const html = readFileSync(join(target, "index.html"), "utf-8");
      const video = html.match(/<video\b[^>]*>/)?.[0] ?? "";
      expect(video).toContain('id="a-roll"');
      expect(video).toContain('src="clip.mp4"');
      expect(video).toContain('data-has-audio="true"');
      expect(video).not.toMatch(/\bmuted\b/);
      expect(html).not.toMatch(/<audio\b/);
      expect(existsSync(join(target, "clip.mp4"))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each([
    ["portrait.mp4", "1080", "1920"],
    ["rotated-portrait.mp4", "1080", "1920"],
    ["three-four.mp4", "1080", "1440"],
    ["four-three.mp4", "1440", "1080"],
    ["square.mp4", "1080", "1080"],
    ["anamorphic.mp4", "1920", "1080"],
  ])("sizes the project to the --video's shape as it plays (%s)", (fixture, width, height) => {
    const dir = mkdtempSync(join(tmpdir(), "hf-init-portrait-"));
    const target = join(dir, "proj");
    const clip = join(dir, fixture);
    copyFileSync(resolve(fileURLToPath(import.meta.url), `../__fixtures__/${fixture}`), clip);
    try {
      const res = runInit([target, "--non-interactive", "--skip-transcribe", "--video", clip]);
      expect(res.status).toBe(0);
      const root = readFileSync(join(target, "index.html"), "utf-8").match(
        /<div\b[^>]*data-composition-id="main"[^>]*>/,
      )?.[0];
      expect(root).toContain(`data-width="${width}"`);
      expect(root).toContain(`data-height="${height}"`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("scaffolds a silent --video as a muted clip with no audio element", () => {
    const dir = mkdtempSync(join(tmpdir(), "hf-init-silent-"));
    const target = join(dir, "proj");
    const clip = join(dir, "silent.mp4");
    copyFileSync(resolve(fileURLToPath(import.meta.url), "../__fixtures__/silent.mp4"), clip);
    try {
      const res = runInit([target, "--non-interactive", "--skip-transcribe", "--video", clip]);
      expect(res.status).toBe(0);
      const html = readFileSync(join(target, "index.html"), "utf-8");
      const video = html.match(/<video\b[^>]*>/)?.[0] ?? "";
      expect(video).toMatch(/\bmuted\b/);
      expect(video).not.toContain("data-has-audio");
      expect(html).not.toMatch(/<audio\b/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("converts a Theora --video to H.264 MP4", () => {
    const dir = mkdtempSync(join(tmpdir(), "hf-init-theora-"));
    const target = join(dir, "proj");
    const clip = join(dir, "clip.ogv");
    copyFileSync(resolve(fileURLToPath(import.meta.url), "../__fixtures__/theora.ogv"), clip);
    try {
      const res = runInit([target, "--non-interactive", "--skip-transcribe", "--video", clip]);
      expect(res.status).toBe(0);
      const video = readFileSync(join(target, "index.html"), "utf-8").match(/<video\b[^>]*>/)?.[0];
      expect(video).toContain('src="clip.mp4"');
      expect(existsSync(join(target, "clip.ogv"))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("--keep-original copies a non-web --video as is instead of converting it", () => {
    const dir = mkdtempSync(join(tmpdir(), "hf-init-keep-"));
    const target = join(dir, "proj");
    const clip = join(dir, "clip.mov");
    const fixture = resolve(fileURLToPath(import.meta.url), "../__fixtures__/mpeg4.mp4");
    copyFileSync(fixture, clip);
    try {
      const res = runInit([
        target,
        "--non-interactive",
        "--skip-transcribe",
        "--keep-original",
        "--video",
        clip,
      ]);
      expect(res.status).toBe(0);
      const video = readFileSync(join(target, "index.html"), "utf-8").match(/<video\b[^>]*>/)?.[0];
      expect(video).toContain('src="clip.mov"');
      expect(readFileSync(join(target, "clip.mov"))).toEqual(readFileSync(fixture));
      expect(existsSync(join(target, "clip.mp4"))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("wires --audio into the composition without creating a video clip", () => {
    const dir = mkdtempSync(join(tmpdir(), "hf-init-audio-test-"));
    const target = join(dir, "proj");
    const audio = join(dir, "track.wav");
    copyFileSync(
      resolve(
        fileURLToPath(import.meta.url),
        "../../../../producer/tests/audio-mux-parity/src/assets/tone.wav",
      ),
      audio,
    );
    try {
      const res = runInit([target, "--non-interactive", "--skip-transcribe", "--audio", audio]);
      expect(res.status).toBe(0);
      expect(res.stdout.startsWith("Audio: track.wav\nCreated ")).toBe(true);
      const html = readFileSync(join(target, "index.html"), "utf-8");
      expect(html).toMatch(/<audio\b[^>]*src="track\.wav"/);
      expect(html).not.toMatch(/<video\b/);
      // tone.wav is 3 s; the root and the <audio> both carry the probed length, not the 10 s default.
      expect(html).toMatch(/<audio\b[^>]*data-duration="3"/);
      expect(html).toMatch(/<div[^>]*id="root"[^>]*data-duration="3"/);
      expect(html).not.toContain("__VIDEO_SRC__");
      expect(html).not.toContain("__AUDIO_SRC__");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("-v works as the short alias for --video", () => {
    const dir = mkdtempSync(join(tmpdir(), "hf-init-test-"));
    const target = join(dir, "proj");
    try {
      const res = runInit([
        target,
        "--example",
        "blank",
        "--non-interactive",
        "--skip-skills",
        "-v",
        "missing.mp4",
      ]);
      expect(res.status).toBe(1);
      expect(res.stderr).toContain("Video file not found: missing.mp4");
      expect(existsSync(target)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("uses the video stream duration when audio outlasts the final video frame", () => {
    expect(
      resolveVideoDurationSeconds({
        streamDuration: 1,
        frameDuration: 1,
        formatDuration: 1.2,
      }),
    ).toBe(1);
  });

  it("falls through unusable stream durations before using the container duration", () => {
    expect(
      resolveVideoDurationSeconds({
        streamDuration: 0,
        frameDuration: Number.NaN,
        formatDuration: 1.2,
      }),
    ).toBe(1.2);
  });

  it("--audio with a missing file fails without creating the project directory", () => {
    const dir = mkdtempSync(join(tmpdir(), "hf-init-test-"));
    const target = join(dir, "proj");
    try {
      const res = runInit([
        target,
        "--example",
        "blank",
        "--non-interactive",
        "--skip-skills",
        "--audio",
        "missing.mp3",
      ]);
      expect(res.status).toBe(1);
      expect(res.stderr).toContain("Audio file not found: missing.mp3");
      expect(existsSync(target)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("--video and --audio together fail without creating the project directory", () => {
    const dir = mkdtempSync(join(tmpdir(), "hf-init-test-"));
    const target = join(dir, "proj");
    try {
      const res = runInit([
        target,
        "--example",
        "blank",
        "--non-interactive",
        "--skip-skills",
        "--video",
        "clip.mp4",
        "--audio",
        "track.mp3",
      ]);
      expect(res.status).toBe(2);
      expect(res.stderr).toContain("Cannot use --video and --audio together");
      expect(existsSync(target)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("a name longer than a folder name can be fails in one plain sentence, before any folder is made", () => {
    const dir = mkdtempSync(join(tmpdir(), "hf-init-test-"));
    const target = join(dir, "a".repeat(256));
    const unit = process.platform === "linux" ? "bytes" : "characters";
    try {
      const res = runInit([target, "--example", "blank", "--non-interactive", "--skip-skills"]);
      expect(res.status).toBe(1);
      expect(res.stderr).toContain(
        `That name is 256 ${unit} long; a folder name can be at most 255 ${unit}.`,
      );
      expect(res.stderr).not.toContain("ENAMETOOLONG");
      expect(res.stderr).not.toContain(dir);
      expect(existsSync(target)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("a name exactly as long as a folder name can be scaffolds", () => {
    const dir = mkdtempSync(join(tmpdir(), "hf-init-test-"));
    const target = join(dir, "a".repeat(255));
    try {
      const res = runInit([target, "--example", "blank", "--non-interactive", "--skip-skills"]);
      expect(res.status).toBe(0);
      expect(existsSync(join(target, "index.html"))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("measures a name as the disk does: UTF-8 bytes on Linux, UTF-16 units on macOS and Windows", () => {
    const accented = "é".repeat(128); // 128 characters, 256 bytes
    expect(nameTooLongMessage(accented, "linux")).toBe(
      "That name is 256 bytes long; a folder name can be at most 255 bytes.",
    );
    expect(nameTooLongMessage(accented, "darwin")).toBeNull();
    expect(nameTooLongMessage("é".repeat(127), "linux")).toBeNull();
    expect(nameTooLongMessage("a".repeat(256), "darwin")).toBe(
      "That name is 256 characters long; a folder name can be at most 255 characters.",
    );
    expect(nameTooLongMessage("a".repeat(255), "win32")).toBeNull();
    // Each folder in a nested name is held to the limit, not the whole path.
    expect(nameTooLongMessage(`parent/${"a".repeat(255)}`, "linux")).toBeNull();
    expect(nameTooLongMessage(`parent/${"a".repeat(256)}`, "linux")).toContain("256 bytes");
  });

  it("validates the resolved destination after parent segments remove a long folder", () => {
    const dir = mkdtempSync(join(tmpdir(), "hf-init-test-"));
    const target = `${dir}/${"a".repeat(256)}/../project`;
    try {
      const res = runInit([target, "--example", "blank", "--non-interactive", "--skip-skills"]);
      expect(res.status).toBe(0);
      expect(existsSync(join(dir, "project", "index.html"))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("measures Windows backslash-separated folders individually", () => {
    expect(nameTooLongMessage(`parent\\${"a".repeat(255)}`, "win32")).toBeNull();
    expect(nameTooLongMessage(`parent\\${"a".repeat(256)}`, "win32")).toContain("256 characters");
  });

  it("-V prints a migration error instead of version fast-path", () => {
    const dir = mkdtempSync(join(tmpdir(), "hf-init-test-"));
    const target = join(dir, "proj");
    try {
      const res = runInit([
        target,
        "--example",
        "blank",
        "--non-interactive",
        "--skip-skills",
        "-V",
        "missing.mp4",
      ]);
      expect(res.status).toBe(2);
      expect(res.stderr).toContain("The -V short flag no longer maps to --video");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // fails without the fix: the next steps printed `cd` with a path that is not the folder's.
  it.skipIf(process.platform === "win32")(
    "prints the next steps as bare commands for a folder whose name cannot be typed back",
    () => {
      const dir = mkdtempSync(join(tmpdir(), "hf-init-test-"));
      const target = join(dir, "my\nfilm");
      try {
        const res = runInit([target, "--example", "blank", "--non-interactive", "--skip-skills"]);
        expect(res.status).toBe(0);
        expect(existsSync(join(target, "index.html"))).toBe(true);
        expect(res.stdout).toContain("Get started, from the project folder:\n");
        for (const step of ["dev", "check", "render"])
          expect(res.stdout).toContain(`\n     npm run ${step}\n`);
        expect(res.stdout).not.toMatch(/\bcd |&&/);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it("prints next steps a shell runs as written for a name with a space", () => {
    const dir = mkdtempSync(join(tmpdir(), "hf-init-test-"));
    const target = join(dir, "my film");
    try {
      const res = runInit([target, "--example", "blank", "--non-interactive", "--skip-skills"]);
      expect(res.status).toBe(0);
      expect(res.stdout).toContain(`cd "${target}" && npm run dev`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // fails without the fix: the example command carried the values as shown, which is not what was typed.
  it.each([
    ["--template", "--example <example>"],
    ["-V", "--video <file>"],
  ])(
    "%s prints an example with placeholders for values that cannot be typed back",
    (flag, shown) => {
      const bell = String.fromCharCode(7);
      const res = runInit([
        `pro${bell}j`,
        flag,
        `bl${bell}ank`,
        "--non-interactive",
        "--skip-skills",
      ]);
      expect(res.status).toBe(2);
      expect(res.stderr).toContain(`npx hyperframes init <name> ${shown}`);
      expect(res.stderr).not.toContain(bell);
      expect(res.stderr).not.toContain("\\x07");
    },
  );

  // One row per init failure line that names something the caller typed.
  describe("a failure line shows the value as text", () => {
    type Row = {
      name: string;
      args: string[];
      before?: (dir: string) => void;
      after?: (dir: string) => void;
      shown?: string;
      exit: number;
      stderr?: string;
      stdout?: string;
      // Windows refuses control characters in folder names; root ignores folder permissions.
      skip?: boolean;
    };
    const posixOnly = process.platform === "win32";
    const rows: Row[] = [
      {
        name: "the renamed --template flag",
        args: ["proj", "--template", "bl\u0007a\nnk  "],
        shown: "--example <example>",
        exit: 2,
        stderr:
          "The --template flag was renamed to --example. Example:\n  npx hyperframes init proj --example <example>\n",
      },
      {
        name: "the renamed -V flag",
        args: ["proj", "-V", "cl\u0007i\np.mp4  "],
        shown: "--video <file>",
        exit: 2,
        stderr:
          "The -V short flag no longer maps to --video. Use --video (or -v). Example:\n  npx hyperframes init proj --video <file>\n",
      },
      {
        name: "a refused --resolution",
        args: ["proj", "--resolution", "b\u0007a\nd  "],
        shown: 'Invalid --resolution: "b\\x07a\nd  "',
        exit: 2,
      },
      {
        name: "a refused --example",
        args: ["proj", "--example", "b\u0007a\nd  "],
        shown: 'Invalid --example: "b\\x07a\nd  "',
        exit: 2,
      },
      {
        name: "a folder that is not empty",
        args: ["fu\u0007l\nl  "],
        before: (dir) => {
          mkdirSync(join(dir, "fu\u0007l\nl  "));
          writeFileSync(join(dir, "fu\u0007l\nl  ", "notes.txt"), "");
        },
        shown: "fu\\x07l\nl  ",
        exit: 1,
        skip: posixOnly,
      },
      {
        name: "a missing --video",
        args: ["proj", "--video", "cl\u0007i\np.mp4  "],
        shown: "Video file not found: cl\\x07i\np.mp4  ",
        exit: 1,
      },
      {
        name: "a missing --audio",
        args: ["proj", "--audio", "so\u0007n\ng.mp3  "],
        shown: "Audio file not found: so\\x07n\ng.mp3  ",
        exit: 1,
      },
      {
        name: "an example that cannot be written",
        args: ["lo\u0007cked", "--audio", "lo\u0007cked/a.wav", "--skip-transcribe"],
        before: (dir) => {
          mkdirSync(join(dir, "lo\u0007cked"));
          writeFileSync(join(dir, "lo\u0007cked", "a.wav"), "");
          chmodSync(join(dir, "lo\u0007cked"), 0o555);
        },
        after: (dir) => chmodSync(join(dir, "lo\u0007cked"), 0o755),
        shown: 'Failed to scaffold example "from-file": ',
        exit: 1,
        skip: posixOnly || process.getuid?.() === 0,
      },
      {
        name: "a finished project, whose status line still comes first",
        args: ["done", "--audio", "a.wav", "--skip-transcribe"],
        before: (dir) => writeFileSync(join(dir, "a.wav"), ""),
        stdout: "Audio: a.wav\nCreated done/\n",
        exit: 0,
      },
      {
        name: "the renamed --template flag with values the shell would split",
        args: ["my film", "--template", "two words"],
        exit: 2,
        stderr:
          'The --template flag was renamed to --example. Example:\n  npx hyperframes init "my film" --example "two words"\n',
      },
      {
        name: "the renamed -V flag with a value in two words",
        args: ["proj", "-V", "two words.mp4"],
        exit: 2,
        stderr:
          'The -V short flag no longer maps to --video. Use --video (or -v). Example:\n  npx hyperframes init proj --video "two words.mp4"\n',
      },
    ];

    it.each(rows.filter((row) => !row.skip))("$name", (row) => {
      const dir = mkdtempSync(join(tmpdir(), "hf-init-test-"));
      row.before?.(dir);
      try {
        const res = spawnSync("bun", ["run", cliEntry, "init", ...row.args, "--non-interactive"], {
          cwd: dir,
          encoding: "utf-8",
          timeout: 30_000,
          env: { ...process.env, HYPERFRAMES_SKIP_SKILLS: "1" },
        });
        expect(res.status).toBe(row.exit);
        if (row.stdout !== undefined) return expect(res.stdout.startsWith(row.stdout)).toBe(true);
        expect(res.stderr).toContain(row.shown ?? "");
        expect(res.stderr).not.toContain("\u0007");
        if (row.stderr !== undefined) expect(res.stderr).toBe(row.stderr);
      } finally {
        row.after?.(dir);
        rmSync(dir, { recursive: true, force: true });
      }
    });

    // A failure line added with a bare console.error would skip the helper the rows above rely on.
    it("leaves console.error in init to the lines that name nothing the caller typed", () => {
      const bare = [...initSource.matchAll(/console\.error\(([\s\S]*?)\);\n/g)].map((m) => m[1]);
      expect(bare).toEqual([
        "c.error(tooLong)",
        'c.error("Cannot use --video and --audio together")',
        'c.dim("Use --example blank for offline use.")',
      ]);
    });
  });

  it("refuses --json after the command name, before any value is read", () => {
    const res = runInit(["proj", "--resolution", "bad", "--non-interactive", "--json"]);
    expect(res.status).toBe(2);
    const body = JSON.parse(res.stdout.trim()) as { ok: boolean; error: { code: string } };
    expect(body).toMatchObject({ ok: false, error: { code: "json_unsupported" } });
  });

  it("--template prints a rename hint and exits 2", () => {
    const dir = mkdtempSync(join(tmpdir(), "hf-init-test-"));
    const target = join(dir, "proj");
    try {
      const res = runInit([target, "--template", "blank", "--non-interactive", "--skip-skills"]);
      expect(res.status).toBe(2);
      expect(res.stderr).toContain("--template flag was renamed to --example");
      expect(res.stderr).toContain("--example blank");
      expect(existsSync(target)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("applyResolutionPreset", () => {
  function withFixture(fn: (dir: string) => void): void {
    const dir = mkdtempSync(join(tmpdir(), "hf-resolution-test-"));
    try {
      mkdirSync(dir, { recursive: true });
      fn(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  const sampleHtml = [
    "<!doctype html>",
    '<html lang="en">',
    "  <head>",
    '    <meta name="viewport" content="width=1920, height=1080" />',
    "    <style>",
    "      html, body { margin: 0; width: 1920px; height: 1080px; overflow: hidden; }",
    "    </style>",
    "  </head>",
    "  <body>",
    '    <div id="root" data-composition-id="main" data-width="1920" data-height="1080">',
    "    </div>",
    "  </body>",
    "</html>",
  ].join("\n");

  it("rewrites every dimension fingerprint for landscape-4k", () => {
    withFixture((dir) => {
      const file = join(dir, "index.html");
      writeFileSync(file, sampleHtml, "utf-8");

      applyResolutionPreset(dir, "landscape-4k");
      const out = readFileSync(file, "utf-8");

      expect(out).toContain('data-resolution="landscape-4k"');
      expect(out).toContain('data-width="3840"');
      expect(out).toContain('data-height="2160"');
      expect(out).toContain("width: 3840px");
      expect(out).toContain("height: 2160px");
      expect(out).toContain('content="width=3840, height=2160"');
      expect(out).not.toContain("1920");
      expect(out).not.toContain("1080");
    });
  });

  it("rewrites every dimension fingerprint for landscape-1440p", () => {
    withFixture((dir) => {
      const file = join(dir, "index.html");
      writeFileSync(file, sampleHtml, "utf-8");

      applyResolutionPreset(dir, "landscape-1440p");
      const out = readFileSync(file, "utf-8");

      expect(out).toContain('data-resolution="landscape-1440p"');
      expect(out).toContain('data-width="2560"');
      expect(out).toContain('data-height="1440"');
      expect(out).toContain("width: 2560px");
      expect(out).toContain("height: 1440px");
      expect(out).toContain('content="width=2560, height=1440"');
      expect(out).not.toContain("1920");
      expect(out).not.toContain("1080");
    });
  });

  it("swaps to portrait dimensions for portrait-4k", () => {
    withFixture((dir) => {
      const file = join(dir, "index.html");
      writeFileSync(file, sampleHtml, "utf-8");

      applyResolutionPreset(dir, "portrait-4k");
      const out = readFileSync(file, "utf-8");

      expect(out).toContain('data-width="2160"');
      expect(out).toContain('data-height="3840"');
      expect(out).toContain('data-resolution="portrait-4k"');
    });
  });

  it("swaps to square dimensions for square", () => {
    withFixture((dir) => {
      const file = join(dir, "index.html");
      writeFileSync(file, sampleHtml, "utf-8");

      applyResolutionPreset(dir, "square");
      const out = readFileSync(file, "utf-8");

      expect(out).toContain('data-width="1080"');
      expect(out).toContain('data-height="1080"');
      expect(out).toContain('data-resolution="square"');
      expect(out).toContain("width: 1080px");
      expect(out).toContain("height: 1080px");
    });
  });

  it("swaps to square-4k dimensions", () => {
    withFixture((dir) => {
      const file = join(dir, "index.html");
      writeFileSync(file, sampleHtml, "utf-8");

      applyResolutionPreset(dir, "square-4k");
      const out = readFileSync(file, "utf-8");

      expect(out).toContain('data-width="2160"');
      expect(out).toContain('data-height="2160"');
      expect(out).toContain('data-resolution="square-4k"');
      expect(out).toContain("width: 2160px");
      expect(out).toContain("height: 2160px");
    });
  });

  it("scaffolds a 4k project end-to-end via --resolution 4k", () => {
    const dir = mkdtempSync(join(tmpdir(), "hf-init-test-"));
    const target = join(dir, "proj");
    try {
      const res = runInit([
        target,
        "--example",
        "blank",
        "--resolution",
        "4k",
        "--non-interactive",
        "--skip-skills",
      ]);
      expect(res.status).toBe(0);

      const html = readFileSync(join(target, "index.html"), "utf-8");
      expect(html).toContain('data-width="3840"');
      expect(html).toContain('data-height="2160"');
      expect(html).toContain('data-resolution="landscape-4k"');
      expect(html).toContain("width: 3840px");
      expect(html).toContain("height: 2160px");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects an unknown --resolution value", () => {
    const dir = mkdtempSync(join(tmpdir(), "hf-init-test-"));
    const target = join(dir, "proj");
    try {
      const res = runInit([
        target,
        "--example",
        "blank",
        "--resolution",
        "8k",
        "--non-interactive",
        "--skip-skills",
      ]);
      expect(res.status).toBe(2);
      expect(res.stderr).toContain("Invalid --resolution");
      expect(existsSync(target)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rewrites height-before-width inline CSS", () => {
    withFixture((dir) => {
      const file = join(dir, "index.html");
      // Reversed property order — same as the parser's stageMatchReverse path.
      const reversedOrderHtml = sampleHtml.replace(
        "html, body { margin: 0; width: 1920px; height: 1080px; overflow: hidden; }",
        "html, body { margin: 0; height: 1080px; width: 1920px; overflow: hidden; }",
      );
      writeFileSync(file, reversedOrderHtml, "utf-8");

      applyResolutionPreset(dir, "landscape-4k");
      const out = readFileSync(file, "utf-8");

      expect(out).toContain("height: 2160px");
      expect(out).toContain("width: 3840px");
      expect(out).not.toContain("1080px");
      expect(out).not.toContain("1920px");
    });
  });

  it("is a no-op on a file with no dimension fingerprint (does not error)", () => {
    withFixture((dir) => {
      const file = join(dir, "fragment.html");
      // No data-width/height, no html/body block, no viewport — just markup.
      const minimal = "<!doctype html><html><head></head><body><p>hi</p></body></html>";
      writeFileSync(file, minimal, "utf-8");

      expect(() => applyResolutionPreset(dir, "landscape-4k")).not.toThrow();
      const out = readFileSync(file, "utf-8");
      // The htmlOpenRe path adds `data-resolution="landscape-4k"` because
      // the <html> tag is present. That's correct: an explicit signal of
      // intended resolution survives even when no dim fields exist.
      expect(out).toContain('data-resolution="landscape-4k"');
    });
  });

  it("accepts uppercase --resolution value (4K)", () => {
    const dir = mkdtempSync(join(tmpdir(), "hf-init-test-"));
    const target = join(dir, "proj");
    try {
      const res = runInit([
        target,
        "--example",
        "blank",
        "--resolution",
        "4K",
        "--non-interactive",
        "--skip-skills",
      ]);
      expect(res.status).toBe(0);
      const html = readFileSync(join(target, "index.html"), "utf-8");
      expect(html).toContain('data-width="3840"');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("transcodeToMp4", () => {
  it.skipIf(process.platform === "win32")(
    "finishes when ffmpeg logs far more than a pipe buffer holds",
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "hf-init-ffmpeg-log-"));
      const ffmpeg = join(dir, "ffmpeg");
      const output = join(dir, "out.mp4");
      // Blocking writes, like ffmpeg's own log: 1 MB stalls on a pipe nobody reads.
      const script = `if (process.argv.includes("-demuxers")) process.exit(0);
const fs = require("node:fs");
const line = Buffer.alloc(1024, "x");
for (let i = 0; i < 1024; i++) fs.writeSync(2, line);
fs.writeFileSync(process.argv.at(-1), "");`;
      writeFileSync(ffmpeg, `#!${process.execPath}\n${script}\n`);
      chmodSync(ffmpeg, 0o755);
      vi.stubEnv("HYPERFRAMES_FFMPEG_PATH", ffmpeg);
      try {
        await expect(transcodeToMp4(join(dir, "in.mov"), output)).resolves.toBe(true);
        expect(existsSync(output)).toBe(true);
      } finally {
        vi.unstubAllEnvs();
        rmSync(dir, { recursive: true, force: true });
      }
    },
    5_000,
  );
});
