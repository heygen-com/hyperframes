// Fan the canonical global skills store out to every OTHER installed agent.
//
// `skills add --global --agent claude-code universal --copy` writes REAL files
// to two global stores: the Claude store (~/.claude/skills — what Claude Code
// reads, at global priority) and the shared universal store (~/.agents/skills,
// which Cursor/… read in PROJECT scope and Codex, Pi and the .agents-family
// agents read globally). But every other agent reads its OWN global dir (~/.cursor/skills,
// goose → ~/.config/goose/skills, …), which upstream's --global does NOT
// populate.
//
// So we mirror the canonical Claude store into each of those per-agent dirs, but
// only for agents the machine actually has (their marker dir exists). Agents
// that already consume the universal ~/.agents/skills store globally (Pi, Codex) are
// skipped: their universal copy is authoritative and a per-agent copy would
// collide with it (#3294). On Unix
// each skill is a relative symlink back into the store (one source of truth,
// near-zero size, auto-fresh on update); on Windows it's a copy, because
// symlinks there need admin / Developer Mode and otherwise silently dangle —
// the same fallback the upstream `skills` CLI and gstack both make.
//
// Agent dirs are resolved through the same env-overridable base dirs upstream
// uses (XDG_CONFIG_HOME, CODEX_HOME, CLAUDE_CONFIG_DIR, …), so a machine with
// those set mirrors into the exact dir the agent reads.

import {
  existsSync,
  lstatSync,
  mkdirSync,
  renameSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
} from "node:fs";
import { createHash } from "node:crypto";
import {
  createStagingDir,
  createFileAtomically,
  replaceFileAtomically,
} from "@hyperframes/core/atomic-file";
import { plainTailSync } from "./fsSteps.js";
import { contentHash } from "./contentHashing.js";
import { copyDirSync } from "./copyDir.js";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  AGENT_GLOBAL_DIRS,
  type AgentDirBase,
  type AgentGlobalDir,
} from "./agentDirs.generated.js";

/**
 * Agents that natively discover the universal `~/.agents/skills` store globally
 * in ADDITION to their own agent-specific directory. Mirroring into their own
 * dir makes every skill discoverable twice.
 *
 * Pi, Gemini CLI and Codex are known cases. Pi (earendil-works/pi) reads both `~/.pi/agent/skills/`
 * and `~/.agents/skills/` as global locations (pi's packages/coding-agent/docs/
 * skills.md#locations), so a mirrored entry collides with the universal copy
 * and Pi skips the universal one on name conflict (#3294). Codex likewise
 * discovers the user-level `~/.agents/skills/` store.
 *
 * The generated table cannot carry this capability — it is a plain
 * (agent, base, sub) list synced from vercel-labs/skills — so the set lives
 * here next to the mirror logic that needs it.
 */
const UNIVERSAL_STORE_READERS = new Set(["pi", "codex", "gemini-cli"]);

const EXTRA_GLOBAL_DIRS: readonly AgentGlobalDir[] = [
  { agent: "antigravity", base: "home", sub: ".gemini/config/skills" },
];

export const EXTRA_GLOBAL_SKILL_DIRS: ReadonlyArray<{ agent: string; sub: string }> = [
  ...AGENT_GLOBAL_DIRS,
  ...EXTRA_GLOBAL_DIRS,
]
  .filter((entry) => entry.base === "home" && entry.sub.split("/").filter(Boolean).length > 2)
  .map(({ agent, sub }) => ({ agent, sub }));

export interface MirrorResult {
  /** The store mirrored from, or null when no global Claude store was found. */
  source: string | null;
  /** Agents whose global dir was (re)populated. */
  mirrored: { agent: string; dir: string }[];
  /** A protected folder stops that agent. A local copy skips just one skill. */
  skipped: Array<
    { agent: string; dir: string } & (
      | { reason: MirrorSkipReason }
      | { reason: "local_copy"; skill: string }
    )
  >;
}

type MirrorSkipReason = "busy" | "aliases_install_owned_store" | "unresolvable_target";

/** Resolve a path through existing ancestors without creating its missing tail. */
function canonicalCandidate(input: string): string | null {
  let current = resolve(input);
  const missing: string[] = [];
  while (true) {
    try {
      lstatSync(current);
      break;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") return null;
      const parent = dirname(current);
      if (parent === current) return null;
      missing.unshift(basename(current));
      current = parent;
    }
  }
  try {
    return resolve(realpathSync(current), ...missing);
  } catch {
    return null;
  }
}

