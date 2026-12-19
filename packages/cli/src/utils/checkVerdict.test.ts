import { describe, expect, it } from "vitest";
import type { CheckFinding, CheckReport, CheckSection } from "./checkTypes.js";
import { checkFailureCause, strictWarningTotal } from "./checkVerdict.js";

function finding(code: string, severity: CheckFinding["severity"]): CheckFinding {
  return {
    code,
    severity,
    message: code,
    selector: "#el",
    dataAttributes: {},
    sourceFile: "index.html",
    bbox: { x: 0, y: 0, width: 10, height: 10 },
    time: 1,
  };
}

function section(findings: CheckFinding[] = []): CheckSection {
  const count = (severity: CheckFinding["severity"]) =>
    findings.filter((each) => each.severity === severity).length;
  const errorCount = count("error");
  return {
    ok: errorCount === 0,
    errorCount,
    warningCount: count("warning"),
    infoCount: count("info"),
    findings,
  };
}

function report(sections: Partial<Record<string, CheckFinding[]>>, strict = false): CheckReport {
  const of = (key: string) => section(sections[key]);
  return {
    ok: false,
    strict,
    browserSkipped: false,
    lint: { ...of("lint"), filesScanned: 1 },
    runtime: of("runtime"),
    layout: {
      ...(of("layout") as CheckReport["layout"]),
      duration: 10,
      samples: [],
      transitionSamples: [],
      transitionSamplesDropped: 0,
      tolerance: 2,
      totalIssueCount: 0,
      truncated: false,
      faceCheck: { ran: true, candidates: 0, faces: 0 },
    },
    motion: { ...of("motion"), enabled: true, samples: 0 },
    contrast: {
      ...(of("contrast") as CheckReport["contrast"]),
      enabled: true,
      samples: [],
      checked: 0,
      passed: 0,
    },
    craft: { ...(of("craft") as CheckReport["craft"]), enabled: true, step: 0, samples: 0 },
    audio: of("audio"),
    hdr: { autoPromotion: null, inspection: "available" },
    snapshots: { enabled: false, files: [], times: [], findingFiles: [] },
  };
}

describe("checkFailureCause", () => {
  it("names each section that has errors, with its count and codes, most frequent first", () => {
    const failed = report({
      lint: [finding("missing_local_asset", "error"), finding("gsap_css_var", "warning")],
      layout: [
        finding("content_overlap", "error"),
        finding("text_occluded", "error"),
        finding("text_occluded", "error"),
        finding("container_overflow", "warning"),
      ],
    });

    expect(checkFailureCause(failed)).toBe(
      "Lint 1 error (missing_local_asset); Layout 3 errors (text_occluded ×2, content_overlap)",
    );
  });

  it("stops at three codes for a section and says there are more", () => {
    const failed = report({
      layout: ["a", "b", "b", "c", "d"].map((code) => finding(code, "error")),
    });

    expect(checkFailureCause(failed)).toBe("Layout 5 errors (b ×2, a, c, …)");
  });

  it("keeps the count of a section whose error findings a filter hid", () => {
    const failed = report({});
    failed.layout.errorCount = 2;

    expect(checkFailureCause(failed)).toBe("Layout 2 errors");
  });

  it("says --strict failed the run and names only the warnings that count", () => {
    const failed = report(
      {
        lint: [finding("composition_unmounted", "warning")],
        layout: [finding("outside_safe_zone", "warning"), finding("container_overflow", "warning")],
        craft: [finding("line_unread", "warning")],
        audio: [finding("audio_silent_clip", "warning"), finding("audio_none", "info")],
      },
      true,
    );

    expect(checkFailureCause(failed)).toBe(
      "--strict fails on warnings: Layout 1 warning (container_overflow); Audio 1 warning (audio_silent_clip)",
    );
    expect(strictWarningTotal(failed)).toBe(2);
  });

  it("leaves errors as the cause when a strict run has both", () => {
    const failed = report(
      {
        layout: [finding("content_overlap", "error"), finding("container_overflow", "warning")],
      },
      true,
    );

    expect(checkFailureCause(failed)).toBe("Layout 1 error (content_overlap)");
  });

  it("is empty when the report holds no error and the run was not strict", () => {
    expect(checkFailureCause(report({ layout: [finding("container_overflow", "warning")] }))).toBe(
      "",
    );
  });
});

describe("strictWarningTotal", () => {
  it("counts no craft warning, safe-zone guidance or unmounted draft", () => {
    const passing = report(
      {
        lint: [finding("composition_unmounted", "warning")],
        layout: [finding("outside_safe_zone", "warning")],
        craft: [finding("line_unread", "warning")],
      },
      true,
    );

    expect(strictWarningTotal(passing)).toBe(0);
  });

  it("counts a warning the report totals but does not list", () => {
    const truncated = report({ layout: [finding("outside_safe_zone", "warning")] }, true);
    truncated.layout.warningCount = 3;

    expect(strictWarningTotal(truncated)).toBe(2);
  });
});
