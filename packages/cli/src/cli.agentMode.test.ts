import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runCommand, type CommandDef } from "citty";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { showUsage } from "./help.js";
import { trackCommandFailures } from "./utils/command-failure-tracking.js";
import { commandResultForError } from "./utils/commandResult.js";
import { isDefinedCommand } from "./utils/defineCommand.js";

// Runs every registered command the way a coding agent does: no terminal, stdin closed, CI set,
// an agent marker in the environment, and a home folder of its own. A new command is covered as
// soon as it is added to `commandLoaders` in cli.ts.

const srcDir = dirname(fileURLToPath(import.meta.url));
const cliEntry = join(srcDir, "cli.ts");
const home = mkdtempSync(join(tmpdir(), "hf-agent-mode-"));
afterAll(() => rmSync(home, { recursive: true, force: true }));

const ANSI = "\u001b[";
const PROMPT = /\(y\/N\)|Yes \/ No|[◆◇]\s+[^\n]*\?\s*$/m;
const NAG = /Update available|auto-updated to|skills? out of date or missing/;

interface Registered {
  path: string[];
  command: CommandDef;
  parent: CommandDef;
}

const ROOT: CommandDef = { meta: { name: "hyperframes" } };

type Resolvable = CommandDef | Promise<CommandDef> | (() => CommandDef | Promise<CommandDef>);

async function resolveCommand(entry: Resolvable): Promise<CommandDef> {
  return typeof entry === "function" ? await entry() : await entry;
}

function registeredModules(): { name: string; file: string; exportName: string }[] {
  const source = readFileSync(cliEntry, "utf8");
  const block = source.match(/const commandLoaders = \{([\s\S]*?)\n\};/)?.[1] ?? "";
  const entry =
    /^\s+"?([\w-]+)"?:[\s\S]*?import\("\.\/commands\/([\w/-]+)\.js"\)\.then\(\(m\) => m\.(\w+)\)/gm;
  return [...block.matchAll(entry)].map(([, name, file, exportName]) => ({
    name: name!,
    file: file!,
    exportName: exportName!,
  }));
}

async function walk(
  path: string[],
  command: CommandDef,
  parent: CommandDef,
  out: Registered[],
): Promise<void> {
  out.push({ path, command, parent });
  const subCommands = (await resolveCommand(
    (command.subCommands ?? {}) as Resolvable,
  )) as unknown as Record<string, Resolvable>;
  for (const [name, sub] of Object.entries(subCommands)) {
    await walk([...path, name], await resolveCommand(sub), command, out);
  }
}

async function registeredCommands(): Promise<Registered[]> {
  const out: Registered[] = [];
  for (const { name, file, exportName } of registeredModules()) {
    const mod = (await import(`./commands/${file}.ts`)) as Record<string, CommandDef>;
    await walk([name], mod[exportName]!, ROOT, out);
  }
  return out;
}

interface Run {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
}

