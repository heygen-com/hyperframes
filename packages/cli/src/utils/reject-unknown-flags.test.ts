import { describe, expect, it, vi } from "vitest";
import { runCommand } from "citty";
import type { ArgsDef, CommandDef } from "citty";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { assertKnownFlags, guardSwallowedFlagValues } from "./reject-unknown-flags.js";
import { trackCommandFailures } from "./command-failure-tracking.js";

// Spawns the real CLI under bun (like init.test.ts's runInit) to measure literal stdout bytes.
const cliEntry = resolve(fileURLToPath(import.meta.url), "..", "..", "cli.ts");
function runCli(args: string[]): { status: number; stdout: string; stderr: string } {
  const res = spawnSync("bun", ["run", cliEntry, ...args], { encoding: "utf-8", timeout: 30_000 });
  return { status: res.status ?? -1, stdout: res.stdout, stderr: res.stderr };
}

const cmd = {
  args: {
    output: { type: "string", alias: "o" },
    gifLoop: { type: "string" },
    docker: { type: "boolean", alias: "d" },
    workers: { type: "string", alias: ["w"] },
    json: { type: "boolean" },
  },
} as unknown as CommandDef<ArgsDef>;

const ok = (raw: string[]) => () => assertKnownFlags(cmd, raw);

