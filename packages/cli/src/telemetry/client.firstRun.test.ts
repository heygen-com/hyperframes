import { afterEach, describe, expect, it, vi } from "vitest";

// The run that prints the first-run notice sends nothing. Each case loads a
// fresh client, because "this process printed the notice" is module state.

const enqueue = vi.fn();
const notices: string[] = [];
let disk: Record<string, unknown> = {};
const setTelemetryChoice = vi.fn((enabled: boolean) => {
  disk.telemetryConsent = enabled ? "yes" : "no";
  return { ok: true };
});
let backgroundJob = false;
const askTypedYesOrNo = vi.fn(async () => "none");

async function loadClient(stored: {
  telemetryNoticeShown: boolean;
  writeLands: boolean;
  saved?: Record<string, unknown>;
}) {
  vi.resetModules();
  vi.stubEnv("HYPERFRAMES_NO_TELEMETRY", "");
  vi.stubEnv("DO_NOT_TRACK", "");
  disk = {
    telemetryNoticeShown: stored.telemetryNoticeShown,
    ...stored.saved,
  };
  vi.doMock("../utils/attendedTerminal.js", async (original) => ({
    ...(await original<object>()),
    mayBeBackgroundJob: () => backgroundJob,
  }));
  vi.doMock("../ui/prompts.js", () => ({ askTypedYesOrNo }));
  vi.doMock("../utils/env.js", () => ({ isDevMode: () => false }));
  vi.doMock("../ui/diagnostics.js", () => ({
    diag: { notice: (line = "") => notices.push(line) },
  }));
  vi.doMock("./canary.js", () => ({ canaryEventProperties: () => ({}) }));
  vi.doMock("./config.js", () => ({
    readConfig: () => ({ anonymousId: "anon-1", telemetryEnabled: true, ...disk }),
    writeConfig: (config: Record<string, unknown>) => {
      if (stored.writeLands) Object.assign(disk, config);
      return stored.writeLands;
    },
    setTelemetryChoice,
    getIdentityPersistence: () => "durable",
    getIdentityWriteOutcome: () => undefined,
  }));
  vi.doMock("./transport.js", () => ({
    enqueue: (...args: unknown[]) => enqueue(...args),
    flush: vi.fn(),
    flushSync: vi.fn(),
  }));
  return import("./client.js");
}

describe("first-run telemetry notice", () => {
  afterEach(() => {
    vi.clearAllMocks();
    backgroundJob = false;
    notices.length = 0;
    vi.unstubAllEnvs();
    for (const id of [
      "../utils/env.js",
      "../ui/diagnostics.js",
      "../ui/prompts.js",
      "../utils/attendedTerminal.js",
      "./canary.js",
      "./config.js",
      "./transport.js",
    ])
      vi.doUnmock(id);
    vi.resetModules();
  });

  it("hands the silence to the canary check and to any CLI process the notice run starts", async () => {
    const client = await loadClient({ telemetryNoticeShown: false, writeLands: true });
    const { telemetryRuntimeOverride } = await import("./policy.js");
    expect(telemetryRuntimeOverride()).toBeNull();

    expect(client.showTelemetryNotice()).toBe(true);
    expect(process.env.HYPERFRAMES_NO_TELEMETRY).toBe("1");
    expect(telemetryRuntimeOverride()).toBe("HYPERFRAMES_NO_TELEMETRY");
  });

  it("sends nothing in the process that prints the notice, also after a posture refresh", async () => {
    const client = await loadClient({ telemetryNoticeShown: false, writeLands: true });

    expect(client.showTelemetryNotice()).toBe(true);
    client.trackEvent("cli_command", {});
    expect(client.shouldTrack()).toBe(false);
    expect(client.hasShownTelemetryNotice()).toBe(false);

    client.resetTelemetryPostureCache();
    client.trackEvent("render_complete", {});
    expect(client.shouldTrack()).toBe(false);
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("sends nothing when the notice flag could not be saved", async () => {
    const client = await loadClient({ telemetryNoticeShown: false, writeLands: false });

    expect(client.showTelemetryNotice()).toBe(true);
    client.trackEvent("cli_command", {});
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("tracks in a process that starts with the notice already shown", async () => {
    const client = await loadClient({ telemetryNoticeShown: true, writeLands: true });

    expect(client.showTelemetryNotice()).toBe(false);
    client.trackEvent("cli_command", {});
    expect(client.shouldTrack()).toBe(true);
    expect(enqueue).toHaveBeenCalledTimes(1);
  });

  it("in a consent region says once that usage data is off, and sends nothing", async () => {
    vi.stubEnv("HYPERFRAMES_TELEMETRY_REGION", "consent");
    const client = await loadClient({ telemetryNoticeShown: true, writeLands: true });

    expect(client.showTelemetryNotice()).toBe(true);
    expect(notices.join("\n")).toContain("hyperframes telemetry enable");
    client.trackEvent("cli_command", {});
    expect(client.showTelemetryNotice()).toBe(false);
    expect(enqueue).not.toHaveBeenCalled();
  });

  it.each([
    ["someone new", "consent", {}, true, "asked"],
    ["someone who saw the notice", "consent", { telemetryConsentNoticeShown: true }, true, "asked"],
    ["someone asked before", "consent", { telemetryConsentAsked: true }, true, "not_asked"],
    ["someone who said no", "consent", { telemetryConsent: "no" }, true, "not_asked"],
    ["someone elsewhere", "other", {}, true, "not_asked"],
    ["nobody when it cannot be saved", "consent", {}, false, "not_asked"],
    ["nobody in a job started with &", "consent", {}, true, "not_asked"],
  ])("asks for usage data: %s", async (who, region, saved, writeLands, expected) => {
    backgroundJob = who.endsWith("&");
    vi.stubEnv("HYPERFRAMES_TELEMETRY_REGION", region);
    const client = await loadClient({ telemetryNoticeShown: true, writeLands, saved });

    expect(await client.askUsageData()).toBe(expected);
    expect(await client.askUsageData()).toBe("not_asked");
    expect(askTypedYesOrNo).toHaveBeenCalledTimes(expected === "asked" ? 1 : 0);
  });

  it.each([
    ["yes", [[true]], "asked", "Telemetry enabled"],
    ["no", [[false]], "asked", "Telemetry disabled"],
    ["none", [], "asked", "To share usage data: hyperframes telemetry enable"],
    ["interrupted", [], "interrupted", "Details:"],
  ])("answer %s saves %j, and that run sends nothing", async (answer, saves, outcome, said) => {
    vi.stubEnv("HYPERFRAMES_TELEMETRY_REGION", "consent");
    let saved: typeof disk = {};
    askTypedYesOrNo.mockImplementationOnce(async () => {
      saved = { ...disk };
      return answer;
    });
    const client = await loadClient({ telemetryNoticeShown: true, writeLands: true });

    expect(await client.askUsageData()).toBe(outcome);
    expect([saved.telemetryConsentAsked, saved.telemetryConsentNoticeShown]).toEqual([true, true]);
    expect(setTelemetryChoice.mock.calls).toEqual(saves);
    expect(notices.join("\n")).toContain(said);
    client.resetTelemetryPostureCache();
    client.trackEvent("cli_command", {});
    expect(enqueue).not.toHaveBeenCalled();
    expect(client.showTelemetryNotice()).toBe(false);
    expect(process.env.HYPERFRAMES_NO_TELEMETRY).toBe("1");
  });
});
