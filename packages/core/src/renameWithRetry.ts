import { AsyncLocalStorage } from "node:async_hooks";
import { closeSync, copyFileSync, lstatSync, openSync, readdirSync, renameSync } from "node:fs";
import { copyFile, lstat, open, readdir, rename } from "node:fs/promises";
import { setTimeout as wait } from "node:timers/promises";
import { removeScratch } from "./removeScratch.js";

// Windows reports EPERM/EACCES/EBUSY while antivirus or a just-exited process holds the file (clears in ms; ~1.3 s of
// waits in all). EPERM onto a folder with files in it never clears; an empty one may be a removed folder still held.
const RETRYABLE = new Set(["EPERM", "EACCES", "EBUSY"]);
const BACKOFF_MS = [10, 20, 40, 80, 160, 320, 640];

interface Options {
  platform?: NodeJS.Platform;
  /** Copy the bytes when Windows keeps refusing (a TEMP that denies delete). Not atomic: scratch files only. */
  copyFallback?: boolean;
}

export function isWindowsHold(error: unknown, platform = process.platform): boolean {
  if (platform !== "win32") return false;
  return RETRYABLE.has((error as NodeJS.ErrnoException | undefined)?.code ?? "");
}

const holdScope = new AsyncLocalStorage<{ open: boolean; held: unknown }>();

class HeldRename {
  constructor(readonly error: unknown) {}
}

export async function catchHeldRename(work: () => Promise<void>): Promise<unknown> {
  const scope: { open: boolean; held: unknown } = { open: true, held: null };
  try {
    await holdScope.run(scope, work);
  } catch (thrown) {
    if (!(thrown instanceof HeldRename)) throw thrown;
  } finally {
    scope.open = false;
  }
  return scope.held;
}

function handOverHold(error: unknown): void {
  const scope = holdScope.getStore();
  if (!scope?.open) return;
  scope.open = false;
  scope.held = error;
  throw new HeldRename(error);
}

/** What a refused rename does next: wait and try again, fall back to a copy, or give up with the error. */
function nextStep(
  error: unknown,
  attempt: number,
  options: Options,
  platform: NodeJS.Platform,
  to: string,
) {
  if (
    !isWindowsHold(error, platform) ||
    isFilledFolder(to) ||
    isFileItsPermissionListForbidsWriting(to)
  )
    return "throw";
  return stepWhileHeld(attempt, options);
}

async function nextStepAsync(
  error: unknown,
  attempt: number,
  options: Options,
  platform: NodeJS.Platform,
  to: string,
) {
  if (!isWindowsHold(error, platform)) return "throw";
  const names = await readdir(to).catch(() => []);
  if (names.length > 0 || (await isFileItsPermissionListForbidsWritingAsync(to))) return "throw";
  return stepWhileHeld(attempt, options);
}

function stepWhileHeld(attempt: number, options: Options) {
  if (attempt < BACKOFF_MS.length) return "wait";
  return options.copyFallback ? "copy" : "throw";
}

function isFilledFolder(path: string): boolean {
  try {
    return readdirSync(path).length > 0;
  } catch {
    return false;
  }
}

function isFileItsPermissionListForbidsWriting(path: string): boolean {
  try {
    closeSync(openSync(path, "r+", 0o600));
    return false;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "EPERM" && code !== "EACCES") return false;
  }
  try {
    return lstatSync(path).isFile();
  } catch {
    return false;
  }
}

async function isFileItsPermissionListForbidsWritingAsync(path: string): Promise<boolean> {
  try {
    await (await open(path, "r+", 0o600)).close();
    return false;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "EPERM" && code !== "EACCES") return false;
  }
  return lstat(path).then(
    (found) => found.isFile(),
    () => false,
  );
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** `renameSync` that rides out Windows' transient file locks; other platforms and errors throw at once. */
export function renameWithRetry(
  from: string,
  to: string,
  options: Options & {
    rename?: (from: string, to: string) => void;
    copy?: (from: string, to: string) => void;
  } = {},
): void {
  const doRename = options.rename ?? renameSync;
  const doCopy = options.copy ?? copyFileSync;
  const platform = options.platform ?? process.platform;
  for (let attempt = 0; ; attempt++) {
    try {
      doRename(from, to);
      return;
    } catch (error) {
      const step = nextStep(error, attempt, options, platform, to);
      if (step === "throw") throw error;
      handOverHold(error);
      if (step === "wait") {
        sleepSync(BACKOFF_MS[attempt]!);
        continue;
      }
      try {
        doCopy(from, to);
      } catch {
        throw error;
      }
      removeScratch(from);
      return;
    }
  }
}

export async function publishUnlessCancelled(
  from: string,
  to: string,
  options: { signal?: AbortSignal; platform?: NodeJS.Platform; rename?: typeof renameSync } = {},
): Promise<void> {
  const doRename = options.rename ?? renameSync;
  const platform = options.platform ?? process.platform;
  for (let attempt = 0; ; attempt++) {
    options.signal?.throwIfAborted();
    try {
      doRename(from, to);
      return;
    } catch (error) {
      if (nextStep(error, attempt, {}, platform, to) !== "wait") throw error;
      await wait(BACKOFF_MS[attempt], undefined, { signal: options.signal }).catch(() => {});
    }
  }
}

/** Async twin of {@link renameWithRetry}. */
export async function renameWithRetryAsync(
  from: string,
  to: string,
  options: Options & {
    rename?: (from: string, to: string) => Promise<void>;
    copy?: (from: string, to: string) => Promise<void>;
  } = {},
): Promise<void> {
  const doRename = options.rename ?? rename;
  const doCopy = options.copy ?? copyFile;
  const platform = options.platform ?? process.platform;
  for (let attempt = 0; ; attempt++) {
    try {
      await doRename(from, to);
      return;
    } catch (error) {
      const step = await nextStepAsync(error, attempt, options, platform, to);
      if (step === "throw") throw error;
      if (step === "wait") {
        await new Promise((resolve) => setTimeout(resolve, BACKOFF_MS[attempt]));
        continue;
      }
      try {
        await doCopy(from, to);
      } catch {
        throw error;
      }
      removeScratch(from);
      return;
    }
  }
}

export async function retryWindowsHold<T>(
  operation: () => T | Promise<T>,
  options: { platform?: NodeJS.Platform } = {},
): Promise<T> {
  const platform = options.platform ?? process.platform;
  for (let attempt = 0; ; attempt++) {
    try {
      return await operation();
    } catch (error) {
      if (!isWindowsHold(error, platform) || attempt >= BACKOFF_MS.length) throw error;
      await new Promise((resolve) => setTimeout(resolve, BACKOFF_MS[attempt]));
    }
  }
}
