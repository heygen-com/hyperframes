import { afterEach, expect, it, vi } from "vitest";
import { CliUsageError } from "../utils/commandResult.js";

const mocks = vi.hoisted(() => ({
  // Never settles: waiting on it would hang the command.
  flush: vi.fn(() => new Promise<void>(() => {})),
  submitFeedback: vi.fn(async (_input: { env?: string }) => {}),
  submitCatalogSearchMiss: vi.fn(async () => {}),
}));
vi.mock("../telemetry/client.js", () => ({ shouldTrack: () => true, flush: mocks.flush }));
const trackRenderFeedback = vi.hoisted(() => vi.fn());
const trackFeedbackComment = vi.hoisted(() => vi.fn());
const trackCatalogSearchMiss = vi.hoisted(() => vi.fn());
vi.mock("../telemetry/events.js", () => ({
  trackCommandFailure: vi.fn(),
  trackCatalogSearchMiss,
  trackFeedbackComment,
  trackRenderFeedback,
}));
vi.mock("../telemetry/feedback.js", () => ({ getDoctorSummary: async () => "os=test" }));

afterEach(() => vi.unstubAllEnvs());
vi.mock("../telemetry/config.js", () => ({ readConfig: () => ({ anonymousId: "a" }) }));
vi.mock("../utils/submitFeedback.js", () => ({
  submitFeedback: mocks.submitFeedback,
  submitCatalogSearchMiss: mocks.submitCatalogSearchMiss,
}));

it.each([
  ["a rating", { rating: "8" }, mocks.submitFeedback],
  [
    "a catalog search miss",
    { "search-miss": true, wanted: "typewriter" },
    mocks.submitCatalogSearchMiss,
  ],
])("sends %s without waiting on the telemetry upload", async (_, args, submit) => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  const { default: feedback } = await import("./feedback.js");
  await feedback.run?.({ args } as never);
  expect(submit).toHaveBeenCalled();
});

it("reports a catalog gap by the move wanted, never the query that was searched", async () => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  const { default: feedback } = await import("./feedback.js");
  const query = "typewriter that deletes";
  await feedback.run?.({
    args: { "search-miss": query, wanted: "text that types then backspaces", tier: "words" },
  } as never);
  expect(mocks.submitCatalogSearchMiss).toHaveBeenLastCalledWith(
    expect.objectContaining({ wanted: "text that types then backspaces", tier: "words" }),
  );
  expect(JSON.stringify(mocks.submitCatalogSearchMiss.mock.lastCall)).not.toContain(query);
  expect(JSON.stringify(trackCatalogSearchMiss.mock.calls)).not.toContain(query);
});

async function runFeedback(rawArgs: string[]): Promise<void> {
  const { runCommand } = await import("citty");
  const { trackCommandFailures } = await import("../utils/command-failure-tracking.js");
  const { default: feedback } = await import("./feedback.js");
  await runCommand(await trackCommandFailures(async () => feedback)(), { rawArgs });
}

it("accepts the search-miss line older skills print, and sends only the move wanted", async () => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  // `npx hyperframes feedback --search-miss "<query>" --wanted "<the move you needed>" --tier <tier>`
  const query = "make a number count up";
  await runFeedback(["--search-miss", query, "--wanted", "a counter", "--tier", "on-device"]);
  expect(mocks.submitCatalogSearchMiss).toHaveBeenLastCalledWith(
    expect.objectContaining({ wanted: "a counter", tier: "on-device" }),
  );
  expect(JSON.stringify(mocks.submitCatalogSearchMiss.mock.lastCall)).not.toContain(query);
  expect(JSON.stringify(trackCatalogSearchMiss.mock.lastCall)).not.toContain(query);

  await runFeedback(["--search-miss", "--wanted", "a typewriter", "--tier", "words"]);
  expect(mocks.submitCatalogSearchMiss).toHaveBeenLastCalledWith(
    expect.objectContaining({ wanted: "a typewriter", tier: "words" }),
  );

  await runFeedback(["--search-miss", "count", "up", "--wanted", "a tally", "--tier", "words"]);
  expect(mocks.submitCatalogSearchMiss).toHaveBeenLastCalledWith(
    expect.objectContaining({ wanted: "a tally", tier: "words" }),
  );
  expect(JSON.stringify(mocks.submitCatalogSearchMiss.mock.lastCall)).not.toContain("count");
});

