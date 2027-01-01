import { htmlReadUnlikeBrowserFinding } from "./readableHtml.js";
import type {
  HyperframeLintFinding,
  HyperframeLintResult,
  HyperframeLinterOptions,
  LintRule,
  LintTimings,
} from "./types";
import { createSourceLocator } from "./sourceLocations";
import type { LintContext } from "./context";
import { buildLintContext } from "./context";
import { parseHtmlStructure, readAttr, truncateSnippet } from "./utils";
import { coreRules } from "./rules/core";
import { mediaRules } from "./rules/media";
import { gsapRules } from "./rules/gsap";
import { performanceRules } from "./rules/performance";
import { captionRules } from "./rules/captions";
import { compositionRules } from "./rules/composition";
import { adapterRules } from "./rules/adapters";
import { textureRules } from "./rules/textures";
import { fontRules } from "./rules/fonts";
import { slideshowRules } from "./rules/slideshow";
import { structureRules } from "./rules/structure";
import { shaderRules } from "./rules/shaders";
import { rootPathRules } from "./rules/rootPaths";
import { sandboxedReadRules } from "./rules/sandboxedReads";
import { layerRules } from "./rules/layers";
import { joinedScriptRules } from "./rules/joinedScripts";
import { seekTimerWaitRules } from "./rules/seekTimerWaits";

// Rules are grouped by source module so a timing can be attributed to
// something a human can act on. Individual rules stay anonymous: an
// index within its group ("gsap#7") is enough to locate a pathological
// rule, and naming all 86 of them is a refactor this measurement does
// not need in order to point at the right file.
//
// The cost of that choice is that the index is POSITIONAL: adding or
// removing a rule renumbers every later slot in its group, so "gsap#8"
// can mean different rules in two builds. LINT_RULE_GROUP_COUNTS below
// is what makes that detectable — a consumer comparing two builds can
// see which groups changed size and therefore which numbering is no
// longer comparable, without anyone having to remember what shipped when.
const RULE_GROUPS: ReadonlyArray<{
  group: string;
  rules: ReadonlyArray<LintRule<LintContext>>;
}> = [
  { group: "core", rules: coreRules },
  { group: "media", rules: mediaRules },
  { group: "gsap", rules: gsapRules },
  { group: "performance", rules: performanceRules },
  { group: "captions", rules: captionRules },
  { group: "composition", rules: compositionRules },
  { group: "adapters", rules: adapterRules },
  { group: "textures", rules: textureRules },
  { group: "fonts", rules: fontRules },
  { group: "slideshow", rules: slideshowRules },
  { group: "structure", rules: structureRules },
  { group: "shaders", rules: shaderRules },
  { group: "rootPaths", rules: rootPathRules },
  { group: "sandboxedReads", rules: sandboxedReadRules },
  { group: "layers", rules: layerRules },
  { group: "joinedScripts", rules: joinedScriptRules },
  { group: "seekTimerWaits", rules: seekTimerWaitRules },
];

/**
 * How many rules this build runs. `cli_version` already identifies the release,
 * but a rule added or removed inside one version is invisible without this —
 * and comparing findings-per-run across a rule change is the whole point of
 * measuring them.
 */
export const LINT_RULE_COUNT = RULE_GROUPS.reduce((n, g) => n + g.rules.length, 0);

/**
 * How many rules each group runs. `slowest_rule` is reported as
 * `<group>#<index>`, and that index shifts whenever a rule is added to or
 * removed from its group. Comparing these counts between two builds tells a
 * consumer exactly which groups' indices still mean the same thing.
 */
export const LINT_RULE_GROUP_COUNTS: Readonly<Record<string, number>> = Object.fromEntries(
  RULE_GROUPS.map(({ group, rules }) => [group, rules.length]),
);

/** Two rules reporting the same problem on the same element report it once. */
function dedupeKeyFor(finding: HyperframeLintFinding): string {
  return [
    finding.code,
    finding.severity,
    finding.selector || "",
    finding.elementId || "",
    finding.message,
    ...(finding.code === "shader_unbounded_cosine_pow" ? [finding.line, finding.column] : []),
  ].join("|");
}

/**
 * Run every rule against one parsed context, timing each and deduping as it
 * goes. Rules are timed individually but reported per group; the slowest
 * single rule is kept so a pathological one stays locatable.
 */
async function runRules(
  ctx: LintContext,
  filePath: string | undefined,
): Promise<{ findings: HyperframeLintFinding[]; timings: Omit<LintTimings, "totalMs"> }> {
  const findings: HyperframeLintFinding[] = [];
  const seen = new Set<string>();
  const groupMs: Record<string, number> = {};
  let slowestRule = "";
  let slowestRuleMs = 0;

  for (const { group, rules } of RULE_GROUPS) {
    for (let index = 0; index < rules.length; index++) {
      const ruleStartedAt = performance.now();
      const maybe = rules[index]!(ctx);
      const produced =
        maybe && typeof (maybe as PromiseLike<unknown>).then === "function"
          ? await maybe
          : (maybe as readonly HyperframeLintFinding[]);
      const ruleMs = performance.now() - ruleStartedAt;

      groupMs[group] = (groupMs[group] ?? 0) + ruleMs;
      if (ruleMs > slowestRuleMs) {
        slowestRuleMs = ruleMs;
        slowestRule = `${group}#${index}`;
      }

      collectFindings(produced, seen, filePath, findings);
    }
  }

  return { findings, timings: { groupMs, slowestRule, slowestRuleMs } };
}

