import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const script = join(import.meta.dirname, "test-skills-fresh.sh");
const original = '{"name":"keep-me"}\n';

for (const scenario of [
  "blocked parent",
  "mkdir failure",
  "cd failure",
  "collision",
  "replaced directory",
  "empty parent",
  "occupied manifest",
  "write failure",
  "fresh directory",
]) {
  test(`fresh skills workspace: ${scenario}`, (t) => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "hf-fresh-")));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const parent = join(dir, "test projects");
    const child = join(parent, "skills-fresh-123456");
    const hooks = join(dir, "setup.sh");
    writeFileSync(join(dir, "package.json"), original);
    if (scenario === "blocked parent") writeFileSync(parent, "occupied");
    else {
      mkdirSync(parent);
      if (scenario !== "empty parent") writeFileSync(join(parent, "package.json"), original);
    }

    // Fail directory operations without relying on permissions, even when running as root.
    writeFileSync(
      hooks,
      `
date() { echo 123456; }
bun() { :; }
cat() { [[ "$SCENARIO" != "write failure" ]] && command cat "$@"; }
node() { :; }
mkdir() {
  if [[ "$*" == *skills-fresh-123456 ]]; then
    case "$SCENARIO" in
      "mkdir failure") return 1 ;;
      collision) command mkdir "$CHILD" && echo occupied > "$CHILD/package.json" ;;
    esac
  fi
  command mkdir "$@"
}
cd() {
  if [[ "$*" == *skills-fresh-123456 ]]; then
    case "$SCENARIO" in
      "cd failure") return 1 ;;
      "replaced directory"|"empty parent") rmdir "$CHILD" && ln -s "$TEST_PARENT" "$CHILD" || exit 2 ;;
      "occupied manifest") echo occupied > "$CHILD/package.json" ;;
    esac
  fi
  builtin cd "$@"
}

# Record install attempts and supply only the files the script checks.
npm() {
  [[ "$1" == install ]] || return 0
  pwd > "$HOME/installed"
  [[ "$SCENARIO" == "fresh directory" ]] || return 1
  local bin=node_modules/.bin
  if [[ "$2" == -g ]]; then bin="$5/bin"; fi
  mkdir -p "$bin" && touch "$bin/hyperframes" && chmod +x "$bin/hyperframes"
}
npx() { mkdir -p .agents/skills; }
`,
    );
    const result = spawnSync("bash", [script, "--no-build"], {
      cwd: dir,
      env: {
        PATH: process.env.PATH,
        HOME: dir,
        BASH_ENV: hooks,
        TEST_PARENT: parent,
        CHILD: child,
        SCENARIO: scenario,
      },
      encoding: "utf8",
    });
    assert.ifError(result.error);
    assert.equal(readFileSync(join(dir, "package.json"), "utf8"), original);
    if (scenario === "empty parent") {
      assert.equal(existsSync(join(parent, "package.json")), false);
    } else if (scenario !== "blocked parent") {
      assert.equal(readFileSync(join(parent, "package.json"), "utf8"), original);
    }
    const installed = join(dir, "installed");
    if (scenario === "fresh directory") {
      assert.equal(result.status, 0, result.stderr);
      assert.equal(readFileSync(installed, "utf8").trim(), child);
      assert.match(result.stdout, /cd .*test\\ projects\/skills-fresh-123456/);
      assert.equal(
        JSON.parse(readFileSync(join(child, "package.json"), "utf8")).name,
        "skills-fresh-123456",
      );
    } else {
      assert.equal(result.status, 1);
      if (scenario === "collision" || scenario === "occupied manifest")
        assert.equal(readFileSync(join(child, "package.json"), "utf8"), "occupied\n");
      assert.equal(existsSync(installed), false);
    }
  });
}
