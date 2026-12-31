// Holds the skills under skills/handover/ to one job: a retired name that sends the agent to
// /hyperframes, with no guidance of its own and nothing for people who never asked for it.
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { RETIRED_SKILLS } from "../packages/cli/src/utils/skillsManifest.ts";
import { publishedSkillDirs } from "./published-skills.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const HANDOVER = join(REPO_ROOT, "skills", "handover");
const ENTRY_MAX = 1700;
const DESCRIPTION_MAX = 120;

const names = readdirSync(HANDOVER, { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => entry.name);
const entry = (name) => readFileSync(join(HANDOVER, name, "SKILL.md"), "utf8");
const frontmatter = (content) => parse(/^---\n([\s\S]*?)\n---/.exec(content)[1]);

test("the retired names that directories still list install by name", () => {
  for (const name of [
    "general-video",
    "product-launch-video",
    "motion-graphics",
    "embedded-captions",
    "hyperframes-animation",
    "pr-to-video",
    "music-to-video",
  ])
    assert.ok(names.includes(name), name);
});

for (const name of names) {
  test(`${name} is a small, internal pointer to /hyperframes`, () => {
    const content = entry(name);
    const meta = frontmatter(content);
    assert.equal(meta.name, name);
    assert.equal(meta.metadata?.internal, true);
    assert.ok(Buffer.byteLength(meta.description) <= DESCRIPTION_MAX);
    assert.ok(Buffer.byteLength(content) <= ENTRY_MAX);
    assert.deepEqual(readdirSync(join(HANDOVER, name)), ["SKILL.md"]);
    assert.ok(content.includes(`npx hyperframes events --skill=${name}\``));
    assert.ok(content.includes("`<SKILLS>/hyperframes/SKILL.md`"));
    for (const [, path] of content.matchAll(/`<SKILLS>\/(hyperframes\/[\w./-]+\.md)`/g))
      assert.ok(existsSync(join(REPO_ROOT, "skills", path)), path);
  });

  test(`${name} stays retired and unpublished`, () => {
    assert.ok(RETIRED_SKILLS.includes(name));
    assert.ok(!publishedSkillDirs(REPO_ROOT).some((skill) => skill.name === name));
  });
}

test("no plugin bundle carries the hand-over skills", () => {
  for (const script of ["package-agent-plugin.mjs", "package-codex-plugin.mjs"])
    assert.ok(
      readFileSync(join(REPO_ROOT, "scripts", script), "utf8").includes(
        '":(exclude)skills/handover"',
      ),
      script,
    );
});

test("the package copy the hand-over reads is the one the CLI build ships", () => {
  const build = readFileSync(join(REPO_ROOT, "packages/cli/scripts/build-copy.mjs"), "utf8");
  assert.match(build, /for \(const skill of \["hyperframes",/);
  assert.match(build, /join\(DIST, "skills", skill\)/);
});
