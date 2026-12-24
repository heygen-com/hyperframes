import { describe, expect, it, vi } from "vitest";

const order: string[] = [];
const telemetry = vi.hoisted(() => ({
  trackEvent: vi.fn(),
  flush: vi.fn(async () => {}),
  sendThenExit: vi.fn(),
  hasShownTelemetryNotice: vi.fn(() => true),
}));
vi.mock("../telemetry/client.js", () => telemetry);

describe("events", () => {
  it("queues the event, then hands it to the detached sender without waiting on the network", async () => {
    telemetry.trackEvent.mockImplementation(() => order.push("track"));
    telemetry.sendThenExit.mockImplementation(() => order.push("sendThenExit"));
    const { default: events } = await import("./events.js");
    await events.run?.({ args: { skill: "hyperframes", event: "skill_invoked" } } as never);
    expect(order).toEqual(["track", "sendThenExit"]);
    expect(telemetry.flush).not.toHaveBeenCalled();
  });

  it("skips the beacon until the first-run notice has been shown", async () => {
    telemetry.trackEvent.mockClear();
    telemetry.sendThenExit.mockClear();
    telemetry.hasShownTelemetryNotice.mockReturnValue(false);
    const { default: events } = await import("./events.js");
    await events.run?.({ args: { skill: "hyperframes", event: "skill_invoked" } } as never);
    expect(telemetry.trackEvent).not.toHaveBeenCalled();
    expect(telemetry.sendThenExit).not.toHaveBeenCalled();
    telemetry.hasShownTelemetryNotice.mockReturnValue(true);
  });
});
