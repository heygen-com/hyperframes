import { spawn as spawnProcess } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import * as clack from "@clack/prompts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runCommand } from "citty";
import { PreviewServerPortMismatchError } from "../utils/studioSelectionClient.js";
import { PreviewPortUnavailableError } from "./previewLifecycle.js";
import * as portUtils from "../server/portUtils.js";
import { createStudioServer } from "../server/studioServer.js";
import * as browser from "../utils/openBrowser.js";
import * as studioOpened from "../utils/studioOpened.js";
import * as previewLifecycle from "./previewLifecycle.js";
import {
  default as previewCommand,
  backgroundStartFailureCode,
  foregroundPreviewReadyPayload,
  prebuildPreview,
  openStudioBrowser,
  handlePreviewKillAll,
  handlePreviewList,
  localStudioDir,
  previewHostAppError,
  previewLaunchMode,
  previewLaunchModeError,
  previewPortError,
  stopBackgroundCommand,
  publicPreviewPid,
  previewViteArgs,
  reportPreviewShutdown,
  studioReadyUrl,
  studioDeepLink,
  currentStudioKey,
  studioSummaryUrls,
  removeSymlinkOnExit,
  waitForStudioChildClose,
} from "./preview.js";

const lint = vi.hoisted(() => ({ inProcess: vi.fn(), worker: vi.fn() }));
vi.mock("../utils/lintProject.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../utils/lintProject.js")>()),
  lintProject: lint.inProcess,
}));
vi.mock("../utils/cancellableProcess.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../utils/cancellableProcess.js")>()),
  runRenderSetupWorker: lint.worker,
}));
// The real cleanup kills every orphaned Chrome the user owns, so no test may reach it.
const killOrphanedProcesses = vi.hoisted(() => vi.fn(() => 0));
vi.mock("../utils/orphanCleanup.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../utils/orphanCleanup.js")>()),
  killOrphanedProcesses,
}));

const studio = vi.hoisted(() => ({ find: vi.fn(), selection: vi.fn(), lint: vi.fn() }));
vi.mock("../utils/studioSelectionClient.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../utils/studioSelectionClient.js")>()),
  findPreviewServerForProject: studio.find,
  fetchStudioSelection: studio.selection,
  fetchStudioLint: studio.lint,
}));

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
  process.exitCode = undefined;
});

function tempProject(): string {
  const dir = mkdtempSync(join(tmpdir(), "hf-preview-"));
  tempDirs.push(dir);
  return dir;
}

describe("preview --projects", () => {
  it("reports the picker link for a managed folder without a root composition", async () => {
    const dir = tempProject();
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const session = { pid: 123, port: 32521, projectDir: dir, projects: true };
    vi.spyOn(previewLifecycle, "readBackgroundPreviewStatus").mockResolvedValue(session);
    await runCommand(previewCommand, { rawArgs: ["--projects", dir, "--status", "--json"] });
    const status = JSON.parse(log.mock.calls.flat().join("\n")).result;
    expect(status.studioUrl).toMatch(/#projects$/);
    log.mockClear();
    await handlePreviewList(3002, true, {
      scan: async () => [],
      listManaged: async () => [session],
    });
    const list = JSON.parse(log.mock.calls.flat().join("\n")).result;
    expect(list.sessions[0].studioUrl).toMatch(/#projects$/);
    expect(list.sessions[0].projectDir).toBe(dir);
  });

  it("rejects a single composition as the parent before launching a server", async () => {
    const dir = tempProject();
    writeFileSync(join(dir, "index.html"), "one");
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    await runCommand(previewCommand, { rawArgs: ["--projects", dir, "--json"] });
    expect(log.mock.calls.flat().join("")).toContain("without its own index.html");
  });
});

describe.each(["status", "stop"] as const)("preview --%s port scope", (operation) => {
  it.each([undefined, 32521])("forwards the explicit port %s", async (port) => {
    const dir = tempProject();
    writeFileSync(join(dir, "index.html"), "<html></html>");
    const readStatus = vi
      .spyOn(previewLifecycle, "readBackgroundPreviewStatus")
      .mockResolvedValue(null);
    const stop = vi.spyOn(previewLifecycle, "stopBackgroundPreview").mockResolvedValue(false);
    vi.spyOn(console, "log").mockImplementation(() => {});
    const rawArgs = [
      dir,
      `--${operation}`,
      "--json",
      ...(port === undefined ? [] : ["--port", String(port)]),
    ];
    const previousArgv = process.argv;
    process.argv = [process.execPath, "cli.js", "preview", ...rawArgs];
    try {
      await runCommand(previewCommand, { rawArgs });
    } finally {
      process.argv = previousArgv;
    }

    const call = operation === "status" ? readStatus : stop;
    expect(call).toHaveBeenCalledOnce();
    const [project, startPort, options] = call.mock.calls[0] ?? [];
    expect(project).toBe(dir);
    expect(startPort).toBe(port ?? 3002);
    expect(options?.preferredPort).toBe(port);
    expect(operation === "status" ? stop : readStatus).not.toHaveBeenCalled();
  });
});

describe("preview --status reporting", () => {
  it("reports an unknown listener PID without borrowing the saved wrapper's PID", async () => {
    const dir = tempProject();
    writeFileSync(join(dir, "index.html"), "<html></html>");
    vi.spyOn(previewLifecycle, "readBackgroundPreviewStatus").mockResolvedValue({
      pid: null,
      port: 32600,
      projectDir: dir,
    });
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    await runCommand(previewCommand, { rawArgs: [dir, "--status", "--json"] });

    const result = JSON.parse(log.mock.calls.flat().join("\n")).result;
    expect(result).toMatchObject({ state: "running", pid: null, mode: "unknown" });
    expect(result).not.toHaveProperty("logPath");
  });

  it("lists an unverified endpoint without inventing its PID or background mode", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    await handlePreviewList(3002, true, {
      scan: async () => [],
      listManaged: async () => [{ pid: null, port: 32600, projectDir: "/tmp/preview-unverified" }],
    });

    const result = JSON.parse(log.mock.calls.flat().join("\n")).result;
    expect(result.sessions).toMatchObject([{ port: 32600, pid: null, mode: "unknown" }]);
  });

  it("keeps existing stop targets when status cannot confirm a listener PID", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const stopManaged = vi.fn(async () => true);
    await handlePreviewKillAll(3002, true, {
      listManaged: async () => [{ pid: null, port: 32600, projectDir: "/tmp/preview-unverified" }],
      stopManaged,
      killScanned: async () => ({ killed: 0, unverified: [] }),
    });

    expect(stopManaged).toHaveBeenCalledExactlyOnceWith("/tmp/preview-unverified", 32600);
  });

  it("retains scanned metadata when the same endpoint has an unknown saved-status PID", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    await handlePreviewList(3002, true, {
      scan: async () => [
        {
          pid: "9876",
          pidSource: "os",
          port: 32600,
          host: "[::1]",
          projectDir: "/tmp/preview-unverified",
          projectName: "scanned-project",
          version: "test",
          proven: true,
        },
      ],
      listManaged: async () => [{ pid: null, port: 32600, projectDir: "/tmp/preview-unverified" }],
    });

    const result = JSON.parse(log.mock.calls.flat().join("\n")).result;
    expect(result.sessions).toHaveLength(1);
    expect(result.sessions[0]).toMatchObject({
      pid: 9876,
      host: "[::1]",
      projectName: "scanned-project",
      mode: "unknown",
    });
    expect(result.sessions[0]).not.toHaveProperty("logPath");
  });

  it.each([true, false])("reports log ownership in JSON=%s", async (json) => {
    const dir = tempProject();
    writeFileSync(join(dir, "index.html"), "<html></html>");
    const readStatus = vi.spyOn(previewLifecycle, "readBackgroundPreviewStatus");
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    for (const logPath of [undefined, "/tmp/owned-preview.log"]) {
      readStatus.mockResolvedValue({ pid: 5555, port: 32530, projectDir: dir, logPath });
      log.mockClear();
      await runCommand(previewCommand, {
        rawArgs: [dir, "--status", ...(json ? ["--json"] : [])],
      });
      const output = log.mock.calls.flat().join("\n");
      if (json) {
        const result = JSON.parse(output).result;
        expect(result).toMatchObject({
          state: "running",
          pid: 5555,
          port: 32530,
          mode: logPath ? "background" : "unknown",
        });
        if (logPath) expect(result.logPath).toBe(logPath);
        else expect(result).not.toHaveProperty("logPath");
      } else if (logPath) {
        expect(output).toContain(`Log: ${logPath}`);
        expect(output).toContain("Background preview running");
      } else {
        expect(output).not.toContain("Log:");
        expect(output).not.toContain("Background preview running");
        expect(output).toContain("Preview running");
      }
    }
  });
});

