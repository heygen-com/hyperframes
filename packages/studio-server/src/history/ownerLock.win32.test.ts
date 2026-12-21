// @vitest-environment node
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir, uptime } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { HistoryBusyError, processStart, takeHistoryOwnership } from "./ownerLock";

const HOUR = 3_600_000;
const OTHER = process.ppid;
const onWindows = process.platform === "win32";
const platform = process.platform;

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "hf-owner-lock-win32-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function lockHeldBy(pid: number, recordedAt?: number) {
  const home = tempDir();
  const file = join(home, "owner.pid");
  writeFileSync(file, String(pid));
  if (recordedAt !== undefined) writeFileSync(`${file}.start`, `${pid} created\n${recordedAt}`);
  return { home, file, writtenAt: statSync(file).mtimeMs };
}

async function expectTaken(home: string): Promise<void> {
  const release = await takeHistoryOwnership(home, 0);
  expect(readFileSync(join(home, "owner.pid"), "utf-8")).toBe(String(process.pid));
  await release();
  expect(existsSync(join(home, "owner.pid.start"))).toBe(false);
}

const expectHeld = (home: string) =>
  expect(takeHistoryOwnership(home, 0)).rejects.toThrow(HistoryBusyError);

afterEach(() => {
  Object.defineProperty(process, "platform", { value: platform });
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe.skipIf(onWindows)("the owner of a lock on Windows, with a stand-in for PowerShell", () => {
  /** A powershell.exe that answers `answer` and counts its starts. */
  function windowsAnswering(answer: string, first = ""): () => number {
    const root = tempDir();
    const dir = join(root, "System32", "WindowsPowerShell", "v1.0");
    const starts = join(root, "starts");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "powershell.exe"),
      `#!/bin/sh\necho started >> '${starts}'\n${first}\necho '${answer}'\n`,
      { mode: 0o755 },
    );
    vi.stubEnv("SystemRoot", root);
    Object.defineProperty(process, "platform", { value: "win32" });
    return () => (existsSync(starts) ? readFileSync(starts, "utf-8").trim().split("\n").length : 0);
  }

  const windowsWhereOthersStarted = (at: number, first?: string) =>
    windowsAnswering(String((BigInt(Math.round(at)) + 11_644_473_600_000n) * 10_000n), first);

  it("takes over a lock whose pid a later process reuses", async () => {
    const { home } = lockHeldBy(OTHER, 1_700_000_000_000);
    windowsWhereOthersStarted(1_700_000_000_000 + HOUR);
    await expectTaken(home);
  });

  it.each([
    ["before its record, as a process is", -HOUR, true],
    ["a minute after its record, which a small clock change explains", 60_000, true],
    ["later than that", 60_001, false],
  ])("judges an owner created %s", async (_when, after, held) => {
    const { home } = lockHeldBy(OTHER, 1_700_000_000_000);
    windowsWhereOthersStarted(1_700_000_000_000 + after);
    await (held ? expectHeld(home) : expectTaken(home));
  });

  it.each([
    ["before the lock was written", -HOUR, true],
    ["within the day a clock change may span", 23 * HOUR, true],
    ["more than a day after the lock was written", 25 * HOUR, false],
  ])("judges a lock without a record, its pid's process created %s", async (_when, after, held) => {
    const { home, writtenAt } = lockHeldBy(OTHER);
    windowsWhereOthersStarted(writtenAt + after);
    await (held ? expectHeld(home) : expectTaken(home));
  });

  it.each([
    ["with", 1_700_000_000_000],
    ["without", undefined],
  ])("keeps a live pid's lock %s a record when the creation is unreadable", async (_kind, at) => {
    const { home } = lockHeldBy(OTHER, at);
    windowsAnswering("Access denied");
    await expectHeld(home);
  });

  it("takes over a lock from before the boot when the creation is unreadable", async () => {
    const { home, file } = lockHeldBy(OTHER);
    const beforeBoot = new Date(Date.now() - uptime() * 1000 - HOUR);
    utimesSync(file, beforeBoot, beforeBoot);
    windowsAnswering("");
    await expectTaken(home);
  });

  it("keeps a live pid's lock whose record is damaged", async () => {
    const { home, file, writtenAt } = lockHeldBy(OTHER);
    writeFileSync(`${file}.start`, `${OTHER} created\n`);
    windowsWhereOthersStarted(writtenAt);
    await expectHeld(home);
  });

  it("starts PowerShell once for an owner it keeps finding alive", async () => {
    const { home } = lockHeldBy(OTHER, 1_700_000_000_000);
    const url = "http://127.0.0.1:1234";
    writeFileSync(join(home, "owner-url.json"), JSON.stringify({ pid: OTHER, url }));
    const starts = windowsWhereOthersStarted(1_700_000_000_000);
    await expect(takeHistoryOwnership(home, 100)).rejects.toMatchObject({ pid: OTHER, url });
    expect(starts()).toBe(1);
  });

  it("starts no PowerShell when the owner lets go shortly, nor for its own lock", async () => {
    const { home, file } = lockHeldBy(OTHER, 1_700_000_000_000);
    const starts = windowsWhereOthersStarted(1_700_000_000_000);
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now);
    const taking = takeHistoryOwnership(home, 5_000);
    setTimeout(() => rmSync(file), 100);
    const release = await taking;
    await expectHeld(home);
    await release();
    expect(starts()).toBe(0);
  });

  it("asks again about a held lock only once the lock changes or the answer is a minute old", async () => {
    const { home, file, writtenAt } = lockHeldBy(OTHER, 1_700_000_000_000);
    const starts = windowsWhereOthersStarted(1_700_000_000_000);
    await expectHeld(home);
    await expectHeld(home);
    expect(starts()).toBe(1);
    const rewritten = new Date(writtenAt - 1_000);
    utimesSync(file, rewritten, rewritten);
    await expectHeld(home);
    expect(starts()).toBe(2);
    const later = performance.now() + 61_000;
    vi.spyOn(performance, "now").mockReturnValue(later);
    await expectHeld(home);
    expect(starts()).toBe(3);
  });

  it("takes a lock its owner released while it was being judged, with no time to wait", async () => {
    const { home, file } = lockHeldBy(OTHER, 1_700_000_000_000);
    windowsWhereOthersStarted(1_700_000_000_000, `rm '${file}'`);
    await expectTaken(home);
  });

  it("judges a longer wait's owner once it has had half a second to let go", async () => {
    const { home } = lockHeldBy(OTHER, 1_700_000_000_000);
    windowsWhereOthersStarted(1_700_000_000_000 + HOUR);
    const began = Date.now();
    const release = await takeHistoryOwnership(home, 30_000);
    expect(Date.now() - began).toBeGreaterThanOrEqual(500);
    expect(Date.now() - began).toBeLessThan(4_000);
    await release();
  });

  it.each([
    ["fails", "exit 1"],
    ["hangs", "exec sleep 30"],
  ])(
    "keeps a live pid's lock when PowerShell %s",
    async (_how, first) => {
      const { home } = lockHeldBy(OTHER, 1_700_000_000_000);
      windowsWhereOthersStarted(1_700_000_000_000 + HOUR, first);
      await expectHeld(home);
    },
    20_000,
  );

  it("keeps a lock from before the boot whose pid's process is older still", async () => {
    const { home, file } = lockHeldBy(OTHER);
    const beforeBoot = Date.now() - uptime() * 1000 - HOUR;
    utimesSync(file, new Date(beforeBoot), new Date(beforeBoot));
    windowsWhereOthersStarted(beforeBoot - HOUR);
    await expectHeld(home);
  });

  it("writes a record that versions comparing its first line with the pid do not take as theirs", async () => {
    windowsAnswering("");
    const home = tempDir();
    const release = await takeHistoryOwnership(home, 0);
    expect(readFileSync(join(home, "owner.pid"), "utf-8")).toBe(String(process.pid));
    const record = readFileSync(join(home, "owner.pid.start"), "utf-8");
    expect(record).toMatch(new RegExp(`^${process.pid} created\\n\\d{13}$`));
    expect(Number(record.split("\n")[0])).toBeNaN();
    await release();
  });
});

