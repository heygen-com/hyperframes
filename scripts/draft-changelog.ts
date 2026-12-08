#!/usr/bin/env tsx

import { execFileSync } from "child_process";
import { mkdirSync, readFileSync, writeFileSync } from "fs";
import { join } from "path";
import { pathToFileURL } from "url";
import {
  CLI_SEMVER_PATTERN,
  parseVersionOptionArgument,
  validateCliDate,
  validateCliVersion,
  type InlineValueOption,
} from "./cli-options.ts";
import { releaseVersionOf, skipsChangelog } from "./changelog-skip.mjs";
import { commitsSinceLastRelease, unlistedCommits } from "./ci/release-only-diff.mjs";
import {
  CHANGELOG_REVIEW_TODO,
  CHANGELOG_STYLE_NOTE,
  compareSemver,
  tagReachableFrom,
} from "./set-version.ts";

/**
 * The generator only ever produces mechanical bullets from commit subjects. The
 * human-written summary is the one place it controls the *shape* of the prose,
 * so the placeholder carries the writing bar rather than a bare TODO.
 */
const REVIEW_SUMMARY_BLOCK = [CHANGELOG_REVIEW_TODO, CHANGELOG_STYLE_NOTE].join("\n");

const ROOT = join(import.meta.dirname, "..");
const REPO_URL = "https://github.com/heygen-com/hyperframes";
const DOCS_MARKER =
  "{/* New release entries are prepended by `bun run changelog:draft <version> --write`. */}";

const CATEGORY_ORDER = [
  "Breaking Changes",
  "Features",
  "Fixes",
  "Performance",
  "Docs & Examples",
  "Catalog",
  "Internal",
  "Other Changes",
];

type Options = {
  version: string;
  from?: string;
  to?: string;
  date: string;
  write: boolean;
  force: boolean;
};

export type RawCommit = {
  sha: string;
  shortSha: string;
  author: string;
  subject: string;
};

export type ParsedCommit = RawCommit & {
  type: string;
  scope?: string;
  summary: string;
  breaking: boolean;
  category: string;
  prNumber?: string;
};

type DraftOutput = {
  releaseNotes: string;
  docsUpdate: string;
  base: Baseline;
};

type MutableOptions = Omit<Options, "version"> & {
  version?: string;
};

type ValueOptionKey = "from" | "to" | "date";
type BooleanOptionKey = "write" | "force";
type ParsedSubject = Pick<ParsedCommit, "type" | "scope" | "summary" | "breaking">;

const VALUE_OPTIONS = new Map<string, ValueOptionKey>([
  ["--from", "from"],
  ["--to", "to"],
  ["--date", "date"],
]);

const BOOLEAN_OPTIONS = new Map<string, BooleanOptionKey>([
  ["--write", "write"],
  ["--force", "force"],
]);

const INLINE_VALUE_OPTIONS = [
  { prefix: "--from=", key: "from" },
  { prefix: "--to=", key: "to" },
  { prefix: "--date=", key: "date" },
] satisfies Array<InlineValueOption<ValueOptionKey>>;

const TYPE_CATEGORIES = new Map([
  ["feat", "Features"],
  ["fix", "Fixes"],
  ["perf", "Performance"],
]);

const INTERNAL_TYPES = new Set(["build", "chore", "ci", "refactor", "test"]);

function main() {
  const options = parseArgs(process.argv.slice(2));
  const draft = createDraft(options);
  outputDraft(options, draft);
}

function createDraft(options: Options): DraftOutput {
  const versionTag = `v${options.version}`;
  const to = options.to ?? (tagExists(versionTag) ? versionTag : fetchDraftHead());
  const base = options.from
    ? { ref: options.from, label: options.from }
    : resolvePreviousTag(versionTag, to, options.version);
  assertHasCommit(base.ref);
  const commits = getCommits(base.ref, to).filter((commit) => !shouldSkipCommit(commit));
  const parsedCommits = commits.map(parseCommit);

  const releaseNotes = renderReleaseNotes(options.version, options.date, base.label, parsedCommits);
  const docsUpdate = renderDocsUpdate(options.version, options.date, base.label, parsedCommits);

  return { releaseNotes, docsUpdate, base };
}