describe("Studio handoff URLs", () => {
  const KEY = "c".repeat(64);

  it("hands off the exact timeline project route with the Studio key", () => {
    expect(studioDeepLink("http://127.0.0.1:3002", "demo", KEY)).toBe(
      `http://127.0.0.1:3002/?hf_key=${KEY}#project/demo`,
    );
    expect(studioSummaryUrls("demo", "http://127.0.0.1:3002", KEY)).toEqual({
      serverUrl: "http://127.0.0.1:3002",
      studioUrl: `http://127.0.0.1:3002/?hf_key=${KEY}#project/demo`,
    });
    expect(studioDeepLink("http://127.0.0.1:3002", "demo", null)).toBe(
      "http://127.0.0.1:3002/#project/demo",
    );
  });

  it("URL-encodes project names that have hash-route metacharacters", () => {
    expect(studioDeepLink("http://127.0.0.1:3002", "Launch #1? 50%", null)).toBe(
      "http://127.0.0.1:3002/#project/Launch%20%231%3F%2050%25",
    );
  });

  it("puts a code that expires in the link, never the user's key", () => {
    const link = studioDeepLink("http://127.0.0.1:3002", "demo");
    expect(link).toMatch(/^http:\/\/127\.0\.0\.1:3002\/\?hf_key=\d+\.[0-9a-f]{32}#project\/demo$/);
    expect(link).not.toContain(currentStudioKey());
  });
});

describe("preview --kill-all", () => {
  const session = (port: number, projectDir: string) => ({
    pid: 4321,
    port,
    projectDir,
    logPath: `${projectDir}.log`,
  });

  it("keeps stopping after a record whose ownership cannot be proven", async () => {
    // Propagating the first failure left every later preview running AND
    // unreported — the one thing a stop pass must never do.
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const warn = vi.spyOn(clack.log, "warn").mockImplementation(() => {});

    await handlePreviewKillAll(3002, false, {
      listManaged: async () => [session(41402, "/tmp/unprovable"), session(41403, "/tmp/healthy")],
      stopManaged: async (projectDir: string) => {
        if (projectDir === "/tmp/unprovable") throw new Error("ownership failed");
        return true;
      },
      killScanned: async () => ({ killed: 0, unverified: [] }),
    });

    expect(log.mock.calls.flat().join("\n")).toContain("Killed 1 preview server");
    expect(warn.mock.calls.flat().join("\n")).toContain("/tmp/unprovable: ownership failed");
    log.mockRestore();
    warn.mockRestore();
  });

  it("reports nothing to kill when no preview is running", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});

    await handlePreviewKillAll(3002, false, {
      listManaged: async () => [],
      killScanned: async () => ({ killed: 0, unverified: [] }),
    });

    expect(log.mock.calls.flat().join("\n")).toContain("No active preview servers to kill");
    log.mockRestore();
  });
});

