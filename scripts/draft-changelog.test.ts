import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  baselineAfter,
  escapeForMdx,
  findSkippedReleaseTags,
  releaseVersionsInSubjects,
  parseArgs,
  parseCommit,
  renderCommitBullet,
  renderMdxCommitBullet,
  renderTags,
  shouldSkipCommit,
  type RawCommit,
} from "./draft-changelog.ts";

const REPO_URL = "https://github.com/heygen-com/hyperframes";

function commit(subject: string): RawCommit {
  return {
    sha: "1234567890abcdef1234567890abcdef12345678",
    shortSha: "1234567",
    author: "Test Author",
    subject,
  };
}

describe("draft changelog arguments", () => {
  it("parses positional, value, inline, and boolean options", () => {
    assert.deepEqual(
      parseArgs([
        "v1.2.3",
        "--from",
        "v1.2.2",
        "--to=HEAD",
        "--date",
        "2026-06-02",
        "--write",
        "--force",
      ]),
      {
        version: "1.2.3",
        from: "v1.2.2",
        to: "HEAD",
        date: "2026-06-02",
        write: true,
        force: true,
      },
    );
  });
});

describe("draft changelog commit parsing", () => {
  it("categorizes conventional commit types", () => {
    assert.equal(parseCommit(commit("feat: add timeline markers")).category, "Features");
    assert.equal(parseCommit(commit("fix: repair audio sync")).category, "Fixes");
    assert.equal(parseCommit(commit("perf: reduce render startup")).category, "Performance");
    assert.equal(parseCommit(commit("docs: update quickstart")).category, "Docs & Examples");
    assert.equal(parseCommit(commit("test: cover frame capture")).category, "Internal");
    assert.equal(parseCommit(commit("move the preview panel")).category, "Other Changes");
  });

  it("detects catalog changes from scope or summary", () => {
    assert.equal(parseCommit(commit("feat(catalog): add kinetic title")).category, "Catalog");
    assert.equal(parseCommit(commit("fix: repair registry preview metadata")).category, "Catalog");
  });

  it("lets breaking changes override the normal category", () => {
    const parsed = parseCommit(commit("fix(cli)!: remove legacy render flag"));

    assert.equal(parsed.breaking, true);
    assert.equal(parsed.category, "Breaking Changes");
  });

  it("skips release, bump, and explicit skip commits", () => {
    assert.equal(shouldSkipCommit(commit("chore: release v1.2.3")), true);
    assert.equal(shouldSkipCommit(commit("chore: bump version to v1.2.3")), true);
    assert.equal(shouldSkipCommit(commit("fix: internal cleanup [skip changelog]")), true);
    assert.equal(shouldSkipCommit(commit("fix: real user-facing bug")), false);
  });
});

describe("draft changelog rendering", () => {
  it("renders commit bullets with scope and pull request links", () => {
    const parsed = parseCommit(commit("feat(cli): add render hints (#42)"));

    assert.equal(
      renderCommitBullet(parsed),
      `- **CLI:** Add render hints ([1234567](${REPO_URL}/commit/1234567890abcdef1234567890abcdef12345678), [#42](${REPO_URL}/pull/42)).`,
    );
  });

  it("renders commit bullets without scope or pull request links", () => {
    const parsed = parseCommit(commit("fix: repair playback"));

    assert.equal(
      renderCommitBullet(parsed),
      `- Repair playback ([1234567](${REPO_URL}/commit/1234567890abcdef1234567890abcdef12345678)).`,
    );
  });

  it("escapes MDX-sensitive characters only in docs bullets", () => {
    const parsed = parseCommit(commit("feat(docs): support <Update> blocks with {tags} (#7)"));

    assert.equal(
      escapeForMdx("\\<Update>{tags}</Update>"),
      "\\\\\\<Update\\>\\{tags\\}\\</Update\\>",
    );
    assert.ok(
      renderMdxCommitBullet(parsed).includes("Support \\<Update\\> blocks with \\{tags\\}"),
    );
    assert.ok(renderCommitBullet(parsed).includes("Support <Update> blocks with {tags}"));
  });
});

