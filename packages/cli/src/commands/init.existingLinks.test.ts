import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  linkSync,
  lstatSync,
  mkdirSync,
  chmodSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCommand } from "citty";

const prompts = vi.hoisted(() => ({ errors: [] as string[], asked: [] as string[] }));
// Paths whose file id is set past 2^53, where a JS number can no longer tell neighbouring ids apart.
const bigIds = vi.hoisted(() => new Map<string, bigint>());
vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  const statSync = ((path: string, options?: { bigint?: boolean }) => {
    const stats = fs.statSync(path, options as never) as { ino: number | bigint };
    const id = bigIds.get(String(path));
    if (stats && id !== undefined) stats.ino = options?.bigint ? id : Number(id);
    return stats;
  }) as typeof fs.statSync;
  return { ...fs, statSync, default: { ...fs, statSync } };
});

// A person at a terminal who answers yes to "already exists and is not empty. Overwrite?".
vi.mock("../utils/attendedTerminal.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../utils/attendedTerminal.js")>()),
  isUnattended: () => false,
}));
vi.mock("@clack/prompts", () => ({
  intro: () => undefined,
  cancel: () => undefined,
  note: () => undefined,
  isCancel: () => false,
  confirm: async ({ message }: { message: string }) => {
    prompts.asked.push(message);
    return message.includes("Overwrite?");
  },
  select: async () => "blank",
  spinner: () => ({ start: () => undefined, stop: () => undefined, message: () => undefined }),
  log: {
    error: (message: string) => prompts.errors.push(message),
    info: () => undefined,
    warn: () => undefined,
  },
}));
vi.mock("../ui/banner.js", () => ({ printBanner: () => undefined }));
vi.mock("../telemetry/events.js", () => ({ trackInitTemplate: vi.fn() }));
vi.mock("./preview.js", () => ({ default: { run: () => undefined } }));

const KEPT = "kept exactly as it was\n";
// Windows needs a privilege to create symlinks.
const noSymlinks = process.platform === "win32";
const linkKinds = [
  ...(noSymlinks ? [] : ([["symlink", symlinkSync]] as const)),
  ["hard link", linkSync],
] as const;
const scaffoldFiles = ["index.html", "meta.json", "AGENTS.md", "CLAUDE.md", "GEMINI.md"];