function outputDraft(options: Options, draft: DraftOutput) {
  if (!options.write) {
    console.log(draft.releaseNotes);
    console.log("\n--- Mintlify update block ---\n");
    console.log(draft.docsUpdate);
    console.log(
      "\nRun with --write to create the release file and prepend the docs changelog entry.",
    );
    return;
  }

  writeReleaseNotes(options.version, draft.releaseNotes, options.force);
  prependDocsUpdate(options.version, draft.docsUpdate);
  backfillRelease(draft.base);
}

/** The commits in the release at `releaseRef` that `notes` does not link: merged after its notes were cut. */
export function lateCommits(releaseRef: string, notes: string): RawCommit[] {
  return unlistedCommits(commitsSinceLastRelease(`${releaseRef}^1`), notes).map(
    ({ sha, subject }: { sha: string; subject: string }) => ({
      sha,
      shortSha: sha.slice(0, 10),
      author: "",
      subject,
    }),
  );
}

export function alsoInThisRelease(
  late: RawCommit[],
  renderBullet: (commit: ParsedCommit) => string,
) {
  return `## Also in this release\n\n${late.map((commit) => renderBullet(parseCommit(commit))).join("\n")}`;
}

/** `changelog` with `section` at the end of the v`version` entry, above its commit-range link. */
export function withSectionInEntry(changelog: string, version: string, section: string) {
  const start = changelog.indexOf(`label="HyperFrames v${version}"`);
  if (start < 0) return changelog;
  const end = changelog.indexOf("</Update>", start);
  const range = changelog.indexOf("[View the full commit range]", start);
  const at = range >= 0 && range < end ? range : end;
  return `${changelog.slice(0, at)}${section}\n\n${changelog.slice(at)}`;
}

