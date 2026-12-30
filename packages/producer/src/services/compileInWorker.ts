import { existsSync, rmSync } from "node:fs";
import { currentSourceEtags, withOwnerPaths, type SourceEtag } from "@hyperframes/engine";
import { assetReads } from "@hyperframes/parsers/asset-resolution";
import { ffmpegCwd } from "@hyperframes/parsers/ff-binaries";
import { dirname, isAbsolute, join, relative, resolve as resolvePath } from "node:path";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import { AssetMediaTypeMismatchError } from "./assetMediaType.js";
import {
  compileForRender,
  type CompiledComposition,
  type CompileForRenderOptions,
} from "./htmlCompiler.js";

const DEFAULT_COMPILE_TIMEOUT_MS = 10 * 60 * 1000;
const TERMINATE_GRACE_MS = 2_000;
const ADVISORY_GRACE_MS = 30_000;
const MAX_TIMER_MS = 2 ** 31 - 1;
const IDLE_WORKER_TTL_MS = 60_000;
const MAX_COMPILES_PER_WORKER = 50;
const MAX_IDLE_ENTRIES = 4;

class CompileTimeoutError extends Error {
  readonly code = "COMPILE_TIMEOUT" as const;
  readonly owner = "user" as const;
  readonly retryable = false as const;
  readonly publicMetadata: Readonly<{ timeoutMs: number }>;

  constructor(timeoutMs: number) {
    super(
      `Compiling the composition took longer than ${Math.round(timeoutMs / 1000)} s, so it was stopped. ` +
        "Very large pages, or pages with very many style rules or media tags, are the usual cause.",
    );
    this.name = "CompileTimeoutError";
    this.publicMetadata = { timeoutMs };
  }
}

function compileTimeoutMs(): number {
  const fromEnv = Number(process.env.HYPERFRAMES_COMPILE_TIMEOUT_MS);
  return Number.isInteger(fromEnv) && fromEnv > 0
    ? Math.min(fromEnv, MAX_TIMER_MS)
    : DEFAULT_COMPILE_TIMEOUT_MS;
}

let warnedMissingEntry = false;

const endOnProcessExit = new Set<() => void>();
let processExitHooked = false;
function onProcessExit(end: () => void): () => void {
  if (!processExitHooked) {
    processExitHooked = true;
    process.on("exit", () => {
      for (const each of endOnProcessExit) each();
    });
  }
  endOnProcessExit.add(end);
  return () => endOnProcessExit.delete(end);
}

function tryQuietly(action: () => void): void {
  try {
    action();
  } catch {
    // Best effort: one child or file that can't be ended must not stop the rest.
  }
}

function endTrackedChildren(children: Map<number, string | undefined>): void {
  for (const [pid, output] of children) {
    tryQuietly(() => process.kill(pid, "SIGKILL"));
    if (output) tryQuietly(() => rmSync(output, { force: true }));
  }
  children.clear();
}

function trackChild(
  children: Map<number, string | undefined>,
  isScratch: (path: string) => boolean,
  { type, pid, output }: WorkerMessage,
): void {
  if (pid === undefined) return;
  if (type === "child") children.set(pid, output && isScratch(output) ? output : undefined);
  else if (type === "childExit") children.delete(pid);
}

function envFingerprint(): string {
  return Object.entries(process.env)
    .filter(([, value]) => value !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, value]) => `${key}=${value}`)
    .join("\0");
}

interface IdleCompileWorker {
  thread: Worker;
  uses: number;
  envKey: string;
  children: Map<number, string | undefined>;
  onChildMessage: (message: WorkerMessage) => void;
  idleTimer: ReturnType<typeof setTimeout>;
  advisoryTimer: ReturnType<typeof setTimeout> | undefined;
  onIdleMessage: (message: WorkerMessage) => void;
  onIdleExit: () => void;
  onIdleError: () => void;
  retiring: boolean;
  terminateNow: () => Promise<void>;
}

const idleWorkers = new Map<string, IdleCompileWorker>();
const retiringWorkers = new Set<IdleCompileWorker>();
let idleExitHookRegistered = false;

function detachIdleWorker(parked: IdleCompileWorker): void {
  clearTimeout(parked.idleTimer);
  if (parked.advisoryTimer) {
    clearTimeout(parked.advisoryTimer);
    parked.advisoryTimer = undefined;
  }
  parked.thread.off("message", parked.onIdleMessage);
  parked.thread.off("exit", parked.onIdleExit);
  parked.thread.off("error", parked.onIdleError);
}

