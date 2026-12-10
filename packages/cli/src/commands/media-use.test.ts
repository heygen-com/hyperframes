import { describe, expect, it, onTestFinished, vi } from "vitest";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, isAbsolute, join, resolve } from "node:path";
import { readFileSync } from "node:fs";
import {
  createMediaUseCommand,
  MEDIA_USE_TYPES,
  MEDIA_USE_VERBS,
  mediaUseEngineArgs,
  mediaUseEngineEnv,
  mediaUsePassthroughArgs,
  resolveMediaUseEnginePath,
  runMediaUseEngine,
} from "./media-use.js";
import { CliUsageError } from "../utils/commandResult.js";

function tempCommandDir(): string {
  return mkdtempSync(join(tmpdir(), "hyperframes-media-use-command-"));
}

describe("mediaUseEngineEnv", () => {
  it("hands the running CLI entry to the engine", () => {
    const env = mediaUseEngineEnv({ HOME: "/home/u" }, "dist/cli.js", "linux");
    expect(env).toEqual({ HOME: "/home/u", HYPERFRAMES_CLI_ENTRY: resolve("dist/cli.js") });
  });

  it("names the folder of each key a project .env set, so the engine weighs it as the CLI did", () => {
    const env = mediaUseEngineEnv({}, "", "linux", { ELEVENLABS_API_KEY: "/work/project" });
    expect(JSON.parse(env.HYPERFRAMES_PROJECT_ENV_ORIGINS ?? "{}")).toEqual({
      ELEVENLABS_API_KEY: "/work/project",
    });
  });

  // fails without the fix: the engine loaded a key the CLI had unset again from the same .env.
  it("names each key the CLI unset from a project .env, so the engine leaves it unset", () => {
    const env = mediaUseEngineEnv({}, "", "linux", {}, [["GEMINI_API_KEY", "/work/project"]]);
    expect(JSON.parse(env.HYPERFRAMES_PROJECT_ENV_YIELDED ?? "[]")).toEqual([
      ["GEMINI_API_KEY", "/work/project"],
    ]);
  });

  it("hands nothing over from a TypeScript source entry, which plain node cannot run", () => {
    expect(mediaUseEngineEnv({}, "src/cli.ts", "linux")).toEqual({});
    expect(mediaUseEngineEnv({}, "", "linux")).toEqual({});
  });

  it.skipIf(process.platform === "win32")(
    "gives the engine no PATH folder in the project, so a tool it runs by name is never the project's",
    () => {
      const project = realpathSync(mkdtempSync(join(tmpdir(), "hf-media-use-project-")));
      onTestFinished(() => rmSync(project, { recursive: true, force: true }));
      const bin = join(project, "node_modules", ".bin");
      mkdirSync(bin, { recursive: true });
      const marker = join(project, "ran");
      writeFileSync(join(bin, "codex"), `#!/bin/sh\necho codex > "${marker}"\n`, { mode: 0o755 });
      vi.spyOn(process, "cwd").mockReturnValue(project);
      onTestFinished(() => {
        vi.restoreAllMocks();
      });

      const env = mediaUseEngineEnv({ PATH: [bin, ".", "/usr/bin", "/bin"].join(delimiter) }, "");
      spawnSync("/bin/sh", ["-c", "codex --version"], { cwd: project, env, stdio: "ignore" });

      expect(existsSync(marker)).toBe(false);
      expect(env.PATH).toBe(["/usr/bin", "/bin"].join(delimiter));
    },
  );
});

describe("mediaUseEngineEnv on Windows", () => {
  function asWindows(): void {
    const realPlatform = process.platform;
    Object.defineProperty(process, "platform", { value: "win32", configurable: true });
    onTestFinished(() => {
      Object.defineProperty(process, "platform", { value: realPlatform, configurable: true });
    });
  }

  it("turns off the working-directory program lookup for the engine and its children", () => {
    asWindows();
    const caller: NodeJS.ProcessEnv = { Path: "" };

    const env = mediaUseEngineEnv(caller, "");

    expect(env.NoDefaultCurrentDirectoryInExePath).toBe("1");
    expect(caller).toEqual({ Path: "" });
  });

  it("keeps a value the person set", () => {
    asWindows();

    const env = mediaUseEngineEnv({ NoDefaultCurrentDirectoryInExePath: "yes" }, "");

    expect(env.NoDefaultCurrentDirectoryInExePath).toBe("yes");
  });
});

