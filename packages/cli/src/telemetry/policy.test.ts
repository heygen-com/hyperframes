import { afterEach, describe, expect, it, vi } from "vitest";

async function loadPolicy(options?: { devMode?: boolean; apiKey?: string }) {
  vi.resetModules();
  vi.doMock("../utils/env.js", () => ({
    isDevMode: () => options?.devMode ?? false,
  }));
  // The key moved to a leaf module to break a config -> policy -> transport
  // -> config import cycle; policy.ts reads it from there now.
  vi.doMock("./posthogKey.js", () => ({
    POSTHOG_API_KEY: options?.apiKey ?? "phc_test",
  }));
  return import("./policy.js");
}

const ON = { telemetryEnabled: true };
const OFF = { telemetryEnabled: false };

describe("telemetry policy", () => {
  afterEach(() => {
    vi.doUnmock("../utils/env.js");
    vi.doUnmock("./transport.js");
    vi.resetModules();
    vi.unstubAllEnvs();
    delete process.env["HYPERFRAMES_NO_TELEMETRY"];
    delete process.env["DO_NOT_TRACK"];
    delete process.env["SITES_MANAGED_LINUX_CONTAINER"];
  });

  it("is off in a vendor-managed cloud sandbox, whose network reviewer stops commands that report usage", async () => {
    delete process.env["HYPERFRAMES_NO_TELEMETRY"];
    delete process.env["DO_NOT_TRACK"];
    process.env["SITES_MANAGED_LINUX_CONTAINER"] = "1";
    const { effectiveTelemetryStatus } = await loadPolicy();
    expect(effectiveTelemetryStatus(ON)).toEqual({ enabled: false, source: "managed_sandbox" });
  });

  it("is off in CI and says so", async () => {
    vi.stubEnv("CI", "true");
    const { effectiveTelemetryStatus } = await loadPolicy();
    expect(effectiveTelemetryStatus(ON)).toEqual({ enabled: false, source: "ci" });
  });

  it.each(["1", "true", "TRUE", " yes ", "on"])(
    "treats %j as an explicit environment opt-out",
    async (value) => {
      process.env["HYPERFRAMES_NO_TELEMETRY"] = value;
      const { effectiveTelemetryStatus } = await loadPolicy();
      expect(effectiveTelemetryStatus(ON).source).toBe("HYPERFRAMES_NO_TELEMETRY");
    },
  );

  it.each(["", "0", "false", "no", "off", "anything"])(
    "does not treat %j as an affirmative opt-out value",
    async (value) => {
      process.env["HYPERFRAMES_NO_TELEMETRY"] = value;
      const { effectiveTelemetryStatus } = await loadPolicy();
      expect(effectiveTelemetryStatus(ON)).toEqual({ enabled: true, source: "config" });
    },
  );

  it("reports HYPERFRAMES_NO_TELEMETRY as the effective source", async () => {
    process.env["HYPERFRAMES_NO_TELEMETRY"] = "true";
    const { effectiveTelemetryStatus } = await loadPolicy();
    expect(effectiveTelemetryStatus(ON)).toEqual({
      enabled: false,
      source: "HYPERFRAMES_NO_TELEMETRY",
    });
  });

  it("reports DO_NOT_TRACK as the effective source", async () => {
    process.env["DO_NOT_TRACK"] = "yes";
    const { effectiveTelemetryStatus } = await loadPolicy();
    expect(effectiveTelemetryStatus(ON)).toEqual({
      enabled: false,
      source: "DO_NOT_TRACK",
    });
  });

  it("reports dev mode instead of claiming telemetry is active", async () => {
    const { effectiveTelemetryStatus } = await loadPolicy({ devMode: true });
    expect(effectiveTelemetryStatus(ON)).toEqual({
      enabled: false,
      source: "dev_mode",
    });
  });

  it("reports a telemetry-disabled build instead of claiming telemetry is active", async () => {
    const { effectiveTelemetryStatus } = await loadPolicy({ apiKey: "disabled" });
    expect(effectiveTelemetryStatus(ON)).toEqual({
      enabled: false,
      source: "telemetry_disabled_build",
    });
  });

  it("falls back to the persisted preference when no runtime override applies", async () => {
    const { effectiveTelemetryStatus } = await loadPolicy();
    expect(effectiveTelemetryStatus(OFF)).toEqual({ enabled: false, source: "config" });
    expect(effectiveTelemetryStatus(ON)).toEqual({ enabled: true, source: "config" });
  });

  it.each([
    ["consent", undefined, { enabled: false, source: "consent_required" }],
    ["consent", "no", { enabled: false, source: "config" }],
    ["other", "no", { enabled: false, source: "config" }],
    ["consent", "yes", { enabled: true, source: "config" }],
    ["other", undefined, { enabled: true, source: "config" }],
  ] as const)("in region %s with consent %s reports %j", async (region, consent, expected) => {
    vi.stubEnv("HYPERFRAMES_TELEMETRY_REGION", region);
    const { effectiveTelemetryStatus } = await loadPolicy();
    expect(effectiveTelemetryStatus({ ...ON, telemetryConsent: consent })).toEqual(expected);
  });
});
