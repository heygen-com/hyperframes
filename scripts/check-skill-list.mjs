#!/usr/bin/env node
// Holds every place that lists the published skills, or states how many there are, to the
// skills/ folder, so adding, removing or renaming a skill cannot leave a stale copy behind.

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { CORE_SKILLS } from "./check-core-skills.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

// Files whose bullets or table rows name each skill as `/<name>`.
export const LIST_SURFACES = [
  "CLAUDE.md",
  "README.md",
  "docs/guides/skills.mdx",
  "packages/cli/src/templates/_shared/CLAUDE.md",
  "packages/cli/src/templates/_shared/AGENTS.md",
];
const FRESH_INSTALL_SCRIPT = "scripts/test-skills-fresh.sh";

/** @param {string} root */
export function publishedSkills(root = REPO_ROOT) {
  return readdirSync(join(root, "skills"), { withFileTypes: true })
    .filter((e) => e.isDirectory() && existsSync(join(root, "skills", e.name, "SKILL.md")))
    .map((e) => e.name)
    .sort();
}

/** Skills named at the start of a bullet or table row. @param {string} content */
export const listedSkills = (content) =>
  [...content.matchAll(/^(?:- |\| )`\/([a-z0-9-]+)`/gm)].map((m) => m[1]).sort();

/** Counts such as "ships 9 skills", "9 published skills" or "all 9". @param {string} content */
export const statedCounts = (content) =>
  [...content.matchAll(/\b(\d+) (?:AI agent |published )?skills\b|\ball (\d+)\b/g)].map((m) =>
    Number(m[1] ?? m[2]),
  );

/** The `SKILLS=(...)` array the fresh-install script verifies. @param {string} content */
export const scriptSkills = (content) =>
  (/^SKILLS=\(([^)]*)\)/m.exec(content)?.[1] ?? "")
    .split(/[\s\\]+/)
    .filter(Boolean)
    .sort();

const differs = (a, b) => a.join() !== b.join();

/** @param {string} root */
export function checkSkillList(root = REPO_ROOT) {
  const skills = publishedSkills(root);
  const read = (path) => readFileSync(join(root, path), "utf8");
  const lists = [
    ...LIST_SURFACES.map((path) => [path, listedSkills(read(path))]),
    ["CORE_SKILLS in scripts/check-core-skills.mjs", Object.keys(CORE_SKILLS).sort()],
    [`SKILLS in ${FRESH_INSTALL_SCRIPT}`, scriptSkills(read(FRESH_INSTALL_SCRIPT))],
  ];
  return [
    ...lists
      .filter(([, listed]) => differs(listed, skills))
      .map(([where, listed]) => `${where} lists [${listed.join(", ")}]`),
    ...LIST_SURFACES.flatMap((path) =>
      statedCounts(read(path))
        .filter((n) => n !== skills.length)
        .map((n) => `${path} says ${n} skills`),
    ),
  ].map((problem) => `${problem}; skills/ has ${skills.length}: [${skills.join(", ")}]`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const problems = checkSkillList();
  for (const problem of problems) console.error(`✗ ${problem}`);
  if (problems.length > 0) process.exit(1);
  console.log(`✓ every skill list and count matches skills/`);
}
