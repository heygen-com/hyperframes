import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// `disable` deletes waiting events: never the ones of the person who runs these tests.
beforeEach(() => void vi.stubEnv("HYPERFRAMES_CONFIG_DIR", join(tmpdir(), "hf-no-settings")));

const baseConfig = {
  telemetryEnabled: true,
  anonymousId: "test-install",
  telemetryNoticeShown: true,
  commandCount: 7,
  renderSuccessCount: 0,
  lastFeedbackPromptAt: 0,
};

async function loadTelemetryCommand(options?: {
  writeSucceeds?: boolean;
  configEnabled?: boolean;
  devMode?: boolean;
  apiKey?: string;
  commandCount?: unknown;
}) {
  const config = {
    ...baseConfig,
    telemetryEnabled: options?.configEnabled ?? true,
    ...(options?.commandCount === undefined ? {} : { commandCount: options.commandCount }),
  };
  const setTelemetryChoice = vi.fn(() =>
    options?.writeSucceeds === false
      ? { ok: false as const, error: "EACCES: permission denied" }
      : { ok: true as const },
  );
  vi.resetModules();
  vi.doMock("../telemetry/config.js", () => ({
    CONFIG_PATH: "/test/.hyperframes/config.json",
    STATE_PATH: "/test/.local/state/hyperframes/install-state.json",
    readConfig: () => {
      throw new Error("telemetry commands must bypass stale cached config");
    },
    readConfigFresh: () => ({ ...config }),
    setTelemetryChoice,
  }));
  vi.doMock("../utils/env.js", () => ({
    isDevMode: () => options?.devMode ?? false,
  }));
  // The key moved to a leaf module to break a config -> policy -> transport
  // -> config import cycle; policy.ts reads it from there now.
  vi.doMock("../telemetry/posthogKey.js", () => ({
    POSTHOG_API_KEY: options?.apiKey ?? "phc_test",
  }));
  const module = await import("./telemetry.js");
  return { command: module.default, setTelemetryChoice };
}

async function runSubcommand(
  command: Awaited<ReturnType<typeof loadTelemetryCommand>>["command"],
  subcommand: string,
  json = false,
): Promise<void> {
  await command.run?.({
    args: { subcommand, json },
    rawArgs: json ? [subcommand, "--json"] : [subcommand],
    cmd: command,
  } as never);
}

async function runWithCapturedOutput(
  command: Awaited<ReturnType<typeof loadTelemetryCommand>>["command"],
  subcommand: string,
  json = false,
): Promise<string> {
  const lines: string[] = [];
  vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
    lines.push(args.map(String).join(" "));
  });
  await runSubcommand(command, subcommand, json);
  return lines.join("\n");
}

