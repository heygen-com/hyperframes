import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { mockTelemetry } from "./cliDispatchTestUtils.js";

const originalArgv = [...process.argv];
const originalExitCode = process.exitCode;

// The first import of the CLI's module graph is slow on a cold Windows runner; pay it here, not in a test.
beforeAll(async () => {
  await Promise.all([
    import("citty"),
    import("@hyperframes/core/figma"),
    import("./telemetry/client.js"),
    import("./utils/command-failure-tracking.js"),
    import("./utils/project.js"),
    import("./utils/render-success-state.js"),
  ]);
  // Left loaded, they would keep the first test's stand-ins out.
  vi.resetModules();
}, 120_000);

afterEach(async () => {
  process.argv = [...originalArgv];
  process.exitCode = originalExitCode;
  // The CLI starts background imports it never awaits; one still loading when the registry resets
  // splits a module in two, and the next test's error class no longer matches its own.
  await vi.dynamicImportSettled();
  for (const path of MOCKED_MODULES) vi.doUnmock(path);
  vi.resetModules();
});

const PLAIN = "(no --json)";

async function answersWithItsTextAsGiven(argv: string[], given: string, exit: number) {
  const exitSpy = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
  const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  let answered = "";
  const outSpy = vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown) => {
    answered += String(chunk);
    return true;
  }) as never);
  try {
    mockTelemetry();
    process.argv = ["node", "cli.ts", ...argv, "--json"];
    await import("./cli.js");

    const said = errorSpy.mock.calls.map((call) => call.map(String).join(" ")).join("\n");
    expect(said).toContain(given.replace("\u0007", "\\x07"));
    expect(said).not.toContain("\u0007");
    const body = JSON.parse(answered.trim().split("\n").at(-1) ?? "") as {
      ok: boolean;
      error: { message: string };
    };
    expect(body.ok).toBe(false);
    expect(process.exitCode).toBe(exit);
    expect(body.error.message).toContain(given);
    expect(body.error.message).not.toContain("\\x07");
  } finally {
    outSpy.mockRestore();
    errorSpy.mockRestore();
    exitSpy.mockRestore();
  }
}