describe("assertKnownFlags", () => {
  it("accepts known long and short flags, positionals, and values", () => {
    expect(ok(["."])).not.toThrow();
    expect(ok([".", "--output", "out.mp4"])).not.toThrow();
    expect(ok([".", "-o", "out.mp4"])).not.toThrow();
    expect(ok(["--output=out.mp4"])).not.toThrow();
    expect(ok(["--workers", "6", "-w", "6"])).not.toThrow();
  });

  it("rejects an unknown long flag (the --out bug)", () => {
    expect(ok([".", "--out", "out.mp4"])).toThrow(/Unknown flag: --out/);
  });

  it("rejects an unknown short flag", () => {
    expect(ok(["-z"])).toThrow(/Unknown flag: -z/);
  });

  it("matches camelCase args by their kebab-case flag spelling", () => {
    expect(ok(["--gif-loop", "0"])).not.toThrow();
    expect(ok(["--gifLoop", "0"])).not.toThrow();
  });

  it("accepts --no-<boolean> negation", () => {
    expect(ok(["--no-docker"])).not.toThrow();
    expect(ok(["--no-json"])).not.toThrow();
  });

  // Negating a string arg sets it to false in citty, which reads as unset:
  // a silent wrong result instead of a usage error.
  it("rejects --no-<string> negation as an unknown flag", () => {
    expect(ok(["--no-output"])).toThrow(/Unknown flag: --no-output/);
    expect(ok(["--no-workers"])).toThrow(/Unknown flag: --no-workers/);
    expect(ok(["--no-output=x"])).toThrow(/Unknown flag: --no-output/);
    expect(ok(["--no-help"])).toThrow(/Unknown flag: --no-help/);
  });

  // citty negates the whole rest of a `--no-` token, so `--no-docker=false`
  // sets a junk `docker=false` key and leaves docker at its default: the
  // negation silently never happens instead of being a usage error.
  it("rejects a value on a --no-<boolean> negation", () => {
    expect(ok(["--no-docker=false"])).toThrow(/--no-docker does not take a value/);
    expect(ok(["--no-json=true"])).toThrow(/--no-json does not take a value/);
    expect(ok(["--no-docker="])).toThrow(/--no-docker does not take a value/);
    expect(ok(["--docker=false"])).not.toThrow();
    expect(ok(["--docker=true"])).not.toThrow();
  });

  // citty coerces any boolean value other than the string "false" to true, so
  // `--docker=no` silently turns docker ON instead of being a usage error.
  // `=1` is the one exception: it has always worked as on (`--json=1`), and
  // citty's coercion to true is what it says. `=0` would also coerce to
  // true — the opposite of what it says — so it stays rejected.
  it("rejects a boolean flag value that is not exactly true, false or 1", () => {
    for (const raw of ["--docker=no", "--docker=off", "--docker=0", "--docker=", "--docker=yes"]) {
      expect(ok([raw])).toThrow(/--docker only takes true, false or 1/);
    }
    expect(ok(["--json=no"])).toThrow(/--json only takes true, false or 1/);
    expect(ok(["--docker=TRUE"])).toThrow(/--docker only takes true, false or 1/);
    expect(ok(["--docker=true"])).not.toThrow();
    expect(ok(["--docker=false"])).not.toThrow();
    expect(ok(["--docker=1"])).not.toThrow();
    expect(ok(["--json=1"])).not.toThrow();
    expect(ok(["--docker"])).not.toThrow();
    expect(ok(["--no-docker"])).not.toThrow();
  });

  it("hints at the bare flag and its negation for a bad boolean value", () => {
    expect(() => assertKnownFlags(cmd, ["--docker=no"], "render")).toThrow(
      expect.objectContaining({
        code: "unknown_flag",
        hint: "Use --docker on its own to turn it on, --no-docker to turn it off, or --docker=true/false/1.",
      }),
    );
  });

  it("rejects a bad boolean value on an alias and a camelCase spelling", () => {
    expect(ok(["--d=no"])).toThrow(/--d only takes true, false or 1/);
    expect(ok(["--d=false"])).not.toThrow();
    const browser = {
      args: { openBrowser: { type: "boolean" } },
    } as unknown as CommandDef<ArgsDef>;
    expect(() => assertKnownFlags(browser, ["--open-browser=no"])).toThrow(
      /--open-browser only takes true, false or 1/,
    );
    expect(() => assertKnownFlags(browser, ["--openBrowser=off"])).toThrow(
      /--openBrowser only takes true, false or 1/,
    );
    expect(() => assertKnownFlags(browser, ["--open-browser=false"])).not.toThrow();
  });

  it("still accepts any value on a string flag", () => {
    expect(ok(["--output=no"])).not.toThrow();
    expect(ok(["--output="])).not.toThrow();
  });

  it("accepts global flags and stops at --", () => {
    expect(ok(["--help"])).not.toThrow();
    expect(ok(["--json"])).not.toThrow();
    expect(ok(["--", "--anything-goes-here"])).not.toThrow();
  });

  it("rejects --json on a command that does not declare it, as a usage error", () => {
    const plain = { args: { output: { type: "string" } } } as unknown as CommandDef<ArgsDef>;
    expect(() => assertKnownFlags(plain, ["--json"], "preview")).toThrow(
      expect.objectContaining({
        message: "hyperframes preview has no JSON output.",
        code: "json_unsupported",
        result: expect.objectContaining({ exitCode: 2 }),
      }),
    );
  });

  it("suggests the declared flag an unknown one most likely means", () => {
    expect(() => assertKnownFlags(cmd, ["--out", "x"], "render")).toThrow(
      expect.objectContaining({
        code: "unknown_flag",
        hint:
          "Did you mean --output? Its flags: --output, --gif-loop, --docker, --workers, --json. " +
          "Run 'hyperframes render --help' for what each does.",
      }),
    );
  });

  it("names the flag that means the same here when an agent brings one from another command", () => {
    const cuts = {
      args: { start: { type: "string" }, end: { type: "string" }, out: { type: "string" } },
    } as unknown as CommandDef<ArgsDef>;
    const hint = (flag: string) =>
      `Did you mean --${flag}? Its flags: --start, --end, --out. ` +
      "Run 'hyperframes measure cuts --help' for what each does.";
    expect(() => assertKnownFlags(cuts, ["--from", "1"], "measure cuts")).toThrow(
      expect.objectContaining({ hint: hint("start") }),
    );
    expect(() => assertKnownFlags(cuts, ["-o", "x"], "measure cuts")).toThrow(
      expect.objectContaining({ hint: hint("out") }),
    );
  });

  // fails without the fix: the hint only said to run --help, so an agent guessed another flag.
  it("lists the command's own flags, not its positionals, when nothing close matches", () => {
    const snapshot = {
      args: {
        dir: { type: "positional" },
        at: { type: "string" },
        frames: { type: "string" },
        outDir: { type: "string" },
      },
    } as unknown as CommandDef<ArgsDef>;
    expect(() => assertKnownFlags(snapshot, [".", "--width", "360"], "snapshot")).toThrow(
      expect.objectContaining({
        hint: "Its flags: --at, --frames, --out-dir. Run 'hyperframes snapshot --help' for what each does.",
      }),
    );
  });

  // fails without the fix: the list sent agents to hidden rename shims that only print an error.
  it("leaves hidden flags out of the list, as --help does", () => {
    const init = {
      args: {
        example: { type: "string" },
        template: { type: "string", hidden: true, description: "[renamed] Use --example instead." },
        agent: { type: "boolean", hidden: true },
      },
    } as unknown as CommandDef<ArgsDef>;
    expect(() => assertKnownFlags(init, ["--demo"], "init")).toThrow(
      expect.objectContaining({
        hint: "Its flags: --example. Run 'hyperframes init --help' for what each does.",
      }),
    );
  });

  // fails without the fix: a typo near a hidden shim was told to use the shim.
  it("never suggests a hidden flag for a typo", () => {
    const init = {
      args: {
        example: { type: "string" },
        template: { type: "string", hidden: true, description: "[renamed] Use --example instead." },
      },
    } as unknown as CommandDef<ArgsDef>;
    expect(() => assertKnownFlags(init, ["--templat", "x"], "init")).toThrow(
      expect.objectContaining({
        hint: "Its flags: --example. Run 'hyperframes init --help' for what each does.",
      }),
    );
  });

  it("points --search at the query flag", () => {
    const catalog = {
      args: { words: { type: "positional" }, query: { type: "string" }, json: { type: "boolean" } },
    } as unknown as CommandDef<ArgsDef>;
    expect(() => assertKnownFlags(catalog, ["--search", "light leak"], "catalog")).toThrow(
      expect.objectContaining({ hint: expect.stringMatching(/^Did you mean --query\? /) }),
    );
  });

  it("checks each char of a combined short group", () => {
    expect(ok(["-ow"])).not.toThrow(); // both known aliases
    expect(ok(["-ox"])).toThrow(/Unknown flag: -x/); // x unknown
  });

  it("takes a negative number as a value, in the space and equals forms", () => {
    expect(ok(["--workers", "-18"])).not.toThrow();
    expect(ok(["--workers=-18"])).not.toThrow();
    expect(ok(["--workers", "-0.5", "--output", "-.25"])).not.toThrow();
    expect(ok(["-w", "-3"])).not.toThrow();
  });

  it("still rejects a dash token that only starts like a number", () => {
    expect(ok(["--workers", "-1x"])).toThrow(/Unknown flag: -1/);
    expect(ok(["--workers", "-1-2"])).toThrow(/Unknown flag: -1/);
  });
});

