import { spawn, type ChildProcess } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { InstallerOptions } from "../autoInstall.js";

// Runs the real detached installer; the "install" only writes a marker file.
const TSX = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;
const INSTALLER = fileURLToPath(new URL("../autoInstall.ts", import.meta.url));
const dirs: string[] = [];
const children: ChildProcess[] = [];

afterEach(() => {
  for (const child of children.splice(0)) child.kill();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function setup(staleMs = 60_000) {
  const dir = mkdtempSync(join(tmpdir(), "hf-installer-"));
  dirs.push(dir);
  const runningDir = join(dir, "running");
  mkdirSync(runningDir);
  const marker = join(dir, "installed");
  const options: InstallerOptions = {
    cwd: dir,
    configFile: join(dir, "config.json"),
    version: "9.9.9",
    bin: process.execPath,
    args: [
      "-e",
      `const fs = require("node:fs");
       fs.writeFileSync(${JSON.stringify(marker)}, JSON.stringify({
         cwd: process.cwd(), localConfig: fs.existsSync("bunfig.toml")
       }));`,
    ],
    runningDir,
    pollMs: 50,
    maxWaitMs: 60_000,
    staleMs,
  };
  const script = ["--import", TSX, INSTALLER, JSON.stringify(options)];
  return { dir, runningDir, marker, script };
}

function start(args: string[], cwd?: string): ChildProcess {
  const child = spawn(process.execPath, args, { cwd, stdio: "ignore" });
  children.push(child);
  return child;
}

const exited = (child: ChildProcess) =>
  child.exitCode !== null || child.signalCode !== null
    ? Promise.resolve()
    : new Promise<void>((resolve) => child.once("exit", () => resolve()));
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(check: () => boolean): Promise<void> {
  while (!check()) await sleep(25);
}

function backdate(file: string): void {
  const tenMinutesAgo = new Date(Date.now() - 10 * 60_000);
  utimesSync(file, tenMinutesAgo, tenMinutesAgo);
}

async function expectInstalledAndRemoved(script: string[], marker: string, file: string) {
  await exited(start(script));
  expect(existsSync(marker)).toBe(true);
  expect(existsSync(file)).toBe(false);
}

function registerCli(runningDir: string): ChildProcess {
  const cli = start(["-e", "setInterval(() => {}, 1000)"]);
  writeFileSync(join(runningDir, String(cli.pid)), "");
  return cli;
}

it("runs the manager in the selected home even when the installer starts in a project", async () => {
  const { dir, marker, script } = setup();
  const project = join(dir, "project");
  mkdirSync(project);
  writeFileSync(join(project, "bunfig.toml"), "[install]\nexact = true\n");

  await exited(start(script, project));

  expect(JSON.parse(readFileSync(marker, "utf8"))).toEqual({
    cwd: realpathSync(dir),
    localConfig: false,
  });
});

it("never replaces package files while a CLI process is running, then installs once it exits", async () => {
  const { dir, runningDir, marker, script } = setup();
  const cli = registerCli(runningDir);
  const installer = start(script);

  await sleep(1000);
  expect(existsSync(marker)).toBe(false);

  cli.kill();
  await exited(installer);
  expect(existsSync(marker)).toBe(true);
  expect(JSON.parse(readFileSync(join(dir, "config.json"), "utf-8")).completedUpdate).toMatchObject(
    { version: "9.9.9", ok: true },
  );
});

it("does not wait on a CLI process that died without cleaning up", async () => {
  const { runningDir, marker, script } = setup();
  const dead = start(["-e", ""]);
  await exited(dead);
  const staleFile = join(runningDir, String(dead.pid));
  writeFileSync(staleFile, "");

  await expectInstalledAndRemoved(script, marker, staleFile);
});

it("keeps waiting on a live command whose file looks old after the machine slept", async () => {
  const { runningDir, marker, script } = setup();
  const cli = registerCli(runningDir);
  const file = join(runningDir, String(cli.pid));
  backdate(file);
  const installer = start(script);

  await sleep(1000);
  expect(existsSync(marker)).toBe(false);
  expect(existsSync(file)).toBe(true);

  cli.kill();
  await exited(installer);
  expect(existsSync(marker)).toBe(true);
});

it("drops a pid file whose pid belongs to another process once it stops changing", async () => {
  const { runningDir, marker, script } = setup(300);
  const other = start(["-e", "setInterval(() => {}, 1000)"]);
  const staleFile = join(runningDir, String(other.pid));
  writeFileSync(staleFile, "");
  backdate(staleFile);

  await expectInstalledAndRemoved(script, marker, staleFile);
});

it("lets only one installer wait: a later launch exits and installs nothing", async () => {
  const { dir, runningDir, marker, script } = setup();
  const cli = registerCli(runningDir);
  const first = start(script);
  await until(() => existsSync(join(dir, "config.json.install-lock")));

  await exited(start(script));
  expect(existsSync(marker)).toBe(false);

  cli.kill();
  await exited(first);
  expect(existsSync(marker)).toBe(true);
});

it("takes over an install lock whose pid belongs to another process once it stops changing", async () => {
  const { dir, marker, script } = setup(300);
  const other = start(["-e", "setInterval(() => {}, 1000)"]);
  const lock = join(dir, "config.json.install-lock");
  writeFileSync(lock, String(other.pid));
  backdate(lock);

  await exited(start(script));
  expect(existsSync(marker)).toBe(true);
});