describe.runIf(onWindows)("the owner of a lock on Windows", () => {
  /** A live Node process and what its own startup clock read. */
  async function otherProcess(): Promise<{ pid: number; startedAt: number }> {
    const child = spawn(
      process.execPath,
      ["-e", "console.log(Math.ceil(performance.timeOrigin)); setInterval(() => {}, 1000)"],
      { stdio: ["ignore", "pipe", "inherit"], windowsHide: true },
    );
    onTestFinished(() => void child.kill());
    const [line] = (await once(child.stdout, "data")) as [Buffer];
    return { pid: child.pid!, startedAt: Number(line.toString()) };
  }

  it("reads a real process's creation, at or just before that process's own startup clock", async () => {
    const { pid, startedAt } = await otherProcess();
    const created = Number(await processStart(pid));
    expect(created).toBeLessThanOrEqual(startedAt + 1_000);
    expect(created).toBeGreaterThan(startedAt - 60_000);
  });

  it("keeps a live owner's lock and takes one whose owner ran before this process existed", async () => {
    const { pid, startedAt } = await otherProcess();
    await expectHeld(lockHeldBy(pid, startedAt).home);
    await expectTaken(lockHeldBy(pid, startedAt - HOUR).home);
  });

  it("reads no creation for a pid no process has", async () => {
    expect(await processStart(2_147_483_644)).toBeNull();
  });
});