describe("skipped release tags", () => {
  const TAGS = ["0.8.49", "0.8.50", "0.8.51"];

  it("names a tag the baseline skipped", () => {
    // The v0.8.52 cut: a stale local v0.8.51 was unreachable, so describe fell
    // back to v0.8.50 and the draft re-listed ~100 already-released commits.
    assert.deepEqual(findSkippedReleaseTags(TAGS, "v0.8.50", "0.8.52"), ["0.8.51"]);
  });

  it("passes when the baseline is the immediately preceding release", () => {
    assert.deepEqual(findSkippedReleaseTags(TAGS, "v0.8.51", "0.8.52"), []);
  });

  it("excludes the baseline and the release being drafted", () => {
    // Both ends are exclusive: v0.8.50 is the baseline and v0.8.51 is the
    // release, so neither counts as skipped.
    assert.deepEqual(findSkippedReleaseTags(TAGS, "v0.8.50", "0.8.51"), []);
  });

  it("reports every skipped release in ascending order", () => {
    assert.deepEqual(findSkippedReleaseTags(TAGS, "v0.8.48", "0.8.52"), [
      "0.8.49",
      "0.8.50",
      "0.8.51",
    ]);
  });

  it("compares numerically, not lexically", () => {
    // "0.8.9" > "0.8.10" as strings; a string sort would miss this entirely.
    assert.deepEqual(findSkippedReleaseTags(["0.8.9", "0.8.10"], "v0.8.8", "0.8.11"), [
      "0.8.9",
      "0.8.10",
    ]);
  });

  it("accepts a baseline with or without the v prefix", () => {
    assert.deepEqual(findSkippedReleaseTags(TAGS, "0.8.50", "0.8.52"), ["0.8.51"]);
  });
});

describe("releases found by their commit", () => {
  it("reads the version of each release commit, squash-merge suffix or not", () => {
    assert.deepEqual(
      releaseVersionsInSubjects([
        "fix(core): a change (#1)",
        "chore: release v0.9.37 (#7578)",
        "chore: release v0.9.36",
        "chore: release v0.9.35-alpha.1",
      ]),
      ["0.9.37", "0.9.36"],
    );
  });

  it("names a release whose tag this clone never fetched", () => {
    // The v0.9.38 cut: tags v0.9.32 to v0.9.37 were missing, so describe chose v0.9.31.
    const released = releaseVersionsInSubjects(["chore: release v0.9.37 (#7578)"]);
    assert.deepEqual(findSkippedReleaseTags(["0.9.31", ...released], "v0.9.31", "0.9.38"), [
      "0.9.37",
    ]);
  });
});

describe("the baseline after the last tag", () => {
  it("is the newest release commit below the version, named by its version, when its tag is missing", () => {
    const log = [
      "c3\tfix(core): a later fix (#3)",
      "c2\tchore: release v0.10.5 (#2)",
      "c1\tchore: release v0.10.4",
    ];
    assert.deepEqual(baselineAfter("v0.10.3", log, "0.10.6"), { ref: "c2", label: "v0.10.5" });
  });

  it("is the tag when no release commit follows it, or only the version being drafted does", () => {
    assert.deepEqual(baselineAfter("v0.10.4", ["c1\tfix: a fix (#1)"], "0.10.5"), {
      ref: "v0.10.4",
      label: "v0.10.4",
    });
    assert.deepEqual(baselineAfter("v0.10.4", ["c2\tchore: release v0.10.5 (#2)"], "0.10.5"), {
      ref: "v0.10.4",
      label: "v0.10.4",
    });
  });
});

describe("release tags", () => {
  it("names Release once, even when a commit is scoped to the release itself", () => {
    const commits = [
      "fix(studio-server): inject page tags (#1)",
      "docs(release): list the changes v1.2.3 also shipped (#2)",
      "fix(core): wait for a loading video (#3)",
      "fix(studio): open at Fit (#4)",
    ].map((subject) => parseCommit(commit(subject)));

    assert.deepEqual(renderTags(commits), ["Release", "Studio Server", "Core", "Studio"]);
  });

  it("names Release once whatever the case of the release scope", () => {
    const commits = [
      "chore(RELEASE): cut v1.2.3 (#5)",
      "fix(core): wait for a loading video (#6)",
    ].map((subject) => parseCommit(commit(subject)));

    assert.deepEqual(renderTags(commits), ["Release", "Core"]);
  });
});

