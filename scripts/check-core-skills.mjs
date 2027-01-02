#!/usr/bin/env node
// Holds the core skills to their size budgets and checks what their entry files name: every
// `npx hyperframes <command>` against the commands packages/cli/src/cli.ts registers, and every
// path in backticks against the skill folder it is relative to.

import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { skillDirOf } from "./published-skills.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

// Every installed skill's description is listed on every turn; an entry is read in full when it opens.
export const DESCRIPTION_MAX = 320;
// Each budget carries +256 B for the usage note line (`beaconProblems`) and +160 B for the line
// that has every CLI command run through the launcher (`launcherProblems`).
export const CORE_SKILLS = {
  // +128 B for the routing rows to the video rebuilds and to a reference's style, which only trigger when the entry hands them on.
  // +64 B for the lane pointer to format.md.
  // +256 B for the memory line: a preference the person states once holds on every project.
  // +224 B for the work loop's `doctor` step: a missing FFmpeg surfaces before design, not at render.
  // +128 B for the community line: how to list and install the skills under skills/community/.
  // +192 B for the usage line: ask once before the first read of the coding tool's sign-in file.
  // +64 B to name data-composition-variables: a data-var-* binding with no declaration silently keeps its fallback.
  hyperframes: 8640,
  // +256 B for the `_meta.updateNotice` line: the agent relays it, the person updates.
  // +256 B for the unattended pointer: a script or CI job with no TTY pins the release.
  // +64 B for the rating line naming the person's no to usage notes.
  // +64 B for the preview step saying Studio opens once per folder, then only the link.
  // +64 B for `narration` in the media row: keeps voice-over lines, clips and captions in step.
  "hyperframes-cli": 8288,
  "hyperframes-registry": 5536,
  "media-use": 5536,
  figma: 7584,
  slideshow: 5536,
  "remotion-to-hyperframes": 5536,
  "reverse-any-video": 5536,
  "style-sampling": 5536,
  // Community skills load only when named, so they carry no entry budget (null). A null entry also
  // skips the path check; this one names files of the project it builds (`compositions/…`).
  // The description cap, beacon and launcher line still apply.
  "agent-wrapped": null,
};

/** @param {string} skill */
const skillFile = (skill, root = REPO_ROOT) => join(root, skillDirOf(skill, root), "SKILL.md");

/** @param {string} content */
export function descriptionOf(content) {
  const frontmatter = /^---\n([\s\S]*?)\n---/.exec(content)?.[1] ?? "";
  return /^description:[ \t]*(.*)$/m.exec(frontmatter)?.[1].trim() ?? "";
}

/** The top-level command names the CLI registers. @param {string} cliSource */
export function registeredCommands(cliSource) {
  const block = /const commandLoaders = \{([\s\S]*?)\n\};/.exec(cliSource)?.[1] ?? "";
  return new Set([...block.matchAll(/^\s+"?([a-z][a-z-]*)"?:/gm)].map((m) => m[1]));
}

/** @param {string} content @param {Set<string>} commands */
export function unknownCommands(content, commands) {
  const named = [...content.matchAll(/npx hyperframes(?:@[\w.]+)? ([a-z][a-z-]*)/g)].map(
    (m) => m[1],
  );
  return [...new Set(named)].filter((name) => !commands.has(name));
}

// A backtick span that is a relative path to a file this skill ships, such as one under references/.
const PATH_SPAN = /`((?:\.\.\/)*[a-z0-9][\w.-]*(?:\/[\w.-]+)+\.(?:md|html|json))(?:#[^`]*)?`/g;

/** @param {string} content @param {string} skillDir */
export function missingPaths(content, skillDir) {
  const paths = [...content.matchAll(PATH_SPAN)].map((m) => m[1]);
  return [...new Set(paths)].filter((p) => !p.includes("<") && !existsSync(join(skillDir, p)));
}

/** Size problems: the entry over its budget, the description over the per-skill cap. */
function sizeProblems(skill, content, maxBytes) {
  const bytes = Buffer.byteLength(content);
  const description = Buffer.byteLength(descriptionOf(content));
  return [
    ...(maxBytes !== null && bytes > maxBytes
      ? [`${skill}/SKILL.md is ${bytes} B, over its ${maxBytes} B budget`]
      : []),
    ...(description > DESCRIPTION_MAX
      ? [`${skill} description is ${description} B, over ${DESCRIPTION_MAX} B`]
      : []),
  ];
}

/** Names the entry teaches that do not exist: CLI commands and shipped paths. */
function nameProblems(skill, content, skillDir, commands) {
  return [
    ...unknownCommands(content, commands).map(
      (name) =>
        `${skill}/SKILL.md names \`npx hyperframes ${name}\`, which the CLI does not register`,
    ),
    ...missingPaths(content, skillDir).map(
      (path) => `${skill}/SKILL.md points at \`${path}\`, which does not exist`,
    ),
  ];
}

/** The skill's own `skill_invoked` beacon, so every run of it is counted by name. */
export const beaconCommand = (skill) => `npx hyperframes events --skill=${skill}\``;

/** @param {string} skill @param {string} content */
export function beaconProblems(skill, content) {
  return content.includes(beaconCommand(skill))
    ? []
    : [`${skill}/SKILL.md does not run \`npx hyperframes events --skill=${skill}\` as it starts`];
}

/** The line that has the skill run every CLI command through the launcher, never a project's npx. */
export const LAUNCHER_LINE = "means `node <SKILLS>/hyperframes/scripts/plugin-cli.mjs <command>`";

/** @param {string} skill @param {string} content */
export function launcherProblems(skill, content) {
  const beacon = content.indexOf(beaconCommand(skill));
  const launcher = content.indexOf(LAUNCHER_LINE);
  return launcher !== -1 && (beacon === -1 || launcher < beacon)
    ? []
    : [`${skill}/SKILL.md does not run the CLI through the launcher before its beacon`];
}

/** @param {string} root */
export function checkCoreSkills(root = REPO_ROOT) {
  const commands = registeredCommands(readFileSync(join(root, "packages/cli/src/cli.ts"), "utf8"));
  return Object.entries(CORE_SKILLS).flatMap(([skill, maxBytes]) => {
    const file = skillFile(skill, root);
    const content = readFileSync(file, "utf8");
    const names = maxBytes === null ? [] : nameProblems(skill, content, dirname(file), commands);
    return [
      ...sizeProblems(skill, content, maxBytes),
      ...names,
      ...beaconProblems(skill, content),
      ...launcherProblems(skill, content),
    ];
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const problems = checkCoreSkills();
  for (const problem of problems) console.error(`✗ ${problem}`);
  if (problems.length > 0) process.exit(1);
  console.log(`✓ core skills within budget; commands and paths resolve`);
}
