import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkSkillList, listedSkills, scriptSkills, statedCounts } from "./check-skill-list.mjs";
import { publishedSkillDirs } from "./published-skills.mjs";

test("the repo's skill lists and counts match skills/", () => {
  assert.deepEqual(checkSkillList(), []);
});

test("reads skills from bullets and table rows only", () => {
  const content = "- `/b` — x\n| `/a` | y |\nsee `/c` inline\n";
  assert.deepEqual(listedSkills(content), ["a", "b"]);
});

test("reads stated counts and ignores non-skill 'all N' phrases", () => {
  assert.deepEqual(
    statedCounts(
      "Tests run on all 3 platforms. Ships 9 AI agent skills, 8 skills, all 7 published skills",
    ),
    [9, 8, 7],
  );
});

test("reads the fresh-install script's array across line breaks", () => {
  assert.deepEqual(scriptSkills("SKILLS=(b a \\\n        c)\n"), ["a", "b", "c"]);
});

test("publishes community skills by name and keeps them out of the bundled set", (t) => {
  const root = mkdtempSync(join(tmpdir(), "hf-skill-list-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const dir of ["skills/a", "skills/community/b", "skills/notes"]) {
    mkdirSync(join(root, dir), { recursive: true });
  }
  writeFileSync(join(root, "skills/a/SKILL.md"), "a");
  writeFileSync(join(root, "skills/community/b/SKILL.md"), "b");
  assert.deepEqual(publishedSkillDirs(root), [
    { name: "a", dir: "skills/a", community: false },
    { name: "b", dir: "skills/community/b", community: true },
  ]);
});

test("refuses a community skill named like a bundled one", (t) => {
  const root = mkdtempSync(join(tmpdir(), "hf-skill-list-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const dir of ["skills/a", "skills/community/a"]) {
    mkdirSync(join(root, dir), { recursive: true });
    writeFileSync(join(root, dir, "SKILL.md"), "x");
  }
  assert.throws(() => publishedSkillDirs(root), /published twice: a/);
});
