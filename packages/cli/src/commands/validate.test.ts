import { afterEach, describe, expect, it, vi } from "vitest";
// Imported before "./validate.js" below: validate.js's own static import of
// ../utils/project.js triggers that mocked module's factory as soon as
// validate.js loads, so resolveProjectMock/lintProjectFailureMock must
// already be bound by then (see the vi.mock calls a few lines down).
import {
  lintProjectFailureMock,
  metaDescription,
  resolveProjectMock,
  runAndCaptureStdio,
  runAndParseJsonEnvelope,
} from "./deprecationTestHarness.js";
import {
  auditClipDurations,
  extractCompositionErrorsFromLint,
  navigationTimeoutHint,
  emitFailureReport,
  gradeContrastFailures,
  printValidationResult,
  projectPathOfUrl,
  raceMediaReady,
  shouldIgnoreRequestFailure,
  shouldIgnoreHttpError,
} from "./validate.js";
import { waitForPreferredSeekTarget } from "../capture/captureCompositionFrame.js";
import { LINUX_ARM_BROWSER_STEPS } from "../utils/errorMessage.js";
import type { ProjectLintResult } from "../utils/lintProject.js";

// validateInBrowser lazy-loads the producer localize helpers via loadProducer;
// mock it so these unit tests never resolve @hyperframes/producer's built dist.
vi.mock("../utils/producer.js", () => ({
  loadProducer: vi.fn(async () => ({
    localizeRemoteMediaSources: vi.fn(async (html: string) => ({
      html,
      remoteMediaAssets: new Map(),
    })),
    localizeRemoteImageSources: vi.fn(async (html: string) => ({
      html,
      remoteMediaAssets: new Map(),
    })),
    localizeRemoteFontFaces: vi.fn(async (html: string) => ({
      html,
      remoteMediaAssets: new Map(),
    })),
  })),
}));

// U5 deprecation tests: resolveProject and lintProject are both reached via a
// dynamic `await import(...)` inside validate.ts's run() / validateInBrowser(),
// so vi.mock intercepts them the same way it would a static import. Mocking
// resolveProject skips real filesystem project resolution; mocking lintProject
// (the first await inside validateInBrowser) gives a fast, deterministic
// failure well before any real browser or network work — exercising run()'s
// outer catch (the JSON failure envelope) without needing headless Chrome.
vi.mock("../utils/project.js", () => resolveProjectMock());
vi.mock("../utils/lintProject.js", () => lintProjectFailureMock());

describe("auditClipDurations", () => {
  it("audits audio only because explicit video slots hold their final frame", async () => {
    let selector = "";
    const originalDocument = globalThis.document;
    const audio = {
      duration: 1,
      id: "voice",
      loop: false,
      tagName: "AUDIO",
      getAttribute: (name: string) =>
        name === "data-duration" ? "5" : name === "data-media-start" ? "0" : null,
    };
    const page = {
      evaluate: async (fn: (waitMs: number) => unknown, waitMs: number) => {
        Object.defineProperty(globalThis, "document", {
          configurable: true,
          value: {
            querySelectorAll: (query: string) => {
              selector = query;
              return [audio];
            },
          },
        });
        return fn(waitMs);
      },
    };

    try {
      const warnings = await auditClipDurations(
        page as never,
        ({ slotSeconds, mediaSeconds }) => ({
          shortfallSeconds: slotSeconds - mediaSeconds,
          toleranceSeconds: 0.05,
        }),
        10,
      );
      expect(selector).toBe("audio[data-duration]");
      expect(warnings).toHaveLength(1);
      expect(warnings[0]?.text).toContain('Audio "voice"');
    } finally {
      if (originalDocument === undefined) {
        Reflect.deleteProperty(globalThis, "document");
      } else {
        Object.defineProperty(globalThis, "document", {
          configurable: true,
          value: originalDocument,
        });
      }
    }
  });
});