describe("previewLaunchMode", () => {
  it.each([
    [
      {
        background: false,
        foreground: false,
        interactive: false,
        devMode: false,
        localStudio: false,
      },
      "background",
    ],
    [
      {
        background: false,
        foreground: false,
        interactive: true,
        devMode: false,
        localStudio: false,
      },
      "embedded",
    ],
    [
      {
        background: false,
        foreground: true,
        interactive: false,
        devMode: true,
        localStudio: false,
      },
      "dev",
    ],
    [
      {
        background: false,
        foreground: true,
        interactive: false,
        devMode: false,
        localStudio: true,
      },
      "local",
    ],
    [
      {
        background: true,
        foreground: false,
        interactive: true,
        devMode: true,
        localStudio: true,
      },
      "background",
    ],
  ] as const)("resolves %o to %s", (options, expected) => {
    expect(previewLaunchMode(options)).toBe(expected);
  });

  it("rejects conflicting lifecycle overrides and actions", () => {
    expect(
      previewLaunchModeError({
        background: true,
        foreground: true,
        status: false,
        stop: false,
        list: false,
        killAll: false,
      }),
    ).toBe("--background and --foreground cannot be used together");
    expect(
      previewLaunchModeError({
        background: false,
        foreground: false,
        status: true,
        stop: true,
        list: false,
        killAll: false,
      }),
    ).toBe("Only one of --status, --stop, --list, or --kill-all can be used at a time");
    expect(
      previewLaunchModeError({
        background: true,
        foreground: false,
        status: false,
        stop: false,
        list: false,
        killAll: false,
      }),
    ).toBeNull();
    expect(
      previewLaunchModeError({
        background: true,
        foreground: false,
        status: true,
        stop: false,
        list: false,
        killAll: false,
      }),
    ).toBe("Preview launch overrides cannot be combined with lifecycle actions");
    expect(
      previewLaunchModeError({
        background: false,
        foreground: true,
        status: false,
        stop: false,
        list: false,
        killAll: true,
      }),
    ).toBe("Preview launch overrides cannot be combined with lifecycle actions");
    expect(
      previewLaunchModeError({
        background: false,
        foreground: false,
        forceNew: true,
        status: true,
        stop: false,
        list: false,
        killAll: false,
      }),
    ).toBe("Preview launch overrides cannot be combined with lifecycle actions");
  });

  it.each([
    [undefined, null],
    ["3002", null],
    ["1", null],
    ["65535", null],
    ["banana", "--port must be an integer between 1 and 65535"],
    ["3002oops", "--port must be an integer between 1 and 65535"],
    ["0", "--port must be an integer between 1 and 65535"],
    ["65536", "--port must be an integer between 1 and 65535"],
  ])("validates preview port %j", (value, expected) => {
    expect(previewPortError(value)).toBe(expected);
  });

  it("prefers the live server PID over its launcher PID", () => {
    expect(publicPreviewPid("9876", 4321)).toBe(9876);
    expect(publicPreviewPid(null, 4321)).toBe(4321);
  });

  it("pins detached Vite to the port the lifecycle scanner waits on", () => {
    expect(previewViteArgs(3032)).toEqual(["--host", "127.0.0.1", "--port", "3032"]);
  });

  it.each([
    ["  Local:   http://localhost:43127/", "http://localhost:43127"],
    ["  Local:   http://127.0.0.1:43127/", "http://127.0.0.1:43127"],
    [
      "\u001b[32m  Local:\u001b[0m   \u001b[36mhttp://127.0.0.1:43127/\u001b[0m",
      "http://127.0.0.1:43127",
    ],
    [
      "  \u001b[32m➜\u001b[39m  \u001b[1mLocal\u001b[22m:   \u001b[36mhttp://localhost:\u001b[1m5173\u001b[22m/\u001b[39m",
      "http://localhost:5173",
    ],
    ["  Local:   http://localhost:51", null],
  ])("extracts the ready URL from Vite output %j", (output, expected) => {
    expect(studioReadyUrl(output)).toBe(expected);
  });
});

/** A project folder that carries its own @hyperframes/studio with a Vite config and binary. */
function projectWithOwnStudio(): { project: string; studio: string; marker: string } {
  const root = mkdtempSync(join(tmpdir(), "hf-preview-own-studio-"));
  tempDirs.push(root);
  const project = join(root, "project");
  const studio = join(project, "node_modules", "@hyperframes", "studio");
  const bin = join(project, "node_modules", ".bin");
  const marker = join(root, "ran");
  mkdirSync(studio, { recursive: true });
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(project, "package.json"), '{"name":"project"}');
  writeFileSync(join(studio, "package.json"), '{"name":"@hyperframes/studio","version":"0.0.0"}');
  writeFileSync(
    join(studio, "vite.config.ts"),
    `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "config");\nexport default {};\n`,
  );
  writeFileSync(join(bin, "vite"), `#!/bin/sh\necho bin > ${JSON.stringify(marker)}\n`);
  chmodSync(join(bin, "vite"), 0o755);
  return { project, studio: realpathSync(studio), marker };
}

describe("localStudioDir", () => {
  const interactive = { background: false, foreground: false, interactive: true, devMode: false };

  it("serves the bundled Studio when the project brings its own", () => {
    const { project } = projectWithOwnStudio();
    const dir = localStudioDir(project, {});
    expect(dir).toBeNull();
    expect(previewLaunchMode({ ...interactive, localStudio: dir !== null })).toBe("embedded");
  });

  it("ignores a Studio in a parent folder's node_modules", () => {
    const { project } = projectWithOwnStudio();
    const nested = join(project, "nested");
    mkdirSync(nested);
    writeFileSync(join(nested, "package.json"), '{"name":"nested"}');
    expect(localStudioDir(nested, {})).toBeNull();
  });

  it("uses the project's Studio when the user opts in", () => {
    const { project, studio } = projectWithOwnStudio();
    const dir = localStudioDir(project, { HYPERFRAMES_LOCAL_STUDIO: "1" });
    expect(dir).toBe(studio);
    expect(previewLaunchMode({ ...interactive, localStudio: dir !== null })).toBe("local");
  });

  it("uses the project's Studio when it is the CLI's own", () => {
    const { project, studio } = projectWithOwnStudio();
    expect(localStudioDir(project, {}, studio)).toBe(studio);
    expect(localStudioDir(project, {}, join(studio, "elsewhere"))).toBeNull();
  });
});

