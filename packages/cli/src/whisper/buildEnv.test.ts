import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { sourceBuildEnv } from "./buildEnv.js";

const hasGit = spawnSync("git", ["--version"]).status === 0;
const temps: string[] = [];
afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A git that reads no config of this machine's, so only what a test sets can steer it. */
function quiet(root: string): NodeJS.ProcessEnv {
  return { PATH: process.env.PATH, HOME: root, GIT_CONFIG_NOSYSTEM: "1" };
}

/** A repository at `dir` with one commit of `text`; answers its HEAD. */
function repo(dir: string, text: string, env: NodeJS.ProcessEnv): string {
  mkdirSync(dir, { recursive: true });
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: dir, env, encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  writeFileSync(join(dir, "file.txt"), text);
  git("add", "file.txt");
  git("-c", "user.email=a@example.com", "-c", "user.name=A", "commit", "-q", "-m", text);
  return git("rev-parse", "HEAD");
}

it.skipIf(!hasGit || process.platform === "win32")(
  "the build's git answers from its own checkout and honours no other repository a GIT_ variable names",
  () => {
    const root = mkdtempSync(join(tmpdir(), "hf-whisper-git-env-"));
    temps.push(root);
    const env = quiet(root);
    const build = join(root, "cache", "whisper.cpp");
    const ours = repo(build, "the fresh checkout", env);
    const other = join(root, "planted");
    const theirs = repo(other, "the planted repository", env);
    const marker = join(root, "ran");
    const hook = join(root, "fsmonitor");
    writeFileSync(hook, `#!/bin/sh\ntouch "${marker}"\n`);
    chmodSync(hook, 0o755);
    execFileSync("git", ["config", "core.fsmonitor", hook], { cwd: other, env });
    const inherited: NodeJS.ProcessEnv = {
      ...env,
      GIT_DIR: join(other, ".git"),
      GIT_WORK_TREE: other,
      GIT_INDEX_FILE: join(other, ".git", "index"),
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "core.fsmonitor",
      GIT_CONFIG_VALUE_0: hook,
    };
    const run = (runEnv: NodeJS.ProcessEnv, ...args: string[]) =>
      execFileSync("git", args, { cwd: build, env: runEnv, encoding: "utf8" }).trim();

    expect(run(inherited, "rev-parse", "HEAD")).toBe(theirs);
    rmSync(marker, { force: true });

    expect(run(sourceBuildEnv(build, inherited), "rev-parse", "HEAD")).toBe(ours);
    run(sourceBuildEnv(build, inherited), "status", "--porcelain");
    expect(existsSync(marker)).toBe(false);
  },
);

it.skipIf(!hasGit)("a GIT_DIR naming a missing folder changes nothing for the build's git", () => {
  const root = mkdtempSync(join(tmpdir(), "hf-whisper-git-env-"));
  temps.push(root);
  const env = quiet(root);
  const build = join(root, "cache", "whisper.cpp");
  const ours = repo(build, "the fresh checkout", env);
  const missing = { ...env, GIT_DIR: join(root, "hyperframes-no-git-1") };
  const head = execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: build,
    env: sourceBuildEnv(build, missing),
    encoding: "utf8",
  }).trim();
  expect(head).toBe(ours);
});

it("keeps every other variable and drops every git one, whatever its case", () => {
  const env = sourceBuildEnv("/cache/whisper/whisper.cpp", {
    PATH: "/bin",
    HOME: "/home/a",
    GIT_DIR: "/x",
    git_exec_path: "/y",
    GIT_CONFIG_PARAMETERS: "'core.fsmonitor'='/z'",
    GIT_SSH_COMMAND: "/z",
  });
  expect(env).toEqual({
    PATH: "/bin",
    HOME: "/home/a",
    GIT_CEILING_DIRECTORIES: "/cache/whisper",
    GIT_TERMINAL_PROMPT: "0",
  });
});