// Regression for the validate audio-duration-probe timeout: a slow-loading
// media element's duration was snapshotted once, at a fixed point in time,
// and any element still mid-load was permanently misreported as unreadable.
// raceMediaReady is the extracted wiring auditClipDurations now uses to wait
// for `loadedmetadata` up to a deadline instead. Node's built-in EventTarget
// satisfies the same duck-typed shape as a real HTMLMediaElement here, so
// this is a real test of the race/cleanup logic, not a browser mock.
describe("raceMediaReady", () => {
  class FakeMediaElement extends EventTarget {
    duration = NaN;
  }

  it("resolves immediately when duration is already available", async () => {
    const el = new FakeMediaElement();
    el.duration = 12.5;
    const start = Date.now();
    await raceMediaReady(el, Date.now() + 5000);
    expect(Date.now() - start).toBeLessThan(50);
  });

  it("resolves as soon as loadedmetadata fires, before the deadline", async () => {
    const el = new FakeMediaElement();
    const promise = raceMediaReady(el, Date.now() + 5000);
    setTimeout(() => {
      el.duration = 8;
      el.dispatchEvent(new Event("loadedmetadata"));
    }, 20);
    const start = Date.now();
    await promise;
    expect(Date.now() - start).toBeLessThan(200);
  });

  it("resolves on error without hanging until the deadline", async () => {
    const el = new FakeMediaElement();
    const promise = raceMediaReady(el, Date.now() + 5000);
    setTimeout(() => el.dispatchEvent(new Event("error")), 20);
    const start = Date.now();
    await promise;
    expect(Date.now() - start).toBeLessThan(200);
  });

  it("falls back to the deadline when no event ever fires", async () => {
    const el = new FakeMediaElement();
    const start = Date.now();
    await raceMediaReady(el, Date.now() + 50);
    expect(Date.now() - start).toBeGreaterThanOrEqual(40);
  });
});

describe("shouldIgnoreRequestFailure", () => {
  it("ignores only the optional root caption overrides 404/abort", () => {
    const url = "http://127.0.0.1:3000/caption-overrides.json";
    expect(shouldIgnoreHttpError(url, 404)).toBe(true);
    expect(shouldIgnoreRequestFailure(url, "net::ERR_ABORTED", "fetch")).toBe(true);
    expect(shouldIgnoreHttpError(url, 500)).toBe(false);
    expect(shouldIgnoreRequestFailure(url, "net::ERR_FAILED", "fetch")).toBe(false);
    expect(shouldIgnoreHttpError("http://127.0.0.1:3000/transcript.json", 404)).toBe(false);
    expect(shouldIgnoreHttpError("http://127.0.0.1:3000/assets/caption-overrides.json", 404)).toBe(
      false,
    );
  });

  it("ignores aborted media preload requests", () => {
    expect(
      shouldIgnoreRequestFailure("http://127.0.0.1:3000/assets/sfx.wav", "net::ERR_ABORTED"),
    ).toBe(true);
    expect(shouldIgnoreRequestFailure("http://127.0.0.1:3000/video.mp4", "net::ERR_ABORTED")).toBe(
      true,
    );
    expect(
      shouldIgnoreRequestFailure(
        "https://www.heygenverse.com/s/50f13ccf-9002-4d80-b567-9d4c0eac30d8/raw",
        "net::ERR_ABORTED",
        "media",
      ),
    ).toBe(true);
  });

  it("ignores the aborted fetch of a proxy-swapped source for a listed media suffix", () => {
    for (const ext of ["mkv", "m4v", "mts", "m2ts", "avi", "mpg", "MKV"]) {
      const url = `http://127.0.0.1:3000/Caf%C3%A9%20%C3%A9t%C3%A9.${ext}`;
      expect(shouldIgnoreRequestFailure(url, "net::ERR_ABORTED", "fetch")).toBe(true);
      expect(shouldIgnoreRequestFailure(url, "net::ERR_FAILED", "fetch")).toBe(false);
    }
  });

  it("keeps an aborted image request reportable whatever its file suffix", () => {
    for (const ext of ["mkv", "mp4", "png"]) {
      const url = `http://127.0.0.1:3000/assets/plate.${ext}`;
      expect(shouldIgnoreRequestFailure(url, "net::ERR_ABORTED", "image")).toBe(false);
    }
  });

  it("keeps non-media and non-aborted failures reportable", () => {
    expect(
      shouldIgnoreRequestFailure("http://127.0.0.1:3000/assets/map.png", "net::ERR_ABORTED"),
    ).toBe(false);
    expect(
      shouldIgnoreRequestFailure(
        "https://www.heygenverse.com/s/50f13ccf-9002-4d80-b567-9d4c0eac30d8/raw",
        "net::ERR_ABORTED",
        "xhr",
      ),
    ).toBe(false);
    expect(
      shouldIgnoreRequestFailure("http://127.0.0.1:3000/assets/sfx.wav", "net::ERR_FAILED"),
    ).toBe(false);
  });
});

describe("waitForPreferredSeekTarget", () => {
  it("waits for the runtime player/bridge target before falling back to raw timelines", async () => {
    const page = {
      waitForFunction: vi.fn(async () => undefined),
    };

    await waitForPreferredSeekTarget(page, 123);

    expect(page.waitForFunction).toHaveBeenCalledWith(expect.any(Function), { timeout: 123 });
  });

  it("does not fail validation when only the legacy raw timeline fallback is available", async () => {
    const page = {
      waitForFunction: vi.fn(async () => {
        throw new Error("waiting failed: timeout");
      }),
    };

    await expect(waitForPreferredSeekTarget(page, 1)).resolves.toBeUndefined();
  });

  it("does not fail validation when the page stub throws synchronously", async () => {
    const page = {
      waitForFunction: vi.fn(() => {
        throw new Error("waiting failed synchronously");
      }),
    };

    await expect(waitForPreferredSeekTarget(page, 1)).resolves.toBeUndefined();
  });
});