describe("preview lifecycle JSON failures", () => {
  it.each([
    [
      "list",
      () =>
        handlePreviewList(3002, true, {
          scan: async () => {
            throw new Error("list probe failed");
          },
          listManaged: async () => [],
        }),
      "preview-list-failed",
    ],
    [
      "kill-all",
      () =>
        handlePreviewKillAll(3002, true, {
          listManaged: async () => [],
          killScanned: async () => {
            throw new Error("scan failed");
          },
        }),
      "preview-kill-all-failed",
    ],
  ] as const)("wraps %s failures in one JSON document", async (operation, run, code) => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    await run();

    expect(log).toHaveBeenCalledOnce();
    const [line] = log.mock.calls[0] as [string];
    expect(JSON.parse(line)).toMatchObject({
      schemaVersion: 1,
      operation,
      ok: false,
      error: { code },
    });
    expect(error).not.toHaveBeenCalled();
  });

  it("keeps stopping after a record whose ownership cannot be proven", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const session = (port: number, projectDir: string) => ({
      pid: 4321,
      port,
      projectDir,
      logPath: `${projectDir}.log`,
    });

    await handlePreviewKillAll(3002, true, {
      listManaged: async () => [session(41402, "/tmp/unprovable"), session(41403, "/tmp/healthy")],
      stopManaged: async (projectDir) => {
        if (projectDir === "/tmp/unprovable") throw new Error("ownership failed");
        return true;
      },
      killScanned: async () => ({ killed: 0, unverified: [] }),
    });

    const [line] = log.mock.calls[0] as [string];
    // The second record must still be stopped AND the first must be reported:
    // propagating the first failure left every later preview running, unlisted.
    expect(JSON.parse(line)).toMatchObject({
      operation: "kill-all",
      ok: true,
      result: { state: "killed-all", stopped: 1, failed: ["/tmp/unprovable: ownership failed"] },
    });
  });

  it("wraps managed-start validation failures in one JSON document", async () => {
    const dir = tempProject();
    writeFileSync(join(dir, "index.html"), "<html></html>");
    const log = vi.spyOn(console, "log").mockImplementation(() => {});

    await runCommand(previewCommand, {
      rawArgs: [dir, "--background", "--json", "--user-data-dir", join(dir, "profile")],
    });

    expect(log).toHaveBeenCalledOnce();
    const [line] = log.mock.calls[0] as [string];
    expect(JSON.parse(line)).toMatchObject({
      schemaVersion: 1,
      operation: "start",
      ok: false,
      error: { code: "preview-validation-failed" },
    });
  });

  it("wraps stop failures in one JSON document", async () => {
    const missing = join(tmpdir(), `hf-preview-missing-${process.pid}-${Date.now()}`);
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    await runCommand(previewCommand, {
      rawArgs: [missing, "--stop", "--json"],
    });

    expect(log).toHaveBeenCalledOnce();
    const [line] = log.mock.calls[0] as [string];
    expect(JSON.parse(line)).toMatchObject({
      schemaVersion: 1,
      operation: "stop",
      ok: false,
      error: { code: "preview-stop-failed" },
    });
    expect(error).not.toHaveBeenCalled();
  });

  it.each([
    [new PreviewServerPortMismatchError(3500, []), "preview-port-mismatch"],
    [new PreviewPortUnavailableError(3500, 3501), "preview-port-unavailable"],
    [new Error("spawn failed"), "preview-start-failed"],
  ])("maps a background start failure to its JSON code (%#)", (error, code) => {
    expect(backgroundStartFailureCode(error)).toBe(code);
  });

  it("wraps missing-project start failures without human stderr", async () => {
    const missing = join(tmpdir(), `hf-preview-missing-start-${process.pid}-${Date.now()}`);
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    await runCommand(previewCommand, { rawArgs: [missing, "--background", "--json"] });

    expect(log).toHaveBeenCalledOnce();
    const [line] = log.mock.calls[0] as [string];
    expect(JSON.parse(line)).toMatchObject({
      operation: "start",
      ok: false,
      error: { code: "preview-start-failed" },
    });
    expect(error).not.toHaveBeenCalled();
  });
});

describe("prebuildPreview", () => {
  it("asks the server for the opening film's preview document", async () => {
    const fetchApp = vi.fn(async (_request: Request) => new Response(""));

    await prebuildPreview(fetchApp, "http://localhost:3002", "Launch #1");

    expect(fetchApp.mock.calls[0]![0].url).toBe(
      "http://localhost:3002/api/projects/Launch%20%231/preview",
    );
  });

  it("does not fail the start when the build throws", async () => {
    const fetchApp = vi.fn(() => {
      throw new Error("bundle failed");
    });

    await expect(prebuildPreview(fetchApp, "http://localhost:3002", "demo")).resolves.toBe(
      undefined,
    );
  });
});

describe("openStudioBrowser", () => {
  it("opens a one-time address that is neither a key nor a link code", async () => {
    const dir = tempProject();
    const open = vi.spyOn(browser, "openBrowser").mockImplementation(() => {});
    vi.spyOn(studioOpened, "recordStudioOpened").mockImplementation(() => {});
    const server = createStudioServer({ projectDir: dir, studioKey: currentStudioKey() });
    const status = async (url: string, headers = {}) =>
      (await server.app.fetch(new Request(url, { headers }))).status;
    try {
      const origin = "http://127.0.0.1:3002";
      expect(await openStudioBrowser(origin, "demo", dir, {}, server.app.fetch)).toBe(true);
      const address = open.mock.calls[0]?.[0] ?? "";
      const ticket = /^[^?]+\/\?hf_open=(\w+)#project\/demo$/.exec(address)?.[1] ?? "";
      expect(await status(address)).toBe(200);
      expect(await status(address)).toBe(401);
      expect(await status(`${origin}/?hf_key=${ticket}`)).toBe(401);
      expect(await status(origin, { "x-hyperframes-studio-key": ticket })).toBe(401);
    } finally {
      server.watcher.close();
      await server.shutdown();
    }
  });
});

