import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, vi } from "vitest";
import { fileContentVersion } from "../../helpers/fileVersion";
import { openProjectHistory, type ProjectHistory } from "../projectHistory";
import { type RefusalReason } from "../historyRefused";
import { type HistoryWho } from "../historyLog";

export const you: HistoryWho = { kind: "person", name: "You" };
export const agent: HistoryWho = { kind: "agent", name: "Agent" };
export const pause = (ms: number) => new Promise((settle) => setTimeout(settle, ms));
export const inside = (dir: string, path: string) => readFileSync(join(dir, path), "utf-8");

export const refused = (reason: RefusalReason, text: string) => ({
  name: "HistoryRefusedError",
  reason,
  message: expect.stringContaining(text),
});

export function statCacheOf(historyRoot: string): string {
  const home = readdirSync(historyRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => join(historyRoot, entry.name))
    .find((dir) => readdirSync(dir).includes("stat.json"))!;
  return join(home, "stat.json");
}

// History trusts a read the drive's own clock dates past the file's last write; wait for that, not for a time.
export async function untilDriveIsPast(projectDir: string, path: string) {
  const clock = join(projectDir, ".hyperframes", "test-clock");
  const { mtimeMs, ctimeMs } = statSync(join(projectDir, path));
  await vi.waitFor(
    () => {
      writeFileSync(clock, String(Math.random()));
      expect(statSync(clock).ctimeMs - Math.max(mtimeMs, ctimeMs)).toBeGreaterThanOrEqual(50);
    },
    { timeout: 5_000, interval: 10 },
  );
}

export function caseInsensitive(): boolean {
  const dir = mkdtempSync(join(tmpdir(), "hf-history-case-"));
  try {
    return existsSync(dir.toUpperCase());
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export function asWrittenBy(version: "0.8.122" | "0.8.123", logFile: string) {
  const lines = readFileSync(logFile, "utf-8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  for (const record of lines.filter((line) => line.type === "baseline")) {
    if (version === "0.8.123") delete record.files[".media/manifest.jsonl"];
    delete record.keepsLedger;
  }
  writeFileSync(logFile, lines.map((record) => JSON.stringify(record)).join("\n") + "\n");
}

export async function undoNewest(history: ProjectHistory) {
  const newest = [...history.list()].reverse().find((entry) => !entry.undoes && !entry.undone);
  return history.undo(newest!.id, { who: you });
}

export async function dragDuringTurn(
  history: ProjectHistory,
  write: (path: string, content: string) => void,
) {
  const window = await history.beginWindow(agent, "Agent turn");
  write("index.html", "B");
  await history.claim(you, "sweep", []);
  write("index.html", "C");
  await history.claim(you, "Dragged Title", ["index.html"], {
    coalesceKey: "drag",
    idleMs: 60_000,
    overwrote: { "index.html": fileContentVersion("B") },
  });
  write("index.html", "D");
  await window.close();
}

export async function change(
  history: ProjectHistory,
  who: HistoryWho,
  label: string,
  writes: () => void,
) {
  const window = await history.beginWindow(who, label);
  writes();
  const entry = await window.close();
  if (!entry) throw new Error("the window recorded nothing");
  return entry;
}

export function createHistoryHarness() {
  const cleanup: Array<() => unknown> = [];

  function tempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    return dir;
  }

  async function open(projectDir: string, historyRoot: string, options = {}) {
    const history = await openProjectHistory({ projectDir, historyRoot, ...options });
    cleanup.push(() => history.close());
    return history;
  }

  async function project(files: Record<string, string | Buffer>, options = {}) {
    const projectDir = tempDir("hf-history-project-");
    const historyRoot = tempDir("hf-history-root-");
    const write = (path: string, content: string | Buffer) => {
      mkdirSync(dirname(join(projectDir, path)), { recursive: true });
      writeFileSync(join(projectDir, path), content);
    };
    for (const [path, content] of Object.entries(files)) write(path, content);
    const history = await open(projectDir, historyRoot, options);
    const read = (path: string) => readFileSync(join(projectDir, path), "utf-8");
    const has = (path: string) => existsSync(join(projectDir, path));
    return { projectDir, historyRoot, history, write, read, has };
  }

  async function reset() {
    for (const step of cleanup.splice(0).reverse()) await step();
  }

  return { cleanup, tempDir, open, project, reset };
}
