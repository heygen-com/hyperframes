import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

const REQUIRED_STACK_PARTS = ["store-cas", "oauth-flows", "device-handoff"];
const SHA_RE = /^[0-9a-f]{40}$/;

function fail(message) {
  console.error(`::error::${message}`);
  process.exit(1);
}

function git(cwd, ...args) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" }).trim();
}

function verifyHeadMatchesExpected(root) {
  const expectedSha = process.env.EXPECTED_RELEASE_SHA?.trim();
  if (!expectedSha) return;
  const headSha = git(root, "rev-parse", "HEAD");
  if (headSha !== expectedSha) {
    fail(`release checkout mismatch: HEAD is ${headSha}, expected ${expectedSha}`);
  }
}

function verifyFileCheck(root, name, check) {
  const filePath = resolve(root, check.file);
  if (!existsSync(filePath)) {
    fail(`CLI credential-store rollout part '${name}' missing file: ${check.file}`);
  }
  if (typeof check.contains !== "string" || check.contains.length === 0) return;
  const content = readFileSync(filePath, "utf8");
  if (!content.includes(check.contains)) {
    fail(
      `CLI credential-store rollout part '${name}' missing '${check.contains}' in ${check.file}`,
    );
  }
}

function verifyPart(root, name, part) {
  if (!part || typeof part !== "object") {
    fail(`CLI credential-store rollout manifest is missing part '${name}'`);
  }
  if (part.sealed !== true) {
    fail(`CLI credential-store rollout part '${name}' is not sealed for release`);
  }
  if (!Array.isArray(part.checks) || part.checks.length === 0) {
    fail(`CLI credential-store rollout part '${name}' has no file checks`);
  }
  for (const check of part.checks) verifyFileCheck(root, name, check);
}

// Squash merges drop branch commits, so the evidence is the main commits the earlier parts became.
function verifyAncestors(root, ancestors) {
  if (!Array.isArray(ancestors) || ancestors.length === 0) {
    fail("requiredAncestors must list the main commits of the merged stack parts");
  }
  for (const sha of ancestors) {
    if (typeof sha !== "string" || !SHA_RE.test(sha)) {
      fail(`invalid commit SHA in requiredAncestors: ${String(sha)}`);
    }
    try {
      git(root, "merge-base", "--is-ancestor", sha, "HEAD");
    } catch {
      fail(`release commit HEAD does not contain required ancestor ${sha}`);
    }
  }
}

function main() {
  const root = process.cwd();
  verifyHeadMatchesExpected(root);

  const manifestPath = resolve(root, "scripts/cli-auth-stack-rollout.json");
  if (!existsSync(manifestPath)) {
    fail("missing scripts/cli-auth-stack-rollout.json");
  }
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  if (!Array.isArray(manifest.requiredParts)) {
    fail("rollout manifest missing requiredParts");
  }
  for (const name of REQUIRED_STACK_PARTS) {
    if (!manifest.requiredParts.includes(name)) {
      fail(`rollout manifest missing required part '${name}'`);
    }
    verifyPart(root, name, manifest.parts?.[name]);
  }
  verifyAncestors(root, manifest.requiredAncestors);
  console.log("CLI credential-store rollout manifest verified.");
}

main();