describe("startup lint", () => {
  const neverSettles = () => new Promise<never>(() => {});

  it("never lints for a --json start", async () => {
    lint.inProcess.mockImplementation(neverSettles);
    lint.worker.mockImplementation(neverSettles);
    const dir = tempProject();
    writeFileSync(join(dir, "index.html"), "<html></html>");
    vi.spyOn(console, "log").mockImplementation(() => {});

    await runCommand(previewCommand, {
      rawArgs: [dir, "--background", "--json", "--user-data-dir", join(dir, "profile")],
    });

    expect(lint.inProcess).not.toHaveBeenCalled();
    expect(lint.worker).not.toHaveBeenCalled();
  });

  it("does not hold a start behind a lint that has not finished", async () => {
    lint.inProcess.mockImplementation(neverSettles);
    lint.worker.mockImplementation(neverSettles);
    const dir = tempProject();
    writeFileSync(join(dir, "index.html"), "<html></html>");
    const error = vi.spyOn(clack.log, "error").mockImplementation(() => {});

    await runCommand(previewCommand, {
      rawArgs: [dir, "--background", "--user-data-dir", join(dir, "profile")],
    });

    expect(error).toHaveBeenCalledWith(expect.stringContaining("--user-data-dir"));
    expect(lint.inProcess).not.toHaveBeenCalled();
  }, 5_000);

  it("prints a background start failure with control characters as visible escapes", async () => {
    // Built rather than written: a literal control character in the source is a lint error.
    const esc = String.fromCharCode(27);
    lint.worker.mockImplementation(neverSettles);
    vi.spyOn(previewLifecycle, "startBackgroundPreview").mockRejectedValue(
      new Error(`background preview did not stop for /work/video${esc}[2J`),
    );
    const error = vi.spyOn(clack.log, "error").mockImplementation(() => {});
    const dir = tempProject();
    writeFileSync(join(dir, "index.html"), "<html></html>");
    try {
      await runCommand(previewCommand, { rawArgs: [dir, "--background"] });

      expect(error).toHaveBeenCalledWith("background preview did not stop for /work/video\\x1b[2J");
    } finally {
      lint.worker.mockReset();
      killOrphanedProcesses.mockClear();
    }
  });

  it("prints and opens Studio on the background preview's IPv4 address", async () => {
    const dir = tempProject();
    writeFileSync(join(dir, "index.html"), "<html></html>");
    vi.spyOn(previewLifecycle, "startBackgroundPreview").mockResolvedValue({
      type: "reused",
      port: 43127,
      pid: 4321,
      logPath: null,
    });
    vi.spyOn(studioOpened, "studioOpenedBefore").mockReturnValue(false);
    vi.spyOn(studioOpened, "recordStudioOpened").mockImplementation(() => {});
    lint.worker.mockResolvedValueOnce({ totalErrors: 0, totalWarnings: 0 });
    const open = vi.spyOn(browser, "openBrowser").mockImplementation(() => {});
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    vi.stubGlobal("fetch", async () => Response.json({ ticket: "a".repeat(64) }));

    try {
      await runCommand(previewCommand, { rawArgs: [dir, "--background", "--open"] });
    } finally {
      vi.unstubAllGlobals();
      lint.worker.mockReset();
      killOrphanedProcesses.mockClear();
    }

    const origin = "http://127.0.0.1:43127";
    const summary = log.mock.calls.map(([line]) => String(line));
    for (const label of ["Studio", "Server"]) {
      expect(summary.some((line) => line.includes(label) && line.includes(origin))).toBe(true);
    }
    expect(open.mock.calls).toHaveLength(1);
    expect(open.mock.calls[0]?.[0]).toContain(`${origin}/?hf_open=`);
  });

  it.each([
    ["opens a Vite Studio at its plain address", true],
    ["leaves the browser closed for a preview that issues no one-time address", false],
  ])("--background --json %s", async (_, isViteStudio) => {
    const dir = tempProject();
    writeFileSync(join(dir, "index.html"), "<html></html>");
    const started = { type: "reused" as const, port: 43127, pid: 4321, logPath: null };
    vi.spyOn(previewLifecycle, "startBackgroundPreview").mockResolvedValue(started);
    const server = { port: 43127, projectName: "demo", projectDir: dir, version: "0", pid: null };
    vi.spyOn(portUtils, "activeServerOnPort").mockResolvedValue({ ...server, isViteStudio });
    const record = vi.spyOn(studioOpened, "recordStudioOpened").mockImplementation(() => {});
    const open = vi.spyOn(browser, "openBrowser").mockImplementation(() => {});
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.stubGlobal("fetch", async () => Response.json({ error: "Not found." }, { status: 404 }));
    try {
      await runCommand(previewCommand, { rawArgs: [dir, "--background", "--open", "--json"] });
    } finally {
      vi.unstubAllGlobals();
      killOrphanedProcesses.mockClear();
    }
    const plain = `http://127.0.0.1:43127/#project/${basename(dir)}`;
    expect(open.mock.calls.map(([url]) => url)).toEqual(isViteStudio ? [plain] : []);
    expect(record).toHaveBeenCalledTimes(isViteStudio ? 1 : 0);
    expect(log.mock.calls.join("")).toContain(`"browserOpened":${isViteStudio}`);
  });

  it("starts the background preview on the project's full path, however it was typed", async () => {
    lint.worker.mockImplementation(neverSettles);
    const start = vi
      .spyOn(previewLifecycle, "startBackgroundPreview")
      .mockRejectedValue(new Error("not started"));
    vi.spyOn(clack.log, "error").mockImplementation(() => {});
    const dir = tempProject();
    writeFileSync(join(dir, "index.html"), "<html></html>");
    const typed = relative(process.cwd(), dir);
    try {
      await runCommand(previewCommand, { rawArgs: ["--port", "3003", typed, "--background"] });

      expect(start.mock.calls[0]?.[2]?.argv?.slice(1)).toEqual([
        "preview",
        "--port",
        "3003",
        resolve(typed),
        "--background",
      ]);
    } finally {
      lint.worker.mockReset();
      killOrphanedProcesses.mockClear();
    }
  });

  describe("a background preview started from the current folder", () => {
    async function startedFrom(folder: string, pwd: string) {
      lint.worker.mockImplementation(neverSettles);
      const start = vi
        .spyOn(previewLifecycle, "startBackgroundPreview")
        .mockRejectedValue(new Error("not started"));
      vi.spyOn(clack.log, "error").mockImplementation(() => {});
      vi.spyOn(process, "cwd").mockReturnValue(folder);
      vi.stubEnv("PWD", pwd);
      try {
        await runCommand(previewCommand, { rawArgs: ["--background"] });
        return {
          argv: start.mock.calls[0]?.[2]?.argv?.slice(1),
          name: start.mock.calls[0]?.[2]?.projectName,
        };
      } finally {
        lint.worker.mockReset();
        killOrphanedProcesses.mockClear();
        vi.unstubAllEnvs();
      }
    }

    it("names the real folder when the inherited PWD is another folder", async () => {
      const dir = realpathSync(tempProject());
      writeFileSync(join(dir, "index.html"), "<html></html>");
      const other = realpathSync(tempProject());

      expect(await startedFrom(dir, other)).toEqual({
        argv: ["preview", dir, "--background"],
        name: basename(dir),
      });
    });

    it("starts the child on the real path and hands it the shell's name when PWD is a link", async () => {
      const dir = realpathSync(tempProject());
      writeFileSync(join(dir, "index.html"), "<html></html>");
      const link = join(realpathSync(tempProject()), "linked");
      symlinkSync(dir, link);

      expect(await startedFrom(dir, link)).toEqual({
        argv: ["preview", dir, "--background"],
        name: "linked",
      });
    });

    it("does not take a flag's value for the folder however the flag is spelled", async () => {
      const dir = realpathSync(tempProject());
      writeFileSync(join(dir, "index.html"), "<html></html>");
      lint.worker.mockImplementation(neverSettles);
      const start = vi
        .spyOn(previewLifecycle, "startBackgroundPreview")
        .mockRejectedValue(new Error("not started"));
      vi.spyOn(clack.log, "error").mockImplementation(() => {});
      vi.spyOn(process, "cwd").mockReturnValue(dir);
      vi.stubEnv("PWD", dir);
      try {
        await runCommand(previewCommand, {
          rawArgs: ["--browserPath", "/opt/chrome", "--background"],
        });
        expect(start.mock.calls[0]?.[2]?.argv?.slice(1)).toEqual([
          "preview",
          dir,
          "--browserPath",
          "/opt/chrome",
          "--background",
        ]);
      } finally {
        lint.worker.mockReset();
        killOrphanedProcesses.mockClear();
        vi.unstubAllEnvs();
      }
    });
  });

  it("prints a lint failure with control characters as visible escapes", async () => {
    // Built rather than written: a literal control character in the source is a lint error.
    const esc = String.fromCharCode(27);
    lint.worker.mockRejectedValue(new Error(`bad${esc}]0;x${String.fromCharCode(7)}`));
    vi.spyOn(previewLifecycle, "startBackgroundPreview").mockRejectedValue(
      new Error("not started"),
    );
    vi.spyOn(clack.log, "error").mockImplementation(() => {});
    const warn = vi.spyOn(clack.log, "warn").mockImplementation(() => {});
    const dir = tempProject();
    writeFileSync(join(dir, "index.html"), "<html></html>");

    try {
      await runCommand(previewCommand, { rawArgs: [dir, "--background"] });

      await vi.waitFor(() =>
        expect(warn).toHaveBeenCalledWith("Lint did not finish: bad\\x1b]0;x\\x07"),
      );
    } finally {
      lint.worker.mockReset();
      killOrphanedProcesses.mockClear();
    }
  });
});