function backfillRelease(base: Baseline) {
  const version = base.label.replace(/^v/, "");
  const notesPath = join(ROOT, "releases", `v${version}.md`);
  let notes: string;
  try {
    notes = readFileSync(notesPath, "utf-8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  const late = lateCommits(base.ref, notes);
  if (late.length === 0) return;
  writeFileSync(
    notesPath,
    `${notes.trimEnd()}\n\n${alsoInThisRelease(late, renderCommitBullet)}\n`,
  );
  const changelogPath = join(ROOT, "docs", "changelog.mdx");
  const changelog = readFileSync(changelogPath, "utf-8");
  writeFileSync(
    changelogPath,
    withSectionInEntry(changelog, version, alsoInThisRelease(late, renderMdxCommitBullet)),
  );
  console.log(
    `Added ${late.length} commit(s) merged after the v${version} cut to its notes and changelog entry`,
  );
}

export function parseArgs(args: string[]): Options {
  const parsed = createDefaultOptions();

  for (let index = 0; index < args.length; index += 1) {
    index = parseArgument(args, index, parsed);
  }

  return finalizeOptions(parsed);
}

function createDefaultOptions(): MutableOptions {
  return {
    date: new Date().toISOString().slice(0, 10),
    write: false,
    force: false,
  };
}

function parseArgument(args: string[], index: number, parsed: MutableOptions) {
  return parseVersionOptionArgument(args, index, parsed, {
    inlineValueOptions: INLINE_VALUE_OPTIONS,
    valueOptions: VALUE_OPTIONS,
    booleanOptions: BOOLEAN_OPTIONS,
    printUsage,
    fail,
  });
}

function finalizeOptions(parsed: MutableOptions): Options {
  if (!parsed.version) {
    printUsage();
    process.exit(1);
  }

  validateCliVersion(parsed.version, CLI_SEMVER_PATTERN, fail);
  validateCliDate(parsed.date, fail);

  return {
    version: parsed.version,
    from: parsed.from,
    to: parsed.to,
    date: parsed.date,
    write: parsed.write,
    force: parsed.force,
  };
}

function printUsage() {
  console.log(`Usage:
  bun run changelog:draft <version> [--write] [--force] [--from <ref>] [--to <ref>] [--date YYYY-MM-DD]

Examples:
  bun run changelog:draft 0.6.53
  bun run changelog:draft 0.6.53 --write
  bun run changelog:draft 0.6.53 --from v0.6.52 --to HEAD --write
`);
}

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

function git(args: string[]) {
  return execFileSync("git", args, {
    cwd: ROOT,
    encoding: "utf-8",
  }).trim();
}

/** The remote's main as of now: a stale checkout would otherwise leave out what merged since it was last pulled. */
function fetchDraftHead() {
  git(["fetch", "origin", "main", "--tags", "--force"]);
  console.error(`Drafting from origin/main at ${git(["rev-parse", "--short=9", "origin/main"])}`);
  return "origin/main";
}

function assertHasCommit(ref: string) {
  try {
    git(["cat-file", "-e", `${ref}^{commit}`]);
  } catch {
    fail(`This clone has no objects for ${ref}, so the draft would list the wrong commits.`);
  }
}

function tagExists(tag: string) {
  try {
    git(["rev-parse", "--verify", "--quiet", `refs/tags/${tag}`]);
    return true;
  } catch {
    return false;
  }
}

function resolvePreviousTag(versionTag: string, to: string, version: string): Baseline {
  const ref = tagExists(versionTag) ? `${versionTag}^` : to;
  let tag: string;
  try {
    tag = git(["describe", "--tags", "--abbrev=0", "--match", "v[0-9]*", ref]);
  } catch {
    fail("Could not resolve the previous release tag. Pass --from <tag> explicitly.");
  }
  const log = git(["log", "--format=%H%x09%s", `${tag}..${ref}`]).split("\n");
  const base = baselineAfter(tag, log, version);
  // Only guards an auto-resolved baseline; an explicit --from never reaches here.
  assertNoSkippedTags(base, version, ref);
  return base;
}

export type Baseline = { ref: string; label: string };

/** The newest release commit below `version` in `log` (`%H<TAB>%s`, newest first), else `tag`: Publish tags a
 * release only once it is on npm, so a merged release waiting there has no tag yet. */
export function baselineAfter(tag: string, log: string[], version: string): Baseline {
  for (const line of log) {
    const [sha = "", subject = ""] = line.split("\t");
    const released = releaseVersionOf(subject);
    if (sha && released && compareSemver(released, version) < 0)
      return { ref: sha, label: `v${released}` };
  }
  return { ref: tag, label: tag };
}

/**
 * Stable tags that belong between `from` and the release being drafted.
 *
 * `git describe` only ever returns a tag *reachable* from its argument, so a
 * tag in this range means describe could not reach it and silently fell back
 * to an older baseline. That happens when a local tag points at a commit that
 * is not in this history: `release:prepare` creates `vX.Y.Z` locally at the
 * branch commit, then the publish workflow creates the same tag at the merge
 * SHA, and after a squash merge those differ. `git fetch --tags` will not move
 * a tag that already exists locally, so the stale one survives and the next
 * draft re-lists every commit of the release it skipped.
 */
export function findSkippedReleaseTags(
  stableVersions: string[],
  from: string,
  version: string,
): string[] {
  const fromVersion = from.replace(/^v/, "");
  return stableVersions
    .filter((tag) => compareSemver(tag, fromVersion) > 0 && compareSemver(tag, version) < 0)
    .sort(compareSemver);
}

/** Stable `vX.Y.Z` tags in this worktree; prereleases carry a `-` and are excluded. */
function listStableTags(): string[] {
  try {
    return git(["tag", "--list", "v[0-9]*"])
      .split("\n")
      .filter((tag) => tag && !tag.includes("-"))
      .map((tag) => tag.replace(/^v/, ""));
  } catch {
    return [];
  }
}

/** Versions of the `chore: release vX.Y.Z` commits in `subjects`, tagged here or not. */
export function releaseVersionsInSubjects(subjects: string[]): string[] {
  return subjects.flatMap((subject) => releaseVersionOf(subject) ?? []);
}

/** Releases whose commit is in `from..ref`, so a clone without their tags still sees them. */
function listReleasedVersions(from: string, ref: string): string[] {
  return releaseVersionsInSubjects(git(["log", "--format=%s", `${from}..${ref}`]).split("\n"));
}

function assertNoSkippedTags(base: Baseline, version: string, ref: string) {
  // A local tag off this history (an abandoned cut) was never released here.
  const tags = listStableTags().filter((tag) => tagReachableFrom(tag, ref));
  const known = [...new Set([...tags, ...listReleasedVersions(base.ref, ref)])];
  const skipped = findSkippedReleaseTags(known, base.label, version);
  if (skipped.length === 0) return;
  const names = skipped.map((tag) => `v${tag}`).join(", ");
  fail(
    `Baseline v${base.label.replace(/^v/, "")} skips ${names} — released in this history, but the tag is stale or missing here.\n` +
      "The draft would re-list work that already shipped.\n\n" +
      "  git fetch origin --tags --force\n\n" +
      "Then re-run. Pass --from <tag> to override when the baseline is deliberate.",
  );
}

function getCommits(from: string, to: string): RawCommit[] {
  const output = git(["log", "--format=%H%x09%h%x09%an%x09%s", "--no-merges", `${from}..${to}`]);
  if (!output) {
    return [];
  }

  return output.split("\n").map((line) => {
    const [sha = "", shortSha = "", author = "", ...subjectParts] = line.split("\t");
    return {
      sha,
      shortSha,
      author,
      subject: subjectParts.join("\t"),
    };
  });
}

export function shouldSkipCommit(commit: RawCommit) {
  return skipsChangelog(commit.subject);
}

export function parseCommit(commit: RawCommit): ParsedCommit {
  const prNumber = extractPrNumber(commit.subject);
  const subjectWithoutPr = commit.subject.replace(/\s+\(#\d+\)$/, "");
  const parsedSubject = parseConventionalSubject(subjectWithoutPr);
  const category = categorizeCommit(parsedSubject);

  return {
    ...commit,
    ...parsedSubject,
    category,
    prNumber,
  };
}

export function parseConventionalSubject(subject: string): ParsedSubject {
  const match = /^([a-z]+)(?:\(([^)]+)\))?(!)?:\s+(.+)$/.exec(subject);
  if (!match) {
    return {
      type: "other",
      summary: subject,
      breaking: false,
    };
  }

  const [, type = "other", scope, breaking, summary = subject] = match;
  return { type, scope, summary, breaking: breaking === "!" };
}

function extractPrNumber(subject: string) {
  return /\(#(\d+)\)$/.exec(subject)?.[1];
}

export function categorizeCommit(subject: ParsedSubject) {
  if (subject.breaking) {
    return "Breaking Changes";
  }

  if (isCatalogChange(subject)) {
    return "Catalog";
  }

  return knownCategoryFor(subject) ?? "Other Changes";
}

function isCatalogChange(subject: ParsedSubject) {
  const normalizedScope = subject.scope?.toLowerCase() ?? "";
  const normalizedSummary = subject.summary.toLowerCase();
  return (
    ["catalog", "registry"].includes(normalizedScope) || /catalog|registry/.test(normalizedSummary)
  );
}

function knownCategoryFor(subject: ParsedSubject) {
  return (
    TYPE_CATEGORIES.get(subject.type) ??
    docsCategoryFor(subject) ??
    internalCategoryFor(subject.type)
  );
}

function docsCategoryFor(subject: ParsedSubject) {
  return isDocsChange(subject) ? "Docs & Examples" : undefined;
}

function isDocsChange(subject: ParsedSubject) {
  const normalizedFields = [subject.type, subject.scope?.toLowerCase()];
  return normalizedFields.includes("docs") || subject.summary.toLowerCase().includes("example");
}

function internalCategoryFor(type: string) {
  return INTERNAL_TYPES.has(type) ? "Internal" : undefined;
}

function renderReleaseNotes(version: string, date: string, from: string, commits: ParsedCommit[]) {
  const sections = renderSections(commits, renderCommitBullet);
  const compareUrl = `${REPO_URL}/compare/${from}...v${version}`;

  return [
    `# HyperFrames v${version}`,
    "",
    `Released on ${date}.`,
    "",
    REVIEW_SUMMARY_BLOCK,
    "",
    sections,
    "",
    "## Full changelog",
    "",
    compareUrl,
  ].join("\n");
}

function renderDocsUpdate(version: string, date: string, from: string, commits: ParsedCommit[]) {
  const sections = renderSections(commits, renderMdxCommitBullet);
  const compareUrl = `${REPO_URL}/compare/${from}...v${version}`;
  const tags = renderTags(commits);

  return [
    "<Update",
    `  label="HyperFrames v${version}"`,
    `  description="Released - ${date}"`,
    `  tags={${renderTagsLiteral(tags)}}`,
    ">",
    REVIEW_SUMMARY_BLOCK,
    "",
    sections,
    "",
    `[View the full commit range](${compareUrl}).`,
    "</Update>",
  ].join("\n");
}

function renderSections(commits: ParsedCommit[], renderBullet: (commit: ParsedCommit) => string) {
  if (commits.length === 0) {
    return "No notable changes were found in the selected commit range.";
  }

  return CATEGORY_ORDER.flatMap((category) => {
    const commitsInCategory = commits.filter((commit) => commit.category === category);
    if (commitsInCategory.length === 0) {
      return [];
    }

    return [`## ${category}`, "", ...commitsInCategory.map(renderBullet), ""];
  })
    .join("\n")
    .trim();
}

export function renderCommitBullet(commit: ParsedCommit) {
  const scope = commit.scope ? `**${formatScope(commit.scope)}:** ` : "";
  const links = [`[${commit.shortSha}](${REPO_URL}/commit/${commit.sha})`];
  if (commit.prNumber) {
    links.push(`[#${commit.prNumber}](${REPO_URL}/pull/${commit.prNumber})`);
  }

  return `- ${scope}${capitalize(commit.summary)} (${links.join(", ")}).`;
}

export function renderMdxCommitBullet(commit: ParsedCommit) {
  const scope = commit.scope ? `**${escapeForMdx(formatScope(commit.scope))}:** ` : "";
  const links = [`[${commit.shortSha}](${REPO_URL}/commit/${commit.sha})`];
  if (commit.prNumber) {
    links.push(`[#${commit.prNumber}](${REPO_URL}/pull/${commit.prNumber})`);
  }

  return `- ${scope}${escapeForMdx(capitalize(commit.summary))} (${links.join(", ")}).`;
}

export function renderTags(commits: ParsedCommit[]) {
  return [
    "Release",
    ...uniqueScopeTags(commits)
      .filter((tag) => tag.toLowerCase() !== "release")
      .slice(0, 3),
  ];
}

function uniqueScopeTags(commits: ParsedCommit[]) {
  return Array.from(new Set(commits.flatMap(scopeTagsForCommit)));
}

function scopeTagsForCommit(commit: ParsedCommit) {
  return commit.scope ? [formatScope(commit.scope)] : [];
}

export function formatScope(scope: string) {
  const knownScopes = new Map([
    ["api", "API"],
    ["aws", "AWS"],
    ["aws-lambda", "AWS Lambda"],
    ["cli", "CLI"],
    ["core", "Core"],
    ["docs", "Docs"],
    ["engine", "Engine"],
    ["ffmpeg", "FFmpeg"],
    ["producer", "Producer"],
    ["readme", "README"],
    ["studio", "Studio"],
  ]);

  const known = knownScopes.get(scope.toLowerCase());
  if (known) {
    return known;
  }

  return scope
    .split(/[-_]/)
    .map((part) => capitalize(part))
    .join(" ");
}

function capitalize(value: string) {
  if (!value) {
    return value;
  }
  return value.charAt(0).toUpperCase() + value.slice(1);
}

function renderTagsLiteral(tags: string[]) {
  return `[${tags.map((tag) => JSON.stringify(tag)).join(", ")}]`;
}

export function escapeForMdx(text: string) {
  return text
    .replace(/\\/g, "\\\\")
    .replace(/</g, "\\<")
    .replace(/>/g, "\\>")
    .replace(/\{/g, "\\{")
    .replace(/\}/g, "\\}");
}

function writeReleaseNotes(version: string, releaseNotes: string, force: boolean) {
  const releasesDir = join(ROOT, "releases");
  const releasePath = join(releasesDir, `v${version}.md`);
  mkdirSync(releasesDir, { recursive: true });

  // Use an exclusive-write flag rather than a separate existsSync check so the
  // "already exists" guard is atomic with the write (no TOCTOU race).
  // EEXIST is only reachable when force is false (the "wx" flag); with force the
  // "w" flag overwrites and never throws it, so no separate force check is needed.
  try {
    writeFileSync(releasePath, `${releaseNotes}\n`, { flag: force ? "w" : "wx" });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      console.log(
        `${releasePath} already exists; leaving it unchanged. Pass --force to overwrite it.`,
      );
      return;
    }
    throw error;
  }
  console.log(`Wrote ${releasePath}`);
}

function prependDocsUpdate(version: string, docsUpdate: string) {
  const changelogPath = join(ROOT, "docs", "changelog.mdx");
  const changelog = readFileSync(changelogPath, "utf-8");

  if (changelog.includes(`label="HyperFrames v${version}"`)) {
    console.log(`docs/changelog.mdx already has a v${version} entry; leaving it unchanged.`);
    return;
  }

  if (!changelog.includes(DOCS_MARKER)) {
    fail(`Could not find insertion marker in ${changelogPath}`);
  }

  const updated = changelog.replace(DOCS_MARKER, `${DOCS_MARKER}\n\n${docsUpdate}`);
  writeFileSync(changelogPath, updated);
  console.log(`Prepended v${version} to ${changelogPath}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