describe("CLI lifecycle", () => {
  it("queues a command failure before exit, without waiting on a network flush", async () => {
    let resolveEvents!: (events: {
      trackCommandFailure: (command: string, error: unknown) => void;
    }) => void;
    const eventsModule = new Promise<{
      trackCommandFailure: (command: string, error: unknown) => void;
    }>((resolve) => {
      resolveEvents = resolve;
    });
    let markEventsImportStarted!: () => void;
    const eventsImportStarted = new Promise<void>((resolve) => {
      markEventsImportStarted = resolve;
    });
    const order: string[] = [];

    vi.doMock("./commands/init.js", () => ({
      default: {
        meta: { name: "init" },
        args: { json: { type: "boolean" } },
        run: vi.fn(),
      },
    }));
    vi.doMock("./telemetry/index.js", () => ({
      // Never settles: a finalize that awaited it would hang this test.
      flush: () => new Promise<void>(() => {}),
      flushSync: () => order.push("flushSync"),
      incrementCommandCount: vi.fn(),
      showTelemetryNotice: vi.fn(),
      shouldTrack: () => false,
      trackCliError: vi.fn(),
      trackCommand: vi.fn(),
      trackCommandResult: vi.fn(),
    }));
    vi.doMock("./telemetry/events.js", async () => {
      markEventsImportStarted();
      return eventsModule;
    });

    process.argv = ["node", "cli.ts", "init", "--bogus", "--json"];
    const execution = import("./cli.js");

    await eventsImportStarted;
    expect(order).toEqual([]);

    resolveEvents({
      trackCommandFailure: () => {
        order.push("cli_error");
      },
    });
    await execution;
    process.emit("exit", 0);

    expect(order).toEqual(["cli_error", "flushSync"]);
  });

  describe("reports each failure once, by its real error", () => {
    const dirs: string[] = [];
    afterEach(() => {
      for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
    });
    const outsideProject = () => {
      const dir = mkdtempSync(join(tmpdir(), "hf-cli-once-"));
      dirs.push(dir);
      return dir;
    };

    it("when the failure reaches the top-level handler", async () => {
      const dir = outsideProject();
      mockInitCommand(async () => {
        const { resolveProject } = await import("./utils/project.js");
        resolveProject(dir);
      });
      const sent = await runCli(["init", "--json"]);

      expect(sent).toEqual([expect.objectContaining({ error_name: "InvalidProjectError" })]);
    });

    it("when the command catches the failure itself", async () => {
      const sent = await runCli(["lint", outsideProject(), "--json"]);

      expect(sent).toEqual([
        expect.objectContaining({ error_name: "InvalidProjectError", command: "lint" }),
      ]);
    });

    it("when the command rethrows the failure as its own", async () => {
      const sent = await runCli([
        "normalize-audio",
        outsideProject(),
        "--reference",
        "a",
        "--target",
        "b",
        "--json",
      ]);

      expect(sent).toEqual([expect.objectContaining({ error_name: "InvalidProjectError" })]);
    });

    it("when a figma command reports its error code", async () => {
      mockInitCommand(async () => {
        const { withFigmaErrors } = await import("./commands/figma/cliError.js");
        const { FigmaClientError } = await import("@hyperframes/core/figma");
        await withFigmaErrors("figma:asset", async () => {
          throw new FigmaClientError("NO_TOKEN", "No Figma token");
        });
      });
      const sent = await runCli(["init", "--json"]);

      expect(sent).toEqual([
        expect.objectContaining({ error_name: "NO_TOKEN", command: "figma:asset" }),
      ]);
    });
  });

  it("runs `open` for a bare project folder, and keeps `render` a command", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hf-cli-shortcut-"));
    const run = vi.fn();
    try {
      for (const [name, argv] of [
        ["open", [dir]],
        ["open", ["--verbose", dir]],
        ["render", ["render"]],
      ] as const) {
        vi.doMock(`./commands/${name}.js`, () => ({
          default: { meta: { name }, args: { dir: { type: "positional", required: false } }, run },
        }));
        mockTelemetry();
        process.argv = ["node", "cli.ts", ...argv];
        await import("./cli.js");
        await vi.dynamicImportSettled();
        vi.doUnmock(`./commands/${name}.js`);
        vi.resetModules();
      }
      expect(run.mock.calls.map(([ctx]) => ctx.rawArgs)).toEqual([[dir], [dir], []]);
      expect(process.argv.slice(2)).toEqual(["render"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("exits only when the end of the command is through, also when a timer asks for the exit", async () => {
    const order: string[] = [];
    mockInitCommand(
      vi.fn(async () => (await import("./utils/commandResult.js")).scheduleCliExit(0)),
    );
    vi.doMock("./telemetry/index.js", () => ({
      flushSync: vi.fn(),
      incrementCommandCount: vi.fn(),
      showTelemetryNotice: () => false,
      shouldTrack: () => true,
      trackCliError: vi.fn(),
      trackCommand: vi.fn(),
      trackCommandResult: vi.fn(),
      sendWhileRunning: () => async () => {
        await new Promise((resolve) => setTimeout(resolve, 250));
        order.push("last event out");
      },
    }));
    const exitSpy = vi
      .spyOn(process, "exit")
      .mockImplementation((() => void order.push("exit")) as never);
    try {
      process.argv = ["node", "cli.ts", "init", "--json"];
      await import("./cli.js");
      await vi.waitFor(() => expect(order).toContain("exit"));
      expect(order).toEqual(["last event out", "exit"]);
    } finally {
      exitSpy.mockRestore();
    }
  });

  it("hands queued events to flushSync even after finalizeCli has run", async () => {
    const flushSync = vi.fn();
    const trackCommandResult = vi.fn();
    mockInitCommand(vi.fn());
    mockTelemetry({ flushSync, trackCommandResult });

    process.argv = ["node", "cli.ts", "init", "--json"];
    await import("./cli.js");
    // Command finished → finalizeCli ran and tracked the result once.
    expect(trackCommandResult).toHaveBeenCalledTimes(1);

    // The process.exit() that follows fires the 'exit' handler. It must not
    // double-track, but it MUST still hand the queue to flushSync — this is
    // the fallback that re-delivers a render_complete whose eager flush()
    // was killed by an EPIPE process.exit(0) racing finalizeCli. Gating it
    // behind `finalized` was the 0.7.65 render_complete regression.
    process.emit("exit", 0);
    expect(trackCommandResult).toHaveBeenCalledTimes(1);
    expect(flushSync).toHaveBeenCalled();
  });

  it.each([
    ["stderr", 0],
    ["stdout", 1],
  ] as const)(
    "while a command says its steps, a closed %s ends it %d times",
    async (name, ends) => {
      const exitSpy = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
      const stream = process[name];
      const fromOtherTests = stream.listeners("error") as (() => void)[];
      stream.removeAllListeners("error");
      let endedAtOnce: number | undefined;
      try {
        mockInitCommand(async () => {
          const { workOutlivesClosedStderr } = await import("./utils/stepLines.js");
          workOutlivesClosedStderr();
          stream.emit("error", Object.assign(new Error("closed"), { code: "EPIPE" }));
          endedAtOnce = exitSpy.mock.calls.length;
        });
        mockTelemetry({ trackCommandResult: vi.fn() });
        process.argv = ["node", "cli.ts", "init", "--json"];
        await import("./cli.js");
        expect(endedAtOnce).toBe(ends);
      } finally {
        for (const listener of fromOtherTests) stream.on("error", listener);
        exitSpy.mockRestore();
      }
    },
  );

  it("keeps an EPIPE after a validated render scored as success", async () => {
    const trackCommandResult = vi.fn();
    const exitSpy = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
    try {
      mockInitCommand(() => emitStreamEpipe());
      mockTelemetry({ trackCommandResult });

      const successState = await import("./utils/render-success-state.js");
      successState.markRenderSucceeded();
      process.argv = ["node", "cli.ts", "init", "--json"];
      await import("./cli.js");

      // The pipe closing after the artifact was validated is a normal agent
      // teardown: exit 0, and the run must NOT be scored as a failure.
      expect(exitSpy).toHaveBeenCalledWith(0);
      expect(trackCommandResult).toHaveBeenCalledWith(expect.objectContaining({ success: true }));
      successState._resetRenderSuccessForTests();
    } finally {
      exitSpy.mockRestore();
    }
  });

  it("does not let pre-artifact noise doom a run whose render later validates", async () => {
    const trackCommandResult = vi.fn();
    const exitSpy = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
    try {
      const successState = await import("./utils/render-success-state.js");
      // Noise arrives BEFORE the artifact is validated (mid-render EPIPE /
      // stray rejection shape), then the render completes and validates.
      mockInitCommand(() => {
        emitStreamEpipe();
        successState.markRenderSucceeded();
      });
      mockTelemetry({ trackCommandResult });

      process.argv = ["node", "cli.ts", "init", "--json"];
      await import("./cli.js");

      expect(trackCommandResult).toHaveBeenCalledWith(expect.objectContaining({ success: true }));
      successState._resetRenderSuccessForTests();
    } finally {
      exitSpy.mockRestore();
    }
  });

  it("does not let a pre-validation unhandledRejection doom a validated render", async () => {
    // The production-reachable producer of the stale-failure override: the
    // unhandledRejection handler deliberately does NOT exit, so a stray
    // rejection mid-render sets commandFailed (and exitCode 1), the render
    // then completes and validates, and finalizeCli writes exit code 0.
    const trackCommandResult = vi.fn();
    // Detach the test runner's own unhandledRejection listeners so the
    // synthetic emit reaches only the CLI's handler, then restore them.
    const priorListeners = process.listeners("unhandledRejection");
    process.removeAllListeners("unhandledRejection");
    try {
      const successState = await import("./utils/render-success-state.js");
      mockInitCommand(() => {
        process.emit("unhandledRejection", new Error("stray teardown noise"), Promise.resolve());
        successState.markRenderSucceeded();
      });
      mockTelemetry({ trackCommandResult });

      process.argv = ["node", "cli.ts", "init", "--json"];
      await import("./cli.js");

      expect(trackCommandResult).toHaveBeenCalledWith(
        expect.objectContaining({ success: true, exitCode: 0 }),
      );
      successState._resetRenderSuccessForTests();
    } finally {
      process.removeAllListeners("unhandledRejection");
      for (const listener of priorListeners) process.on("unhandledRejection", listener);
    }
  });

  it("does not let a post-validation throw doom a render whose artifact is on disk", async () => {
    // The gap the field reports land in: a teardown step throws AFTER the
    // artifact validated, the command wrapper catches it, and the result
    // carries exitCode 1. The uncaughtException / unhandledRejection handlers
    // both consult isRenderSucceeded(), but a caught throw never reaches them,
    // so nothing sanitized the code and a valid MP4 was reported as a failure.
    const trackCommandResult = vi.fn();
    const exitSpy = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
    try {
      const successState = await import("./utils/render-success-state.js");
      mockInitCommand(() => {
        successState.markRenderSucceeded();
        throw new Error("post-render teardown blew up");
      });
      mockTelemetry({ trackCommandResult });

      process.argv = ["node", "cli.ts", "init", "--json"];
      await import("./cli.js");

      expect(process.exitCode).toBe(0);
      expect(trackCommandResult).toHaveBeenCalledWith(
        expect.objectContaining({ success: true, exitCode: 0 }),
      );
      successState._resetRenderSuccessForTests();
    } finally {
      exitSpy.mockRestore();
    }
  });

  it("keeps exit 0 when a late rejection follows a command that already delivered", async () => {
    // check and snapshot close Chrome after printing; on Windows that teardown can reject.
    const trackCommandResult = vi.fn();
    const priorListeners = process.listeners("unhandledRejection");
    process.removeAllListeners("unhandledRejection");
    try {
      mockInitCommand(() => {});
      mockTelemetry({ trackCommandResult });

      process.argv = ["node", "cli.ts", "init", "--json"];
      await import("./cli.js");
      expect(process.exitCode).toBe(0);

      process.emit("unhandledRejection", new Error("late browser teardown"), Promise.resolve());

      expect(process.exitCode).toBe(0);
      expect(trackCommandResult).toHaveBeenCalledWith(
        expect.objectContaining({ success: true, exitCode: 0 }),
      );
    } finally {
      process.removeAllListeners("unhandledRejection");
      for (const listener of priorListeners) process.on("unhandledRejection", listener);
    }
  });

  // fails without the fix: a program driving the CLI read exit 1 with no words, so its reports named a routine line
  // ("Browser: env") as the cause.
  it("says what crashed before the command delivered, then exits 1", async () => {
    const exitSpy = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
    const said = vi.spyOn(console, "error").mockImplementation(() => {});
    const priorListeners = process.listeners("uncaughtException");
    process.removeAllListeners("uncaughtException");
    try {
      mockInitCommand(() => {
        process.emit("uncaughtException", new Error("EBADF: bad file descriptor, read"));
      });
      mockTelemetry({ trackCommandResult: vi.fn() });
      process.argv = ["node", "cli.ts", "init"];
      await import("./cli.js");
      expect(saidOnStderr(said)).toContain("Error: EBADF: bad file descriptor, read");
      expect(exitSpy).toHaveBeenCalledWith(1);
    } finally {
      process.removeAllListeners("uncaughtException");
      for (const listener of priorListeners) process.on("uncaughtException", listener);
      said.mockRestore();
      exitSpy.mockRestore();
    }
  });

  // fails without the fix: uncaughtException swallowed any EPIPE silently instead of only stdout/stderr.
  it("reports a non-stdio EPIPE uncaughtException instead of silently exiting 1", async () => {
    const said = vi.spyOn(console, "error").mockImplementation(() => {});
    const trackCliError = vi.fn();
    // Capture what was written before the first process.exit (a no-op spy otherwise falls through).
    let stderrAtExit: string | undefined;
    let cliErrorsAtExit: number | undefined;
    const exitSpy = vi.spyOn(process, "exit").mockImplementation((() => {
      if (stderrAtExit === undefined) {
        stderrAtExit = saidOnStderr(said);
        cliErrorsAtExit = trackCliError.mock.calls.length;
      }
      return undefined as never;
    }) as never);
    const priorListeners = process.listeners("uncaughtException");
    process.removeAllListeners("uncaughtException");
    try {
      mockRenderCommand(() => {
        process.emit(
          "uncaughtException",
          Object.assign(new Error("write EPIPE"), { code: "EPIPE" }),
        );
      });
      mockTelemetry({ trackCommandResult: vi.fn(), trackCliError });
      process.argv = ["node", "cli.ts", "render"];
      await import("./cli.js");
      expect(stderrAtExit).toContain("Error: write EPIPE");
      expect(cliErrorsAtExit).toBe(1);
      expect(trackCliError).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: "uncaught_exception",
          error_message: "write EPIPE",
        }),
      );
      expect(exitSpy).toHaveBeenCalledTimes(1);
      expect(exitSpy).toHaveBeenCalledWith(1);
    } finally {
      process.removeAllListeners("uncaughtException");
      for (const listener of priorListeners) process.on("uncaughtException", listener);
      said.mockRestore();
      exitSpy.mockRestore();
    }
  });

  it("says what an unhandled rejection was before the command delivered", async () => {
    const said = vi.spyOn(console, "error").mockImplementation(() => {});
    const priorListeners = process.listeners("unhandledRejection");
    process.removeAllListeners("unhandledRejection");
    try {
      mockInitCommand(() => {
        process.emit(
          "unhandledRejection",
          new Error("browser process would not stop"),
          Promise.resolve(),
        );
      });
      mockTelemetry({ trackCommandResult: vi.fn() });
      process.argv = ["node", "cli.ts", "init"];
      await import("./cli.js");
      expect(saidOnStderr(said)).toContain("Error: browser process would not stop");
    } finally {
      process.removeAllListeners("unhandledRejection");
      for (const listener of priorListeners) process.on("unhandledRejection", listener);
      said.mockRestore();
    }
  });

  it("a render ending non-zero with no failure shown says so, and reports where the failure was set", async () => {
    const said = vi.spyOn(console, "error").mockImplementation(() => {});
    const trackCliError = vi.fn();
    try {
      mockRenderCommand(async () => {
        const { setCommandExitCode } = await import("./utils/commandResult.js");
        setCommandExitCode(1);
      });
      mockTelemetry({ trackCommandResult: vi.fn(), trackCliError });
      process.argv = ["node", "cli.ts", "render"];
      await import("./cli.js");
      expect(saidOnStderr(said)).toContain("The command ended with code 1 without saying why");
      expect(trackCliError).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: "silent_exit",
          stack_trace: expect.stringContaining("cli.lifecycle.test.ts"),
        }),
      );
    } finally {
      said.mockRestore();
    }
  });

  it("a command that answers with a non-zero code is not called silent", async () => {
    const said = vi.spyOn(console, "error").mockImplementation(() => {});
    const trackCliError = vi.fn();
    try {
      mockInitCommand(async () => {
        const { setCommandExitCode } = await import("./utils/commandResult.js");
        setCommandExitCode(1);
      });
      mockTelemetry({ trackCommandResult: vi.fn(), trackCliError });
      process.argv = ["node", "cli.ts", "init"];
      await import("./cli.js");
      expect(saidOnStderr(said)).not.toContain("without saying why");
      expect(trackCliError).not.toHaveBeenCalled();
    } finally {
      said.mockRestore();
    }
  });

  it("exits 0 when a late uncaught exception follows a command that already delivered", async () => {
    const exitSpy = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
    const priorListeners = process.listeners("uncaughtException");
    process.removeAllListeners("uncaughtException");
    try {
      mockInitCommand(() => {});
      mockTelemetry({ trackCommandResult: vi.fn() });

      process.argv = ["node", "cli.ts", "init", "--json"];
      await import("./cli.js");
      exitSpy.mockClear();

      process.emit("uncaughtException", new Error("late child teardown"));

      expect(exitSpy).toHaveBeenCalledWith(0);
    } finally {
      process.removeAllListeners("uncaughtException");
      for (const listener of priorListeners) process.on("uncaughtException", listener);
      exitSpy.mockRestore();
    }
  });

  it("still exits non-zero when a command throws and no render ever validated", async () => {
    // The guard on the sanitizer above: it must key off a validated artifact,
    // not merely off the command having finished. Without this, every caught
    // throw would silently become exit 0.
    const trackCommandResult = vi.fn();
    const exitSpy = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
    try {
      mockInitCommand(() => {
        throw new Error("genuine failure");
      });
      mockTelemetry({ trackCommandResult });

      process.argv = ["node", "cli.ts", "init", "--json"];
      await import("./cli.js");

      expect(process.exitCode).not.toBe(0);
      expect(trackCommandResult).toHaveBeenCalledWith(expect.objectContaining({ success: false }));
    } finally {
      exitSpy.mockRestore();
    }
  });

  it("prints a thrown error's control characters as visible escapes and keeps its lines", async () => {
    const exitSpy = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      mockInitCommand(() => {
        throw new Error("Install failed: a\u001b]52;c;eA==\u0007\n  b\u009b");
      });
      mockTelemetry();

      process.argv = ["node", "cli.ts", "init"];
      await import("./cli.js");

      const said = errorSpy.mock.calls.map((call) => call.map(String).join(" ")).join("\n");
      expect(said).toContain("Install failed: a\\x1b]52;c;eA==\\x07\n  b\\x9b");
      for (const control of ["\u001b]", "\u0007", "\u009b"]) expect(said).not.toContain(control);
    } finally {
      errorSpy.mockRestore();
      exitSpy.mockRestore();
    }
  });

  // fails without the fix: the envelope's message was the line as people see it, escapes included.
  it.each([
    [
      "an unknown lambda subcommand",
      ["lambda", "de\u0007ploy"],
      "Unknown subcommand: de\u0007ploy",
      2,
    ],
    ["an unknown lambda sites verb", ["lambda", "sites", "cr\u0007eate"], 'verb "cr\u0007eate"', 2],
    [
      "a lambda stack with no state",
      ["lambda", "progress", "r1", "--stack-name", "st\u0007ack"],
      'no stack state for "st\u0007ack"',
      1,
    ],
    [
      "an unknown cloudrun subcommand",
      ["cloudrun", "de\u0007ploy"],
      "Unknown subcommand: de\u0007ploy",
      2,
    ],
    [
      "an unknown cloudrun sites verb",
      ["cloudrun", "sites", "cr\u0007eate"],
      'verb "cr\u0007eate"',
      2,
    ],
    [
      "a missing cloudrun batch file",
      [
        "cloudrun",
        "render-batch",
        ".",
        "--batch",
        "ba\u0007tch.jsonl",
        "--width",
        "8",
        "--height",
        "8",
      ],
      "batch file not found: ba\u0007tch.jsonl",
      1,
    ],
  ])("answers a --json run for %s with its text as given", async (_name, argv, given, exit) => {
    await answersWithItsTextAsGiven(argv, given, exit);
  });

  const STACK = {
    stackName: "other",
    region: "us-east-1",
    bucketName: "some-bucket",
    stateMachineArn: "arn:aws:states:us-east-1:123456789012:stateMachine:render",
    functionName: "render",
    lambdaMemoryMb: 1024,
  };
  const stackFile = (dir: string, text: string) => {
    mkdirSync(join(dir, ".hyperframes"));
    writeFileSync(join(dir, ".hyperframes", "lambda-stack-st\u0007ack.json"), text);
  };
  const LAMBDA_PROGRESS = ["lambda", "progress", "r1", "--stack-name", "st\u0007ack"];

  // fails without the fix: the envelope's message was the line as people see it, escapes included.
  // A control character in a file name is refused on Windows.
  it.skipIf(process.platform === "win32").each([
    [
      "a lambda stack file that cannot be read",
      (dir: string) => stackFile(dir, "{"),
      LAMBDA_PROGRESS,
      "lambda-stack-st\u0007ack.json is not valid JSON",
    ],
    [
      "a lambda stack file that names another stack",
      (dir: string) => stackFile(dir, JSON.stringify(STACK)),
      LAMBDA_PROGRESS,
      'names stack "other", not "st\u0007ack"',
    ],
    [
      "a beats run whose music file is missing",
      (dir: string) =>
        writeFileSync(
          join(dir, "index.html"),
          '<div data-composition-id="main" data-duration="5"><audio data-timeline-role="music" src="mu\u0007sic.mp3"></audio></div>',
        ),
      ["beats"],
      "Audio file not found: mu\u0007sic.mp3",
    ],
  ])("answers a --json run for %s with its text as given", async (_name, write, argv, given) => {
    const dir = mkdtempSync(join(tmpdir(), "hf-cli-given-"));
    const cwd = vi.spyOn(process, "cwd").mockReturnValue(dir);
    try {
      write(dir);
      await answersWithItsTextAsGiven(argv, given, 1);
    } finally {
      cwd.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // fails without the fix: the envelope's message was the line as people see it, escapes included.
  it("answers a --json run for a missing file with the file's name as given", async () => {
    const exitSpy = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    let answered = "";
    const outSpy = vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown) => {
      answered += String(chunk);
      return true;
    }) as never);
    const missing = join(tmpdir(), "hf-mis\u0007sing.wav");
    try {
      mockTelemetry();
      process.argv = ["node", "cli.ts", "transcribe", missing, "--json"];
      await import("./cli.js");

      const said = errorSpy.mock.calls.map((call) => call.map(String).join(" ")).join("\n");
      expect(said).toContain("hf-mis\\x07sing.wav");
      expect(said).not.toContain("\u0007");
      const body = JSON.parse(answered.trim().split("\n").at(-1) ?? "") as {
        ok: boolean;
        error: { message: string };
      };
      expect(body.ok).toBe(false);
      expect(process.exitCode).toBe(1);
      expect(body.error.message).toBe(`File not found: ${missing}`);
      expect(body.error.message).not.toContain("\\x07");
    } finally {
      outSpy.mockRestore();
      errorSpy.mockRestore();
      exitSpy.mockRestore();
    }
  });

  // fails without the fix: the envelope's message was the line as people see it, escapes included.
  it.each([
    [
      "a capture URL that does not parse",
      ["capture", "ht tp\u0007"],
      "Invalid URL: ht tp\u0007",
      2,
    ],
    [
      "a capture --video folder with no manifest",
      ["capture", "--video", join(tmpdir(), "hf-no\u0007ne")],
      `no video-manifest.json at ${join(tmpdir(), "hf-no\u0007ne", "extracted")}`,
      1,
    ],
    [
      "a refused remove-background device",
      ["remove-background", "in.mp4", "-o", "out.webm", "--device", "g\u0007pu"],
      "Invalid --device 'g\u0007pu'.",
      2,
    ],
    [
      "a refused remove-background quality",
      ["remove-background", "in.mp4", "-o", "out.webm", "--quality", "be\u0007st"],
      "Invalid --quality 'be\u0007st'.",
      2,
    ],
    // The rows below run without --json: with it these commands refuse or answer in their own JSON.
    ["an unknown docs topic", [PLAIN, "docs", "to\u0007pic"], "Unknown topic: to\u0007pic", 2],
    [
      "an unknown telemetry subcommand",
      [PLAIN, "telemetry", "fo\u0007o"],
      "Unknown subcommand: fo\u0007o",
      2,
    ],
    [
      "a telemetry preference that cannot be saved",
      [PLAIN, "telemetry", "disable"],
      "Reason: EACCES /ho\u0007me",
      1,
      () =>
        vi.doMock("./telemetry/config.js", async () => ({
          ...(await vi.importActual<typeof import("./telemetry/config.js")>(
            "./telemetry/config.js",
          )),
          readConfigFresh: () => ({}),
          setTelemetryChoice: () => ({ ok: false, error: "EACCES /ho\u0007me" }),
        })),
    ],
    [
      "a catalog query with no searchable words",
      [PLAIN, "catalog", "--query", "!!\u0007"],
      'No searchable words in query "!!\u0007".',
      1,
      () => mockCatalogRegistry(),
    ],
    [
      "a catalog whose registry cannot be read",
      ["catalog"],
      "The registry could not be read: no route to ho\u0007st",
      1,
      () => mockCatalogRegistry("The registry could not be read: no route to ho\u0007st"),
    ],
    [
      "speech that cannot be generated",
      [PLAIN, "tts", "hello", "--voice", "af_\u0007x"],
      "no model at /mo\u0007dels",
      1,
      () =>
        vi.doMock("./tts/synthesize.js", () => ({
          synthesize: async () => {
            throw new Error("no model at /mo\u0007dels");
          },
        })),
    ],
  ] as [string, string[], string, number, (() => void)?][])(
    "shows %s as text, and answers a --json run with the value as given",
    async (_name, argv, given, exit, mock) => {
      const exitSpy = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      let answered = "";
      const outSpy = vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown) => {
        answered += String(chunk);
        return true;
      }) as never);
      // A spinner's lines go straight to the stream when nobody is watching.
      let written = "";
      const errSpy = vi.spyOn(process.stderr, "write").mockImplementation(((chunk: unknown) => {
        written += String(chunk);
        return true;
      }) as never);
      try {
        mockTelemetry();
        mock?.();
        const plain = argv[0] === PLAIN;
        process.argv = ["node", "cli.ts", ...(plain ? argv.slice(1) : [...argv, "--json"])];
        await import("./cli.js");

        const said =
          errorSpy.mock.calls.map((call) => call.map(String).join(" ")).join("\n") + written;
        expect(said).toContain(given.replace("\u0007", "\\x07"));
        expect(said).not.toContain("\u0007");
        expect(process.exitCode).toBe(exit);
        if (plain) return;
        const body = JSON.parse(answered.trim().split("\n").at(-1) ?? "") as {
          ok: boolean;
          error: { message: string };
        };
        expect(body.ok).toBe(false);
        expect(body.error.message).toContain(given);
        expect(body.error.message).not.toContain("\\x07");
      } finally {
        errSpy.mockRestore();
        outSpy.mockRestore();
        errorSpy.mockRestore();
        exitSpy.mockRestore();
      }
    },
  );

  it("exits 1 and scores a failure when the pipe closes before the run delivered", async () => {
    const trackCommandResult = vi.fn();
    const exitSpy = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
    try {
      mockInitCommand(() => emitStreamEpipe());
      mockTelemetry({ trackCommandResult });

      process.argv = ["node", "cli.ts", "init", "--json"];
      await import("./cli.js");

      // `hyperframes render … | head -1` on a refused render exited 0 (CLI 0.9.11)
      expect(exitSpy).toHaveBeenCalledWith(1);
      expect(trackCommandResult).toHaveBeenCalledWith(expect.objectContaining({ success: false }));
    } finally {
      exitSpy.mockRestore();
    }
  });

  it("starts the background checks in a child and reads only the caches itself", async () => {
    const launchBackgroundChecks = vi.fn();
    const checkForUpdate = vi.fn();
    mockInitCommand(vi.fn());
    mockTelemetry();
    vi.doMock("./utils/autoUpdate.js", () => ({
      reportCompletedUpdate: vi.fn(),
      scheduleBackgroundInstall: vi.fn(),
    }));
    vi.doMock("./utils/updateCheck.js", () => ({
      cachedUpdateCheck: () => ({ current: "1.0.0", latest: "1.0.0", updateAvailable: false }),
      checkForUpdate,
      printUpdateNotice: vi.fn(),
      printStalePinNotice: vi.fn(),
    }));
    vi.doMock("./utils/skillsUpdateCheck.js", () => ({ printSkillsUpdateNotice: vi.fn() }));
    vi.doMock("./utils/backgroundChecks.js", () => ({ launchBackgroundChecks }));

    process.argv = ["node", "cli.ts", "init"];
    await import("./cli.js");

    await vi.waitFor(() => expect(launchBackgroundChecks).toHaveBeenCalledTimes(1));
    expect(checkForUpdate).not.toHaveBeenCalled();
  });

  it.each([
    ["at a terminal", ["init"], false, true, "asked", ["question", "command"]],
    ["interrupted", ["render"], false, true, "interrupted", ["question"]],
    ["unattended", ["init"], true, true, "asked", ["command"]],
    ["stderr is not a terminal", ["init"], false, false, "asked", ["command"]],
    ["--json", ["init", "--json"], false, true, "asked", ["command"]],
    ["telemetry", ["telemetry"], false, true, "asked", ["command"]],
    ["feedback", ["feedback"], false, true, "asked", ["command"]],
  ])("usage data question, %s", async (_, argv, unattended, stderrIsTty, outcome, expected) => {
    const order: string[] = [];
    const name = argv[0];
    vi.stubEnv("HYPERFRAMES_TELEMETRY_REGION", "consent");
    vi.doMock(`./commands/${name}.js`, () => ({
      default: {
        meta: { name },
        args: { json: { type: "boolean" } },
        run: () => void order.push("command"),
      },
    }));
    vi.doMock("./utils/attendedTerminal.js", async (original) => ({
      ...(await original<object>()),
      isUnattended: () => unattended,
    }));
    const launchBackgroundChecks = vi.fn();
    vi.doMock("./utils/backgroundChecks.js", () => ({ launchBackgroundChecks }));
    const asks = expected.includes("question");
    let answer = () => {};
    const answered = new Promise<void>((resolve) => (answer = resolve));
    const askUsageData = vi.fn(async () => {
      if (asks) await answered;
      order.push("question");
      return outcome;
    });
    mockTelemetry({ askUsageData });
    const realIsTty = process.stderr.isTTY;
    process.stderr.isTTY = stderrIsTty;
    const exitSpy = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      process.argv = ["node", "cli.ts", ...argv];
      const ended = import("./cli.js");
      if (asks) {
        await vi.waitFor(() => expect(askUsageData).toHaveBeenCalled());
        await new Promise(setImmediate);
        expect(order).toEqual([]);
        answer();
      }
      await ended;
      await vi.dynamicImportSettled();
      expect(order).toEqual(expected);
      if (asks) expect(launchBackgroundChecks).not.toHaveBeenCalled();
      if (outcome === "interrupted") {
        await vi.waitFor(() => expect(exitSpy).toHaveBeenCalledWith(130));
        expect(errorSpy).not.toHaveBeenCalled();
      }
    } finally {
      answer();
      process.stderr.isTTY = realIsTty;
      errorSpy.mockRestore();
      exitSpy.mockRestore();
      vi.doUnmock(`./commands/${name}.js`);
      vi.doUnmock("./utils/attendedTerminal.js");
      vi.unstubAllEnvs();
    }
  });

  it("starts no background check on the run that prints the telemetry notice", async () => {
    const launchBackgroundChecks = vi.fn();
    const printUpdateNotice = vi.fn();
    mockInitCommand(vi.fn());
    mockTelemetry({ showTelemetryNotice: vi.fn(() => true) });
    vi.doMock("./utils/autoUpdate.js", () => ({
      reportCompletedUpdate: vi.fn(),
      scheduleBackgroundInstall: vi.fn(),
    }));
    vi.doMock("./utils/updateCheck.js", () => ({
      cachedUpdateCheck: () => ({ current: "1.0.0", latest: "1.0.0", updateAvailable: false }),
      printUpdateNotice,
      printStalePinNotice: vi.fn(),
    }));
    vi.doMock("./utils/skillsUpdateCheck.js", () => ({ printSkillsUpdateNotice: vi.fn() }));
    vi.doMock("./utils/backgroundChecks.js", () => ({ launchBackgroundChecks }));

    process.argv = ["node", "cli.ts", "init"];
    await import("./cli.js");

    await vi.waitFor(() => expect(printUpdateNotice).toHaveBeenCalled());
    expect(launchBackgroundChecks).not.toHaveBeenCalled();
  });
});