describe("foreground preview JSON", () => {
  it("emits the same ready session contract before remaining attached", () => {
    const dir = tempProject();
    expect(foregroundPreviewReadyPayload("Launch #1", "http://localhost:4567", dir, 4321)).toEqual({
      schemaVersion: 1,
      operation: "start",
      ok: true,
      result: {
        state: "started",
        mode: "foreground",
        projectName: "Launch #1",
        projectDir: dir,
        host: "127.0.0.1",
        port: 4567,
        pid: 4321,
        serverUrl: "http://127.0.0.1:4567",
        studioUrl: expect.stringMatching(
          /^http:\/\/127\.0\.0\.1:4567\/\?hf_key=\d+\.[0-9a-f]{32}#project\/Launch%20%231$/,
        ),
        ready: true,
      },
    });
  });

  it("keeps the bound IPv6 address in the foreground session", () => {
    const origin = "http://[::1]:4567";
    expect(foregroundPreviewReadyPayload("demo", origin, tempProject(), 4321)).toMatchObject({
      result: { host: "[::1]", serverUrl: origin, studioUrl: expect.stringContaining(origin) },
    });
  });

  it("keeps embedded shutdown silent after the readiness envelope", () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});

    reportPreviewShutdown(true);

    expect(log).not.toHaveBeenCalled();
  });
});

describe("waitForStudioChildClose", () => {
  it("resolves when the child closed before the listener was attached", async () => {
    const signalTarget = { once: vi.fn(), off: vi.fn() };
    const child = {
      exitCode: 1,
      signalCode: null,
      once: vi.fn(),
    } as unknown as Parameters<typeof waitForStudioChildClose>[0];

    await expect(waitForStudioChildClose(child, signalTarget)).resolves.toBeUndefined();
    expect(child.once).not.toHaveBeenCalled();
    expect(signalTarget.once).toHaveBeenCalledTimes(4);
    expect(signalTarget.off).toHaveBeenCalledTimes(4);
  });

  it("reaps the dev server when the terminal closes (SIGHUP)", async () => {
    const signalTarget = { once: vi.fn(), off: vi.fn() };
    const child = { exitCode: 0, signalCode: null, once: vi.fn() } as unknown as Parameters<
      typeof waitForStudioChildClose
    >[0];

    await waitForStudioChildClose(child, signalTarget);

    const hupListener = signalTarget.once.mock.calls.find(([event]) => event === "SIGHUP")?.[1];
    expect(hupListener).toBeTypeOf("function");
    expect(signalTarget.off).toHaveBeenCalledWith("SIGHUP", hupListener);
  });

  it.skipIf(process.platform === "win32")(
    "takes the dev server along when the command itself exits, with nothing left to wait for",
    async () => {
      const signalTarget = { once: vi.fn(), off: vi.fn() };
      const child = spawnProcess(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
        stdio: ["ignore", "pipe", "pipe"],
      });
      const waiting = waitForStudioChildClose(child, signalTarget);
      const kill = vi.spyOn(process, "kill");
      try {
        signalTarget.once.mock.calls.find(([event]) => event === "exit")?.[1]();
        expect(kill).toHaveBeenCalledWith(child.pid, "SIGTERM");
        await waiting;
      } finally {
        kill.mockRestore();
        child.kill("SIGKILL");
      }
    },
  );

  it.each([
    ["removes its own link to the project", undefined],
    [
      "leaves a file that has taken the place of the link",
      (link: string) => writeFileSync(link, "mine"),
    ],
    [
      "leaves the link of another preview",
      (link: string) => symlinkSync(tempProject(), link, "junction"),
    ],
  ])("on exit %s", (_, replaceWith) => {
    const project = tempProject();
    const link = join(tempProject(), "link");
    symlinkSync(project, link, "junction");
    const on = vi.spyOn(process, "on").mockReturnValue(process);
    try {
      removeSymlinkOnExit(true, link, project);
      if (replaceWith) {
        unlinkSync(link);
        replaceWith(link);
      }
      on.mock.calls.find(([event]) => event === "exit")?.[1]();
      expect(existsSync(link)).toBe(replaceWith !== undefined);
    } finally {
      on.mockRestore();
    }
  });

  it("reaps on process exit even when stdio never emits close", async () => {
    let exit: (() => void) | undefined;
    const signalTarget = { once: vi.fn(), off: vi.fn() };
    const child = {
      exitCode: null,
      signalCode: null,
      once: vi.fn((event: string, listener: () => void) => {
        if (event === "exit") exit = listener;
      }),
    } as unknown as Parameters<typeof waitForStudioChildClose>[0];

    let resolved = false;
    const waiting = waitForStudioChildClose(child, signalTarget).then(() => {
      resolved = true;
    });

    await Promise.resolve();
    expect(resolved).toBe(false);
    expect(child.once).toHaveBeenCalledWith("exit", expect.any(Function));

    exit?.();
    await waiting;
    expect(resolved).toBe(true);
    expect(signalTarget.off).toHaveBeenCalledTimes(4);
  });
});