function collectFindings(
  produced: readonly HyperframeLintFinding[],
  seen: Set<string>,
  filePath: string | undefined,
  into: HyperframeLintFinding[],
): void {
  for (const finding of produced) {
    const dedupeKey = dedupeKeyFor(finding);
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    into.push(filePath ? { ...finding, file: finding.file ?? filePath } : finding);
  }
}

export async function lintHyperframeHtml(
  html: string,
  options: HyperframeLinterOptions = {},
): Promise<HyperframeLintResult> {
  const startedAt = performance.now();
  const refusal = htmlReadUnlikeBrowserFinding(html);
  if (refusal) {
    const finding = options.filePath ? { ...refusal, file: options.filePath } : refusal;
    return {
      ok: false,
      errorCount: 1,
      warningCount: 0,
      infoCount: 0,
      findings: [finding],
      timings: {
        totalMs: performance.now() - startedAt,
        groupMs: {},
        slowestRule: "",
        slowestRuleMs: 0,
      },
    };
  }
  const ctx = buildLintContext(html, options);
  const { findings: rawFindings, timings } = await runRules(ctx, options.filePath);
  const locate = rawFindings.length > 0 ? createSourceLocator(html) : null;
  const findings =
    rawFindings.length === 0
      ? []
      : rawFindings.map((finding) => {
          if (
            finding.line !== undefined ||
            finding.code === "shader_unbounded_cosine_pow" ||
            finding.code === "invalid_inline_script_syntax" ||
            finding.code === "non_deterministic_code" ||
            [
              "gsap_infinite_repeat",
              "gsap_repeat_ceil_overshoot",
              "gsap_repeat_floor_unclamped",
            ].includes(finding.code)
          )
            return finding;
          // External CSS has its own source coordinates; never attribute it to the HTML document.
          if (
            finding.snippet &&
            options.externalStyles?.some((style) =>
              style.content.replace(/\s+/g, " ").includes(finding.snippet!.replace(/\.\.\.$/, "")),
            )
          )
            return finding;
          return { ...finding, ...locate!(finding) };
        });

  const errorCount = findings.filter((f) => f.severity === "error").length;
  const warningCount = findings.filter((f) => f.severity === "warning").length;
  const infoCount = findings.filter((f) => f.severity === "info").length;

  return {
    ok: errorCount === 0,
    errorCount,
    warningCount,
    infoCount,
    findings,
    timings: { totalMs: performance.now() - startedAt, ...timings },
  };
}

// ── Async media URL accessibility checker ─────────────────────────────────

function extractMediaUrls(html: string): Array<{
  url: string;
  tagName: string;
  elementId?: string;
  snippet: string;
}> {
  const results: Array<{
    url: string;
    tagName: string;
    elementId?: string;
    snippet: string;
  }> = [];
  for (const { name: tagName, raw } of parseHtmlStructure(html).tags) {
    if (!/^(?:video|audio|img|source)$/.test(tagName)) continue;
    const src = readAttr(raw, "src");
    if (!src) continue;
    if (/^https?:\/\//i.test(src)) {
      results.push({
        url: src,
        tagName,
        elementId: readAttr(raw, "id") || undefined,
        snippet: truncateSnippet(raw) ?? "",
      });
    }
  }
  return results;
}

/**
 * Async lint pass: HEAD-checks every remote media URL in the HTML.
 * Returns findings for URLs that are unreachable (non-2xx status or network error).
 *
 * Call this after `lintHyperframeHtml()` and merge the findings.
 *
 * @param timeoutMs - per-request timeout (default 8000ms)
 */
export async function lintMediaUrls(
  html: string,
  options: { timeoutMs?: number } = {},
): Promise<HyperframeLintFinding[]> {
  const urls = extractMediaUrls(html);
  if (urls.length === 0) return [];

  const timeout = options.timeoutMs ?? 8000;
  const findings: HyperframeLintFinding[] = [];

  const seen = new Set<string>();
  const unique = urls.filter((u) => {
    if (seen.has(u.url)) return false;
    seen.add(u.url);
    return true;
  });

  const checks = unique.map(async ({ url, tagName, elementId, snippet }) => {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeout);
      const resp = await fetch(url, {
        method: "HEAD",
        signal: controller.signal,
        redirect: "follow",
      });
      clearTimeout(timer);
      if (!resp.ok) {
        findings.push({
          code: "inaccessible_media_url",
          severity: "error",
          message: `<${tagName}${elementId ? ` id="${elementId}"` : ""}> references a URL that returned HTTP ${resp.status}: ${url.slice(0, 100)}`,
          elementId,
          fixHint: "This URL is not accessible. Replace with a valid, reachable media URL.",
          snippet,
        });
      }
    } catch (err) {
      const reason = err instanceof Error ? err.name : "unknown";
      findings.push({
        code: "inaccessible_media_url",
        severity: "error",
        message: `<${tagName}${elementId ? ` id="${elementId}"` : ""}> references an unreachable URL (${reason}): ${url.slice(0, 100)}`,
        elementId,
        fixHint: "This URL is not accessible. Replace with a valid, reachable media URL.",
        snippet,
      });
    }
  });

  await Promise.all(checks);
  return findings;
}
