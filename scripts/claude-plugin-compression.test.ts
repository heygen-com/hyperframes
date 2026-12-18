import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { describe, it, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { deflateRawSync } from "node:zlib";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SKILLS_ROOT = resolve(REPO_ROOT, "skills");
const MAX_INSTALL_COMPRESSION_RATIO = 50;
const LAST_REPO_ROOT_PLUGIN_VERSION = "0.10.44";

function collectFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...collectFiles(full));
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

function compressionRatio(bytes: Buffer): number {
  const compressedBytes = deflateRawSync(bytes).byteLength;
  return bytes.byteLength / compressedBytes;
}

function compareSemverCore(a: string, b: string): number {
  const parse = (v: string) =>
    v
      .split("-")[0]!
      .split(".")
      .map((n) => Number.parseInt(n, 10));
  const [aMaj = 0, aMin = 0, aPat = 0] = parse(a);
  const [bMaj = 0, bMin = 0, bPat = 0] = parse(b);
  if (aMaj !== bMaj) return aMaj - bMaj;
  if (aMin !== bMin) return aMin - bMin;
  return aPat - bPat;
}

function runCommand(cmd: string, args: string[], cwd: string, env: NodeJS.ProcessEnv): string {
  const res = spawnSync(cmd, args, { cwd, env, encoding: "utf8" });
  assert.equal(res.status, 0, `${cmd} ${args.join(" ")} failed:\n${res.stdout}\n${res.stderr}`);
  return res.stdout;
}

const hasClaudeCli = spawnSync("claude", ["--version"], { encoding: "utf8" }).status === 0;