function terminateIdleWorker(parked: IdleCompileWorker, killThread: boolean): Promise<void> {
  detachIdleWorker(parked);
  retiringWorkers.delete(parked);
  endTrackedChildren(parked.children);
  if (!killThread) return Promise.resolve();
  parked.thread.on("message", parked.onChildMessage);
  const endLateChildren = () => endTrackedChildren(parked.children);
  return parked.thread.terminate().then(endLateChildren, endLateChildren);
}

function evictIdleWorker(entry: string, killThread: boolean): Promise<void> | undefined {
  const parked = idleWorkers.get(entry);
  if (!parked) return undefined;
  idleWorkers.delete(entry);
  return terminateIdleWorker(parked, killThread);
}

function retireParkedWorker(entry: string): void {
  const parked = idleWorkers.get(entry);
  if (!parked) return;
  idleWorkers.delete(entry);
  clearTimeout(parked.idleTimer);
  parked.retiring = true;
  retiringWorkers.add(parked);
}

function takeIdleWorker(
  entry: string,
  envKey: string,
): { thread: Worker; uses: number } | undefined {
  const parked = idleWorkers.get(entry);
  if (!parked) return undefined;
  if (parked.envKey !== envKey) {
    void evictIdleWorker(entry, true);
    return undefined;
  }
  if (parked.children.size > 0) {
    // Keep leftover advisory probes off the next compile's semaphore; retire on their grace timer.
    retireParkedWorker(entry);
    return undefined;
  }
  idleWorkers.delete(entry);
  detachIdleWorker(parked);
  parked.thread.ref();
  return { thread: parked.thread, uses: parked.uses + 1 };
}

function registerIdleExitHook(): void {
  if (idleExitHookRegistered) return;
  idleExitHookRegistered = true;
  onProcessExit(() => {
    for (const key of [...idleWorkers.keys()]) void evictIdleWorker(key, true);
    for (const worker of [...retiringWorkers]) void worker.terminateNow();
  });
}

function parkIdleWorker(
  entry: string,
  thread: Worker,
  uses: number,
  envKey: string,
  children: Map<number, string | undefined>,
  isScratch: (path: string) => boolean,
): void {
  registerIdleExitHook();
  void evictIdleWorker(entry, true);
  while (idleWorkers.size >= MAX_IDLE_ENTRIES) {
    const oldest = idleWorkers.keys().next().value;
    if (oldest === undefined) break;
    void evictIdleWorker(oldest, true);
  }
  const killThis = (killThread: boolean): Promise<void> => {
    if (idleWorkers.get(entry) === parked) idleWorkers.delete(entry);
    return terminateIdleWorker(parked, killThread);
  };
  const scheduleAdvisoryEnd = () => {
    if (parked.advisoryTimer) return;
    parked.advisoryTimer = setTimeout(() => {
      parked.advisoryTimer = undefined;
      void killThis(true);
    }, ADVISORY_GRACE_MS);
    parked.advisoryTimer.unref();
  };
  const onChildMessage = (message: WorkerMessage) => trackChild(children, isScratch, message);
  const onIdleMessage = (message: WorkerMessage) => {
    if (message.pid === undefined) return;
    onChildMessage(message);
    if (message.type === "child") {
      scheduleAdvisoryEnd();
    } else if (message.type === "childExit") {
      if (parked.children.size === 0 && parked.advisoryTimer && !parked.retiring) {
        clearTimeout(parked.advisoryTimer);
        parked.advisoryTimer = undefined;
      }
    }
  };
  const onIdleExit = () => void killThis(false);
  const onIdleError = () => void killThis(true);
  const idleTimer = setTimeout(() => void killThis(true), IDLE_WORKER_TTL_MS);
  idleTimer.unref();
  const parked: IdleCompileWorker = {
    thread,
    uses,
    envKey,
    children,
    onChildMessage,
    idleTimer,
    advisoryTimer: undefined,
    onIdleMessage,
    onIdleExit,
    onIdleError,
    retiring: false,
    terminateNow: () => killThis(true),
  };
  if (children.size > 0) scheduleAdvisoryEnd();
  thread.on("message", onIdleMessage);
  thread.once("exit", onIdleExit);
  thread.once("error", onIdleError);
  thread.unref();
  idleWorkers.set(entry, parked);
}