describe("stale-skills notice under --json", () => {
  it("suppresses unrelated notices on a --json run", async () => {
    const printSkillsUpdateNotice = vi.fn();
    const printUpdateNotice = vi.fn();
    mockInitCommand(vi.fn());
    mockTelemetry();
    vi.doMock("./utils/autoUpdate.js", () => ({
      reportCompletedUpdate: vi.fn(),
      scheduleBackgroundInstall: vi.fn(),
    }));
    vi.doMock("./utils/updateCheck.js", () => ({
      cachedUpdateCheck: () => ({ current: "1.0.0", latest: "1.0.0", updateAvailable: false }),
      printUpdateNotice,
      printStalePinNotice: vi.fn(),
    }));
    vi.doMock("./utils/skillsUpdateCheck.js", () => ({ printSkillsUpdateNotice }));
    vi.doMock("./utils/backgroundChecks.js", () => ({ launchBackgroundChecks: vi.fn() }));

    process.argv = ["node", "cli.ts", "init", "--json"];
    await import("./cli.js");

    expect(printSkillsUpdateNotice).not.toHaveBeenCalled();
    expect(printUpdateNotice).not.toHaveBeenCalled();
  });
});

const MOCKED_MODULES = [
  "./telemetry/config.js",
  "./tts/synthesize.js",
  "./registry/remote.js",
  "./registry/resolver.js",
  "./registry/localModel.js",
  "./commands/init.js",
  "./telemetry/events.js",
  "./telemetry/index.js",
  "./telemetry/client.js",
  "./utils/autoUpdate.js",
  "./utils/updateCheck.js",
  "./utils/skillsUpdateCheck.js",
  "./utils/backgroundChecks.js",
];