describe("telemetry command", () => {
  beforeEach(() => {
    delete process.env["HYPERFRAMES_NO_TELEMETRY"];
    delete process.env["DO_NOT_TRACK"];
  });
  afterEach(() => {
    vi.doUnmock("../telemetry/config.js");
    vi.doUnmock("../utils/env.js");
    vi.doUnmock("../telemetry/transport.js");
    vi.restoreAllMocks();
    vi.resetModules();
    vi.unstubAllEnvs();
    delete process.env["HYPERFRAMES_NO_TELEMETRY"];
    delete process.env["DO_NOT_TRACK"];
  });

  it("asks for a yes in a consent region, and enable and disable record the answer", async () => {
    vi.stubEnv("HYPERFRAMES_TELEMETRY_REGION", "consent");
    const { command, setTelemetryChoice } = await loadTelemetryCommand();
    expect(JSON.parse(await runWithCapturedOutput(command, "status", true))).toMatchObject({
      enabled: false,
      source: "consent_required",
      hint: expect.stringContaining("hyperframes telemetry enable"),
    });

    await runSubcommand(command, "enable");
    await runSubcommand(command, "disable");
    expect(setTelemetryChoice.mock.calls).toEqual([[true], [false]]);
  });

  it.each([
    { configEnabled: true, enabled: true, source: "config" },
    { configEnabled: false, enabled: false, source: "config" },
    { env: "HYPERFRAMES_NO_TELEMETRY", enabled: false, source: "HYPERFRAMES_NO_TELEMETRY" },
    { env: "DO_NOT_TRACK", enabled: false, source: "DO_NOT_TRACK" },
    { devMode: true, enabled: false, source: "dev_mode" },
    { apiKey: "disabled", enabled: false, source: "telemetry_disabled_build" },
  ])("reports JSON status from $source with enabled=$enabled", async (options) => {
    if (options.env) process.env[options.env] = "1";
    const { command, setTelemetryChoice } = await loadTelemetryCommand(options);

    const output = await runWithCapturedOutput(command, "status", true);

    expect(JSON.parse(output)).toEqual({
      enabled: options.enabled,
      source: options.source,
      configPath: "/test/.hyperframes/config.json",
      statePath: "/test/.local/state/hyperframes/install-state.json",
      commandCount: 7,
    });
    expect(setTelemetryChoice).not.toHaveBeenCalled();
  });

  it.each(["enable", "disable", ""])("rejects JSON for telemetry %s", async (subcommand) => {
    const { command, setTelemetryChoice } = await loadTelemetryCommand();

    await expect(runSubcommand(command, subcommand, true)).rejects.toMatchObject({
      name: "CliUsageError",
      message: "--json is only supported for telemetry status",
    });
    expect(setTelemetryChoice).not.toHaveBeenCalled();
  });

  it("fails instead of claiming success when the preference cannot be persisted", async () => {
    const { command } = await loadTelemetryCommand({ writeSucceeds: false });
    const stdout = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const stderr = vi.spyOn(console, "error").mockImplementation(() => undefined);

    await expect(runSubcommand(command, "disable")).rejects.toMatchObject({
      name: "CliRuntimeError",
    });

    expect(stderr).toHaveBeenCalledWith(expect.stringContaining("Could not persist"));
    expect(stderr).toHaveBeenCalledWith(expect.stringContaining("EACCES: permission denied"));
    expect(stdout).not.toHaveBeenCalledWith(expect.stringContaining("Telemetry disabled"));
  });

  it("reports the effective env-var opt-out instead of the stored preference", async () => {
    process.env["HYPERFRAMES_NO_TELEMETRY"] = "1";
    const { command } = await loadTelemetryCommand({ configEnabled: true });
    const output = await runWithCapturedOutput(command, "status");
    expect(output).toContain("disabled");
    expect(output).toContain("HYPERFRAMES_NO_TELEMETRY");
    expect(output).toContain("Tracked commands:");
  });

  it("reports DO_NOT_TRACK as the effective opt-out source", async () => {
    process.env["DO_NOT_TRACK"] = "1";
    const { command } = await loadTelemetryCommand({ configEnabled: true });
    const output = await runWithCapturedOutput(command, "status");
    expect(output).toContain("DO_NOT_TRACK");
  });

  it.each([
    ["enable", "Telemetry preference"],
    ["disable", "Telemetry disabled"],
  ])("explains the effective override after telemetry %s", async (subcommand, expectedSuccess) => {
    process.env["HYPERFRAMES_NO_TELEMETRY"] = "true";
    const { command } = await loadTelemetryCommand({ configEnabled: subcommand === "disable" });
    const output = await runWithCapturedOutput(command, subcommand);
    expect(output).toContain(expectedSuccess);
    expect(output).toContain("remains disabled");
    expect(output).toContain("HYPERFRAMES_NO_TELEMETRY");
  });

  it("reports dev mode as the effective source", async () => {
    const { command } = await loadTelemetryCommand({ devMode: true });
    const output = await runWithCapturedOutput(command, "status");
    expect(output).toContain("disabled");
    expect(output).toContain("dev_mode");
  });

  it("reports a telemetry-disabled build as the effective source", async () => {
    const { command } = await loadTelemetryCommand({ apiKey: "disabled" });
    const output = await runWithCapturedOutput(command, "status");
    expect(output).toContain("disabled");
    expect(output).toContain("telemetry_disabled_build");
  });
});

describe("telemetry lines for people", () => {
  const ESC = String.fromCharCode(27);
  const ODD = `od${ESC}[2Jd\x07`;
  const SHOWN = "od\\x1b[2Jd\\x07";

  afterEach(() => {
    vi.doUnmock("../telemetry/config.js");
    vi.doUnmock("../utils/env.js");
    vi.restoreAllMocks();
    vi.resetModules();
  });

  function capture(): string[] {
    const said: string[] = [];
    vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      said.push(args.map(String).join(" "));
    });
    return said;
  }

  // fails without the fix: the word is repeated as it was typed.
  it("shows control characters in an unknown subcommand as text", async () => {
    const { command } = await loadTelemetryCommand();
    const said = capture();
    await expect(runSubcommand(command, ODD)).rejects.toThrow();
    expect(said.join("\n")).toContain(SHOWN);
    expect(said.join("\n")).not.toContain("\x07");
  });

  // fails without the fix: the reason the file could not be written is printed as it arrived.
  it("shows control characters in a failed save as text", async () => {
    const { command, setTelemetryChoice } = await loadTelemetryCommand();
    setTelemetryChoice.mockReturnValue({ ok: false, error: `EACCES ${ODD}` } as never);
    const said = capture();
    await expect(runSubcommand(command, "disable")).rejects.toThrow();
    expect(said.join("\n")).toContain(`EACCES ${SHOWN}`);
    expect(said.join("\n")).not.toContain("\x07");
  });

  // fails without the fix: a count that is not a number in the settings file was printed as stored.
  it("shows control characters in the tracked command count as text", async () => {
    const { command } = await loadTelemetryCommand({ commandCount: "12\u0007" });
    const output = await runWithCapturedOutput(command, "status");
    expect(output).toContain("12\\x07");
    expect(output).not.toContain("\u0007");
  });
});

it("disable deletes the usage events still waiting to be sent, enable keeps them", async () => {
  const home = mkdtempSync(join(tmpdir(), "hf-telemetry-choice-"));
  vi.stubEnv("HYPERFRAMES_CONFIG_DIR", home);
  const kept = join(home, "unsent-events");
  mkdirSync(kept);
  writeFileSync(join(kept, "1-a.json"), "{}");
  const { command } = await loadTelemetryCommand();

  await runWithCapturedOutput(command, "enable");
  expect(existsSync(kept)).toBe(true);
  await runWithCapturedOutput(command, "disable");
  expect(existsSync(kept)).toBe(false);
  rmSync(home, { recursive: true, force: true });
});
