// @vitest-environment node
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir, uptime } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { HistoryBusyError, takeHistoryOwnership } from "./ownerLock";
import { ownStart, stillAnswers } from "./windowsProcessLife";

const life = vi.hoisted(() => ({
  answers: vi.fn<(pid: number, start: string) => Promise<boolean>>(),
  opens: vi.fn<() => Promise<boolean>>(),
}));
vi.mock("./windowsProcessLife", async (importOriginal) => {
  const real = await importOriginal<typeof import("./windowsProcessLife")>();
  if (process.platform === "win32") return real;
  return { ...real, stillAnswers: life.answers, answerWhileAlive: life.opens };
});

const HOUR = 3_600_000;
const OTHER = process.ppid;
const onWindows = process.platform === "win32";
const platform = process.platform;

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "hf-owner-lock-win32-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function lockHeldBy(pid: number, record?: string) {
  const home = tempDir();
  const file = join(home, "owner.pid");
  writeFileSync(file, String(pid));
  if (record !== undefined) writeFileSync(`${file}.start`, `${pid} created\n${record}`);
  return { home, file };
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
  vi.restoreAllMocks();
});

describe.skipIf(onWindows)("the owner of a lock on Windows, with a stand-in for its pipe", () => {
  const windowsWhere = (answers: boolean, opened = true) => {
    Object.defineProperty(process, "platform", { value: "win32" });
    life.answers.mockReset().mockResolvedValue(answers);
    life.opens.mockReset().mockResolvedValue(opened);
  };
  const START = "1700000000000";

  it("takes over a lock whose owner's pipe is gone, though its pid is in use again", async () => {
    windowsWhere(false);
    await expectTaken(lockHeldBy(OTHER, `${START} answers`).home);
    expect(life.answers).toHaveBeenCalledWith(OTHER, START);
  });

  it.each([true, false])(
    "checks the file behind a Windows start before the timestamp refresh (same: %s)",
    async (same) => {
      windowsWhere(false);
      const { home, file } = lockHeldBy(OTHER);
      const info = statSync(file, { bigint: true });
      const id = `${info.dev}:${same ? info.ino : info.ino + 1n}:${info.birthtimeNs}`;
      writeFileSync(file + ".start", `${OTHER} created\n${START} answers\n${id}`);
      utimesSync(file, 2_000_000_000, 2_000_000_000);
      if (same) {
        await expectTaken(home);
        expect(life.answers).toHaveBeenCalledWith(OTHER, START);
      } else {
        await expectHeld(home);
        expect(life.answers).not.toHaveBeenCalled();
      }
    },
  );

  it("keeps a lock whose owner answers, and names its url", async () => {
    windowsWhere(true);
    const { home } = lockHeldBy(OTHER, `${START} answers`);
    const url = "http://127.0.0.1:1234";
    writeFileSync(join(home, "owner-url.json"), JSON.stringify({ pid: OTHER, url }));
    await expect(takeHistoryOwnership(home, 0)).rejects.toMatchObject({ pid: OTHER, url });
  });

  it.each([
    ["an older version's record", START],
    ["no record", undefined],
    ["a damaged record", ""],
  ])("keeps a live pid's lock with %s, since nothing says it is dead", async (_kind, record) => {
    windowsWhere(false);
    await expectHeld(lockHeldBy(OTHER, record).home);
    expect(life.answers).not.toHaveBeenCalled();
  });

  it("keeps a live pid's lock that looks older than the boot, as a corrected clock makes it", async () => {
    windowsWhere(false);
    const { home, file } = lockHeldBy(OTHER);
    const beforeBoot = new Date(Date.now() - uptime() * 1000 - HOUR);
    utimesSync(file, beforeBoot, beforeBoot);
    await expectHeld(home);
  });

  it.each([
    ["promises an answer only when the pipe is open", true, / answers$/],
    ["promises none when it could not be opened", false, /\d$/],
  ])("%s", async (_what, opened, ending) => {
    windowsWhere(true, opened);
    const home = tempDir();
    const release = await takeHistoryOwnership(home, 0);
    const record = readFileSync(join(home, "owner.pid.start"), "utf-8");
    expect(record).toMatch(new RegExp(`^${process.pid} created\\n\\d{13}`));
    expect(record).toMatch(ending);
    await release();
  });
});

describe.runIf(onWindows)("the owner of a lock on Windows", () => {
  const PIPE = `const start = Math.ceil(performance.timeOrigin);
    const block = () => process.argv[1] === "blocked" && Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
    require("node:net").createServer((s) => s.destroy()).listen("\\\\\\\\.\\\\pipe\\\\hyperframes-" + process.pid + "-" + start, () => process.stdout.write(start + "\\n", block));`;

  async function owner(...how: "blocked"[]) {
    const child = spawn(process.execPath, ["-e", PIPE, ...how], {
      stdio: ["ignore", "pipe", "inherit"],
      windowsHide: true,
    });
    onTestFinished(() => void child.kill());
    const [line] = (await once(child.stdout, "data")) as [Buffer];
    return { child, pid: child.pid!, start: line.toString().trim() };
  }

  it("holds while its process runs, and is free once that was ended from outside", async () => {
    const { child, pid, start } = await owner();
    await expectHeld(lockHeldBy(pid, `${start} answers`).home);
    child.kill("SIGKILL");
    await once(child, "exit");
    expect(await stillAnswers(pid, start)).toBe(false);
  });

  it("is free when its pid belongs to another process now", async () => {
    const { pid, start } = await owner();
    await expectTaken(lockHeldBy(pid, `${Number(start) - HOUR} answers`).home);
  });

  it("holds while its process is too busy to answer, however many ask", async () => {
    const { pid, start } = await owner("blocked");
    const asked = Array.from({ length: 8 }, () => stillAnswers(pid, start));
    expect(await Promise.all(asked)).toEqual(asked.map(() => true));
  });

  // fails without the fix: net.connect waited up to 30 s for a busy pipe and held the asking process that long.
  it("lets a process that asked end at once while the owner is too busy to answer", async () => {
    const { pid, start } = await owner("blocked");
    const life = pathToFileURL(join(import.meta.dirname, "windowsProcessLife.ts")).href;
    const ask = `const { stillAnswers } = await import(${JSON.stringify(life)});
      for (let i = 0; i < 8; i++) if (!(await stillAnswers(${pid}, "${start}"))) process.exitCode = 3;`;
    const asking = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", ask], {
      stdio: "inherit",
    });
    onTestFinished(() => void asking.kill("SIGKILL"));
    expect((await once(asking, "exit"))[0]).toBe(0);
  }, 15_000);

  it("answers for this process while it holds a lock", async () => {
    const release = await takeHistoryOwnership(tempDir(), 0);
    expect(await stillAnswers(process.pid, ownStart)).toBe(true);
    await release();
  });
});