describe("guardSwallowedFlagValues", () => {
  const guard = (raw: string[]) => () => guardSwallowedFlagValues(cmd, "render", raw);

  it("rejects a string flag's value that is itself a known flag spelling (default: throw)", () => {
    expect(guard(["--output", "--json"])).toThrow(/Missing value for --output/);
    expect(guard(["--output", "--help"])).toThrow(/Missing value for --output/);
  });

  it("tells a value-taking flag to pass a value, not to move it to the end", () => {
    expect(guard(["--output", "--json"])).toThrow(/pass one: --output <value> or --output=<value>/);
  });

  it("does not reject a trailing --no-<flag> negation, which citty never swallows", () => {
    expect(guard(["--output", "--no-docker"])).not.toThrow();
  });

  it("looks past --no-<flag> negations, which citty drops before parsing", () => {
    expect(guard(["--output", "--no-docker", "--json"])).toThrow(/value "--json"/);
  });

  it("rewrites a bare opted-in flag followed by a --no-<flag> negation", () => {
    const checkCmd = { args: { "frame-check": { type: "string" }, json: { type: "boolean" } } };
    const raw = ["--frame-check", "--no-json", "dir"];
    const result = guardSwallowedFlagValues(checkCmd as never, "check", raw);
    expect(result).toEqual({ rawArgs: ["--frame-check=", "--no-json", "dir"], rewritten: true });
  });

  it("accepts the equals form even when the inline value looks like a flag", () => {
    expect(guard(["--output=--json"])).not.toThrow();
    expect(guardSwallowedFlagValues(cmd, "render", ["--output=--json"])).toEqual({
      rawArgs: ["--output=--json"],
      rewritten: false,
    });
  });

  it("does not reject an ordinary value, even one that starts with a dash but isn't a known flag", () => {
    expect(guard(["--output", "-out.mp4"])).not.toThrow();
  });

  it("does not take a negative number for a swallowed flag", () => {
    expect(guard(["--output", "-18"])).not.toThrow();
    expect(guard(["--output", "-0.5"])).not.toThrow();
  });

  it("does not reject a trailing bare string flag with nothing after it", () => {
    expect(guard(["--output"])).not.toThrow();
  });

  it("does not reject boolean-typed args, even if the next token looks flag-shaped", () => {
    expect(guard(["--docker", "--json"])).not.toThrow();
  });

  it("rejects with corrected wording when '--' ends option parsing right after the flag", () => {
    const message = () => {
      try {
        guardSwallowedFlagValues(cmd, "render", ["--output", "--", "--json"]);
        return undefined;
      } catch (error) {
        return (error as Error).message;
      }
    };
    expect(message()).toMatch(/Missing value for --output: "--" ends option parsing here/);
    expect(message()).not.toMatch(/which is itself a flag/);
  });

  it("rewrites an opted-in command+flag to the equals form instead of throwing", () => {
    const checkCmd: CommandDef<any> = {
      meta: { name: "check" },
      args: { "frame-check": { type: "string" }, json: { type: "boolean" } },
    };
    const result = guardSwallowedFlagValues(checkCmd, "check", ["--frame-check", "--json"]);
    expect(result).toEqual({ rawArgs: ["--frame-check=", "--json"], rewritten: true });
  });

  it("scopes the opt-in by command path, not the leaf's short name", () => {
    const otherCmd: CommandDef<any> = {
      meta: { name: "check" },
      args: { "frame-check": { type: "string" }, json: { type: "boolean" } },
    };
    expect(() =>
      guardSwallowedFlagValues(otherCmd, "skills check", ["--frame-check", "--json"]),
    ).toThrow(/Missing value for --frame-check/);
  });

  it("ignores an opted-out command+flag entirely, leaving rawArgs untouched for its own recovery logic", async () => {
    const upgradeCommand = (await import("../commands/upgrade.js")).default as CommandDef<any>;
    const result = guardSwallowedFlagValues(upgradeCommand, "upgrade", ["--project", "--check"]);
    expect(result).toEqual({ rawArgs: ["--project", "--check"], rewritten: false });
  });
});