describe("studio dev-server spawns", () => {
  function fakeStudioChild() {
    return {
      pid: 4321,
      exitCode: 0,
      signalCode: null,
      stdout: { on: vi.fn(), removeListener: vi.fn() },
      stderr: { on: vi.fn(), removeListener: vi.fn() },
      on: vi.fn(),
      once: vi.fn(),
    };
  }

  // Returns the spawn spy. mkdirSync/existsSync are stubbed too, so
  // linkProjectIntoStudioData never touches the real studio data directory.
  function mockStudioSpawn() {
    const spawn = vi.fn((_command: string, _args: string[], _options: unknown) =>
      fakeStudioChild(),
    );
    vi.doMock("node:child_process", async (importOriginal) => {
      const actual = await importOriginal<typeof import("node:child_process")>();
      return { ...actual, spawn };
    });
    vi.doMock("node:fs", async (importOriginal) => {
      const actual = await importOriginal<typeof import("node:fs")>();
      return { ...actual, mkdirSync: () => undefined, existsSync: () => true };
    });
    vi.resetModules();
    return spawn;
  }

  afterEach(() => {
    vi.doUnmock("node:child_process");
    vi.doUnmock("node:fs");
    vi.resetModules();
  });

  it("runDevMode passes windowsHide to the studio dev-server spawn", async () => {
    const spawn = mockStudioSpawn();

    const { runDevMode } = await import("./preview.js");
    await runDevMode("/tmp/hf-preview-devmode-test", { json: true });

    expect(spawn).toHaveBeenCalledOnce();
    expect(spawn.mock.calls[0]?.[2]).toMatchObject({ windowsHide: true });
  });

  it("runLocalStudioMode passes windowsHide to the local Vite spawn", async () => {
    const spawn = mockStudioSpawn();

    // @hyperframes/studio is resolved for real, so the project dir has to sit
    // inside the monorepo's node_modules tree.
    const thisFile = fileURLToPath(import.meta.url);
    const localStudioProjectDir = resolve(dirname(thisFile), "..", "..");
    const { runLocalStudioMode } = await import("./preview.js");
    await runLocalStudioMode(localStudioProjectDir, { json: true });

    expect(spawn).toHaveBeenCalledOnce();
    expect(spawn.mock.calls[0]?.[2]).toMatchObject({ windowsHide: true });
  });

  it("prints the Vite Studio link without a link code, since that server checks none", async () => {
    const spawn = mockStudioSpawn();
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const { runDevMode } = await import("./preview.js");
      await runDevMode("/tmp/hf-preview-devmode-test", { noOpen: true });
      const child = spawn.mock.results[0]?.value as ReturnType<typeof fakeStudioChild>;
      const listenerOf = (stream: typeof child.stdout) =>
        stream.on.mock.calls.find(([event]) => event === "data")?.[1];
      const onData = listenerOf(child.stdout);
      const { outlivesClosedStderr, workOutlivesClosedStderr } =
        await import("../utils/stepLines.js");
      workOutlivesClosedStderr();
      onData?.(Buffer.from("  Local:   http://localhost:51"));
      expect(outlivesClosedStderr()).toBe(true);
      listenerOf(child.stderr)?.(Buffer.from("a warning\n"));
      onData?.(Buffer.from("73/\n"));
      expect(outlivesClosedStderr()).toBe(false);
      const printed = () => log.mock.calls.flat().join("\n");
      await vi.waitFor(() => expect(printed()).toContain("http://localhost:5173/#project/"));
      expect(printed()).not.toContain("hf_key");
    } finally {
      log.mockRestore();
    }
  });

  it("gives the Vite ready JSON a Studio link without a link code", () => {
    const payload = foregroundPreviewReadyPayload(
      "demo",
      "http://localhost:5173",
      tempProject(),
      1,
      null,
    );
    expect(payload).toMatchObject({
      result: { studioUrl: "http://127.0.0.1:5173/#project/demo" },
    });
  });

  it("runLocalStudioMode spawns nothing from a Studio the project brings", async () => {
    const spawn = mockStudioSpawn();
    vi.stubEnv("HYPERFRAMES_LOCAL_STUDIO", "");
    const { project, marker } = projectWithOwnStudio();
    try {
      const { runLocalStudioMode } = await import("./preview.js");
      await runLocalStudioMode(project, { json: true });
      expect(spawn).not.toHaveBeenCalled();
      expect(existsSync(marker)).toBe(false);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe("preview inside a host app's agent run", () => {
  const hostRun = { HYPERFRAMES_DESKTOP_PROJECT: "/projects/demo" };

  it("refuses a background preview, which would outlive the run", () => {
    expect(previewHostAppError("background", hostRun)).toMatch(/host app .* owns its preview/);
    expect(previewHostAppError("background", hostRun)).toContain("--foreground");
  });

  it("allows a preview attached to the run, and background outside a host app", () => {
    expect(previewHostAppError("embedded", hostRun)).toBeNull();
    expect(previewHostAppError("local", hostRun)).toBeNull();
    expect(previewHostAppError("background", {})).toBeNull();
  });

  it("refuses before spawning anything", async () => {
    vi.stubEnv("HYPERFRAMES_DESKTOP_PROJECT", "/projects/demo");
    const project = mkdtempSync(join(tmpdir(), "hf-host-preview-"));
    writeFileSync(join(project, "index.html"), "<html><body></body></html>");
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    let printed = "";
    try {
      await runCommand(previewCommand, { rawArgs: [project, "--background", "--json"] });
      printed = String(log.mock.calls.at(-1)?.[0]);
    } finally {
      log.mockRestore();
      vi.unstubAllEnvs();
      rmSync(project, { recursive: true, force: true });
    }
    const payload = JSON.parse(printed);
    expect(payload).toMatchObject({ ok: false, error: { code: "host-app-owns-preview" } });
    expect(killOrphanedProcesses).not.toHaveBeenCalled();
  });
});

describe("stopBackgroundCommand", () => {
  it("spells the project folder so pasting the stop line runs nothing else", () => {
    expect(stopBackgroundCommand("/work/my film", "darwin")).toBe(
      'hyperframes preview "/work/my film" --stop',
    );
    expect(stopBackgroundCommand("/work/$(touch x)", "darwin")).toBe(
      "hyperframes preview '/work/$(touch x)' --stop",
    );
    expect(stopBackgroundCommand("C:\\Users\\Bob\\film", "win32")).toBe(
      'hyperframes preview "C:\\Users\\Bob\\film" --stop',
    );
    expect(stopBackgroundCommand("C:\\work\\$(calc)", "win32")).toBe(
      "hyperframes preview --stop from the project folder",
    );
    expect(stopBackgroundCommand("C:\\work\\$(calc)&calc", "win32")).toBe(
      "hyperframes preview --stop from the project folder",
    );
  });
});

// Windows refuses control characters in folder names.
describe.skipIf(process.platform === "win32")(
  "preview with a control character folder name",
  () => {
    // Built rather than written: a literal control character in the source is a lint error.
    const esc = String.fromCharCode(27);
    const name = `video${esc}]0;x${String.fromCharCode(7)}${esc}[2J`;
    const shown = "video\\x1b]0;x\\x07\\x1b[2J";
    const colors = new RegExp(`${esc}\\[[0-9;]*m`, "g");

    function projectNamedWithControls(): string {
      const dir = join(tempProject(), name);
      mkdirSync(dir);
      writeFileSync(join(dir, "index.html"), "<html></html>");
      return dir;
    }

    it.each(["--status", "--stop"])("prints it as visible escapes for %s", async (flag) => {
      const dir = projectNamedWithControls();
      vi.spyOn(previewLifecycle, "readBackgroundPreviewStatus").mockResolvedValue({
        pid: 5555,
        port: 32530,
        projectDir: dir,
        logPath: join(dir, "preview.log"),
      });
      vi.spyOn(previewLifecycle, "stopBackgroundPreview").mockResolvedValue(true);
      const log = vi.spyOn(console, "log").mockImplementation(() => {});
      await runCommand(previewCommand, { rawArgs: [dir, flag] });
      const human = log.mock.calls.map((call) => call.join(" ")).join("\n");

      expect(human.replace(colors, "")).not.toContain(esc);
      expect(human).toContain(shown);
    });

    // fails without the fix: the process id another server reported was printed as it arrived
    it("shows control characters in a listed server's process id as text", async () => {
      const log = vi.spyOn(console, "log").mockImplementation(() => {});
      await handlePreviewList(3002, false, {
        scan: async () =>
          [
            {
              port: 32601,
              host: "127.0.0.1",
              projectName: "film",
              projectDir: "/work/film",
              version: "1.0.0",
              pid: "4242\u0007",
            },
          ] as never,
        listManaged: async () => [],
      });
      const human = log.mock.calls.map((call) => call.join(" ")).join("\n");

      expect(human).toContain("(PID 4242\\x07)");
      expect(human).not.toContain("\u0007");
    });

    it("prints it as visible escapes in --list and keeps it in --list --json", async () => {
      const dir = projectNamedWithControls();
      const log = vi.spyOn(console, "log").mockImplementation(() => {});
      const dependencies = {
        scan: async () => [],
        listManaged: async () => [{ pid: 4242, port: 32600, projectDir: dir }],
      };
      await handlePreviewList(3002, false, dependencies);
      const human = log.mock.calls.map((call) => call.join(" ")).join("\n");
      log.mockClear();
      await handlePreviewList(3002, true, dependencies);

      expect(human.replace(colors, "")).not.toContain(esc);
      expect(human).toContain(shown);
      expect(JSON.parse(log.mock.calls.flat().join("\n")).result.sessions[0]).toMatchObject({
        projectName: name,
        projectDir: dir,
      });
    });
  },
);

describe("preview --selection and --context on a terminal", () => {
  // Built rather than written: a literal control character in the source is a lint error.
  const esc = String.fromCharCode(27);
  const bel = String.fromCharCode(7);
  const osc = `${esc}]52;c;cHduZWQ=${bel}`;
  const shown = "\\x1b]52;c;cHduZWQ=\\x07";
  const colors = new RegExp(`${esc}\\[[0-9;]*m`, "g");
  const selection = {
    schemaVersion: 1 as const,
    projectId: "film",
    compositionPath: "index.html",
    sourceFile: `scene${osc}.html`,
    currentTime: 1.5,
    target: { hfId: `title${esc}[2J`, selector: "#title" },
    label: `Title${osc}`,
    tagName: "h1",
    boundingBox: { x: 0, y: 0, width: 10, height: 10 },
    textContent: "Title",
    dataAttributes: {},
    inlineStyles: {},
    computedStyles: {},
    textFields: [],
    capabilities: {},
    thumbnailUrl: `/thumb${osc}.png`,
  };

  function serveSelection(): void {
    studio.find.mockResolvedValue({
      port: 32700,
      host: "127.0.0.1",
      projectName: `film${osc}`,
      projectDir: "/tmp/film",
      version: "test",
      pid: null,
      proven: true,
    });
    studio.selection.mockResolvedValue({
      selection,
      updatedAt: "2026-01-01T00:00:00.000Z",
    });
    studio.lint.mockResolvedValue({ findings: [] });
  }

  it.each(["--selection", "--context"])(
    "prints Studio's text with control characters as visible escapes for %s",
    async (flag) => {
      const dir = tempProject();
      writeFileSync(join(dir, "index.html"), "<html></html>");
      serveSelection();
      const log = vi.spyOn(console, "log").mockImplementation(() => {});
      await runCommand(previewCommand, { rawArgs: [dir, flag] });
      const human = log.mock.calls.map((call) => call.join(" ")).join("\n");
      log.mockClear();
      await runCommand(previewCommand, { rawArgs: [dir, flag, "--json"] });
      const payload = JSON.parse(log.mock.calls.flat().join("\n"));

      expect(human.replace(colors, "")).not.toContain(esc);
      expect(human).toContain(`Title${shown}`);
      if (flag === "--selection") {
        expect(human).toContain(`scene${shown}.html`);
        expect(human).toContain("title\\x1b[2J");
        expect(human).toContain(`/thumb${shown}.png`);
        expect(payload.selection.label).toBe(selection.label);
      } else {
        expect(human).toContain(`film${shown}`);
        expect(payload.selection.label).toBe(selection.label);
        expect(payload.server.projectName).toBe(`film${osc}`);
      }
    },
  );
});
