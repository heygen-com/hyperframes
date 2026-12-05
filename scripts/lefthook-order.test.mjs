import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parse, stringify } from "yaml";

const repo = join(dirname(fileURLToPath(import.meta.url)), "..");
const config = parse(readFileSync(join(repo, "lefthook.yml"), "utf8"));
const jobs = config["pre-commit"].jobs ?? [];

test("the skills manifest is hashed after the formatter has rewritten the skills", () => {
  const group = jobs.find((job) => job.group?.jobs?.some((j) => j.name === "skills-manifest"));
  assert.ok(group, "skills-manifest must sit in a group, not run beside the formatter");
  assert.equal(group.group.piped, true, "the group must run its jobs in order");
  const names = group.group.jobs.map((j) => j.name);
  assert.ok(names.includes("format"), "the group must hold the formatter");
  assert.ok(names.indexOf("format") < names.indexOf("skills-manifest"));
});

const formatGroup = () =>
  jobs.find((job) => job.group?.jobs?.some((j) => j.name === "format")).group;

test("the comment ratchet grades the staged files after the formatter restaged them", () => {
  const group = formatGroup();
  const names = group.jobs.map((j) => j.name);
  assert.equal(group.piped, true);
  assert.ok(names.indexOf("format") < names.indexOf("comment-ratchet"));
  assert.match(group.jobs.find((j) => j.name === "comment-ratchet").run, /--staged/);
});

// Through the pinned lefthook, so its glob matching decides which staged files reach the checker.
test("the comment-ratchet hook refuses a staged violation directly under and below src/", (t) => {
  const root = mkdtempSync(join(tmpdir(), "lefthook-ratchet-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...argv) =>
    execFileSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=Test", ...argv], {
      cwd: root,
      encoding: "utf8",
    });
  const write = (rel, body) => {
    mkdirSync(join(root, dirname(rel)), { recursive: true });
    writeFileSync(join(root, rel), body);
  };
  const job = formatGroup().jobs.find((j) => j.name === "comment-ratchet");
  const code = "export const a = 1;\nexport const b = 2;\n";
  const files = ["packages/demo/src/stable.ts", "packages/demo/src/deep/nested.ts"];
  git("init", "-q");
  for (const file of files) write(file, code);
  git("add", "-A");
  git("commit", "-qm", "base", "--no-gpg-sign");
  const base = git("rev-parse", "HEAD").trim();
  writeFileSync(join(root, "lefthook.yml"), stringify({ "pre-commit": { jobs: [job] } }));
  symlinkSync(join(repo, "scripts"), join(root, "scripts"));
  const env = { ...process.env, COMMENT_CHECK_BASE: base };
  delete env.LEFTHOOK;
  for (const file of files) {
    git("reset", "-q", "--hard");
    write(file, `// why a is one\n${code}`);
    git("add", file);
    const hook = spawnSync(join(repo, "node_modules/.bin/lefthook"), ["run", "pre-commit"], {
      cwd: root,
      encoding: "utf8",
      env,
    });
    assert.notEqual(hook.status, 0, `${file}: ${hook.stdout}${hook.stderr}`);
    assert.match(`${hook.stdout}${hook.stderr}`, new RegExp(`RAISED comment share: ${file}`));
  }
});