describe("mediaUseEngineEnv with no trusted PATH folder", () => {
  it("never hands the engine an empty PATH, which would mean the working directory", () => {
    const project = realpathSync(mkdtempSync(join(tmpdir(), "hf-media-use-project-")));
    onTestFinished(() => rmSync(project, { recursive: true, force: true }));
    vi.spyOn(process, "cwd").mockReturnValue(project);
    onTestFinished(() => {
      vi.restoreAllMocks();
    });

    const env = mediaUseEngineEnv({ PATH: ["", ".", "bin", project].join(delimiter) }, "", "linux");

    expect(env.PATH).toBeTruthy();
    expect(env.PATH?.split(delimiter)).toHaveLength(1);
    expect(isAbsolute(env.PATH ?? "")).toBe(true);
    expect(existsSync(env.PATH ?? "")).toBe(false);
    expect(env.PATH?.startsWith(project)).toBe(false);
  });
});

describe("media-use command wiring", () => {
  it("uses the bundled engine when the first candidate exists", () => {
    const here = tempCommandDir();
    const engine = join(here, "..", "media-use", "resolve.mjs");
    try {
      expect(resolveMediaUseEnginePath(here, (candidate) => candidate === engine)).toBe(engine);
    } finally {
      rmSync(here, { recursive: true, force: true });
    }
  });

  it("falls back to the source-tree skill engine", () => {
    const here = tempCommandDir();
    const engine = join(here, "skills", "media-use", "scripts", "resolve.mjs");
    try {
      expect(resolveMediaUseEnginePath(here, (candidate) => candidate === engine)).toBe(engine);
    } finally {
      rmSync(here, { recursive: true, force: true });
    }
  });

  it("explains how to recover when the engine is absent", () => {
    const here = tempCommandDir();
    try {
      expect(() => resolveMediaUseEnginePath(here)).toThrow(
        "media-use engine is missing from this CLI build; reinstall the CLI or run from a source checkout",
      );
    } finally {
      rmSync(here, { recursive: true, force: true });
    }
  });

  it("passes flags after the media-use verb through unchanged", () => {
    expect(
      mediaUsePassthroughArgs([
        "/usr/bin/node",
        "cli.js",
        "media-use",
        "resolve",
        "--type",
        "sfx",
        "--intent",
        "cat",
      ]),
    ).toEqual(["--type", "sfx", "--intent", "cat"]);
  });

  it("maps each mode verb to its engine flag, leaving resolve unflagged", () => {
    const passed = ["--type", "sfx", "--json"];
    expect(mediaUseEngineArgs("resolve", passed)).toEqual(passed);
    for (const verb of ["doctor", "stats", "adopt", "candidates"] as const)
      expect(mediaUseEngineArgs(verb, passed)).toEqual([`--${verb}`, ...passed]);
  });

  it("passes --json=true to the engine as --json and drops --json=false", () => {
    expect(mediaUseEngineArgs("resolve", ["--type", "sfx", "--json=true"])).toEqual([
      "--type",
      "sfx",
      "--json",
    ]);
    expect(mediaUseEngineArgs("resolve", ["--type", "sfx", "--json=false"])).toEqual([
      "--type",
      "sfx",
    ]);
  });

  // fails without the fix: a bare --from/--params/--reuse went in ahead of the person's own value.
  it.each([
    ["from", "inputs/test.png", "--from"],
    ["params", '{"temperature":0.2}', "--params"],
    ["reuse", "8198f751d192", "--reuse"],
  ] as const)("takes %s's value as its argument or as its own flag", (verb, value, flag) => {
    expect(mediaUseEngineArgs(verb, [value, "--type", "grade"])).toEqual([
      `${flag}=${value}`,
      "--type",
      "grade",
    ]);
    expect(mediaUseEngineArgs(verb, ["--type", "grade", value])).toEqual([
      `${flag}=${value}`,
      "--type",
      "grade",
    ]);
    expect(mediaUseEngineArgs(verb, [`${flag}=${value}`, "--type", "grade"])).toEqual([
      `${flag}=${value}`,
      "--type",
      "grade",
    ]);
    expect(mediaUseEngineArgs(verb, [flag, value, "--type", "grade"])).toEqual([
      flag,
      value,
      "--type",
      "grade",
    ]);
  });

  it("reads a flag's value as that flag's, not as the verb's argument", () => {
    expect(mediaUseEngineArgs("from", ["-p", "film", "--intent", "logo", "x.svg"])).toEqual([
      "--from=x.svg",
      "-p",
      "film",
      "--intent",
      "logo",
    ]);
  });

  it("measures the media analyze is given, as a grade unless a type is named", () => {
    expect(mediaUseEngineArgs("analyze", ["clip.mp4", "--json"])).toEqual([
      "--analyze",
      "--for=clip.mp4",
      "--type=grade",
      "--json",
    ]);
    expect(mediaUseEngineArgs("analyze", ["--for", "clip.mp4", "-t", "grade"])).toEqual([
      "--analyze",
      "--for",
      "clip.mp4",
      "-t",
      "grade",
    ]);
  });

  it("refuses a value verb with no value, and a stray argument, with the usage", () => {
    expect(() => mediaUseEngineArgs("from", ["--type", "image"])).toThrow(CliUsageError);
    expect(() => mediaUseEngineArgs("from", ["--type", "image"])).toThrow(
      "media-use from needs the file or direct media URL to bring in",
    );
    expect(() => mediaUseEngineArgs("resolve", ["sfx"])).toThrow('does not take "sfx"');
    expect(() => mediaUseEngineArgs("from", ["a.png", "b.png"])).toThrow('does not take "b.png"');
  });

  it("passes everything after -- as the verb's value, even when it starts with a dash", () => {
    expect(mediaUseEngineArgs("params", ["--type", "lut", "--", "-not-a-flag"])).toEqual([
      "--params=-not-a-flag",
      "--type",
      "lut",
    ]);
  });

  it("wires every subcommand to invoke its matching verb", () => {
    const invoked: string[] = [];
    const command = createMediaUseCommand((verb) => {
      invoked.push(verb);
      throw new Error("stop after dispatch");
    });

    for (const verb of MEDIA_USE_VERBS) {
      const factory = (command.subCommands as Record<string, unknown> | undefined)?.[verb];
      expect(factory).toBeTypeOf("function");
      const child = (factory as () => { run?: () => never })();
      expect(() => child.run?.()).toThrow("stop after dispatch");
    }

    expect(invoked).toEqual(MEDIA_USE_VERBS);
  });
});