describe("drafting from a checkout that is behind", () => {
  const git = (cwd: string, ...args: string[]) =>
    execFileSync(
      "git",
      [
        "-c",
        "user.name=t",
        "-c",
        "user.email=t@t",
        "-c",
        "tag.gpgSign=false",
        "-c",
        "commit.gpgSign=false",
        ...args,
      ],
      {
        cwd,
        encoding: "utf-8",
      },
    ).trim();
  const land = (cwd: string, subject: string) => {
    writeFileSync(join(cwd, "file.txt"), subject);
    git(cwd, "add", ".");
    git(cwd, "commit", "-m", subject);
  };

  it("lists what merged on the remote since the checkout was last pulled", () => {
    const dir = mkdtempSync(join(tmpdir(), "draft-changelog-"));
    try {
      const origin = join(dir, "origin.git");
      const author = join(dir, "author");
      const stale = join(dir, "stale");
      git(dir, "init", "--bare", "-b", "main", origin);
      git(dir, "clone", origin, author);
      land(author, "chore: start");
      git(author, "tag", "v0.0.1");
      land(author, "feat: already pulled");
      git(author, "push", "origin", "main", "--tags");
      git(dir, "clone", origin, stale);
      land(author, "fix: merged after the pull");
      git(author, "push", "origin", "main");
      cpSync(join(import.meta.dirname, "."), join(stale, "scripts"), { recursive: true });
      writeFileSync(join(stale, "package.json"), '{"type":"module"}');

      const run = execFileSync(
        process.execPath,
        ["--import", import.meta.resolve("tsx"), "scripts/draft-changelog.ts", "0.0.2"],
        { cwd: stale, encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] },
      );
      assert.match(run, /merged after the pull/i);
      assert.match(run, /already pulled/i);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it("starts after a merged release whose tag is not published yet", () => {
    const dir = mkdtempSync(join(tmpdir(), "draft-changelog-"));
    try {
      const repo = join(dir, "repo");
      git(dir, "init", "-b", "main", repo);
      land(repo, "chore: start");
      git(repo, "tag", "v0.0.1");
      land(repo, "feat: shipped in the untagged release");
      land(repo, "chore: release v0.0.2 (#2)");
      land(repo, "fix: merged after that release");
      cpSync(join(import.meta.dirname, "."), join(repo, "scripts"), { recursive: true });
      writeFileSync(join(repo, "package.json"), '{"type":"module"}');

      const run = execFileSync(
        process.execPath,
        [
          "--import",
          import.meta.resolve("tsx"),
          "scripts/draft-changelog.ts",
          "0.0.3",
          "--to",
          "HEAD",
        ],
        { cwd: repo, encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] },
      );
      assert.match(run, /merged after that release/i);
      assert.doesNotMatch(run, /shipped in the untagged release/i);
      assert.match(run, /compare\/v0\.0\.2\.\.\.v0\.0\.3/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it("ignores a local tag from an abandoned cut that never reached main", () => {
    const dir = mkdtempSync(join(tmpdir(), "draft-changelog-"));
    try {
      const repo = join(dir, "repo");
      git(dir, "init", "-b", "main", repo);
      land(repo, "chore: start");
      git(repo, "tag", "v0.0.1");
      land(repo, "feat: merged before the cut");
      git(repo, "switch", "-c", "release/v0.0.2");
      land(repo, "chore: release v0.0.2");
      git(repo, "tag", "v0.0.2");
      git(repo, "switch", "main");
      land(repo, "fix: merged after the cut was dropped");
      cpSync(join(import.meta.dirname, "."), join(repo, "scripts"), { recursive: true });
      writeFileSync(join(repo, "package.json"), '{"type":"module"}');

      const run = execFileSync(
        process.execPath,
        [
          "--import",
          import.meta.resolve("tsx"),
          "scripts/draft-changelog.ts",
          "0.0.3",
          "--to",
          "HEAD",
        ],
        { cwd: repo, encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] },
      );
      assert.match(run, /merged before the cut/i);
      assert.match(run, /merged after the cut was dropped/i);
      assert.match(run, /compare\/v0\.0\.1\.\.\.v0\.0\.3/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  // fails without the fix: a commit merged after a release's cut shipped in it but was never in its notes.
  it("adds the commits merged after the last release's cut to that release's notes and changelog entry", () => {
    const dir = mkdtempSync(join(tmpdir(), "draft-changelog-"));
    try {
      const repo = join(dir, "repo");
      git(dir, "init", "-b", "main", repo);
      land(repo, "chore: release v0.0.1 (#0)");
      git(repo, "tag", "v0.0.1");
      land(repo, "feat: listed in the notes (#1)");
      const listed = git(repo, "rev-parse", "HEAD");
      land(repo, "fix(core): merged after the cut (#2)");
      const late = git(repo, "rev-parse", "HEAD");
      const notes = `# HyperFrames v0.0.2\n\nSummary.\n\n## Features\n\n- listed ([x](/commit/${listed}))\n`;
      const entry = (body: string) =>
        `<Update\n  label="HyperFrames v0.0.2"\n>\n${body}\n\n[View the full commit range](https://x/compare/v0.0.1...v0.0.2).\n</Update>\n`;
      const marker =
        "{/* New release entries are prepended by `bun run changelog:draft <version> --write`. */}";
      mkdirSync(join(repo, "releases"));
      mkdirSync(join(repo, "docs"));
      writeFileSync(join(repo, "releases", "v0.0.2.md"), notes);
      writeFileSync(join(repo, "docs", "changelog.mdx"), `${marker}\n\n${entry("Summary.")}`);
      git(repo, "add", ".");
      git(repo, "commit", "-m", "chore: release v0.0.2 (#3)");
      git(repo, "tag", "v0.0.2");
      land(repo, "feat: for the next release (#4)");
      cpSync(join(import.meta.dirname, "."), join(repo, "scripts"), { recursive: true });
      writeFileSync(join(repo, "package.json"), '{"type":"module"}');
      const draft = () =>
        execFileSync(
          process.execPath,
          [
            "--import",
            import.meta.resolve("tsx"),
            "scripts/draft-changelog.ts",
            "0.0.3",
            "--to",
            "HEAD",
            "--write",
            "--date",
            "2026-12-08",
          ],
          { cwd: repo, encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] },
        );

      draft();
      const previous = readFileSync(join(repo, "releases", "v0.0.2.md"), "utf-8");
      assert.ok(previous.startsWith(notes.trimEnd()), "the reviewed notes stay as written");
      assert.match(
        previous,
        /\n## Also in this release\n\n- \*\*Core:\*\* Merged after the cut \(/,
      );
      assert.ok(previous.includes(`/commit/${late})`));
      const changelog = readFileSync(join(repo, "docs", "changelog.mdx"), "utf-8");
      const old = changelog.slice(changelog.indexOf('label="HyperFrames v0.0.2"'));
      assert.match(
        old,
        /## Also in this release\n\n- \*\*Core:\*\* Merged after the cut[^\n]*\n\n\[View the full commit range\]/,
      );
      const next = readFileSync(join(repo, "releases", "v0.0.3.md"), "utf-8");
      assert.match(next, /For the next release/);
      assert.ok(!next.includes(late), "the late commit is credited to the release it shipped in");

      draft();
      assert.equal(
        readFileSync(join(repo, "releases", "v0.0.2.md"), "utf-8"),
        previous,
        "once only",
      );
      assert.equal(readFileSync(join(repo, "docs", "changelog.mdx"), "utf-8"), changelog);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it("drafts as before when the last release has no notes file to add to", () => {
    const dir = mkdtempSync(join(tmpdir(), "draft-changelog-"));
    try {
      const repo = join(dir, "repo");
      git(dir, "init", "-b", "main", repo);
      land(repo, "chore: release v0.0.1 (#0)");
      git(repo, "tag", "v0.0.1");
      land(repo, "fix: merged after the cut (#1)");
      land(repo, "chore: release v0.0.2 (#2)");
      git(repo, "tag", "v0.0.2");
      land(repo, "feat: for the next release (#3)");
      mkdirSync(join(repo, "docs"));
      writeFileSync(
        join(repo, "docs", "changelog.mdx"),
        "{/* New release entries are prepended by `bun run changelog:draft <version> --write`. */}\n",
      );
      cpSync(join(import.meta.dirname, "."), join(repo, "scripts"), { recursive: true });
      writeFileSync(join(repo, "package.json"), '{"type":"module"}');

      execFileSync(
        process.execPath,
        [
          "--import",
          import.meta.resolve("tsx"),
          "scripts/draft-changelog.ts",
          "0.0.3",
          "--to",
          "HEAD",
          "--write",
        ],
        { cwd: repo, encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] },
      );
      assert.match(
        readFileSync(join(repo, "releases", "v0.0.3.md"), "utf-8"),
        /For the next release/,
      );
      assert.throws(() => readFileSync(join(repo, "releases", "v0.0.2.md")), { code: "ENOENT" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
