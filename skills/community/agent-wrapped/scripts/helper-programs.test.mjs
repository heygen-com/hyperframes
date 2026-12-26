import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const scripts = fileURLToPath(new URL(".", import.meta.url));
// Absolute, because the scripts below run with a PATH that has no Python on it.
const python = ["python3", "python"]
  .map((name) =>
    spawnSync(
      name,
      ["-c", "import sys; assert sys.version_info >= (3, 9); print(sys.executable)"],
      { encoding: "utf8" },
    ),
  )
  .find((result) => result.status === 0)
  ?.stdout.trim();
// The stand-in programs are shell scripts.
const skip = !python || process.platform === "win32";
const helpers = ["zstd", "ffprobe", "ffmpeg"];

function program(dir, name, body) {
  mkdirSync(dir, { recursive: true });
  for (const file of [join(dir, name), join(dir, `${name}.exe`)]) {
    writeFileSync(file, `#!/bin/sh\n${body}\n`);
    chmodSync(file, 0o755);
  }
}

function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "agent-wrapped-helpers-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const project = join(root, "project");
  const plantedRan = join(root, "planted-ran");
  for (const dir of [project, join(project, "bin"), join(project, "node_modules", ".bin")]) {
    for (const name of helpers) program(dir, name, `touch "${plantedRan}"\nexit 1`);
  }
  const tools = join(root, "tools");
  // Shell builtins only: the test PATH holds no folder with cat in it.
  program(tools, "zstd", 'while IFS= read -r line; do printf "%s\\n" "$line"; done < "$2"');
  program(tools, "ffprobe", "echo 4.0");
  program(tools, "ffmpeg", "printf poster");
  // An empty entry, relative entries and an absolute entry inside the project.
  const projectOnly = ["", ".", "bin", "node_modules/.bin", join(project, "bin")].join(delimiter);
  return { project, plantedRan, tools, projectOnly };
}

function pickerIn(project, path) {
  const out = join(project, "films");
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, "Codex-Wrapped.mp4"), "");
  const manifest = join(project, "films.json");
  writeFileSync(
    manifest,
    JSON.stringify({
      title: "Choose",
      films: [{ name: "Codex", note: "n", detail: "d", file: "Codex-Wrapped.mp4" }],
    }),
  );
  const result = spawnSync(python, ["-B", join(scripts, "picker.py"), manifest, out], {
    cwd: project,
    encoding: "utf8",
    env: { ...process.env, PATH: path },
  });
  return { result, page: join(out, "Watch Wrapped.html") };
}

function codexIn(project, path) {
  const home = join(project, "codex-home");
  mkdirSync(home, { recursive: true });
  const rollout = join(home, "rollout.jsonl");
  const line = (total) =>
    JSON.stringify({
      type: "event_msg",
      timestamp: "2026-12-01T10:00:00Z",
      payload: { type: "token_count", info: { total_token_usage: { total_tokens: total } } },
    });
  writeFileSync(`${rollout}.zst`, `${line(10)}\n${line(25)}\n`);
  const code = `import sys, json, sqlite3
sys.path.insert(0, ${JSON.stringify(scripts)})
from collections import Counter
from pathlib import Path
home = Path(${JSON.stringify(home)})
con = sqlite3.connect(str(home / "state_1.sqlite"))
con.execute("CREATE TABLE threads (id TEXT, rollout_path TEXT, tokens_used INTEGER, source TEXT, thread_source TEXT, agent_nickname TEXT)")
con.execute("INSERT INTO threads VALUES ('t1', ?, 25, 'cli', NULL, NULL)", (${JSON.stringify(rollout)},))
con.commit(); con.close()
from surfaces import codex_tokens
try:
    print(json.dumps([n for _, _, n in codex_tokens(home, Counter())]))
except FileNotFoundError as error:
    print("missing:", error.filename)
`;
  return spawnSync(python, ["-B", "-c", code], {
    cwd: project,
    encoding: "utf8",
    env: { ...process.env, PATH: path },
  });
}

test("picker never starts an ffprobe or ffmpeg from the project folder", { skip }, (t) => {
  const { project, plantedRan, projectOnly } = fixture(t);
  const { result, page } = pickerIn(project, projectOnly);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /No such file or directory: 'ffprobe'/);
  assert.equal(existsSync(plantedRan), false);
  assert.equal(existsSync(page), false);
});

test("picker uses ffprobe and ffmpeg from PATH folders outside the project", { skip }, (t) => {
  const { project, plantedRan, tools, projectOnly } = fixture(t);
  const { result, page } = pickerIn(project, `${projectOnly}${delimiter}${tools}`);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(existsSync(plantedRan), false);
  assert.match(readFileSync(page, "utf8"), /"seconds": 4/);
});

test("codex token reader never starts a zstd from the project folder", { skip }, (t) => {
  const { project, plantedRan, projectOnly } = fixture(t);
  const result = codexIn(project, projectOnly);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), "missing: zstd");
  assert.equal(existsSync(plantedRan), false);
});

test("codex token reader uses zstd from PATH folders outside the project", { skip }, (t) => {
  const { project, plantedRan, tools, projectOnly } = fixture(t);
  const result = codexIn(project, `${projectOnly}${delimiter}${tools}`);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), [10, 15]);
  assert.equal(existsSync(plantedRan), false);
});

test("the skill ships the same program lookup as media-use", () => {
  assert.equal(
    readFileSync(join(scripts, "trusted_program.py"), "utf8"),
    readFileSync(join(scripts, "../../../media-use/audio/scripts/trusted_program.py"), "utf8"),
  );
});