it("refuses words left over from an unquoted --wanted rather than sending a cut-off move", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  mocks.submitCatalogSearchMiss.mockClear();
  await expect(
    runFeedback(["--search-miss", "--wanted", "fade", "in", "--tier", "words"]),
  ).rejects.toBeInstanceOf(CliUsageError);
  await expect(
    runFeedback(["--search-miss", "q", "--wanted", "a", "counter"]),
  ).rejects.toBeInstanceOf(CliUsageError);
  expect(mocks.submitCatalogSearchMiss).not.toHaveBeenCalled();
  expect(vi.mocked(console.error).mock.calls.flat().join("\n")).toContain(
    "quote all the words of --wanted",
  );
});

it("sends the older line with an empty query", async () => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  await runFeedback(["--search-miss", "", "--wanted", "a wipe", "--tier", "words"]);
  expect(mocks.submitCatalogSearchMiss).toHaveBeenLastCalledWith(
    expect.objectContaining({ wanted: "a wipe", tier: "words" }),
  );
});

it("refuses a loose word when it is not a search miss", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  mocks.submitFeedback.mockClear();
  await expect(runFeedback(["--rating", "8", "great", "tool"])).rejects.toBeInstanceOf(
    CliUsageError,
  );
  expect(mocks.submitFeedback).not.toHaveBeenCalled();
});

it("tells person feedback from agent feedback, with the email only an app's env can attach", async () => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.stubEnv("HYPERFRAMES_FEEDBACK_EMAIL", " person@example.com ");
  const { default: feedback } = await import("./feedback.js");
  await feedback.run?.({ args: { rating: "6", comment: "hi", source: "person" } } as never);
  expect(mocks.submitFeedback).toHaveBeenLastCalledWith(
    expect.objectContaining({ source: "person", email: "person@example.com" }),
  );
  // The email goes only into the report: never telemetry, never the environment summary.
  expect(JSON.stringify(trackRenderFeedback.mock.calls)).not.toContain("person@example.com");
  expect(JSON.stringify(mocks.submitFeedback.mock.lastCall?.[0].env)).not.toContain(
    "person@example.com",
  );
  vi.unstubAllEnvs();
  await feedback.run?.({ args: { rating: "6", source: "agent" } } as never);
  expect(mocks.submitFeedback).toHaveBeenLastCalledWith(
    expect.objectContaining({ source: "agent", email: undefined }),
  );
});

it("refuses a source that is neither person nor agent, and sends nothing", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  mocks.submitFeedback.mockClear();
  const { default: feedback } = await import("./feedback.js");
  await expect(feedback.run?.({ args: { rating: "6", source: "bot" } } as never)).rejects.toThrow(
    CliUsageError,
  );
  expect(mocks.submitFeedback).not.toHaveBeenCalled();
});

it("sends a comment with no rating as its own report, never as a rating", async () => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  trackRenderFeedback.mockClear();
  const comment = "MISSING FEATURE: trim a clip | WORKAROUND: none";
  const { default: feedback } = await import("./feedback.js");
  await feedback.run?.({ args: { comment, source: "agent" } } as never);
  expect(trackRenderFeedback).not.toHaveBeenCalled();
  expect(trackFeedbackComment).toHaveBeenLastCalledWith(expect.objectContaining({ comment }));
  expect(mocks.submitFeedback).toHaveBeenLastCalledWith(
    expect.objectContaining({ rating: undefined, comment }),
  );
});

it.each([
  ["neither a rating nor a comment", {}],
  ["a blank comment with no rating", { comment: "   " }],
  ["--file-issue with no rating", { comment: "MISSING FEATURE: x", "file-issue": true }],
])("refuses %s, and sends nothing", async (_, args) => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  mocks.submitFeedback.mockClear();
  const { default: feedback } = await import("./feedback.js");
  await expect(feedback.run?.({ args } as never)).rejects.toThrow(CliUsageError);
  expect(mocks.submitFeedback).not.toHaveBeenCalled();
});

it("keeps the rating error for an unreadable rating, so a retry keeps the rating", async () => {
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  const { default: feedback } = await import("./feedback.js");
  await expect(feedback.run?.({ args: { rating: "8/10", comment: "x" } } as never)).rejects.toThrow(
    CliUsageError,
  );
  expect(String(errors.mock.calls.at(-1)?.[0])).toContain(
    "Rating must be an integer between 0 and 10",
  );
});
