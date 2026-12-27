import { registryEnv } from "../test-published-versions.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { parse } from "yaml";
import { classify } from "./release-only-diff.mjs";

const SCRIPT = new URL("./release-only-diff.mjs", import.meta.url).pathname;
const manifest = (version, extra = {}) =>
  `${JSON.stringify({ name: "p", version, dependencies: { a: "1" }, ...extra }, null, 2)}\n`;
const NOTES = (v, body = "Faster renders.") => `# HyperFrames v${v}\n\n${body}\n\n## Fixes\n`;
const CHANGELOG = (v, body = "Faster renders.") =>
  `<Update\n  label="HyperFrames v${v}"\n>\n${body}\n</Update>\n`;

/** A repo whose HEAD~1 is the base: `change` edits the worktree, then it is committed as the "release". */
function repo(change, between) {
  const root = mkdtempSync(join(tmpdir(), "release-only-"));
  const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" });
  const write = (path, text) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  };
  git("init", "-q", "-b", "main");
  git("config", "user.email", "t@example.com");
  git("config", "user.name", "t");
  write("packages/core/package.json", manifest("0.8.1"));
  write("packages/cli/package.json", manifest("0.8.1"));
  write("plugin.json", manifest("0.8.1"));
  write("packages/core/src/index.ts", "export const a = 1;\n");
  write("docs/changelog.mdx", CHANGELOG("0.8.1"));
  git("add", "-A");
  git("commit", "-qm", "chore: release v0.8.1");
  if (between) between(write, git);
  change(write);
  git("add", "-A");
  git("commit", "-qm", "release", "--allow-empty");
  return root;
}