function runAsAgent(
  args: string[],
  {
    ci = true,
    cwd = home,
    timeout = 15_000,
  }: { ci?: boolean; cwd?: string; timeout?: number } = {},
): Promise<Run> {
  return new Promise((resolve, reject) => {
    const child = spawn("bun", ["run", cliEntry, ...args], {
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
      timeout,
      env: {
        PATH: process.env.PATH,
        HOME: home,
        USERPROFILE: home,
        ...(ci ? { CI: "1" } : {}),
        CLAUDE_CODE_CHILD_SESSION: "1",
      },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
    child.on("error", reject);
    child.on("close", (code, signal) => resolve({ code, signal, stdout, stderr }));
  });
}

function expectQuiet(run: Run): void {
  expect(run.signal, "finished before the timeout").toBeNull();
  const output = run.stdout + run.stderr;
  expect(output).not.toContain(ANSI);
  expect(output).not.toMatch(PROMPT);
  expect(output).not.toMatch(NAG);
}

function declaresJson(command: CommandDef): boolean {
  const args = command.args;
  return typeof args === "object" && args !== null && "json" in args;
}

function expectJsonFailure(run: Run, code?: string): void {
  const parsed = JSON.parse(run.stdout) as { ok?: unknown; error?: { code?: unknown } };
  expect(parsed.ok).toBe(false);
  expect(typeof parsed.error?.code).toBe("string");
  if (code) expect(parsed.error?.code).toBe(code);
}

const RAN = new Error("the command ran");

// A copy of the command tree whose code never runs, so a guard that fails to refuse shows as RAN.
async function withoutCode(command: CommandDef): Promise<CommandDef> {
  const copy: CommandDef = { ...command, setup: undefined, cleanup: undefined };
  if (command.run) {
    copy.run = () => {
      throw RAN;
    };
  }
  if (command.subCommands) {
    const subs = (await resolveCommand(command.subCommands as Resolvable)) as unknown as Record<
      string,
      Resolvable
    >;
    copy.subCommands = Object.fromEntries(
      await Promise.all(
        Object.entries(subs).map(async ([name, sub]) => [
          name,
          await withoutCode(await resolveCommand(sub)),
        ]),
      ),
    );
  }
  return copy;
}

// What the root's guards do with `flags` on the command at `path`, in this process.
async function refusalOf(path: string[], flags: string[]): Promise<unknown> {
  const top = commands.find((c) => c.path.length === 1 && c.path[0] === path[0])!.command;
  const guarded = await trackCommandFailures(() => withoutCode(top))();
  return runCommand(guarded, { rawArgs: [...path.slice(1), ...flags] }).then(
    () => undefined,
    (error: unknown) => error,
  );
}

function expectUsageRefusal(error: unknown): void {
  expect(error, "the command ran instead of refusing").not.toBe(RAN);
  expect(error, "refused").toBeDefined();
  expect(commandResultForError(error)).toMatchObject({ exitCode: 2, kind: "usage_error" });
}

const commands = await registeredCommands();

describe("agent-mode contract", () => {
  it("finds the registered commands", () => {
    expect(commands.length).toBeGreaterThan(50);
  });

  it.each(commands.map((c) => [c.path.join(" "), c] as const))(
    "%s is defined with the shared factory",
    (_label, { command }) => {
      expect(isDefinedCommand(command)).toBe(true);
    },
  );

  // Every command's own contract, in this process: its help renders and the root's guards refuse
  // a flag it does not take before its code runs. A process per command ran the file past the flake
  // gate's limit on a busy runner; the spawned set below keeps the real binary's side of it.
  describe("each command", () => {
    it.each(commands.map((c) => [c.path.join(" "), c] as const))(
      "%s --help renders its usage",
      async (_label, { command, parent }) => {
        let help = "";
        await showUsage(command, parent, (text) => (help += text));
        expect(help).toContain("USAGE");
        expect(help).not.toMatch(PROMPT);
        expect(help).not.toMatch(NAG);
      },
    );

    it.each(
      commands
        .filter((c) => declaresJson(c.command))
        .map((c) => [c.path.join(" "), c.path] as const),
    )("%s --json refuses an unknown flag as a usage error", async (_label, path) => {
      expectUsageRefusal(await refusalOf(path, ["--json", "--not-a-real-flag"]));
    });

    it.each(
      commands
        .filter((c) => !declaresJson(c.command))
        .map((c) => [c.path.join(" "), c.path] as const),
    )("%s has no JSON output, so --json is a usage error", async (_label, path) => {
      expectUsageRefusal(await refusalOf(path, ["--json"]));
    });

    it.each(commands.map((c) => [c.path.join(" "), c.path] as const))(
      "%s rejects an unknown flag as a usage error",
      async (_label, path) => {
        expectUsageRefusal(await refusalOf(path, ["--not-a-real-flag"]));
      },
    );
  });

  // The same contract through the real binary, one command of each shape: top level, a group,
  // a group's command, and one that takes --json.
  const SHAPES = [["catalog"], ["media-use"], ["cloud", "render"], ["render"]];

  // A shape's first run loads its commands cold (16 s each when five started at once on a Windows runner, 0.5-3 s
  // after): run each once here, one at a time, so the concurrent runs below start warm.
  beforeAll(async () => {
    for (const path of SHAPES) {
      expect((await runAsAgent([...path, "--help"], { timeout: 60_000 })).code).toBe(0);
    }
  }, 240_000);

  describe.concurrent("each command shape, as an agent runs it", () => {
    it.each(SHAPES.map((path) => [path.join(" "), path] as const))(
      "%s --help prints plain help and exits 0",
      async (_label, path) => {
        const run = await runAsAgent([...path, "--help"]);
        expectQuiet(run);
        expect(run.code, run.stderr).toBe(0);
        expect(run.stdout).toContain("USAGE");
      },
    );

    it.each(SHAPES.map((path) => [path.join(" "), path] as const))(
      "%s --json answers an unknown flag with the JSON envelope",
      async (_label, path) => {
        const run = await runAsAgent([...path, "--json", "--not-a-real-flag"]);
        expectQuiet(run);
        expect(run.code, run.stderr).toBe(2);
        expectJsonFailure(run);
      },
    );

    it.each(
      SHAPES.filter(
        (path) => !declaresJson(commands.find((c) => c.path.join(" ") === path.join(" "))!.command),
      ).map((path) => [path.join(" "), path] as const),
    )(
      "%s has no JSON output, so --json is a usage error, answered as JSON",
      async (_label, path) => {
        const run = await runAsAgent([...path, "--json"]);
        expectQuiet(run);
        expect(run.code, run.stderr).toBe(2);
        expectJsonFailure(run);
      },
    );

    it.each(SHAPES.map((path) => [path.join(" "), path] as const))(
      "%s rejects an unknown flag with exit 2",
      async (_label, path) => {
        const run = await runAsAgent([...path, "--not-a-real-flag"]);
        expectQuiet(run);
        expect(run.code, run.stderr).toBe(2);
        expect(run.stdout).toBe("");
      },
    );
  });

  it.each([
    ["lambda progress"],
    ["cloudrun progress"],
    ["capture"],
    ["remove-background in.mp4"],
    ["init demo --resolution huge --non-interactive"],
  ])("`%s` is missing or misusing an argument, a usage error with exit 2", async (args) => {
    const run = await runAsAgent(args.split(" "));
    expectQuiet(run);
    expect(run.code, run.stderr).toBe(2);
  });

  // A bad flag value or flag combination a command checks itself is a usage error like any other:
  // exit 2, and under --json a usage_error envelope that names the problem.
  describe.concurrent("flag checks a command makes itself", () => {
    it.each([
      ["lambda render proj", "--width and --height are required"],
      ["lambda render proj --width 1920 --height 1080 --fps 7", "--fps must be one of"],
      ["lambda render proj --width 0 --height 1080", "--width must be a positive integer"],
      ["lambda render proj --width 1920 --height 1080 --chunk-size 0", "--chunk-size must be"],
      ["lambda render proj --width 1920 --height 1080 --format avi", "--format must be"],
      ["lambda render proj --width 1920 --height 1080 --output-resolution 8k", "8k"],
      ["lambda render-batch proj --batch b.jsonl", "--width and --height are required"],
      ["lambda render-batch proj --batch b.jsonl --width 1920 --height 1080 --fps 7", "--fps"],
      ["lambda deploy --concurrency 0", "--concurrency must be"],
      ["lambda sites bogus", 'unknown verb "bogus"'],
      ["lambda bogus", "Unknown subcommand"],
      ["cloudrun render proj", "--width and --height are required"],
      ["cloudrun render proj --width 1920 --height 1080 --fps 7", "--fps must be one of"],
      ["cloudrun render proj --width 1920 --height 1080 --chunk-size 0", "--chunk-size must be"],
      ["cloudrun render proj --width 1920 --height 1080 --wait-interval-ms 0", "--wait-interval"],
      ["cloudrun render proj --width 1920 --height 1080 --variables {bad", "--variables"],
      ["cloudrun render-batch proj --batch b.jsonl", "--width and --height are required"],
      ["cloudrun render-batch proj --batch b.jsonl --width 1920 --height 1080 --fps 7", "--fps"],
      ["cloudrun render-batch proj --batch b.jsonl --width 640 --height 360 --format avi", "avi"],
      ["cloudrun sites bogus", 'unknown verb "bogus"'],
      ["cloudrun bogus", "Unknown subcommand"],
      ["capture https://example.com --max-screenshots 0", "--max-screenshots must be"],
      ["capture https://example.com --capture-budget 0", "--capture-budget must be"],
      ["capture https://example.com --local-file page.html", "not both"],
      ["capture not-a-url", "Invalid URL"],
      ["benchmark --runs 0", "Invalid runs"],
      ["benchmark --runs 2.5", "Invalid runs"],
      ["models bogus", "Unknown: models bogus"],
      ["tts", "Provide text to speak"],
      ["tts hello --speed 9", "Speed must be"],
      ["cloud render --asset-id a --url https://example.com/p.zip", "Conflicting inputs"],
      ["cloud delete render_1", "Confirmation required"],
      ["snapshot --at 1 --range 0,1", "Use only one of"],
      ["snapshot --at x", "--at must be"],
      ["snapshot --frames abc", "--frames must be a positive integer"],
      ["snapshot --frames -3", "--frames must be a positive integer"],
      ["snapshot --elements=", "--elements requires a file path"],
      ["snapshot --elements e.json --zoom #a", "drop --zoom"],
      ["compare a.html", "need 2+ paths"],
      ["compare a.html b.html --cols 0", "--cols must be"],
      ["compare a.html b.html --timeout abc", "--timeout must be a positive integer"],
      ["compare a.html b.html --timeout -1", "--timeout must be a positive integer"],
      ["grade-compare --for frame.png", "Exactly one of --grades or --luts"],
      ["catalog --type widget", 'Invalid --type: "widget". Use "block" or "component".'],
      ["catalog --type=", 'Invalid --type: "". Use "block" or "component".'],
      ["check --range 5,1", "Invalid --range"],
      ["check --samples ten", "Invalid --samples"],
      ["check --tolerance=-1", "Invalid --tolerance"],
      ["normalize-audio --target music --tolerance=-1", "--tolerance must be"],
      ["media-treatment --capabilities --all --capability x", "--all or --capability"],
    ])("`%s` exits 2 with a usage_error envelope", async (args, message) => {
      const run = await runAsAgent([...args.split(" "), "--json"]);
      expectQuiet(run);
      expect(run.code, run.stderr).toBe(2);
      expectJsonFailure(run, "usage_error");
      expect(JSON.parse(run.stdout).error.message).toContain(message);
    });

    it.each([
      ["feedback --rating 99", "Rating must be an integer between 0 and 10"],
      ["feedback", "Give a --rating"],
      ["feedback --comment x --file-issue", "--file-issue needs a --rating"],
      ["feedback --rating 5 --source bot", "Source must be"],
      ["browser bogus", "Unknown subcommand"],
      ["telemetry bogus", "Unknown subcommand"],
      ["docs bogus", "Unknown topic"],
      ["init demo --template x --non-interactive", "renamed to --example"],
      ["init demo --video a.mp4 --audio b.mp3 --non-interactive", "--video and --audio"],
      ["play --port 0", "--port must be"],
      ["present --port 0", "--port must be"],
    ])("`%s` has no JSON output and exits 2 naming the problem", async (args, message) => {
      const run = await runAsAgent(args.split(" "));
      expect(run.signal, "finished before the timeout").toBeNull();
      expect(run.code, run.stderr).toBe(2);
      expect(run.stdout + run.stderr).toContain(message);
    });
  });

  it.each([
    [
      "lambda render width",
      ["lambda", "render", "proj", "--width", "1920.5", "--height", "1080"],
      "--width",
      "1920.5",
    ],
    [
      "lambda render fps",
      ["lambda", "render", "proj", "--width", "1920", "--height", "1080", "--fps", "30.5"],
      "--fps",
      "30.5",
    ],
    [
      "lambda render-batch width",
      [
        "lambda",
        "render-batch",
        "proj",
        "--batch",
        join(home, "batch.jsonl"),
        "--width",
        "1920.5",
        "--height",
        "1080",
      ],
      "--width",
      "1920.5",
    ],
    [
      "lambda render-batch fps",
      [
        "lambda",
        "render-batch",
        "proj",
        "--batch",
        join(home, "batch.jsonl"),
        "--width",
        "1920",
        "--height",
        "1080",
        "--fps",
        "30.5",
      ],
      "--fps",
      "30.5",
    ],
    [
      "cloudrun render width",
      ["cloudrun", "render", "proj", "--width", "1920.5", "--height", "1080"],
      "--width",
      "1920.5",
    ],
    [
      "cloudrun render fps",
      ["cloudrun", "render", "proj", "--width", "1920", "--height", "1080", "--fps", "30.5"],
      "--fps",
      "30.5",
    ],
    [
      "cloudrun render-batch width",
      [
        "cloudrun",
        "render-batch",
        "proj",
        "--batch",
        join(home, "batch.jsonl"),
        "--width",
        "1920.5",
        "--height",
        "1080",
        "--dry-run",
      ],
      "--width",
      "1920.5",
    ],
    [
      "cloudrun render-batch fps",
      [
        "cloudrun",
        "render-batch",
        "proj",
        "--batch",
        join(home, "batch.jsonl"),
        "--width",
        "1920",
        "--height",
        "1080",
        "--fps",
        "30.5",
        "--dry-run",
      ],
      "--fps",
      "30.5",
    ],
    [
      "cloudrun render-batch unsafe max-concurrent",
      [
        "cloudrun",
        "render-batch",
        "proj",
        "--batch",
        join(home, "batch.jsonl"),
        "--width",
        "1920",
        "--height",
        "1080",
        "--fps",
        "30",
        "--max-concurrent",
        "9007199254740993",
        "--dry-run",
      ],
      "--max-concurrent",
      "9007199254740993",
    ],
  ] as const)(
    "`%s` returns an agent-mode usage_error for malformed integer input",
    async (_label, args, flag, raw) => {
      writeFileSync(join(home, "batch.jsonl"), '{"outputKey":"output.mp4"}\n');
      const run = await runAsAgent([...args, "--json"]);
      expectQuiet(run);
      expect(run.code, run.stderr).toBe(2);
      expectJsonFailure(run, "usage_error");
      const { message } = JSON.parse(run.stdout).error as { message: string };
      expect(message).toContain(flag);
      expect(message).toContain(JSON.stringify(raw));
    },
  );

  it("lambda render-batch rejects unsafe max-concurrent in agent mode", async () => {
    const cwd = mkdtempSync(join(home, "lambda-unsafe-batch-"));
    const projectDir = join(cwd, "proj");
    const stateDir = join(cwd, ".hyperframes");
    mkdirSync(projectDir, { recursive: true });
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(
      join(projectDir, "index.html"),
      '<html data-width="1920" data-height="1080"></html>',
    );
    writeFileSync(join(cwd, "batch.jsonl"), '{"outputKey":"output.mp4"}\n');
    writeFileSync(
      join(stateDir, "lambda-stack-hyperframes-default.json"),
      JSON.stringify({
        stackName: "hyperframes-default",
        region: "us-east-1",
        bucketName: "bucket",
        stateMachineArn: "arn:aws:states:us-east-1:123456789012:stateMachine:render",
        functionName: "render",
        lambdaMemoryMb: 10240,
        deployedAt: "2026-11-03T00:00:00.000Z",
      }),
    );

    const run = await runAsAgent(
      [
        "lambda",
        "render-batch",
        "proj",
        "--batch",
        join(cwd, "batch.jsonl"),
        "--width",
        "1920",
        "--height",
        "1080",
        "--fps",
        "30",
        "--max-concurrent",
        "9007199254740993",
        "--dry-run",
        "--json",
      ],
      { cwd },
    );
    expectQuiet(run);
    expect(run.code, run.stderr).toBe(2);
    expectJsonFailure(run, "usage_error");
    const { message } = JSON.parse(run.stdout).error as { message: string };
    expect(message).toContain("--max-concurrent");
    expect(message).toContain('"9007199254740993"');
  });

  it("prints a plain usage diagnostic for malformed distributed integers", async () => {
    const run = await runAsAgent([
      "cloudrun",
      "render",
      "proj",
      "--width",
      "1920.5",
      "--height",
      "1080",
    ]);
    expectQuiet(run);
    expect(run.code, run.stderr).toBe(2);
    expect(run.stdout).toBe("");
    expect(run.stderr).toContain("--width");
    expect(run.stderr).toContain("1920.5");
  });

  it.each([
    ["help", "Usage:"],
    ["help render", "USAGE hyperframes render"],
    ["help cloud render", "USAGE cloud render"],
  ])("`%s` prints that help on stdout and exits 0", async (args, heading) => {
    const run = await runAsAgent(args.split(" "));
    expectQuiet(run);
    expect(run.code, run.stderr).toBe(0);
    expect(run.stdout).toContain(heading);
    expect(run.stderr).toBe("");
  });

  it("help stays plain inside an agent even without CI", async () => {
    const run = await runAsAgent(["render", "--help"], { ci: false });
    expectQuiet(run);
    expect(run.code).toBe(0);
  });

  it.each([
    ["rendr", "Did you mean 'hyperframes render'?"],
    ["cloud rendr", "Did you mean 'hyperframes cloud render'?"],
    ["help rendr", "Did you mean 'hyperframes render'?"],
    ["help cloud rendr", "Did you mean 'hyperframes cloud render'?"],
    ["search crossfade", "Did you mean 'hyperframes catalog'?"],
    ["install crossfade", "Did you mean 'hyperframes add'?"],
    ["find crossfade", "Did you mean 'hyperframes catalog'?"],
    ["list", "Did you mean 'hyperframes catalog'?"],
    ["browse", "Did you mean 'hyperframes catalog'?"],
  ])(
    "unknown command `%s` suggests the closest one, usage on stderr, exit 2",
    async (args, hint) => {
      const run = await runAsAgent(args.split(" "));
      expectQuiet(run);
      expect(run.code).toBe(2);
      expect(run.stdout).toBe("");
      expect(run.stderr).toContain(hint);
    },
  );

  it("`registry search` runs catalog, unlisted", async () => {
    const [alias, catalog] = await Promise.all([
      runAsAgent(["registry", "search", "--help"]),
      runAsAgent(["catalog", "--help"]),
    ]);
    expectQuiet(alias);
    expect(alias.code).toBe(0);
    expect(alias.stdout).toBe(catalog.stdout);
    expect((await runAsAgent(["--help"])).stdout).not.toMatch(/^\s+registry\b/m);
  });

  it.each([["lint"], ["check"], ["info"], ["validate"], ["layout"], ["inspect"]])(
    "%s --json in an empty directory names the real failure, and no notice",
    async (name) => {
      const run = await runAsAgent([name, "--json"]);
      const parsed = JSON.parse(run.stdout) as { ok: boolean; error: { message: string } };
      expect(parsed.ok).toBe(false);
      expect(parsed.error.message).toContain("No composition found");
      expect(parsed.error.message).not.toMatch(/Command failed|deprecated|anonymous usage/);
    },
  );

  it("a missing argument under --json is a usage_error with the real message", async () => {
    const run = await runAsAgent(["capture", "--json"]);
    expect(run.code).toBe(2);
    expectJsonFailure(run, "usage_error");
    expect(JSON.parse(run.stdout).error.message).toContain("Missing URL");
  });

  it("a runtime failure under --json is an envelope that says why, not empty stdout", async () => {
    const run = await runAsAgent(["info", "--json"]);
    expectQuiet(run);
    expect(run.code).toBe(1);
    expectJsonFailure(run, "runtime_error");
    expect(run.stdout).toContain("No composition found");
  });

  it("a render that fails under --json prints only the envelope on stdout", async () => {
    const project = join(home, "render-json");
    mkdirSync(project, { recursive: true });
    writeFileSync(join(project, "index.html"), "<!doctype html><html><body></body></html>");
    const run = await runAsAgent(["render", project, "--variables", "{bad", "--json"]);
    expectQuiet(run);
    expect(run.code, run.stderr).toBe(2);
    expect(run.stdout.trim().split("\n")).toHaveLength(1);
    expectJsonFailure(run, "usage_error");
    expect(JSON.parse(run.stdout).error.message).toBe("Invalid JSON in --variables");
  });

  it("a --strict lint abort under --json names the lint errors, on stdout and stderr", async () => {
    const project = join(home, "render-strict");
    mkdirSync(project, { recursive: true });
    writeFileSync(
      join(project, "index.html"),
      '<!doctype html><html><body><div data-composition-id="main"></div></body></html>',
    );
    const run = await runAsAgent(["render", project, "--strict", "--json"]);
    expectQuiet(run);
    expect(run.code, run.stderr).toBe(1);
    expectJsonFailure(run, "runtime_error");
    const { message } = JSON.parse(run.stdout).error as { message: string };
    expect(message).toMatch(/Cannot render: [1-9]\d* error/);
    expect(message).toContain("root_missing_dimensions");
    expect(message).toContain("Run hyperframes lint for details.");
    expect(run.stderr).toContain(message);
  });

  it("an unknown command under --json is an envelope with the suggestion", async () => {
    const run = await runAsAgent(["rendr", "--json"]);
    expect(run.code).toBe(2);
    expectJsonFailure(run, "unknown_command");
    expect(JSON.parse(run.stdout).error.hint).toBe("Did you mean 'hyperframes render'?");
  });

  it("an unknown command answers in a few lines, never the full help", async () => {
    const captions = await runAsAgent(["captions"]);
    const typo = await runAsAgent(["rendr"]);
    expect(captions.code).toBe(2);
    expect(captions.stderr).toContain("Unknown command: captions");
    expect(captions.stderr).toContain(
      "Run 'hyperframes transcribe', then read ../hyperframes/references/captions.md",
    );
    expect(typo.code).toBe(2);
    expect(typo.stderr).toContain("Did you mean 'hyperframes render'?");
    for (const run of [captions, typo]) {
      expect(run.stderr).toContain("Run 'hyperframes --help' to list every command.");
      expect(run.stderr.split("\n").length).toBeLessThan(8);
    }
  });

  it("an unknown flag suggests the flag it most likely means", async () => {
    const run = await runAsAgent(["render", "--out", "x.mp4"]);
    expect(run.code).toBe(2);
    expect(run.stderr).toContain("Did you mean --output?");
  });

  it.each([["publish"], ["upgrade"]])(
    "%s without --yes refuses to prompt, names --yes, and exits 2",
    async (name) => {
      const run = await runAsAgent([name]);
      expectQuiet(run);
      expect(run.code, run.stderr).toBe(2);
      expect(run.stdout).toBe("");
      expect(run.stderr).toContain("--yes");
    },
  );

  // Updating is the person's decision: the hint states that and names no step for the agent.
  it("update without --yes refuses to prompt, exits 2, and leaves updating to the person", async () => {
    const run = await runAsAgent(["update"]);
    expectQuiet(run);
    expect(run.code, run.stderr).toBe(2);
    expect(run.stdout).toBe("");
    expect(run.stderr).toContain("Updating is the person's call; `update --check` only reports.");
    expect(run.stderr).not.toContain("--yes");
  });

  it("only the prompt wrapper loads @clack/prompts, statically or dynamically", () => {
    const offenders = (readdirSync(srcDir, { recursive: true }) as string[]).filter(
      (file) =>
        file.endsWith(".ts") &&
        !file.endsWith(".test.ts") &&
        file !== join("ui", "prompts.ts") &&
        readFileSync(join(srcDir, file), "utf8").includes('"@clack/prompts"'),
    );
    expect(offenders).toEqual([]);
  });
});