/** Terminates any parked or retiring compile workers and kills their leftover child processes. */
export async function drainIdleCompileWorkers(): Promise<void> {
  const pending = [
    ...[...idleWorkers.keys()].map((key) => evictIdleWorker(key, true)),
    ...[...retiringWorkers].map((worker) => worker.terminateNow()),
  ];
  await Promise.all(pending);
}

/**
 * The published build emits the compile worker beside this module. Bundles that inline the producer
 * (the CLI, Lambda, other servers built on it) don't, so they name it with `HF_COMPILE_WORKER_ENTRY`
 * or compile in-process as before.
 */
function resolveCompileWorkerEntry(
  explicit: string | undefined,
  log: CompileForRenderOptions["log"],
): string | undefined {
  if (explicit) return explicit;
  const fromEnv = process.env.HF_COMPILE_WORKER_ENTRY;
  if (fromEnv) {
    if (existsSync(fromEnv)) return fromEnv;
    if (!warnedMissingEntry) {
      warnedMissingEntry = true;
      log?.warn(
        "[Compiler] HF_COMPILE_WORKER_ENTRY names a missing file, so compiles run on the main thread with no deadline",
        { entry: fromEnv },
      );
    }
    return undefined;
  }
  const sibling = join(dirname(fileURLToPath(import.meta.url)), "compileWorker.js");
  return existsSync(sibling) ? sibling : undefined;
}

type SerializedError = {
  name: string;
  message: string;
  stack?: string;
  props: object;
  mismatch?: Pick<AssetMediaTypeMismatchError, "mismatches" | "files">;
  ownerFiles?: string[];
};

function rebuildError(from: SerializedError): Error {
  const { name, message, stack, props, mismatch, ownerFiles = [] } = from;
  const error = mismatch
    ? new AssetMediaTypeMismatchError(mismatch.mismatches, mismatch.files)
    : Object.assign(new Error(message), props);
  error.name = name;
  if (stack) error.stack = stack;
  return ownerFiles.length > 0 ? withOwnerPaths(error, ownerFiles) : error;
}

interface WorkerMessage {
  type: string;
  level?: "error" | "warn" | "info" | "debug";
  message?: string;
  meta?: Record<string, unknown>;
  compiled?: CompiledComposition;
  inputFileIds?: Set<string | null>;
  reusable?: boolean;
  error?: SerializedError;
  pid?: number;
  output?: string;
}

function createScratchMatcher(roots: readonly string[]): (path: string) => boolean {
  return (path: string) =>
    roots.some((root) => {
      const rel = relative(root, resolvePath(path));
      return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
    });
}

class WarmWorkerExitedError extends Error {
  constructor(code: number) {
    super(`The compile worker exited with code ${code} before answering`);
    this.name = "WarmWorkerExitedError";
  }
}

interface CompileWorkerPayload {
  projectDir: string;
  htmlPath: string;
  downloadDir: string;
  options: Omit<CompileForRenderOptions, "log" | "abortSignal">;
  emptyFolder: boolean;
  reusable: boolean;
  sourceEtags: readonly SourceEtag[];
}

