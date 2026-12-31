import type { RenderJob } from "@hyperframes/producer";
import { expect, it, vi } from "vitest";

const trackEvent = vi.fn();
vi.mock("../telemetry/client.js", () => ({
  trackEvent: (...args: unknown[]) => trackEvent(...args),
  flush: vi.fn(),
  shouldTrack: () => true,
}));

const { emitStudioRenderError } = await import("./studioRenderTelemetry.js");

const project = { dir: "/home/kim/films/acme-launch", id: "acme-launch", title: "Acme Launch" };
const message =
  'Could not read /home/kim/films/acme-launch/clips/intro.mp4 for project "acme-launch" (Acme Launch)';

function failedJob(): RenderJob {
  return {
    id: "r-1",
    config: { fps: { num: 30, den: 1 }, quality: "standard" },
    status: "failed",
    progress: 25,
    // The producer replaces the current stage with the message once a render has failed.
    currentStage: `Failed: ${message}`,
    failedStage: "Encoding frame 12/90",
    error: message,
    createdAt: new Date(),
    warnings: [],
  };
}

function sentProperties(job: RenderJob | undefined): Record<string, unknown> {
  trackEvent.mockClear();
  const opts = { project, fps: { num: 30, den: 1 }, quality: "standard" };
  emitStudioRenderError(opts, 1000, new Error(message), job);
  expect(trackEvent).toHaveBeenCalledOnce();
  expect(trackEvent.mock.calls[0]![0]).toBe("render_error");
  return trackEvent.mock.calls[0]![1];
}

it("sends the stage a Studio render failed in, by name and by code", () => {
  expect(sentProperties(failedJob())).toMatchObject({
    source: "studio",
    failed_stage: "Encoding frame 12/90",
    failed_stage_code: "encoding_video",
  });
});

it.each([
  ["with a job", failedJob()],
  ["before there is a job", undefined],
])("keeps the project's path and name out of every property, %s", (_, job) => {
  const sent = JSON.stringify(sentProperties(job));
  expect(sent).toContain("Could not read");
  expect(sent).not.toMatch(/kim|films|intro\.mp4|acme.launch/i);
});
