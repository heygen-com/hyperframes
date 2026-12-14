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
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { deflateRawSync } from "node:zlib";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SKILLS_ROOT = resolve(REPO_ROOT, "skills");
const MAX_INSTALL_COMPRESSION_RATIO = 50;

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

const hasClaudeCli = spawnSync("claude", ["--version"], { encoding: "utf8" }).status === 0;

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

  // fails without the fix: upgrading a cached 0.10.44 repo-root install to the scoped layout must
  // replace the cache with skills/ only, keep 9/6 skill inventories, and avoid root monorepo files.
  it(
    "upgrades a cached 0.10.44 repo-root install to the next release with scoped skills/ cache",
    { skip: !hasClaudeCli || process.platform === "win32" },
    (t) => {
      const base = mkdtempSync(join(tmpdir(), "hf-claude-upgrade-"));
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
        JSON.stringify({ ...currentPlugin, version: "0.10.44" }, null, 2),
      );

      const runClaude = (...args: string[]) => {
        const res = spawnSync("claude", args, {
          encoding: "utf8",
          env: { ...process.env, HOME: home },
        });
        assert.equal(
          res.status,
          0,
          `claude ${args.join(" ")} failed:\n${res.stdout}\n${res.stderr}`,
        );
        return res.stdout;
      };

      runClaude("plugin", "marketplace", "add", market);
      runClaude("plugin", "install", "hyperframes@hyperframes");
      runClaude("plugin", "install", "core-skills@hyperframes");
      assert.ok(
        existsSync(
          join(home, ".claude/plugins/cache/hyperframes/hyperframes/0.10.44/docs/big.txt"),
        ),
        "expected 0.10.44 baseline cache to include repo root docs/",
      );

      // Publish the next version (0.10.45) with the PR's scoped source: "./skills" layout.
      const nextVersion = "0.10.45";
      writeFileSync(
        join(market, ".claude-plugin/marketplace.json"),
        JSON.stringify(currentMarketplace, null, 2),
      );
      mkdirSync(join(market, "skills/.claude-plugin"), { recursive: true });
      const nextPluginJson = JSON.stringify({ ...currentPlugin, version: nextVersion }, null, 2);
      writeFileSync(join(market, ".claude-plugin/plugin.json"), nextPluginJson);
      writeFileSync(join(market, "skills/.claude-plugin/plugin.json"), nextPluginJson);

      runClaude("plugin", "marketplace", "update", "hyperframes");
      runClaude("plugin", "update", "hyperframes@hyperframes");
      runClaude("plugin", "update", "core-skills@hyperframes");

      const newCache = join(home, `.claude/plugins/cache/hyperframes/hyperframes/${nextVersion}`);
      assert.ok(existsSync(join(newCache, ".claude-plugin/plugin.json")));
      assert.ok(existsSync(join(newCache, "hyperframes/SKILL.md")));
      assert.ok(!existsSync(join(newCache, "docs")));
      assert.ok(!existsSync(join(newCache, "bun.lock")));

      const fullDetails = runClaude("plugin", "details", "hyperframes@hyperframes");
      assert.match(fullDetails, /Skills\s*\(9\)/);
      assert.doesNotMatch(fullDetails, /agent-wrapped/);

      const coreDetails = runClaude("plugin", "details", "core-skills@hyperframes");
      assert.match(coreDetails, /Skills\s*\(6\)/);
      assert.doesNotMatch(coreDetails, /figma/);
    },
  );
});