function pathsOverlap(left: string, right: string): boolean {
  const fromLeft = relative(left, right);
  const leftContainsRight =
    fromLeft === "" ||
    (fromLeft !== ".." && !fromLeft.startsWith(`..${sep}`) && !isAbsolute(fromLeft));
  if (leftContainsRight) return true;
  const fromRight = relative(right, left);
  return fromRight !== ".." && !fromRight.startsWith(`..${sep}`) && !isAbsolute(fromRight);
}

function sameExistingNode(left: string, right: string): boolean {
  try {
    const leftStat = statSync(left, { bigint: true });
    const rightStat = statSync(right, { bigint: true });
    return leftStat.dev === rightStat.dev && leftStat.ino === rightStat.ino;
  } catch {
    return false;
  }
}

function targetSafety(
  target: string,
  protectedPaths: ReadonlyArray<{ lexical: string; canonical: string }>,
): MirrorSkipReason | null {
  const canonical = canonicalCandidate(target);
  if (!canonical) return "unresolvable_target";
  for (const protectedPath of protectedPaths) {
    if (
      pathsOverlap(canonical, protectedPath.canonical) ||
      sameExistingNode(target, protectedPath.lexical)
    ) {
      return "aliases_install_owned_store";
    }
  }
  return null;
}

function skillTargetSafety(
  sourceSkill: string,
  targetSkill: string,
  targetDirSafety: () => MirrorSkipReason | null,
): MirrorSkipReason | null {
  const directoryReason = targetDirSafety();
  if (directoryReason) return directoryReason;
  try {
    // Check the link itself in linkOrCopy. Its destination may be an install store.
    if (lstatSync(targetSkill).isSymbolicLink()) return null;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return "unresolvable_target";
  }
  const sourceCanonical = canonicalCandidate(sourceSkill);
  const targetCanonical = canonicalCandidate(targetSkill);
  if (!sourceCanonical || !targetCanonical) return "unresolvable_target";
  if (
    pathsOverlap(sourceCanonical, targetCanonical) ||
    sameExistingNode(sourceSkill, targetSkill)
  ) {
    return "aliases_install_owned_store";
  }
  return null;
}

/** Resolve each env-overridable base dir exactly as upstream agents.ts does. */
function resolveBases(home: string, env: NodeJS.ProcessEnv): Record<AgentDirBase, string> {
  const xdg = env["XDG_CONFIG_HOME"]?.trim();
  return {
    home,
    configHome: xdg && isAbsolute(xdg) ? xdg : join(home, ".config"),
    codexHome: env["CODEX_HOME"]?.trim() || join(home, ".codex"),
    claudeHome: env["CLAUDE_CONFIG_DIR"]?.trim() || join(home, ".claude"),
    vibeHome: env["VIBE_HOME"]?.trim() || join(home, ".vibe"),
    hermesHome: env["HERMES_HOME"]?.trim() || join(home, ".hermes"),
    autohandHome: env["AUTOHAND_HOME"]?.trim() || join(home, ".autohand"),
  };
}

/** Skill bundle names directly under a store (a dir/symlink with a SKILL.md). */
function listSkillDirs(store: string): string[] {
  return readdirSync(store, { withFileTypes: true })
    .filter(
      (e) => (e.isDirectory() || e.isSymbolicLink()) && existsSync(join(store, e.name, "SKILL.md")),
    )
    .map((e) => e.name);
}

// The release hash normalizes text and omits editor files. Neither is safe
// when deciding whether a whole directory can be replaced.
function copyDigest(dir: string): string | undefined {
  try {
    if (!lstatSync(dir).isDirectory()) return undefined;
    const hash = createHash("sha256");
    for (const name of readdirSync(dir).sort()) {
      const path = join(dir, name);
      const entry = lstatSync(path);
      hash.update(name).update("\0");
      if (entry.isDirectory()) {
        const child = copyDigest(path);
        if (!child) return undefined;
        hash.update("dir").update(child);
      } else if (entry.isFile()) {
        const digest = contentHash(path);
        if (!digest) return undefined;
        hash.update("file").update(digest);
      } else return undefined;
    }
    return hash.digest("hex");
  } catch {
    return undefined;
  }
}

/** A clean Windows copy still matches the previous release when the installer finishes. */
export function snapshotSkills(store: string, skills: readonly string[]): Map<string, string> {
  const previous = new Map<string, string>();
  for (const skill of skills) {
    const path = join(store, skill);
    if (!existsSync(join(path, "SKILL.md"))) continue;
    const digest = copyDigest(path);
    if (digest) previous.set(skill, digest);
  }
  return previous;
}

