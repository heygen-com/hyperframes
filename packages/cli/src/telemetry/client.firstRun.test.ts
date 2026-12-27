import { afterEach, describe, expect, it, vi } from "vitest";

// The run that prints the first-run notice sends nothing. Each case loads a
// fresh client, because "this process printed the notice" is module state.

const enqueue = vi.fn();
const notices: string[] = [];

async function loadClient(stored: { telemetryNoticeShown: boolean; writeLands: boolean }) {
  vi.resetModules();
  vi.stubEnv("HYPERFRAMES_NO_TELEMETRY", "");
  vi.stubEnv("DO_NOT_TRACK", "");
  const disk: Record<string, unknown> = { telemetryNoticeShown: stored.telemetryNoticeShown };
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
    enqueue.mockClear();
    notices.length = 0;
    vi.unstubAllEnvs();
    for (const id of [
      "../utils/env.js",
      "../ui/diagnostics.js",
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
});