function runCompileAttempt(
  entry: string,
  payload: CompileWorkerPayload,
  options: CompileForRenderOptions,
  timeoutMs: number,
  envKey: string,
  warm: { thread: Worker; uses: number } | undefined,
): Promise<CompiledComposition> {
  const { log, abortSignal } = options;
  const reads = assetReads.getStore();
  return new Promise<CompiledComposition>((resolve, reject) => {
    const thread = warm ? warm.thread : new Worker(entry, { workerData: payload });
    const uses = warm ? warm.uses : 1;
    const children = new Map<number, string | undefined>();
    const isScratch = createScratchMatcher(
      [payload.downloadDir, options.animatedGifCacheDir].flatMap((dir) =>
        dir ? [resolvePath(dir)] : [],
      ),
    );
    const offProcessExit = onProcessExit(() => endTrackedChildren(children));
    let retireTimer: ReturnType<typeof setTimeout> | undefined;
    let exited = false;
    const endThread = () => {
      retireTimer = undefined;
      endTrackedChildren(children);
      if (!exited) void thread.terminate();
    };
    let settled = false;
    const settle = (finish: () => void): boolean => {
      if (settled) return false;
      settled = true;
      clearTimeout(timer);
      abortSignal?.removeEventListener("abort", onAbort);
      finish();
      return true;
    };
    const scheduleEnd = (graceMs: number) => {
      if (exited) return;
      clearTimeout(retireTimer);
      retireTimer = setTimeout(endThread, graceMs);
      retireTimer.unref();
    };
    const stop = () => {
      tryQuietly(() => thread.postMessage({ type: "abort" }));
      scheduleEnd(TERMINATE_GRACE_MS);
    };
    const timer = setTimeout(() => {
      stop();
      settle(() => reject(new CompileTimeoutError(timeoutMs)));
    }, timeoutMs);
    const onAbort = () => {
      stop();
      settle(() => reject(abortSignal?.reason ?? new Error("Compile aborted")));
    };
    abortSignal?.addEventListener("abort", onAbort, { once: true });
    const retire = (graceMs: number) => {
      thread.unref();
      scheduleEnd(graceMs);
    };

    const detachRequest = () => {
      thread.off("message", onMessage);
      thread.off("message", onChildMessage);
      thread.off("error", onError);
      thread.off("exit", onExit);
      offProcessExit();
    };
    const onChildMessage = (message: WorkerMessage) => trackChild(children, isScratch, message);
    const onResult = (compiled: CompiledComposition, reusable: boolean | undefined) => {
      if (settle(() => resolve(compiled)) && reusable && uses < MAX_COMPILES_PER_WORKER) {
        detachRequest();
        const remainingChildren = new Map(children);
        children.clear();
        parkIdleWorker(entry, thread, uses, envKey, remainingChildren, isScratch);
      } else {
        retire(ADVISORY_GRACE_MS);
      }
    };
    const recordReads = (ids: WorkerMessage["inputFileIds"]) => {
      if (reads && ids) for (const id of ids) reads.ids.add(id);
    };
    const onMessage = (message: WorkerMessage) => {
      if (message.type === "log" && message.level) {
        log?.[message.level](message.message ?? "", message.meta);
      } else if (message.type === "result" && message.compiled) {
        recordReads(message.inputFileIds);
        onResult(message.compiled, message.reusable);
      } else if (message.type === "error" && message.error) {
        settle(() => reject(rebuildError(message.error!)));
        tryQuietly(() => thread.postMessage({ type: "abort" }));
        retire(TERMINATE_GRACE_MS);
      }
    };
    const onError = (error: Error) => settle(() => reject(error));
    const onExit = (code: number) => {
      exited = true;
      clearTimeout(retireTimer);
      retireTimer = undefined;
      offProcessExit();
      endTrackedChildren(children);
      settle(() =>
        reject(
          warm
            ? new WarmWorkerExitedError(code)
            : new Error(`The compile worker exited with code ${code} before answering`),
        ),
      );
    };

    thread.on("message", onMessage);
    thread.on("message", onChildMessage);
    thread.on("error", onError);
    thread.on("exit", onExit);
    if (warm) {
      try {
        thread.postMessage({ type: "compile", ...payload });
      } catch {
        onExit(1);
      }
    }
  });
}

/**
 * {@link compileForRender} on a worker thread. Reuses a warm thread across clean compiles while
 * terminating the thread on timeout, abort, or error so the parent stays responsive.
 */
export async function compileForRenderInWorker(
  projectDir: string,
  htmlPath: string,
  downloadDir: string,
  options: CompileForRenderOptions = {},
  worker: { entry?: string; timeoutMs?: number } = {},
): Promise<CompiledComposition> {
  const { log, abortSignal, ...cloneable } = options;
  const entry = resolveCompileWorkerEntry(worker.entry, log);
  if (!entry) return compileForRender(projectDir, htmlPath, downloadDir, options);
  abortSignal?.throwIfAborted();
  const timeoutMs = worker.timeoutMs ?? compileTimeoutMs();
  const payload: CompileWorkerPayload = {
    projectDir,
    htmlPath,
    downloadDir,
    options: cloneable,
    emptyFolder: ffmpegCwd() !== undefined,
    reusable: true,
    sourceEtags: currentSourceEtags(),
  };
  const envKey = envFingerprint();
  const warm = takeIdleWorker(entry, envKey);
  if (warm) {
    try {
      return await runCompileAttempt(entry, payload, options, timeoutMs, envKey, warm);
    } catch (error) {
      if (!(error instanceof WarmWorkerExitedError) || abortSignal?.aborted) throw error;
    }
  }
  return runCompileAttempt(entry, payload, options, timeoutMs, envKey, undefined);
}