function copyRecord(target: string) {
  const path = join(dirname(target), ".hyperframes-" + basename(target) + ".sha256");
  const prefix = "hyperframes-copy-v1 ";
  const record = plainTailSync(path, prefix.length + 64);
  const value =
    record?.whole && record.text.startsWith(prefix) ? record.text.slice(prefix.length) : undefined;
  const owned = value !== undefined && /^[a-f0-9]{0,64}$/.test(value);
  return {
    digest: owned && value.length === 64 ? value : undefined,
    save(next: string, local?: string) {
      if (!record && !lstatSync(path, { throwIfNoEntry: false }))
        createFileAtomically(path, prefix + next);
      else if (owned || (record?.whole && record.text === ""))
        replaceFileAtomically(path, prefix + next);
      else return;
      if (local && !local.startsWith("link:"))
        return () => {
          if (copyRecord(target).digest === next) replaceFileAtomically(path, prefix + local);
        };
    },
  };
}

function mirrorState(path: string) {
  return lstatSync(path).isSymbolicLink() ? "link:" + readlinkSync(path) : copyDigest(path);
}

function storeLink(target: string, raw: string, stores: readonly string[]) {
  const dir = dirname(target);
  const resolved = resolve(realpathSync(dir), raw);
  return stores.some((store) => {
    const expected = resolve(store, basename(target));
    return resolved === expected || (!existsSync(target) && resolve(dir, raw) === expected);
  });
}

function cleanCopy(
  local: string | undefined,
  previous: string | undefined,
  source: string,
  target: string,
  platform: NodeJS.Platform,
) {
  return (
    local &&
    (local === previous ||
      (platform === "win32" && local === copyRecord(target).digest) ||
      local === copyDigest(source))
  );
}

function stageCopy(source: string, next: string, platform: NodeJS.Platform) {
  if (platform !== "win32") return undefined;
  copyDirSync(source, next);
  return copyDigest(next);
}

function linkOrCopy(
  sourceSkill: string,
  targetSkill: string,
  platform: NodeJS.Platform,
  previous: string | undefined,
  stores: readonly string[],
  safety: () => MirrorSkipReason | null,
): MirrorSkipReason | "local_copy" | null {
  const unsafe = safety();
  if (unsafe) return unsafe;
  const target = lstatSync(targetSkill, { throwIfNoEntry: false });
  const local = target && mirrorState(targetSkill);
  if (local?.startsWith("link:")) {
    if (sameExistingNode(targetSkill, sourceSkill)) return null;
    if (!storeLink(targetSkill, local.slice(5), stores)) return "local_copy";
  } else if (target) {
    if (!cleanCopy(local, previous, sourceSkill, targetSkill, platform)) return "local_copy";
  }
  return replaceMirror(sourceSkill, targetSkill, platform, local, safety);
}

function replaceMirror(
  sourceSkill: string,
  targetSkill: string,
  platform: NodeJS.Platform,
  local: string | undefined,
  safety: () => MirrorSkipReason | null,
): MirrorSkipReason | "local_copy" | null {
  const dir = dirname(targetSkill);
  const stage = createStagingDir(dir, ".mirror-");
  const next = join(stage, "next");
  const backup = join(stage, "previous");
  let restore = false;
  let restoreRecord: (() => void) | undefined;
  try {
    const copied = stageCopy(sourceSkill, next, platform);
    const beforeSwap = safety();
    if (beforeSwap) return beforeSwap;
    if (local) {
      renameSync(targetSkill, backup);
      restore = true;
      // A save during staging belongs to the editor, even if we started with a clean copy.
      if (mirrorState(backup) !== local) return "local_copy";
    }
    if (copied) restoreRecord = copyRecord(targetSkill).save(copied, local);
    if (platform === "win32") renameSync(next, targetSkill);
    else symlinkSync(relative(realpathSync(dir), sourceSkill), targetSkill, "dir");
    restore = false;
    return null;
  } finally {
    finishMirror(stage, targetSkill, restore ? backup : undefined, restoreRecord);
  }
}

function finishMirror(stage: string, target: string, backup?: string, restoreRecord?: () => void) {
  // If another writer took the name, leave the backup intact.
  if (backup && lstatSync(target, { throwIfNoEntry: false })) return;
  try {
    if (backup) restoreRecord?.();
  } finally {
    if (backup) renameSync(backup, target);
    rmSync(stage, { recursive: true, force: true });
  }
}

/**
 * Populate one agent's global dir from the store. Best-effort and idempotent;
 * per-skill failures don't abort the others. Unsafe target identity stops the
 * agent before the next destructive operation and returns a reportable reason.
 */