// Wraps `cmd` like cli.ts does, so wrapCommand's gate runs before citty's runCommand.
const wrapTestCommand = (cmd: CommandDef<any>) =>
  trackCommandFailures(() => Promise.resolve(cmd))();

describe("guardSwallowedFlagValues end-to-end (via citty's real runCommand + the real wrapCommand gate)", () => {
  it("rejects the exact reported repro: `catalog --query --json`, before catalog's own run() executes", async () => {
    const catalogCommand = (await import("../commands/catalog.js")).default as CommandDef<any>;
    const wrapped = await wrapTestCommand(catalogCommand);
    await expect(runCommand(wrapped, { rawArgs: ["--query", "--json"] })).rejects.toThrow(
      /Missing value for --query/,
    );
  });

  // The swallowed token also carries an invalid boolean value: the missing
  // value is still the error to show, not "--json only takes true, false or 1".
  // Second case is cli.unknownCommandText.test.ts's exact token.
  it("reports the missing value first when the swallowed flag has a bad boolean value", async () => {
    const catalogCommand = (await import("../commands/catalog.js")).default as CommandDef<any>;
    const wrapped = await wrapTestCommand(catalogCommand);
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      for (const swallowed of ["--json=no", "--json=a\u001b[2Jb\nError: c"]) {
        await expect(runCommand(wrapped, { rawArgs: ["--query", swallowed] })).rejects.toThrow(
          /Missing value for --query/,
        );
      }
    } finally {
      errorLog.mockRestore();
    }
  });

  it("accepts the equals form and rejects the space-separated swallow, both through the real pipeline", async () => {
    let capturedArgs: Record<string, unknown> | undefined;
    const testCommand: CommandDef<any> = {
      meta: { name: "test-cmd" },
      args: { query: { type: "string" }, json: { type: "boolean" } },
      run: ({ args }) => {
        capturedArgs = args;
      },
    };
    const wrapped = await wrapTestCommand(testCommand);

    await runCommand(wrapped, { rawArgs: ["--query=--json", "--json"] });
    expect(capturedArgs).toEqual(expect.objectContaining({ query: "--json", json: true }));

    capturedArgs = undefined;
    await expect(runCommand(wrapped, { rawArgs: ["--query", "--json"] })).rejects.toThrow(
      /Missing value for --query/,
    );
    expect(capturedArgs).toBeUndefined();
  });

  it("passes a negative value in both forms through the real pipeline", async () => {
    let captured: Record<string, unknown> | undefined;
    const testCommand: CommandDef<any> = {
      meta: { name: "test-cmd" },
      args: { lufs: { type: "string" }, json: { type: "boolean" } },
      setup: ({ rawArgs, cmd }) => assertKnownFlags({ args: cmd.args }, rawArgs),
      run: ({ args }) => {
        captured = args;
      },
    };
    const wrapped = await wrapTestCommand(testCommand);
    for (const rawArgs of [
      ["--lufs=-18", "--json"],
      ["--lufs", "-18", "--json"],
    ]) {
      captured = undefined;
      await runCommand(wrapped, { rawArgs });
      expect(captured).toEqual(expect.objectContaining({ lufs: "-18", json: true }));
    }
  });

  it("rewrites correctly with a positional argument ahead of the flags (check's own opt-in)", async () => {
    let capturedArgs: Record<string, unknown> | undefined;
    const testCommand: CommandDef<any> = {
      meta: { name: "check" },
      args: {
        dir: { type: "positional" },
        "frame-check": { type: "string" },
        json: { type: "boolean" },
      },
      run: ({ args }) => {
        capturedArgs = args;
      },
    };
    const wrapped = await wrapTestCommand(testCommand);

    await runCommand(wrapped, { rawArgs: ["some-dir", "--frame-check", "--json"] });
    expect(capturedArgs).toEqual(
      expect.objectContaining({ "frame-check": "", json: true, _: ["some-dir"] }),
    );
  });

  it("rejects `--no-open=false`, which citty would leave at the default, before run() executes", async () => {
    let capturedArgs: Record<string, unknown> | undefined;
    const testCommand: CommandDef<any> = {
      meta: { name: "present" },
      args: { open: { type: "boolean", default: true } },
      run: ({ args }) => {
        capturedArgs = args;
      },
    };
    const wrapped = await wrapTestCommand(testCommand);
    await expect(runCommand(wrapped, { rawArgs: ["--no-open=false"] })).rejects.toThrow(
      /--no-open does not take a value/,
    );
    expect(capturedArgs).toBeUndefined();

    await runCommand(wrapped, { rawArgs: ["--no-open"] });
    expect(capturedArgs).toEqual(expect.objectContaining({ open: false }));
  });

  it("rejects `--open=no`, which citty would parse as true, before run() executes", async () => {
    let capturedArgs: Record<string, unknown> | undefined;
    const testCommand: CommandDef<any> = {
      meta: { name: "present" },
      args: { open: { type: "boolean", default: true } },
      run: ({ args }) => {
        capturedArgs = args;
      },
    };
    const wrapped = await wrapTestCommand(testCommand);
    await expect(runCommand(wrapped, { rawArgs: ["--open=no"] })).rejects.toThrow(
      /--open only takes true, false or 1/,
    );
    expect(capturedArgs).toBeUndefined();

    await runCommand(wrapped, { rawArgs: ["--open=false"] });
    expect(capturedArgs).toEqual(expect.objectContaining({ open: false }));

    await runCommand(wrapped, { rawArgs: ["--open=1"] });
    expect(capturedArgs).toEqual(expect.objectContaining({ open: true }));
  });

  it("passes a nested command's full path, so `skills check` does not inherit check's rewrite", async () => {
    const leaf: CommandDef<any> = {
      meta: { name: "check" },
      args: { "frame-check": { type: "string" }, json: { type: "boolean" } },
      run: () => {},
    };
    const group: CommandDef<any> = { meta: { name: "skills" }, subCommands: { check: leaf } };
    const wrapped = await wrapTestCommand(group);
    await expect(
      runCommand(wrapped, { rawArgs: ["check", "--frame-check", "--json"] }),
    ).rejects.toThrow(/Missing value for --frame-check/);
  });

  it("throws with `presented: true` so cli.ts's executeCli does not ALSO dump full command usage to stdout", async () => {
    // `presented` keeps executeCli from dumping usage to stdout; the spawn test below checks bytes.
    const catalogCommand = (await import("../commands/catalog.js")).default as CommandDef<any>;
    const wrapped = await wrapTestCommand(catalogCommand);
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await expect(runCommand(wrapped, { rawArgs: ["--query", "--json"] })).rejects.toMatchObject({
        result: { presented: true },
      });
      expect(errorLog).toHaveBeenCalledWith(expect.stringContaining("Missing value for --query"));
    } finally {
      errorLog.mockRestore();
    }
  });

  it("prints no usage on stdout, only the --json error envelope, on the real CLI", () => {
    const res = runCli(["catalog", "--query", "--json"]);
    expect(res.status).toBe(2);
    expect(res.stderr).toContain("Missing value for --query");
    expect(JSON.parse(res.stdout)).toMatchObject({
      ok: false,
      error: { code: "usage_error", message: expect.stringContaining("Missing value for --query") },
    });
  });
});
