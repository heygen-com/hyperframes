import { type ChildProcess, spawn } from "node:child_process";
import { tmpdir } from "node:os";

export interface WindowsReadLock {
  isHeld: () => boolean;
  release: () => Promise<void>;
}

const LOCK_START_TIMEOUT_MS = 10_000;
const LOCK_STOP_TIMEOUT_MS = 2_000;

// Opens the path read-only with FileShare.Read (deny write, deny delete/rename, and deny parent directory rename).
const LOCK_SCRIPT = [
  "$ErrorActionPreference='Stop'",
  "$fs=[System.IO.File]::Open($env:HF_LOCK_PATH,[System.IO.FileMode]::Open,[System.IO.FileAccess]::Read,[System.IO.FileShare]::Read)",
  "try{[Console]::Out.WriteLine('LOCKED');[Console]::Out.Flush();$null=[Console]::In.ReadLine()}finally{$fs.Dispose()}",
].join(";");

function closeChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {}
    }, LOCK_STOP_TIMEOUT_MS);
    timer.unref();
    child.once("close", done);
    try {
      child.stdin?.end();
    } catch {
      try {
        child.kill();
      } catch {}
    }
  });
}

function waitForLockReady(child: ChildProcess, signal: AbortSignal | undefined): Promise<boolean> {
  return new Promise((resolve) => {
    let stdout = "";
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      child.stdout?.off("data", onData);
      child.off("error", onFail);
      child.off("close", onFail);
      resolve(ok);
    };
    const onFail = () => finish(false);
    const onAbort = () => finish(false);
    const onData = (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
      if (stdout.includes("LOCKED")) finish(true);
    };
    const timer = setTimeout(onFail, LOCK_START_TIMEOUT_MS);
    timer.unref();
    signal?.addEventListener("abort", onAbort, { once: true });
    child.stdout?.on("data", onData);
    child.once("error", onFail);
    child.once("close", onFail);
  });
}

/** Holds an NTFS deny-write, deny-delete lock on `filePath` while allowing concurrent readers (ffmpeg/ffprobe). */
export async function acquireWindowsReadLock(
  filePath: string,
  signal?: AbortSignal,
): Promise<WindowsReadLock | null> {
  if (signal?.aborted) return null;
  let child: ChildProcess;
  try {
    child = spawn(
      "powershell.exe",
      [
        "-NoLogo",
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-Command",
        LOCK_SCRIPT,
      ],
      {
        cwd: tmpdir(),
        env: { ...process.env, HF_LOCK_PATH: filePath },
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      },
    );
  } catch {
    return null;
  }
  const locked = await waitForLockReady(child, signal);
  if (!locked) {
    await closeChild(child);
    return null;
  }
  let held = true;
  child.once("close", () => {
    held = false;
  });
  let releasing: Promise<void> | null = null;
  return {
    isHeld: () => held && child.exitCode === null && child.signalCode === null,
    release: () => {
      held = false;
      return (releasing ??= closeChild(child));
    },
  };
}