describe("extractCompositionErrorsFromLint", () => {
  // `bundleToSingleHtml` (the inliner validate.ts bundles through) is
  // intentionally tolerant of missing/empty/unparsable data-composition-src
  // files — it skips the scene and keeps going, silently, so `validate`
  // would otherwise report "No console errors" for a project that renders a
  // materially broken video. extractCompositionErrorsFromLint pulls the
  // lintProject finding into validate's error list so this is a real
  // validate failure instead.
  function makeLintResult(
    findings: Array<{ code: string; severity: "error" | "warning" | "info"; message: string }>,
  ): Pick<ProjectLintResult, "results"> {
    return {
      results: [
        {
          file: "index.html",
          contentHash: "test",
          result: {
            ok: findings.length === 0,
            errorCount: 0,
            warningCount: 0,
            infoCount: 0,
            findings,
          },
        },
      ],
    };
  }

  it("surfaces missing_or_empty_sub_composition errors as ConsoleEntry errors", () => {
    const lintResult = makeLintResult([
      {
        code: "missing_or_empty_sub_composition",
        severity: "error",
        message:
          'data-composition-src references "compositions/scene-title.html", but the file is empty.',
      },
    ]);

    const errors = extractCompositionErrorsFromLint(lintResult);

    expect(errors).toEqual([
      {
        level: "error",
        text: 'data-composition-src references "compositions/scene-title.html", but the file is empty.',
      },
    ]);
  });

  it("ignores unrelated lint finding codes", () => {
    const lintResult = makeLintResult([
      { code: "audio_src_not_found", severity: "error", message: "unrelated" },
      { code: "root_missing_composition_id", severity: "error", message: "also unrelated" },
    ]);

    expect(extractCompositionErrorsFromLint(lintResult)).toEqual([]);
  });

  it("returns an empty array for a clean project", () => {
    expect(extractCompositionErrorsFromLint(makeLintResult([]))).toEqual([]);
  });

  it("collects findings across multiple result files", () => {
    const lintResult: Pick<ProjectLintResult, "results"> = {
      results: [
        {
          file: "index.html",
          contentHash: "test",
          result: {
            ok: false,
            errorCount: 1,
            warningCount: 0,
            infoCount: 0,
            findings: [
              {
                code: "missing_or_empty_sub_composition",
                severity: "error",
                message: "scene-a is empty",
              },
            ],
          },
        },
        {
          file: "compositions/nested.html",
          contentHash: "test",
          result: {
            ok: false,
            errorCount: 1,
            warningCount: 0,
            infoCount: 0,
            findings: [
              {
                code: "missing_or_empty_sub_composition",
                severity: "error",
                message: "scene-b is empty",
              },
            ],
          },
        },
      ],
    };

    const errors = extractCompositionErrorsFromLint(lintResult);
    expect(errors).toHaveLength(2);
    expect(errors.map((e) => e.text)).toEqual(["scene-a is empty", "scene-b is empty"]);
  });
});

describe("navigationTimeoutHint", () => {
  it("replaces a Puppeteer navigation-timeout error with an actionable CDN/--timeout hint", () => {
    const hinted = navigationTimeoutHint(
      new Error("Navigation timeout of 10000 ms exceeded"),
      10000,
    );
    expect(hinted).toBeInstanceOf(Error);
    expect(hinted?.message).toContain("10000ms");
    expect(hinted?.message).toContain("CDN");
    expect(hinted?.message).toContain("--timeout");
  });

  it("returns null for any non-navigation-timeout error so the caller rethrows it as-is", () => {
    expect(navigationTimeoutHint(new Error("net::ERR_CONNECTION_REFUSED"), 10000)).toBeNull();
    expect(navigationTimeoutHint("some string failure", 10000)).toBeNull();
  });
});

describe("validate command deprecation (U5)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("marks the command description as deprecated", async () => {
    const { default: validateCommand } = await import("./validate.js");
    expect(metaDescription(validateCommand)).toContain("(deprecated, use check)");
  });

  it("prints a one-line deprecation notice to stderr and never to stdout", async () => {
    const { default: validateCommand } = await import("./validate.js");
    const { stderrText, stdoutText } = await runAndCaptureStdio(validateCommand);
    expect(stderrText).toContain("hyperframes validate");
    expect(stderrText).toContain("hyperframes check");
    expect(stdoutText).toBe("");
  });

  it("--json output is valid JSON with _meta.deprecated === true on failure", async () => {
    const { default: validateCommand } = await import("./validate.js");
    const { parsed } = await runAndParseJsonEnvelope(validateCommand);
    expect(parsed.ok).toBe(false);
    expect(parsed._meta.deprecated).toBe(true);
  });
});

