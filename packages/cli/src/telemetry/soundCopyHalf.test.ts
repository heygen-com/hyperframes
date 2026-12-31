import { beforeEach, describe, expect, it, vi } from "vitest";

// Taken where events leave client.ts, with the real registry, so the test fails if either half stops being reported.
const sent: { event: string; properties: Record<string, unknown> }[] = [];
vi.mock("./transport.js", () => ({
  enqueue: (event: string, properties: Record<string, unknown>) => sent.push({ event, properties }),
  flush: () => Promise.resolve(),
}));
const install = vi.hoisted(() => ({ bucketSeed: "" }));
vi.mock("./policy.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./policy.js")>()),
  telemetryRuntimeOverride: () => null,
  configuredTelemetryStatus: () => ({ enabled: true }),
}));
vi.mock("./config.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./config.js")>();
  return {
    ...actual,
    readConfig: () => ({ anonymousId: "anon", telemetryEnabled: true, ...install }),
  };
});
vi.mock("./system.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./system.js")>();
  return { ...actual, getSystemMeta: () => ({ ...actual.getSystemMeta(), is_ci: false }) };
});

const { trackRenderComplete, trackRenderError } = await import("./events.js");
const { __resetCanaryCacheForTests, isCanaryEnabled } = await import("./canary.js");

const RENDER = { fps: 30, quality: "standard", docker: false };

function useHalf(on: boolean): void {
  for (let i = 0; i < 100; i++) {
    install.bucketSeed = `install-${i}`;
    __resetCanaryCacheForTests();
    if (isCanaryEnabled("sound-copy") === on) return;
  }
  throw new Error(`none of 100 installs is in the ${on ? "on" : "off"} half`);
}

describe("the sound copy rollout in usage data", () => {
  beforeEach(() => {
    sent.length = 0;
    vi.unstubAllEnvs();
  });

  it.each([true, false])(
    "reports the install's half (%s) on every finished and failed render",
    (on) => {
      useHalf(on);
      trackRenderComplete({ ...RENDER, durationMs: 1, gpu: false });
      trackRenderError({ ...RENDER, errorMessage: "failed before the copy step" });
      const halves = sent
        .filter(({ event }) => event.startsWith("render_"))
        .map(({ event, properties }) => [event, properties["$feature/canary-sound-copy"]]);
      expect(halves).toEqual(
        expect.arrayContaining([
          ["render_complete", String(on)],
          ["render_error", String(on)],
        ]),
      );
    },
  );
});
