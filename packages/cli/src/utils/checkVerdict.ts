import type { CheckFinding, CheckReport, CheckSection } from "./checkTypes.js";
import { isGuidanceIssue } from "./layoutAudit.js";

export const COMPOSITION_UNMOUNTED = "composition_unmounted";

const MAX_CODES = 3;

const SECTIONS = [
  ["Lint", "lint"],
  ["Runtime", "runtime"],
  ["Layout", "layout"],
  ["Motion", "motion"],
  ["Contrast", "contrast"],
  ["Craft", "craft"],
  ["Audio", "audio"],
] as const;

type SectionKey = (typeof SECTIONS)[number][1];
export type CheckSections = Record<SectionKey, CheckSection>;

// --strict gates defects only: craft is a judgment call, safe-zone guidance and an unmounted draft are reported, never gated.
function passesStrict(key: SectionKey, finding: CheckFinding): boolean {
  if (key === "craft") return true;
  if (key === "layout") return isGuidanceIssue(finding);
  return key === "lint" && finding.code === COMPOSITION_UNMOUNTED;
}

function strictWarnings(key: SectionKey, section: CheckSection): CheckFinding[] {
  return section.findings.filter(
    (finding) => finding.severity === "warning" && !passesStrict(key, finding),
  );
}

function strictWarningCount(key: SectionKey, section: CheckSection): number {
  if (key === "craft") return 0;
  const exempt = section.findings.filter(
    (finding) => finding.severity === "warning" && passesStrict(key, finding),
  ).length;
  return section.warningCount - exempt;
}

export function strictWarningTotal(sections: CheckSections): number {
  return SECTIONS.reduce((sum, [, key]) => sum + strictWarningCount(key, sections[key]), 0);
}

function topCodes(findings: CheckFinding[]): string {
  const counts = new Map<string, number>();
  for (const finding of findings) counts.set(finding.code, (counts.get(finding.code) ?? 0) + 1);
  const named = [...counts]
    .sort((a, b) => b[1] - a[1])
    .slice(0, MAX_CODES)
    .map(([code, count]) => (count > 1 ? `${code} ×${count}` : code));
  if (counts.size > MAX_CODES) named.push("…");
  return named.length > 0 ? ` (${named.join(", ")})` : "";
}

function counted(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

/** What failed a check, for its verdict line: each section's count and most frequent codes. Empty when the report does not say. */
export function checkFailureCause(report: CheckReport): string {
  const errors = SECTIONS.filter(([, key]) => report[key].errorCount > 0).map(
    ([title, key]) =>
      `${title} ${counted(report[key].errorCount, "error")}${topCodes(
        report[key].findings.filter((finding) => finding.severity === "error"),
      )}`,
  );
  if (errors.length > 0) return errors.join("; ");
  if (!report.strict) return "";
  const warnings = SECTIONS.filter(([, key]) => strictWarningCount(key, report[key]) > 0).map(
    ([title, key]) =>
      `${title} ${counted(strictWarningCount(key, report[key]), "warning")}${topCodes(
        strictWarnings(key, report[key]),
      )}`,
  );
  return warnings.length > 0 ? `--strict fails on warnings: ${warnings.join("; ")}` : "";
}