describe("projectPathOfUrl", () => {
  it("names a file with a bare percent sign instead of throwing", () => {
    expect(projectPathOfUrl("http://127.0.0.1:4000/assets/50%.png")).toBe("assets/50%.png");
    expect(projectPathOfUrl("http://127.0.0.1:4000/assets/50%25%20off.png")).toBe(
      "assets/50% off.png",
    );
  });
});

describe("validate contrast severity", () => {
  const entry = (time: number, selector: string, wcagAA = false, sourceFile = "index.html") => ({
    time,
    selector,
    sourceFile,
    text: selector,
    ratio: wcagAA ? 7 : 2.7,
    wcagAA,
    large: true,
    fg: "#fff",
    bg: "#cc8832",
  });

  // fails without the fix: validate called every contrast failure a warning and exited 0,
  // while check failed the same held failure as an error.
  it("grades a failure the way check does: held is an error, one moment is a warning", () => {
    const graded = gradeContrastFailures([
      entry(1, "#stat"),
      entry(3, "#stat"),
      entry(1, "#fading"),
      entry(3, "#fading", true),
    ]);
    expect(graded.map((e) => [e.selector, e.time, e.severity])).toEqual([
      ["#stat", 1, "error"],
      ["#stat", 3, "error"],
      ["#fading", 1, "warning"],
    ]);
  });

  // fails without the fix: the same selector failing once in each of two scenes merged into one held error.
  it("keeps the same selector in two compositions apart", () => {
    const graded = gradeContrastFailures([
      entry(1, "h1.title", false, "compositions/a.html"),
      entry(3, "h1.title", false, "compositions/b.html"),
    ]);
    expect(graded.map((e) => e.severity)).toEqual(["warning", "warning"]);
  });

  it("exits 1 on a held contrast failure and 0 on a passing one", () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const held = { errors: [], warnings: [], contrast: [entry(1, "#stat"), entry(3, "#stat")] };
      expect(printValidationResult(held, true)).toBe(1);
      expect(JSON.parse(String(log.mock.calls.at(-1)![0]))).toMatchObject({
        ok: false,
        contrastErrors: 2,
        contrastWarnings: 0,
      });
      const brief = { errors: [], warnings: [], contrast: [entry(1, "#a"), entry(3, "#a", true)] };
      expect(printValidationResult(brief, false)).toBe(0);
    } finally {
      log.mockRestore();
    }
  });
});

describe("validate text report", () => {
  // fails without the fix: page console messages and contrast findings reached the terminal with raw control bytes.
  it("prints page messages and contrast findings with control characters as visible escapes", () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const planted = "\u001b]52;c;cGF5\u0007";
      printValidationResult(
        {
          errors: [{ level: "error", text: `boom${planted}`, line: 3 }],
          warnings: [{ level: "warning", text: `careful${planted}` }],
          contrast: [
            {
              time: 1,
              selector: `#title${planted}`,
              sourceFile: "index.html",
              text: `Hello${planted}`,
              ratio: 1.2,
              wcagAA: false,
              large: false,
              fg: "#777",
              bg: "#888",
            },
          ],
        },
        false,
      );
      const output = log.mock.calls.map((args) => args.join(" ")).join("\n");
      expect(output.split("\\x1b]52;c;cGF5\\x07").length - 1).toBe(4);
      expect(output).not.toContain("\u001b");
      expect(output).not.toContain("\u0007");
    } finally {
      log.mockRestore();
    }
  });

  // fails without the fix: the setup commands were joined to the reason with `\x0a`
  it("prints the setup commands of a failed run on lines of their own", () => {
    const reason = `No browser\nhere\n\n${LINUX_ARM_BROWSER_STEPS}`;
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      emitFailureReport(reason, false);
      emitFailureReport(reason, true);
      expect(error.mock.calls.map((args) => args.join(" ")).join("\n")).toContain(
        `No browser\\x0ahere\n\n${LINUX_ARM_BROWSER_STEPS}\n`,
      );
      expect(JSON.parse(String(log.mock.calls.at(-1)![0])).error.message).toBe(reason);
    } finally {
      error.mockRestore();
      log.mockRestore();
    }
  });

  it("prints a failure message with control characters as visible escapes", () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      emitFailureReport("page crashed\u001b]52;c;cGF5\u0007", false);
      const output = error.mock.calls.map((args) => args.join(" ")).join("\n");
      expect(output).toContain("page crashed\\x1b]52;c;cGF5\\x07");
      expect(output).not.toContain("\u001b");
      expect(output).not.toContain("\u0007");
    } finally {
      error.mockRestore();
    }
  });
});
