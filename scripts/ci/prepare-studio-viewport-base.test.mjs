import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

const scriptPath = resolve("scripts/ci/prepare-studio-viewport-base.sh");

function runGit(cwd, args) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  }).trim();
}

function makeFixtureRepo(t) {
  const root = mkdtempSync(join(tmpdir(), "hf-viewport-base-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const origin = join(root, "origin.git");
  const work = join(root, "work");
  const bin = join(root, "bin");
  const log = join(root, "bun.log");
  mkdirSync(origin, { recursive: true });
  mkdirSync(work, { recursive: true });
  mkdirSync(bin, { recursive: true });
  runGit(origin, ["init", "--bare", "-b", "main"]);
  runGit(work, ["init", "-b", "main"]);
  runGit(work, ["remote", "add", "origin", origin]);

  const fakeBun = join(bin, "bun");
  writeFileSync(fakeBun, `#!/usr/bin/env bash\necho "$*" >> "${log}"\n`, "utf8");
  chmodSync(fakeBun, 0o755);

  mkdirSync(join(work, "scripts/ci"), { recursive: true });
  writeFileSync(
    join(work, "scripts/ci/install-workspace-dependencies.sh"),
    "#!/usr/bin/env bash\nexit 0\n",
  );
  chmodSync(join(work, "scripts/ci/install-workspace-dependencies.sh"), 0o755);

  writeFileSync(join(work, "bun.lock"), "lock\n");
  writeFileSync(join(work, "package.json"), "{}\n");
  writeFileSync(join(work, "tsconfig.json"), "{}\n");
  for (const pkg of ["parsers", "lint", "studio-server", "core", "studio"]) {
    mkdirSync(join(work, "packages", pkg, "src"), { recursive: true });
    writeFileSync(join(work, "packages", pkg, "src/index.ts"), `export const p = "${pkg}";\n`);
  }
  // Real packages/core/src/generated already exists in git with tracked test files.
  mkdirSync(join(work, "packages/core/src/generated"), { recursive: true });
  writeFileSync(join(work, "packages/core/src/generated/tracked.test.ts"), "// tracked\n");
  runGit(work, ["add", "."]);
  runGit(work, ["commit", "-m", "base"]);
  runGit(work, ["push", "-u", "origin", "main"]);

  for (const pkg of ["parsers", "lint", "studio-server", "core"]) {
    mkdirSync(join(work, "packages", pkg, "dist"), { recursive: true });
    writeFileSync(join(work, "packages", pkg, "dist/index.js"), `built-${pkg}\n`);
  }
  mkdirSync(join(work, "packages/core/src/generated"), { recursive: true });
  writeFileSync(
    join(work, "packages/core/src/generated/runtime-inline.ts"),
    "export const r = 1;\n",
  );
  mkdirSync(join(work, "packages/studio/data/projects/timeline-virtualization"), {
    recursive: true,
  });
  writeFileSync(
    join(work, "packages/studio/data/projects/timeline-virtualization/index.html"),
    "<html></html>\n",
  );

  return { root, work, bin, log };
}

test("prepare-studio-viewport-base reuses prebuilt prereq outputs when only studio changed", (t) => {
  const { root, work, bin, log } = makeFixtureRepo(t);
  writeFileSync(join(work, "packages/studio/src/index.ts"), 'export const p = "studio-v2";\n');
  runGit(work, ["add", "packages/studio/src/index.ts"]);
  runGit(work, ["commit", "-m", "studio only"]);

  const baseDir = join(root, "studio-base");
  execFileSync("bash", [scriptPath, baseDir], {
    cwd: work,
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, GITHUB_WORKSPACE: work },
  });

  assert.equal(readFileSync(join(baseDir, "packages/core/dist/index.js"), "utf8"), "built-core\n");
  assert.equal(existsSync(join(baseDir, "packages/core/src/generated/runtime-inline.ts")), true);
  assert.equal(
    existsSync(join(baseDir, "packages/studio/data/projects/timeline-virtualization/index.html")),
    true,
  );
  assert.equal(existsSync(log), false, "bun build must be skipped when prereqs are unchanged");
});

test("prepare-studio-viewport-base rebuilds prereq packages when core changed", (t) => {
  const { root, work, bin, log } = makeFixtureRepo(t);
  writeFileSync(join(work, "packages/core/src/index.ts"), 'export const p = "core-v2";\n');
  runGit(work, ["add", "packages/core/src/index.ts"]);
  runGit(work, ["commit", "-m", "core changed"]);

  const baseDir = join(root, "studio-base");
  execFileSync("bash", [scriptPath, baseDir], {
    cwd: work,
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, GITHUB_WORKSPACE: work },
  });

  const calls = readFileSync(log, "utf8");
  assert.match(calls, /--filter @hyperframes\/\{parsers,lint,studio-server\} build/);
  assert.match(calls, /--cwd packages\/core build/);
});
