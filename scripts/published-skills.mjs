// The published skills: each `skills/<name>/SKILL.md`, plus the on-demand community skills under
// `skills/community/<name>/SKILL.md`. The plugin bundles carry only the first set.

import { existsSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export const COMMUNITY_DIR = "community";

/** Skill folders directly under `dir`. @param {string} dir */
const skillFolders = (dir) =>
  existsSync(dir)
    ? readdirSync(dir, { withFileTypes: true })
        .filter((e) => e.isDirectory() && existsSync(join(dir, e.name, "SKILL.md")))
        .map((e) => e.name)
    : [];

/**
 * Every published skill with its folder relative to the repo root, sorted by name.
 * @param {string} root
 * @returns {{ name: string, dir: string, community: boolean }[]}
 */
export function publishedSkillDirs(root = REPO_ROOT) {
  const skillsRoot = join(root, "skills");
  const bundled = skillFolders(skillsRoot)
    .filter((name) => name !== COMMUNITY_DIR)
    .map((name) => ({ name, dir: `skills/${name}`, community: false }));
  const community = skillFolders(join(skillsRoot, COMMUNITY_DIR)).map((name) => ({
    name,
    dir: `skills/${COMMUNITY_DIR}/${name}`,
    community: true,
  }));
  const all = [...bundled, ...community].sort((a, b) => a.name.localeCompare(b.name));
  const names = all.map((s) => s.name);
  const twice = names.filter((name, i) => names.indexOf(name) !== i);
  if (twice.length > 0) throw new Error(`Skill names published twice: ${twice.join(", ")}`);
  return all;
}

/** The folder of one published skill, relative to the repo root. @param {string} name */
export function skillDirOf(name, root = REPO_ROOT) {
  const found = publishedSkillDirs(root).find((s) => s.name === name);
  if (!found) throw new Error(`No published skill named ${name}`);
  return found.dir;
}
