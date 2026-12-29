import { basename } from "node:path";
import { longestContiguousRun } from "./layoutAudit.js";
import type {
  CheckAnchor,
  CheckBbox,
  CheckFinding,
  CheckFindingFrameRequest,
  CheckFindingFrames,
  CheckInspectTarget,
  CheckReport,
} from "./checkTypes.js";

export const MAX_FINDING_FRAME_TIMES = 60;
export const MAX_CONTRAST_TIMES = 5;
export const MAX_FINDING_INSPECTIONS = 300;

type FramedSection = "layout" | "contrast";
const FRAMED_SECTIONS: readonly FramedSection[] = ["layout", "contrast"];

export interface FramedFinding {
  section: FramedSection;
  index: number;
  time: number;
}

export interface FindingFramePlan {
  requests: CheckFindingFrameRequest[];
  findings: FramedFinding[];
  skipped: number;
}

/** Every contrast candidate is framed whether or not it failed, so measured pixels change no page request. */
export function selectFindingFrames(
  report: CheckReport,
  contrastCandidates: CheckAnchor[] = [],
): FindingFramePlan {
  const candidates = FRAMED_SECTIONS.flatMap((section) =>
    report[section].findings.flatMap((finding, index) =>
      (finding.severity === "error" || finding.severity === "warning") && hasRealBbox(finding.bbox)
        ? [{ section, index, finding }]
        : [],
    ),
  ).sort((a, b) => severityRank(a.finding) - severityRank(b.finding));
  const sampled = new Set(contrastCandidates.map((candidate) => candidate.time));
  const contrastTimes = new Set([...sampled].slice(0, MAX_CONTRAST_TIMES));
  const layoutTimes = new Set<number>();
  const findings: FramedFinding[] = [];
  let skipped = 0;
  for (const { section, index, finding } of candidates) {
    // Caption holds already chose their middle before grouping with other flashes.
    const time =
      "captionOverlap" in finding && finding.captionOverlap
        ? finding.time
        : middleOfLongestRun(finding.times ?? [finding.time]);
    if (time === undefined) continue;
    if (section === "layout" && layoutTimes.size < MAX_FINDING_FRAME_TIMES) layoutTimes.add(time);
    if (!(section === "layout" ? layoutTimes : contrastTimes).has(time)) {
      skipped += 1;
      continue;
    }
    findings.push({ section, index, time });
  }
  const framed = new Set(findings.map((entry) => entry.time));
  const requests = [...new Set([...layoutTimes, ...contrastTimes])]
    .sort((a, b) => a - b)
    .map((time, order) => ({
      time,
      filename: findingFrameFilename(order, time),
      ...(framed.has(time) ? {} : ({ unused: true } as const)),
    }));
  return { requests, findings, skipped };
}

function severityRank(finding: CheckFinding): number {
  return finding.severity === "error" ? 0 : 1;
}

function hasRealBbox(bbox: CheckBbox): boolean {
  return bbox.width > 0 && bbox.height > 0;
}

/** The middle sample of the longest held run (the `heldMs` gap rule); the earlier of two middles. */
export function middleOfLongestRun(times: number[]): number | undefined {
  const run = longestContiguousRun(times.filter((time) => Number.isFinite(time) && time >= 0));
  return run[Math.floor((run.length - 1) / 2)];
}

function findingFrameFilename(order: number, time: number): string {
  return `finding-frame-${String(order).padStart(2, "0")}-at-${time.toFixed(3)}s.png`;
}

function inspectTargetOf(anchor: CheckAnchor): CheckInspectTarget {
  const hfId = anchor.dataAttributes["data-hf-id"];
  return hfId ? { hfId } : { selector: anchor.selector };
}

const inspectionKey = (time: number, target: CheckInspectTarget) =>
  `${time}\n${JSON.stringify(target)}`;

export function findingFrameRequests(
  report: CheckReport,
  plan: FindingFramePlan,
  inspect: boolean | undefined,
  contrastCandidates: CheckAnchor[] = [],
): CheckFindingFrameRequest[] {
  if (!inspect) return plan.requests;
  const anchors = [
    ...plan.findings.flatMap(({ section, index, time }) => {
      const finding = section === "layout" ? report.layout.findings[index] : undefined;
      return finding ? [{ ...finding, time }] : [];
    }),
    ...contrastCandidates,
  ];
  const requested = new Set(plan.requests.map((request) => request.time));
  const targets = new Map<string, { time: number; target: CheckInspectTarget }>();
  for (const anchor of anchors) {
    if (targets.size >= MAX_FINDING_INSPECTIONS) break;
    if (!requested.has(anchor.time)) continue;
    const target = inspectTargetOf(anchor);
    targets.set(inspectionKey(anchor.time, target), { time: anchor.time, target });
  }
  return plan.requests.map((request) => ({
    ...request,
    inspect: [...targets.values()].flatMap(({ time, target }) =>
      time === request.time ? [target] : [],
    ),
  }));
}

/** Copies each framed finding with its frame path, time and any inspection; every other field is untouched. */
export function withFindingFrameFields(
  report: CheckReport,
  plan: FindingFramePlan,
  { written, inspected }: CheckFindingFrames,
): CheckReport {
  const pathOf = new Map(written.map((path) => [basename(path), path]));
  const filenameOf = new Map(plan.requests.map((request) => [request.time, request.filename]));
  const inspectOf = new Map(
    inspected.map((entry) => [inspectionKey(entry.time, entry.target), entry.inspect]),
  );
  const next: CheckReport = { ...report };
  for (const section of FRAMED_SECTIONS) {
    const framed = plan.findings.filter((entry) => entry.section === section);
    if (framed.length === 0) continue;
    const findings: CheckFinding[] = [...report[section].findings];
    for (const entry of framed) {
      const frame = pathOf.get(filenameOf.get(entry.time) ?? "");
      const finding = findings[entry.index];
      if (!frame || !finding) continue;
      const inspect = inspectOf.get(inspectionKey(entry.time, inspectTargetOf(finding)));
      findings[entry.index] = {
        ...finding,
        frame,
        frameTime: entry.time,
        ...(inspect && { inspect }),
      };
    }
    Object.assign(next, { [section]: { ...report[section], findings } });
  }
  return next;
}