async function mirrorInto(
  targetDir: string,
  stores: MirrorStores,
  kept: (skill: string) => void,
  safety: () => MirrorSkipReason | null,
): Promise<{ mirrored: boolean; skipReason?: MirrorSkipReason }> {
  const beforeCreate = safety();
  if (beforeCreate) return { mirrored: false, skipReason: beforeCreate };
  try {
    mkdirSync(targetDir, { recursive: true });
  } catch {
    return { mirrored: false };
  }
  const afterCreate = safety();
  if (afterCreate) return { mirrored: false, skipReason: afterCreate };
  if (stores.platform !== "win32") return publishSkills(targetDir, stores, kept, safety);
  try {
    const folder = realpathSync(targetDir);
    const release = await lockEditor(folder);
    if (!release) return { mirrored: false, skipReason: "busy" };
    try {
      if (realpathSync(targetDir) !== folder)
        return { mirrored: false, skipReason: "unresolvable_target" };
      return publishSkills(folder, stores, kept, safety);
    } finally {
      await release();
    }
  } catch {
    return { mirrored: false, skipReason: "unresolvable_target" };
  }
}

async function lockEditor(folder: string) {
  const { takeHistoryOwnership, HistoryBusyError } =
    await import("@hyperframes/studio-server/history");
  const lock = join(folder, ".hyperframes-skill-mirror");
  mkdirSync(lock, { recursive: true });
  if (!lstatSync(lock).isDirectory()) throw new Error("Expected a skill lock folder");
  const marker = join(lock, "mirror");
  const value = "hyperframes-skill-mirror-v1";
  if (!readdirSync(lock).length) {
    try {
      createFileAtomically(marker, value);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
  const record = plainTailSync(marker, value.length);
  if (!record?.whole || record.text !== value) throw new Error("Unrecognized skill lock folder");
  return takeHistoryOwnership(lock, 1_000).catch((error: unknown) => {
    if (error instanceof HistoryBusyError) return null;
    throw error;
  });
}

function publishSkills(
  targetDir: string,
  stores: MirrorStores,
  kept: (skill: string) => void,
  safety: () => MirrorSkipReason | null,
) {
  const { source, skills, platform, previous } = stores;
  let mirrored = false;
  for (const skill of skills) {
    try {
      const sourceSkill = join(source, skill);
      const targetSkill = join(targetDir, skill);
      const skipReason = linkOrCopy(
        sourceSkill,
        targetSkill,
        platform,
        previous?.get(skill),
        [stores.claudeStore, stores.universalStore],
        () => skillTargetSafety(sourceSkill, targetSkill, safety),
      );
      if (skipReason === "local_copy") {
        kept(skill);
        continue;
      }
      if (skipReason) return { mirrored: false, skipReason };
      mirrored = true;
    } catch {
      // best-effort per skill
    }
  }
  return { mirrored };
}

/**
 * Unlink symlinks an earlier mirror left in `targetDir` (they resolve to the same source skill),
 * only where the universal store holds that skill. Real dirs and Windows copies stay.
 */
function removeMirrorLinks(
  targetDir: string,
  source: string,
  universalStore: string,
  skills: string[],
  safety: () => MirrorSkipReason | null,
): MirrorSkipReason | null {
  const unsafe = safety();
  if (unsafe) return unsafe;
  for (const skill of skills) {
    const targetSkill = join(targetDir, skill);
    try {
      if (!existsSync(join(universalStore, skill, "SKILL.md"))) continue;
      if (!lstatSync(targetSkill).isSymbolicLink()) continue;
      if (realpathSync(targetSkill) !== realpathSync(join(source, skill))) continue;
      const shared = copyDigest(join(universalStore, skill));
      if (shared && shared === copyDigest(join(source, skill))) unlinkSync(targetSkill);
    } catch {
      // absent or dangling: nothing of ours to remove
    }
  }
  return null;
}

/** The two stores an install writes real files to; links come from Claude's when it exists. */
function skillStores(opts: { home?: string; env?: NodeJS.ProcessEnv }) {
  const home = opts.home ?? homedir();
  const bases = resolveBases(home, opts.env ?? process.env);
  const claudeStore = join(bases.claudeHome, "skills");
  const universalStore = join(home, ".agents", "skills");
  const source = existsSync(claudeStore) ? claudeStore : universalStore;
  return { bases, claudeStore, universalStore, source };
}

function agentSkillDirs(bases: Record<AgentDirBase, string>) {
  return [...AGENT_GLOBAL_DIRS, ...EXTRA_GLOBAL_DIRS].map(({ agent, base, sub }) => ({
    agent,
    targetDir: join(bases[base], ...sub.split("/").filter(Boolean)),
  }));
}

/** Every folder an install puts HyperFrames' skills in: the shared store, Claude Code's when it is
 * installed, and the own folder of each other agent this machine has. */
export function skillInstallFolders(
  opts: { home?: string; env?: NodeJS.ProcessEnv } = {},
): string[] {
  const { bases, claudeStore, universalStore } = skillStores(opts);
  const folders = [universalStore, ...(existsSync(bases.claudeHome) ? [claudeStore] : [])];
  for (const { agent, targetDir } of agentSkillDirs(bases)) {
    if (folders.includes(targetDir) || targetDir === claudeStore) continue;
    if (!UNIVERSAL_STORE_READERS.has(agent) && existsSync(dirname(targetDir)))
      folders.push(targetDir);
  }
  return folders;
}

interface MirrorOptions {
  skills: readonly string[];
  cleanupSkills?: readonly string[];
  previous?: ReadonlyMap<string, string>;
  home?: string;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
}

/** Mirroring is best effort. A busy editor leaves other editors free to update. */
export async function mirrorGlobalSkills(opts: MirrorOptions): Promise<MirrorResult> {
  const platform = opts.platform ?? process.platform;
  // The mirror reads from one of the install's two stores and never links or copies onto either.
  const { bases, claudeStore, universalStore, source } = skillStores(opts);
  if (!existsSync(source)) return { source: null, mirrored: [], skipped: [] };

  // Mirror ONLY HyperFrames' own skills (by name), NEVER everything in the
  // store: ~/.claude/skills is shared, so a user's gstack / personal / company
  // skills live there too and must not be fanned out to (or overwrite) other
  // agents. The caller intersects the install selection with the publisher lock.
  const allowed = new Set(opts.skills);
  const available = listSkillDirs(source);
  const skills = available.filter((name) => allowed.has(name));
  const cleanup = new Set(opts.cleanupSkills ?? opts.skills);
  if (skills.length === 0) return { source, mirrored: [], skipped: [] };

  const protectedPaths = [claudeStore, universalStore].map((lexical) => ({
    lexical,
    canonical: canonicalCandidate(lexical),
  }));
  const resolvedProtectedPaths = protectedPaths.filter(
    (entry): entry is { lexical: string; canonical: string } => entry.canonical !== null,
  );
  if (resolvedProtectedPaths.length !== protectedPaths.length) {
    return { source, mirrored: [], skipped: [] };
  }

  const mirrored: { agent: string; dir: string }[] = [];
  const skipped: MirrorResult["skipped"] = [];
  const stores = {
    source,
    claudeStore,
    universalStore,
    skills,
    platform,
    cleanupSkills: available.filter((name) => cleanup.has(name)),
    previous: opts.previous,
    skipped,
  };
  for (const { agent, targetDir } of agentSkillDirs(bases)) {
    const outcome = await mirrorAgent(agent, targetDir, stores, () =>
      targetSafety(targetDir, resolvedProtectedPaths),
    );
    if (outcome === "mirrored") mirrored.push({ agent, dir: targetDir });
    else if (outcome) skipped.push({ agent, dir: targetDir, reason: outcome });
  }
  return { source, mirrored, skipped };
}

interface MirrorStores {
  cleanupSkills: string[];
  source: string;
  claudeStore: string;
  universalStore: string;
  skills: string[];
  platform: NodeJS.Platform;
  previous?: ReadonlyMap<string, string>;
  skipped: MirrorResult["skipped"];
}

async function mirrorAgent(
  agent: string,
  targetDir: string,
  stores: MirrorStores,
  safety: () => MirrorSkipReason | null,
): Promise<"mirrored" | MirrorSkipReason | null> {
  const { source, universalStore, cleanupSkills } = stores;
  if (targetDir === stores.claudeStore || targetDir === universalStore) return null; // install-owned
  if (UNIVERSAL_STORE_READERS.has(agent)) {
    // Already reads the universal store (#3294); drop links an older version mirrored here.
    return removeMirrorLinks(targetDir, source, universalStore, cleanupSkills, safety);
  }
  if (!existsSync(dirname(targetDir))) return null; // agent not installed (no marker)
  const attempt = await mirrorInto(
    targetDir,
    stores,
    (skill) => {
      stores.skipped.push({ agent, dir: targetDir, reason: "local_copy", skill });
    },
    safety,
  );
  return attempt.mirrored ? "mirrored" : (attempt.skipReason ?? null);
}
