import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { InvalidProjectError, resolveProjectOrThrow } from "./project.js";

let root: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "hf-hint-")));
});

afterEach(() => {
  vi.unstubAllGlobals();
  rmSync(root, { recursive: true, force: true });
});

function emptyProject(name: string): string {
  const dir = join(root, name);
  mkdirSync(dir);
  writeFileSync(join(dir, "index.html"), "");
  return dir;
}

function hintFor(dir: string): string {
  try {
    resolveProjectOrThrow(dir);
  } catch (error) {
    if (error instanceof InvalidProjectError) return error.suggestion ?? "";
  }
  throw new Error("an empty index.html was accepted");
}

const commandsIn = (hint: string) => [
  /(npx hyperframes history(?: --dir .*?)?) lists the change/s.exec(hint)![1]!,
  /(npx hyperframes history undo <its id>.*?) takes it back/s.exec(hint)![1]!,
];

// Windows refuses some of these in a folder name.
it
  .skipIf(process.platform === "win32")
  .each([
    "my film",
    "$HOME",
    "$(touch made)",
    "`touch made`",
    'say "hi"',
    "it's $5",
    "-rf",
    "100%",
    "%PATH%",
    "a;b&c",
  ])("the suggested commands read the folder name %j back exactly", (name) => {
  const dir = emptyProject(name);
  for (const command of commandsIn(hintFor(dir))) {
    const line = `npx() { printf '%s\\n' "$@"; }; ${command.replace("<its id>", "id1")}`;
    const words = execFileSync("/bin/sh", [], { cwd: root, encoding: "utf8", input: line });
    expect(words).toContain(`\n--dir\n${dir}\n`);
  }
});

it.skipIf(process.platform === "win32").each([
  ["a line break", "a\nb", "linux"],
  ["a dollar sign on Windows", "$(calc)", "win32"],
  ["a backtick on Windows", "a`b", "win32"],
  ["a double quote on Windows", 'a" & calc "', "win32"],
  ["a variable on Windows", "%PATH%", "win32"],
])("a folder name with %s stays out of the commands", (_case, name, platform) => {
  const dir = emptyProject(name);
  vi.stubGlobal("process", Object.create(process, { platform: { value: platform } }));
  const hint = hintFor(dir);
  expect(hint).toContain("from the project folder, npx hyperframes history lists the change");
  expect(hint).toContain("npx hyperframes history undo <its id> takes it back");
  expect(hint).not.toContain(name);
});
