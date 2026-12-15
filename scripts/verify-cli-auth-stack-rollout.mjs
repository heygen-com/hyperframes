import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

// Parts that landed before the final one, in landing order; each names the main commit it became.
const LANDED_PARTS = ["store-cas", "oauth-flows"];
// The final part carries this manifest, so its seal is reviewed with the pinned landings.
const FINAL_PART = "device-handoff";
const MANIFEST = "scripts/cli-auth-stack-rollout.json";
// The pack step fetches main here from the repository itself; nothing in the release commit names it.
const TRUSTED_MAIN = "refs/gate/main";
const SHA_RE = /^[0-9a-f]{40}$/;

function fail(rule, message) {
  console.error(`::error::${rule}: ${message}`);
  process.exit(1);
}

function git(root, ...args) {
  return execFileSync("git", args, {
    cwd: root,
    encoding: "utf8",
    stdio: "pipe",
    maxBuffer: 256 * 1024 * 1024,
  }).trim();
}

function gitSucceeds(root, ...args) {
  try {
    git(root, ...args);
    return true;
  } catch {
    return false;
  }
}

function manifestAt(root, rev) {
  if (!gitSucceeds(root, "cat-file", "-e", `${rev}:${MANIFEST}`)) return null;
  return JSON.parse(git(root, "show", `${rev}:${MANIFEST}`));
}

function sealedAt(root, rev, part) {
  return manifestAt(root, rev)?.parts?.[part]?.sealed === true;
}

function verifyHead(root) {
  const expected = process.env.EXPECTED_RELEASE_SHA?.trim();
  if (!expected) fail("R0", "EXPECTED_RELEASE_SHA is not set");
  const head = git(root, "rev-parse", "HEAD");
  if (head !== expected) fail("R0", `release checkout is ${head}, expected ${expected}`);
}

function verifyFileCheck(root, name, check) {
  const filePath = resolve(root, check.file);
  if (!existsSync(filePath)) fail("R1", `part '${name}' missing file: ${check.file}`);
  if (typeof check.contains !== "string" || check.contains.length === 0) return;
  if (!readFileSync(filePath, "utf8").includes(check.contains)) {
    fail("R1", `part '${name}' missing '${check.contains}' in ${check.file}`);
  }
}

function verifySealed(root, name, part) {
  if (!part || typeof part !== "object") fail("R1", `manifest is missing part '${name}'`);
  if (part.sealed !== true) fail("R1", `part '${name}' is not sealed for release`);
  if (!Array.isArray(part.checks) || part.checks.length === 0) {
    fail("R1", `part '${name}' has no file checks`);
  }
  for (const check of part.checks) verifyFileCheck(root, name, check);
}

function verifyLanding(root, name, landed, firstParentMain) {
  if (!gitSucceeds(root, "merge-base", "--is-ancestor", landed, "HEAD")) {
    fail("R3", `'${name}' landing ${landed} is not in the release commit`);
  }
  if (!firstParentMain.has(landed)) {
    fail("R3a", `'${name}' landing ${landed} is not on main's first-parent history`);
  }
  const parentSealed = gitSucceeds(root, "rev-parse", "--verify", `${landed}^1`)
    ? sealedAt(root, `${landed}^1`, name)
    : false;
  if (!sealedAt(root, landed, name) || parentSealed) {
    fail("R4", `'${name}' landing ${landed} is not the commit that sealed it`);
  }
}

function landingsOf(manifest) {
  const landings = LANDED_PARTS.map((name) => manifest.parts[name].landedAs);
  for (const [i, landed] of landings.entries()) {
    if (typeof landed !== "string" || !SHA_RE.test(landed)) {
      fail("R2", `'${LANDED_PARTS[i]}' needs landedAs, the 40-hex main commit it became`);
    }
  }
  if (new Set(landings).size !== landings.length) fail("R2", "parts name the same landing commit");
  if (manifest.parts[FINAL_PART].landedAs !== undefined) {
    fail("R6", `'${FINAL_PART}' carries this manifest and cannot name its own landing`);
  }
  return landings;
}

function trustedFirstParentMain(root) {
  if (!gitSucceeds(root, "rev-parse", "--verify", `${TRUSTED_MAIN}^{commit}`)) {
    fail("R3a", `${TRUSTED_MAIN} is missing; the pack step fetches it from origin`);
  }
  return new Set(git(root, "rev-list", "--first-parent", TRUSTED_MAIN).split("\n").filter(Boolean));
}

function verifyOrder(root, landings) {
  for (let i = 1; i < landings.length; i++) {
    const [earlier, later] = [landings[i - 1], landings[i]];
    const earlierName = LANDED_PARTS[i - 1];
    const inOrder =
      sealedAt(root, later, earlierName) &&
      gitSucceeds(root, "merge-base", "--is-ancestor", earlier, later);
    if (!inOrder) fail("R5", `'${LANDED_PARTS[i]}' landed before '${earlierName}'`);
  }
}

function main() {
  const root = process.cwd();
  verifyHead(root);
  const manifest = manifestAt(root, "HEAD");
  if (!manifest) fail("R1", `missing ${MANIFEST}`);
  for (const name of [...LANDED_PARTS, FINAL_PART])
    verifySealed(root, name, manifest.parts?.[name]);
  const landings = landingsOf(manifest);
  const firstParentMain = trustedFirstParentMain(root);
  for (const [i, landed] of landings.entries()) {
    verifyLanding(root, LANDED_PARTS[i], landed, firstParentMain);
  }
  verifyOrder(root, landings);
  console.log("CLI credential-store rollout manifest verified.");
}

main();