/** Runs the CLI with the real failure reporting and returns the cli_error events it sent. */
async function runCli(args: string[]): Promise<Record<string, unknown>[]> {
  const sent: Record<string, unknown>[] = [];
  mockTelemetry();
  vi.doUnmock("./telemetry/events.js");
  vi.doMock("./telemetry/client.js", async () => ({
    ...(await vi.importActual<typeof import("./telemetry/client.js")>("./telemetry/client.js")),
    trackEvent: (event: string, props: Record<string, unknown>) => {
      if (event === "cli_error") sent.push(props);
    },
  }));
  const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
  try {
    process.argv = ["node", "cli.ts", ...args];
    await import("./cli.js");
  } finally {
    errorSpy.mockRestore();
    logSpy.mockRestore();
  }
  return sent;
}

/** A one-item registry searched by words, or one that cannot be read for the given reason. */
function mockCatalogRegistry(unreadable?: string): void {
  vi.doMock("./registry/remote.js", async () => ({
    ...(await vi.importActual<typeof import("./registry/remote.js")>("./registry/remote.js")),
    readRegistryManifest: async () => {
      if (unreadable) throw new Error(unreadable);
      return { items: [{ name: "fade", type: "hyperframes:block" }] };
    },
  }));
  vi.doMock("./registry/resolver.js", () => ({
    loadAllItems: async () => [
      { name: "fade", type: "hyperframes:block", title: "Fade", description: "A fade", tags: [] },
    ],
  }));
  vi.doMock("./registry/localModel.js", async () => ({
    ...(await vi.importActual<typeof import("./registry/localModel.js")>(
      "./registry/localModel.js",
    )),
    localModelStatus: () => ({ status: "declined" }),
  }));
}

function mockRenderCommand(run: () => void | Promise<void>): void {
  vi.doMock("./commands/render.js", () => ({
    default: { meta: { name: "render" }, args: {}, run },
  }));
}

/** Everything the run wrote through console.error, colors and all, as one text. */
function saidOnStderr(said: ReturnType<typeof vi.spyOn>): string {
  return said.mock.calls.map((args: unknown[]) => args.join(" ")).join("\n");
}

function mockInitCommand(run: () => void | Promise<void>): void {
  vi.doMock("./commands/init.js", () => ({
    default: {
      meta: { name: "init" },
      args: { json: { type: "boolean" } },
      run,
    },
  }));
}

function emitStreamEpipe(): void {
  process.stdout.emit("error", Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));
}
