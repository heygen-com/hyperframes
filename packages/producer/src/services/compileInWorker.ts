import { existsSync, rmSync } from "node:fs";
import { ffmpegCwd } from "@hyperframes/parsers/ff-binaries";
import { dirname, isAbsolute, join, relative, resolve as resolvePath } from "node:path";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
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

interface IdleCompileWorker {
  thread: Worker;
  uses: number;
  idleTimer: ReturnType<typeof setTimeout>;
  onIdleExit: () => void;
  onIdleError: () => void;
}

const idleWorkers = new Map<string, IdleCompileWorker>();
let idleExitHookRegistered = false;

function evictIdleWorker(entry: string, terminate: boolean): Promise<void> | undefined {
  const parked = idleWorkers.get(entry);
  if (!parked) return undefined;
  idleWorkers.delete(entry);
  clearTimeout(parked.idleTimer);
  parked.thread.off("exit", parked.onIdleExit);
  parked.thread.off("error", parked.onIdleError);
  if (terminate) {
    return parked.thread.terminate().then(
      () => undefined,
      () => undefined,
    );
  }
  return undefined;
}

function takeIdleWorker(entry: string): { thread: Worker; uses: number } | undefined {
  const parked = idleWorkers.get(entry);
  if (!parked) return undefined;
  void evictIdleWorker(entry, false);
  parked.thread.ref();
  return { thread: parked.thread, uses: parked.uses + 1 };
}

function parkIdleWorker(entry: string, thread: Worker, uses: number): void {
  if (!idleExitHookRegistered) {
    idleExitHookRegistered = true;
    onProcessExit(() => {
      for (const key of [...idleWorkers.keys()]) void evictIdleWorker(key, true);
    });
  }
  void evictIdleWorker(entry, true);
  while (idleWorkers.size >= MAX_IDLE_ENTRIES) {
    const oldest = idleWorkers.keys().next().value;
    if (oldest === undefined) break;
    void evictIdleWorker(oldest, true);
  }
  const onIdleExit = () => {
    if (idleWorkers.get(entry)?.thread === thread) void evictIdleWorker(entry, false);
  };
  const onIdleError = () => {
    if (idleWorkers.get(entry)?.thread === thread) void evictIdleWorker(entry, true);
  };
  const idleTimer = setTimeout(() => {
    if (idleWorkers.get(entry)?.thread === thread) void evictIdleWorker(entry, true);
  }, IDLE_WORKER_TTL_MS);
  idleTimer.unref();
  thread.once("exit", onIdleExit);
  thread.once("error", onIdleError);
  thread.unref();
  idleWorkers.set(entry, { thread, uses, idleTimer, onIdleExit, onIdleError });
}

/** Terminates any parked warm compile workers (useful in tests and graceful shutdown). */
export async function drainIdleCompileWorkers(): Promise<void> {
  const pending = [...idleWorkers.keys()].map((key) => evictIdleWorker(key, true));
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

type SerializedError = { name: string; message: string; stack?: string; props: object };

function rebuildError({ name, message, stack, props }: SerializedError): Error {
  const error = Object.assign(new Error(message), props);
  error.name = name;
  if (stack) error.stack = stack;
  return error;
}

interface WorkerMessage {
  type: string;
  level?: "error" | "warn" | "info" | "debug";
  message?: string;
  meta?: Record<string, unknown>;
  compiled?: CompiledComposition;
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
  const payload = {
    projectDir,
    htmlPath,
    downloadDir,
    options: cloneable,
    emptyFolder: ffmpegCwd() !== undefined,
    reusable: true,
  };

  return new Promise<CompiledComposition>((resolve, reject) => {
    const warm = takeIdleWorker(entry);
    const thread = warm ? warm.thread : new Worker(entry, { workerData: payload });
    const uses = warm ? warm.uses : 1;
    const children = new Map<number, string | undefined>();
    const isScratch = createScratchMatcher(
      [downloadDir, options.animatedGifCacheDir].flatMap((dir) => (dir ? [resolvePath(dir)] : [])),
    );
    const endChildren = (signal: boolean) => {
      for (const [pid, output] of children) {
        if (signal) tryQuietly(() => process.kill(pid, "SIGKILL"));
        if (output) tryQuietly(() => rmSync(output, { force: true }));
      }
      children.clear();
    };
    const offProcessExit = onProcessExit(() => endChildren(true));
    let retireTimer: ReturnType<typeof setTimeout> | undefined;
    let exited = false;
    const endThread = () => {
      retireTimer = undefined;
      endChildren(true);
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
      thread.postMessage({ type: "abort" });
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
      children.clear();
    };
    const onChildMessage = ({ type, pid, output }: WorkerMessage) => {
      if (pid === undefined) return;
      if (type === "child") children.set(pid, output && isScratch(output) ? output : undefined);
      else if (type === "childExit") children.delete(pid);
    };
    const onResult = (compiled: CompiledComposition, reusable: boolean | undefined) => {
      if (settle(() => resolve(compiled)) && reusable && uses < MAX_COMPILES_PER_WORKER) {
        detachRequest();
        parkIdleWorker(entry, thread, uses);
      } else {
        retire(ADVISORY_GRACE_MS);
      }
    };
    const onMessage = (message: WorkerMessage) => {
      if (message.type === "log" && message.level) {
        log?.[message.level](message.message ?? "", message.meta);
      } else if (message.type === "result" && message.compiled) {
        onResult(message.compiled, message.reusable);
      } else if (message.type === "error" && message.error) {
        settle(() => reject(rebuildError(message.error!)));
        thread.postMessage({ type: "abort" });
        retire(TERMINATE_GRACE_MS);
      }
    };
    const onError = (error: Error) => settle(() => reject(error));
    const onExit = (code: number) => {
      exited = true;
      clearTimeout(retireTimer);
      retireTimer = undefined;
      offProcessExit();
      endChildren(false);
      settle(() =>
        reject(new Error(`The compile worker exited with code ${code} before answering`)),
      );
    };

    thread.on("message", onMessage);
    thread.on("message", onChildMessage);
    thread.on("error", onError);
    thread.on("exit", onExit);
    if (warm) thread.postMessage({ type: "compile", ...payload });
  });
}