describe("init into a folder that already holds links", () => {
  let dir: string;
  let project: string;
  let outside: string;
  let stdoutTty: PropertyDescriptor | undefined;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "hf-init-links-"));
    project = join(dir, "project");
    outside = join(dir, "outside");
    mkdirSync(project);
    mkdirSync(outside);
    prompts.errors = [];
    prompts.asked = [];
    vi.stubEnv("HYPERFRAMES_SKIP_SKILLS", "1");
    stdoutTty = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
    Object.defineProperty(process.stdout, "isTTY", { value: true, configurable: true });
  });

  afterEach(() => {
    if (stdoutTty) Object.defineProperty(process.stdout, "isTTY", stdoutTty);
    else delete (process.stdout as { isTTY?: boolean }).isTTY;
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });

  const runInit = async (extra: string[] = []) => {
    const command = (await import("./init.js")).default;
    await runCommand(command, { rawArgs: [project, ...extra] });
  };
  const keep = (name: string) => {
    const file = join(outside, name);
    writeFileSync(file, KEPT);
    return file;
  };

  it.each(linkKinds)(
    "replaces a %s at each scaffold name and leaves the file it pointed to as it was",
    async (_, link) => {
      for (const name of scaffoldFiles) link(keep(name), join(project, name));
      await runInit();
      for (const name of scaffoldFiles) {
        expect(readFileSync(join(outside, name), "utf-8")).toBe(KEPT);
        expect(lstatSync(join(project, name)).isSymbolicLink()).toBe(false);
        expect(readFileSync(join(project, name), "utf-8")).not.toBe(KEPT);
      }
      expect(readFileSync(join(project, "index.html"), "utf-8")).toContain("<html");
      expect(JSON.parse(readFileSync(join(project, "meta.json"), "utf-8")).name).toBe(project);
    },
  );

  it.skipIf(noSymlinks)(
    "replaces a link whose target does not exist, and creates nothing where it pointed",
    async () => {
      for (const name of scaffoldFiles) symlinkSync(join(outside, name), join(project, name));
      await runInit();
      expect(readdirSync(outside)).toEqual([]);
      for (const name of scaffoldFiles) {
        expect(lstatSync(join(project, name)).isFile()).toBe(true);
      }
    },
  );

  it.each(linkKinds)(
    "replaces a %s at the audio file's name and leaves the file it pointed to as it was",
    async (_, link) => {
      const audio = join(dir, "track.mp3");
      writeFileSync(audio, "the audio");
      link(keep("other.mp3"), join(project, "track.mp3"));
      await runInit(["--audio", audio]);
      expect(readFileSync(join(outside, "other.mp3"), "utf-8")).toBe(KEPT);
      expect(lstatSync(join(project, "track.mp3")).isSymbolicLink()).toBe(false);
      expect(readFileSync(join(project, "track.mp3"), "utf-8")).toBe("the audio");
      expect(readFileSync(audio, "utf-8")).toBe("the audio");
    },
  );

  it("copies the audio over a different file whose 64-bit file id rounds to the same number", async () => {
    const audio = join(dir, "track.mp3");
    writeFileSync(audio, "the audio");
    writeFileSync(join(project, "track.mp3"), KEPT);
    bigIds.set(audio, 2n ** 53n);
    bigIds.set(join(project, "track.mp3"), 2n ** 53n + 1n);
    try {
      await runInit(["--audio", audio]);
    } finally {
      bigIds.clear();
    }
    expect(readFileSync(join(project, "track.mp3"), "utf-8")).toBe("the audio");
  });

  it("starts a project in a folder that holds only its audio, on a disk that reports file id 0", async () => {
    const audio = join(project, "track.mp3");
    writeFileSync(audio, "the audio");
    bigIds.set(audio, 0n);
    try {
      await runInit(["--audio", audio]);
    } finally {
      bigIds.clear();
    }
    expect(prompts.asked.filter((message) => message.includes("Overwrite?"))).toEqual([]);
    expect(readFileSync(audio, "utf-8")).toBe("the audio");
    expect(readFileSync(join(project, "index.html"), "utf-8")).toContain("<html");
  });

  it.skipIf(noSymlinks)(
    "refuses a template folder whose name here is a link to another folder",
    async () => {
      const template = join(dir, "template");
      mkdirSync(join(template, "assets"), { recursive: true });
      writeFileSync(join(template, "index.html"), "<html></html>");
      writeFileSync(join(template, "assets", "logo.svg"), "<svg/>");
      symlinkSync(outside, join(project, "assets"), "dir");
      const { copyTemplateInto } = await import("./init.js");
      expect(() => copyTemplateInto(template, project)).toThrow(
        "assets in this folder is a link to another folder; remove it or pick another folder.",
      );
      expect(readdirSync(outside)).toEqual([]);
    },
  );

  const PAGE =
    '<html><head></head><body data-width="640" data-height="360">__VIDEO_DURATION__</body></html>\n';
  it.each([
    ["a media placeholder is filled in", []],
    ["--tailwind adds its script", ["--tailwind"]],
    ["--resolution resizes the canvas", ["--resolution", "portrait"]],
  ])(
    "leaves a file another page of this folder is a hard link to as it was when %s",
    async (_, flags) => {
      const kept = join(outside, "kept.html");
      writeFileSync(kept, PAGE);
      linkSync(kept, join(project, "other.html"));
      await runInit(flags);
      expect(readFileSync(kept, "utf-8")).toBe(PAGE);
      expect(readFileSync(join(project, "other.html"), "utf-8")).not.toBe(PAGE);
    },
  );

  it("leaves a page it has nothing to change as the same file", async () => {
    const kept = join(outside, "kept.html");
    writeFileSync(kept, "<p>plain</p>\n");
    linkSync(kept, join(project, "other.html"));
    await runInit();
    expect(lstatSync(join(project, "other.html")).ino).toBe(lstatSync(kept).ino);
  });

  it.skipIf(noSymlinks)(
    "replaces a meta.json that is a link to a file that cannot be written",
    async () => {
      const kept = keep("meta.json");
      chmodSync(kept, 0o444);
      symlinkSync(kept, join(project, "meta.json"));
      await runInit();
      expect(readFileSync(kept, "utf-8")).toBe(KEPT);
      expect(JSON.parse(readFileSync(join(project, "meta.json"), "utf-8")).name).toBe(project);
    },
  );

  it("copies a template folder into a folder of the same name", async () => {
    const template = join(dir, "template");
    mkdirSync(join(template, "assets"), { recursive: true });
    writeFileSync(join(template, "assets", "logo.svg"), "<svg/>");
    mkdirSync(join(project, "assets"));
    const { copyTemplateInto } = await import("./init.js");
    copyTemplateInto(template, project);
    expect(readFileSync(join(project, "assets", "logo.svg"), "utf-8")).toBe("<svg/>");
  });

  it("leaves no temporary file in the project", async () => {
    linkSync(keep("index.html"), join(project, "index.html"));
    await runInit();
    expect(readdirSync(project).sort()).toEqual(
      [...scaffoldFiles, "hyperframes.json", "package.json"].sort(),
    );
  });

  it("scaffolds a folder with no links the same files as before", async () => {
    writeFileSync(join(project, "notes.txt"), KEPT);
    await runInit();
    expect(readdirSync(project).sort()).toEqual(
      [...scaffoldFiles, "hyperframes.json", "notes.txt", "package.json"].sort(),
    );
    expect(readFileSync(join(project, "notes.txt"), "utf-8")).toBe(KEPT);
    expect(prompts.errors).toEqual([]);
  });
});