function verifyUpgradeWithCheckedInManifests(t: TestContext, transport: "git" | "local"): void {
  const base = mkdtempSync(join(tmpdir(), `hf-claude-upgrade-${transport}-`));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const home = join(base, "home");
  mkdirSync(home, { mode: 0o700 });
  const market = join(base, "repo");
  mkdirSync(join(market, ".claude-plugin"), { recursive: true });
  mkdirSync(join(market, "docs"), { recursive: true });
  writeFileSync(join(market, "docs/big.txt"), "x".repeat(64 * 1024));
  writeFileSync(join(market, "bun.lock"), "{}\n");
  cpSync(SKILLS_ROOT, join(market, "skills"), { recursive: true });
  rmSync(join(market, "skills/.claude-plugin"), { recursive: true, force: true });

  const currentMarketplace = JSON.parse(
    readFileSync(join(REPO_ROOT, ".claude-plugin/marketplace.json"), "utf8"),
  );
  const currentPlugin = JSON.parse(
    readFileSync(join(REPO_ROOT, ".claude-plugin/plugin.json"), "utf8"),
  );
  const scopedPlugin = JSON.parse(
    readFileSync(join(REPO_ROOT, "skills/.claude-plugin/plugin.json"), "utf8"),
  );
  assert.equal(scopedPlugin.version, currentPlugin.version);

  // Seed the 0.10.44 repo-root layout (source: "./", skills: "./skills/<name>").
  const oldMarketplace = structuredClone(currentMarketplace);
  for (const entry of oldMarketplace.plugins) {
    entry.source = "./";
    entry.skills = entry.skills.map((s: string) => s.replace(/^\.\//, "./skills/"));
  }
  writeFileSync(
    join(market, ".claude-plugin/marketplace.json"),
    JSON.stringify(oldMarketplace, null, 2),
  );
  writeFileSync(
    join(market, ".claude-plugin/plugin.json"),
    JSON.stringify({ ...currentPlugin, version: LAST_REPO_ROOT_PLUGIN_VERSION }, null, 2),
  );

  const env = { ...process.env, HOME: home };
  let marketplaceSource = market;
  if (transport === "git") {
    runCommand("git", ["init", "-b", "main"], market, env);
    runCommand("git", ["config", "user.email", "test@example.invalid"], market, env);
    runCommand("git", ["config", "user.name", "Release Test"], market, env);
    runCommand("git", ["add", "."], market, env);
    runCommand("git", ["commit", "-m", "v0.10.44 repo-root layout"], market, env);
    const remoteUrl = "https://example.invalid/hyperframes.git";
    writeFileSync(
      join(home, ".gitconfig"),
      `[url "file://${market}"]\n\tinsteadOf = ${remoteUrl}\n`,
    );
    marketplaceSource = remoteUrl;
  }

  const runClaude = (...args: string[]) => runCommand("claude", args, base, env);

  runClaude("plugin", "marketplace", "add", marketplaceSource);
  runClaude("plugin", "install", "hyperframes@hyperframes");
  runClaude("plugin", "install", "core-skills@hyperframes");
  assert.ok(
    existsSync(
      join(
        home,
        `.claude/plugins/cache/hyperframes/hyperframes/${LAST_REPO_ROOT_PLUGIN_VERSION}/docs/big.txt`,
      ),
    ),
    "expected 0.10.44 baseline cache to include repo root docs/",
  );

  // Copy the checked-in candidate manifests verbatim without synthesizing a version bump.
  cpSync(
    join(REPO_ROOT, ".claude-plugin/marketplace.json"),
    join(market, ".claude-plugin/marketplace.json"),
  );
  cpSync(join(REPO_ROOT, ".claude-plugin/plugin.json"), join(market, ".claude-plugin/plugin.json"));
  mkdirSync(join(market, "skills/.claude-plugin"), { recursive: true });
  cpSync(
    join(REPO_ROOT, "skills/.claude-plugin/plugin.json"),
    join(market, "skills/.claude-plugin/plugin.json"),
  );
  if (transport === "git") {
    runCommand("git", ["add", "."], market, env);
    runCommand("git", ["commit", "-m", "candidate scoped skills layout"], market, env);
  }

  runClaude("plugin", "marketplace", "update", "hyperframes");
  runClaude("plugin", "update", "hyperframes@hyperframes");
  runClaude("plugin", "update", "core-skills@hyperframes");

  const candidateVersion = scopedPlugin.version as string;
  const newCache = join(home, `.claude/plugins/cache/hyperframes/hyperframes/${candidateVersion}`);
  assert.ok(existsSync(join(newCache, ".claude-plugin/plugin.json")));
  assert.ok(
    existsSync(join(newCache, "hyperframes/SKILL.md")),
    `expected scoped hyperframes/SKILL.md in active cache for ${candidateVersion}`,
  );
  assert.ok(!existsSync(join(newCache, "docs")));
  assert.ok(!existsSync(join(newCache, "bun.lock")));

  const fullDetails = runClaude("plugin", "details", "hyperframes@hyperframes");
  assert.match(fullDetails, /Skills\s*\(9\)/);
  assert.doesNotMatch(fullDetails, /agent-wrapped/);

  const coreDetails = runClaude("plugin", "details", "core-skills@hyperframes");
  assert.match(coreDetails, /Skills\s*\(6\)/);
  assert.doesNotMatch(coreDetails, /figma/);
}

describe("Claude plugin install payload", () => {
  it("keeps bundled skills/ files below the suspicious compression-ratio guard", () => {
    const files = collectFiles(SKILLS_ROOT);
    assert.ok(files.length > 0, "expected files under skills/");
    for (const file of files) {
      const bytes = readFileSync(file);
      if (bytes.byteLength === 0) continue;
      const ratio = compressionRatio(bytes);

      assert.ok(
        ratio <= MAX_INSTALL_COMPRESSION_RATIO,
        `${relative(REPO_ROOT, file)} compresses at ${ratio.toFixed(1)}:1, above the ${MAX_INSTALL_COMPRESSION_RATIO}:1 install guard`,
      );
    }
  });

  // fails without the fix: shipping source: "./skills" at 0.10.44 leaves existing caches stale.
  it("ships the scoped skills/ marketplace layout only with a version newer than 0.10.44", () => {
    const marketplace = JSON.parse(
      readFileSync(join(REPO_ROOT, ".claude-plugin/marketplace.json"), "utf8"),
    ) as { plugins: Array<{ source: string; skills: string[] }> };
    const rootPlugin = JSON.parse(
      readFileSync(join(REPO_ROOT, ".claude-plugin/plugin.json"), "utf8"),
    ) as { version: string };
    const scopedPlugin = JSON.parse(
      readFileSync(join(REPO_ROOT, "skills/.claude-plugin/plugin.json"), "utf8"),
    ) as { version: string };
    const cliPkg = JSON.parse(
      readFileSync(join(REPO_ROOT, "packages/cli/package.json"), "utf8"),
    ) as { version: string };

    assert.equal(scopedPlugin.version, rootPlugin.version);
    assert.equal(cliPkg.version, rootPlugin.version);
    for (const plugin of marketplace.plugins) {
      assert.equal(plugin.source, "./skills");
      for (const skill of plugin.skills) {
        assert.ok(skill.startsWith("./") && !skill.startsWith("./skills/"));
      }
    }
    assert.ok(
      compareSemverCore(scopedPlugin.version, LAST_REPO_ROOT_PLUGIN_VERSION) > 0,
      `scoped skills/ layout must ship with version > ${LAST_REPO_ROOT_PLUGIN_VERSION}, found ${scopedPlugin.version}`,
    );
  });

  // fails without the fix: upgrading a cached 0.10.44 git marketplace install without bumping
  // the checked-in manifest version leaves the old repo-root cache active and misses hyperframes/SKILL.md.
  it(
    "upgrades a cached 0.10.44 git marketplace install using the checked-in manifests",
    { skip: !hasClaudeCli || process.platform === "win32" },
    (t) => {
      verifyUpgradeWithCheckedInManifests(t, "git");
    },
  );

  it(
    "upgrades a cached 0.10.44 local marketplace install using the checked-in manifests",
    { skip: !hasClaudeCli || process.platform === "win32" },
    (t) => {
      verifyUpgradeWithCheckedInManifests(t, "local");
    },
  );
});