const run = (root, ...args) => {
  const out = join(root, "..", `out-${Math.random().toString(36).slice(2)}`);
  writeFileSync(out, "");
  try {
    const stdout = execFileSync("node", [SCRIPT, ...args], {
      cwd: root,
      encoding: "utf8",
      env: { ...registryEnv(root, ["0.8.1"]), GITHUB_OUTPUT: out },
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { code: 0, stdout, output: readFileSync(out, "utf8") };
  } catch (error) {
    return {
      code: error.status,
      stdout: error.stdout,
      stderr: error.stderr,
      output: readFileSync(out, "utf8"),
    };
  }
};

const bump = (v) => (write) => {
  write("packages/core/package.json", manifest(v));
  write("packages/cli/package.json", manifest(v));
  write("plugin.json", manifest(v));
  write(`releases/v${v}.md`, NOTES(v));
  write("docs/changelog.mdx", CHANGELOG(v) + CHANGELOG("0.8.1"));
};

test("a diff of version bumps, release notes and the changelog is release only, and consistent", () => {
  const root = repo(bump("0.8.2"));
  assert.match(run(root).output, /release_only=true/);
  assert.equal(run(root, "--verify").code, 0);
});

test("a release that also changes code is not release only, so it keeps the full suite", () => {
  const root = repo((write) => {
    bump("0.8.2")(write);
    write("packages/core/src/index.ts", "export const a = 2;\n");
  });
  const result = run(root);
  assert.match(result.output, /release_only=false/);
  assert.match(result.stdout, /packages\/core\/src\/index\.ts/);
});

test("a manifest that changes more than its version is not a version bump", () => {
  const root = repo((write) => {
    bump("0.8.2")(write);
    write("packages/core/package.json", manifest("0.8.2", { dependencies: { a: "2" } }));
  });
  assert.match(run(root).output, /release_only=false/);
});

test("a branch named release/ with code in it is judged by its files, not its name", () => {
  const root = repo((write) => write("packages/core/src/index.ts", "export const a = 3;\n"));
  execFileSync("git", ["checkout", "-qb", "release/v0.8.2"], { cwd: root });
  assert.match(run(root).output, /release_only=false/);
});

test("an ordinary code pull request and an empty diff are not release only", () => {
  assert.match(
    run(repo((write) => write("packages/cli/src/a.ts", "x\n"))).output,
    /release_only=false/,
  );
  assert.match(run(repo(() => {})).output, /release_only=false/);
});

test("--verify refuses mixed versions, a missing note, an unreviewed note and a missing changelog entry", () => {
  const mixed = repo((write) => {
    bump("0.8.2")(write);
    write("plugin.json", manifest("0.8.3"));
  });
  assert.match(run(mixed, "--verify").stderr, /different versions/);

  const missing = repo((write) => {
    for (const path of ["packages/core/package.json", "packages/cli/package.json", "plugin.json"])
      write(path, manifest("0.8.2"));
    write("docs/changelog.mdx", CHANGELOG("0.8.2"));
  });
  assert.match(run(missing, "--verify").stderr, /releases\/v0\.8\.2\.md is missing/);

  const unreviewed = repo((write) => {
    bump("0.8.2")(write);
    write(
      "releases/v0.8.2.md",
      NOTES("0.8.2", "<!-- TODO: write a 1-2 sentence release summary here. -->"),
    );
  });
  assert.match(run(unreviewed, "--verify").stderr, /still has the generated TODO/);

  const noEntry = repo((write) => {
    bump("0.8.2")(write);
    write("docs/changelog.mdx", CHANGELOG("0.8.1"));
  });
  assert.match(run(noEntry, "--verify").stderr, /no entry for v0\.8\.2/);
});

/** A release v0.8.1 commit, then one feature commit on main; returns the repo and the feature commit's sha. */
function repoWithLateCommit(notesFor) {
  let sha = "";
  const root = repo(
    (write) => {
      bump("0.8.2")(write);
      write("releases/v0.8.2.md", notesFor(sha));
    },
    (write, git) => {
      git("commit", "-q", "--allow-empty", "-m", "chore: release v0.8.1 (#1)");
      write("packages/core/src/late.ts", "export const late = 1;\n");
      git("add", "-A");
      git("commit", "-qm", "fix(core): a change merged after the notes were drafted (#2)");
      sha = git("rev-parse", "HEAD").trim();
    },
  );
  return { root, sha: () => sha };
}

test("--verify fails a release whose notes miss a commit merged since the last release", () => {
  const { root, sha } = repoWithLateCommit(() => NOTES("0.8.2", "Nothing listed."));
  const result = run(root, "--verify");
  assert.equal(result.code, 1);
  assert.match(result.stderr, /misses 1 commit\(s\)/);
  assert.ok(result.stderr.includes(sha().slice(0, 9)));
});

test("--verify passes once the notes link that commit", () => {
  const { root } = repoWithLateCommit((sha) => NOTES("0.8.2", `- late ([x](/commit/${sha})).`));
  assert.equal(run(root, "--verify").code, 0);
});

// fails without the fix: a PR merged after the cut failed the release in the queue, so it was recut.
test("--verify --queue passes a release whose notes miss a commit merged after the cut", () => {
  const { root } = repoWithLateCommit(() => NOTES("0.8.2", "Nothing listed."));
  const result = run(root, "--verify", "--queue");
  assert.equal(result.code, 0, result.stderr);
});

test("--verify --queue still refuses what the release itself owns", () => {
  const { root } = repoWithLateCommit(
    () => "<!-- TODO: write a 1-2 sentence release summary here. -->\n",
  );
  const result = run(root, "--verify", "--queue");
  assert.equal(result.code, 1);
  assert.match(result.stderr, /still has the generated TODO/);
});

test("commits that release notes leave out never count as missing", () => {
  const root = repo(bump("0.8.2"), (write, git) => {
    git("commit", "-q", "--allow-empty", "-m", "chore: release v0.8.1 (#1)");
    git("commit", "-q", "--allow-empty", "-m", "chore: bump version to 0.8.1-x");
    git("commit", "-q", "--allow-empty", "-m", "docs: x [skip changelog]");
  });
  assert.equal(run(root, "--verify").code, 0);
});

test("the last release is found by its subject, not by a line in another commit's body", () => {
  const { root } = (() => {
    let sha = "";
    const r = repo(
      (write) => {
        bump("0.8.2")(write);
        write("releases/v0.8.2.md", NOTES("0.8.2", "Nothing listed."));
      },
      (write, git) => {
        git("commit", "-q", "--allow-empty", "-m", "chore(release): cut v0.8.1 (#1)");
        write("packages/core/src/early.ts", "export const early = 1;\n");
        git("add", "-A");
        git("commit", "-qm", "fix(core): before the body line (#2)");
        git(
          "commit",
          "-q",
          "--allow-empty",
          "-m",
          "fix(core): squash body (#3)",
          "-m",
          "chore: release v9.9.9",
        );
        sha = git("rev-parse", "HEAD~1").trim();
      },
    );
    return { root: r, sha };
  })();
  const result = run(root, "--verify");
  assert.equal(result.code, 1);
  assert.match(result.stderr, /misses 2 commit\(s\)/);
});

/** A release v0.8.1 commit, a breaking change on main, then `later` commits; the release moves to `version`. */
function repoWithBreakingChange(version, later = () => {}) {
  const shas = [];
  return repo(
    (write) => {
      bump(version)(write);
      const links = shas.map((sha) => `- ([x](/commit/${sha}))`).join("\n");
      write(`releases/v${version}.md`, NOTES(version, links));
    },
    (write, git) => {
      git("commit", "-q", "--allow-empty", "-m", "chore: release v0.8.1 (#1)");
      write("packages/cli/src/floor.ts", "export const node = 22;\n");
      git("add", "-A");
      git("commit", "-qm", "fix(cli)!: needs Node 22 (#2)");
      shas.push(git("rev-parse", "HEAD").trim());
      later(shas[0], (...message) => {
        git("commit", "-q", "--allow-empty", ...message.flatMap((m) => ["-m", m]));
        shas.push(git("rev-parse", "HEAD").trim());
        return shas.at(-1);
      });
    },
  );
}

// fails without the fix: a patch release carrying a "fix(cli)!:" commit passed the release checks.
test("--verify refuses a patch release that carries a breaking change", () => {
  const result = run(repoWithBreakingChange("0.8.2"), "--verify");
  assert.equal(result.code, 1);
  assert.match(
    result.stderr,
    /v0\.8\.2 is too small a bump for a breaking change: [0-9a-f]{9} fix\(cli\)!: needs Node 22 \(#2\)/,
  );
  assert.match(result.stderr, /Release it as v0\.9\.0/);
});

test("--verify --queue still refuses a patch release that carries a breaking change", () => {
  const result = run(repoWithBreakingChange("0.8.2"), "--verify", "--queue");
  assert.equal(result.code, 1);
  assert.match(result.stderr, /too small a bump for a breaking change/);
});

test("--verify passes a breaking change released as the next minor below 1.0", () => {
  assert.equal(run(repoWithBreakingChange("0.9.0"), "--verify").code, 0);
});

test("--verify passes a patch release once the breaking change is reverted", () => {
  const reverted = repoWithBreakingChange("0.8.2", (breaking, commit) => {
    commit(
      "revert(cli): hold the Node floor (#3)",
      `This reverts commit ${breaking.slice(0, 10)}.`,
    );
  });
  assert.equal(run(reverted, "--verify").code, 0);
});

test("--verify refuses again once the revert is itself reverted", () => {
  const relanded = repoWithBreakingChange("0.8.2", (breaking, commit) => {
    const revert = commit(
      "revert(cli): hold the Node floor (#3)",
      `This reverts commit ${breaking}.`,
    );
    commit("feat(cli): bring back the Node floor (#4)", `This reverts commit ${revert}.`);
  });
  assert.match(run(relanded, "--verify").stderr, /too small a bump for a breaking change/);
});

test("--verify refuses manifests that move from different versions", () => {
  const root = repo(
    (write) => {
      bump("0.8.2")(write);
    },
    (write, git) => {
      write("plugin.json", manifest("0.8.0"));
      git("add", "-A");
      git("commit", "-qm", "chore: plugin.json was behind");
    },
  );
  assert.match(run(root, "--verify").stderr, /move from different versions: 0\.8\.1, 0\.8\.0/);
});

// fails without the fix: Release checks is not a required check, so the queue merged v0.9.82 and v0.9.83 while it
// failed on notes that missed a PR merged after the cut.
test("a release whose checks fail cannot merge: the required Build fails with them", () => {
  const ci = parse(
    readFileSync(new URL("../../.github/workflows/ci.yml", import.meta.url), "utf8"),
  );
  const build = ci.jobs.build;
  assert.equal(build.name, "Build");
  assert.ok([build.needs].flat().includes("release-checks"), "Build waits for the release checks");
  const gate = build.steps.find((step) =>
    /needs\.release-checks\.result != 'success'/.test(step.if ?? ""),
  );
  assert.ok(gate, "Build has a step that fails when the release checks did not succeed");
  assert.match(gate.if, /needs\.changes\.outputs\.release_diff == 'true'/);
  assert.match(gate.run, /exit 1/);
  assert.equal(build.steps.indexOf(gate), 1, "it fails before Build spends time building");
});

test("the merge queue runs the release checks on a release diff", () => {
  const ci = readFileSync(new URL("../../.github/workflows/ci.yml", import.meta.url), "utf8");
  assert.match(ci, /release-checks:[\s\S]*merge_group[\s\S]*release_diff/);
  assert.match(
    ci,
    /release-only-diff\.mjs --verify \$\{\{ github\.event_name == 'merge_group' && '--queue' \|\| '' \}\}/,
    "the queue checks only what the release owns",
  );
});

// fails without the fix: a fix to an earlier release's notes counted as a release, so its checks wanted a bump.
test("a diff of only release notes and the changelog is a notes fix, not a release", () => {
  const files = { "releases/v1.2.3.md": "# old", "docs/changelog.mdx": "old" };
  const after = { "releases/v1.2.3.md": "# new", "docs/changelog.mdx": "new" };
  const result = classify(
    Object.keys(files),
    (p) => files[p] ?? null,
    (p) => after[p] ?? null,
  );
  assert.equal(result.releaseOnly, false);
  assert.equal(result.versions.size, 0);
});

test("classify works on plain data", () => {
  const files = { "a/package.json": manifest("1"), "plugin.json": manifest("1") };
  const after = { "a/package.json": manifest("2"), "plugin.json": manifest("2") };
  const result = classify(
    Object.keys(files),
    (p) => files[p] ?? null,
    (p) => after[p] ?? null,
  );
  assert.equal(result.releaseOnly, true);
  assert.deepEqual([...result.versions.values()], ["2", "2"]);
});

test("every heavy workflow asks the release-only action, and the decision is used where the heavy jobs read it", () => {
  const read = (name) =>
    readFileSync(new URL(`../../.github/workflows/${name}.yml`, import.meta.url), "utf8");
  for (const name of [
    "ci",
    "regression",
    "windows-render",
    "preview-regression",
    "player-perf",
    "player-safari",
    "lambda-arm64-image",
    "lambda-handler-zip",
  ])
    assert.match(read(name), /uses: \.\/\.github\/actions\/release-only-diff/, name);
  const ci = read("ci");
  for (const key of [
    "code",
    "cli",
    "cli_bundle",
    "skills",
    "catalog_index",
    "gcp_beginframe",
    "studio",
    "edit_accuracy",
  ])
    assert.match(
      ci,
      new RegExp(`${key}: \\$\\{\\{[^\\n]*release_only == 'true' && 'false' \\|\\|`),
      `ci ${key}`,
    );
  assert.match(
    ci,
    /needs\.changes\.outputs\.release_only == 'true' \}\}\n\s+runs-on/,
    "build still runs on a release",
  );
  assert.match(ci, /release-checks:[\s\S]*release-only-diff\.mjs --verify/);
  for (const [name, key] of [
    ["regression", "code"],
    ["windows-render", "code"],
    ["preview-regression", "preview"],
    ["player-perf", "perf"],
  ])
    assert.match(
      read(name),
      new RegExp(`${key}: \\$\\{\\{[^\\n]*release_only == 'true' && 'false' \\|\\|`),
      name,
    );
});

test("a failed minor cut does not require another minor bump for the same breaking change", () => {
  const root = repo(bump("0.9.1"), (write, git) => {
    git("commit", "-q", "--allow-empty", "-m", "fix(cli)!: needs Node 22");
    bump("0.9.0")(write);
    git("add", "-A");
    git("commit", "-qm", "chore: release v0.9.0");
  });
  assert.equal(run(root, "--verify", "--queue").code, 0);
});