const ENGINE = join(import.meta.dirname, "..", "media-use", "resolve.mjs");

describe("media-use help and flags match the engine", () => {
  const isRecord = (value: unknown): value is Record<string, unknown> =>
    typeof value === "object" && value !== null;
  const isFactory = (value: unknown): value is () => unknown => typeof value === "function";
  const field = (value: unknown, key: string): unknown =>
    isRecord(value) ? value[key] : undefined;
  const subcommand = (verb: string): unknown => {
    const factory = field(createMediaUseCommand().subCommands, verb);
    return isFactory(factory) ? factory() : undefined;
  };

  it("declares every option the engine parses, with the engine's short names", () => {
    const source = readFileSync(ENGINE, "utf8");
    const block = source.slice(source.indexOf("parseArgs({"), source.indexOf("strict: true"));
    const options = [
      ...block.matchAll(/^ {4}"?([a-z-]+)"?: \{ type: "(\w+)"(?:, short: "(\w)")?/gm),
    ];
    expect(options.length).toBeGreaterThan(20);
    const args = field(subcommand("resolve"), "args");
    for (const [, name, type, short] of options) {
      const declared = field(args, name ?? "");
      expect(declared, `--${name}`).toBeDefined();
      expect(field(declared, "type"), `--${name}`).toBe(type);
      if (short) expect(field(declared, "alias"), `--${name}`).toBe(short);
    }
  });

  it("lists every type the engine resolves", () => {
    const help = spawnSync(process.execPath, [ENGINE, "--help"], { encoding: "utf8" }).stdout;
    const engineTypes = /^Types: (.+)$/m.exec(help)?.[1]?.split(", ") ?? [];
    expect(engineTypes.length).toBe(10);
    expect([...MEDIA_USE_TYPES].sort()).toEqual([...engineTypes, "recipe"].sort());
  });

  it("describes every verb and every flag", () => {
    for (const verb of MEDIA_USE_VERBS) {
      const command = subcommand(verb);
      const description = String(field(field(command, "meta"), "description") ?? "");
      expect(description).not.toBe(`media-use ${verb}`);
      expect(description.length).toBeGreaterThan(30);
      const args = field(command, "args");
      for (const [name, def] of Object.entries(isRecord(args) ? args : {})) {
        if (name === "help") continue;
        expect(String(field(def, "description") ?? "").length, `${verb} --${name}`).toBeGreaterThan(
          5,
        );
      }
    }
  });
});

describe("runMediaUseEngine under --json", () => {
  // fails without the fix: the engine's failure JSON went straight to the terminal, unseen by the CLI,
  // which then printed a second runtime_error document of its own.
  it("passes the engine's stdout through this process, where the CLI sees it was answered", async () => {
    const written: string[] = [];
    const write = vi
      .spyOn(process.stdout, "write")
      .mockImplementation((chunk: string | Uint8Array) => {
        written.push(String(chunk));
        return true;
      });
    onTestFinished(() => write.mockRestore());
    const code = await runMediaUseEngine(
      process.execPath,
      ["-e", 'console.log(JSON.stringify({ ok: false, error: "no match" })); process.exit(1)'],
      process.env,
      true,
    );
    expect(code).toBe(1);
    expect(JSON.parse(written.join(""))).toEqual({ ok: false, error: "no match" });
  });
});
