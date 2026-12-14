import test from "node:test";
import assert from "node:assert/strict";
import { checkSkillList, listedSkills, scriptSkills, statedCounts } from "./check-skill-list.mjs";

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
