import { setHostHandlesSigint } from "@hyperframes/engine";
import {
  processAncestorSnapshot,
  processIdentity,
  processParentPid,
  type ProcessAncestor,
} from "./orphanCleanup.js";
import { processIsAlive } from "./processTree.js";
import { startingParent, startingParentAlive } from "./startingParent.js";

type RenderCancellationSignal = "SIGINT" | "SIGTERM" | "SIGHUP";

interface RenderSignalTarget {
  on(event: RenderCancellationSignal, listener: () => void): unknown;
  off(event: RenderCancellationSignal, listener: () => void): unknown;
}

type RenderAncestor = ProcessAncestor;

export interface RenderCancellationScopeOptions {
  signalTarget?: RenderSignalTarget;
  parentPid?: (pid: number) => number | null;
  identity?: (pid: number) => string | null;
  ancestorSnapshot?: (pid: number) => ProcessAncestor[];
  isAlive?: (pid: number) => boolean;
  pid?: number;
  parentPollIntervalMs?: number;
  platform?: NodeJS.Platform;
  detached?: boolean;
  /** The process the render belongs to; default HYPERFRAMES_RENDER_OWNER_PID. */
  ownerPid?: number;
}

export interface RenderCancellationScope {
  signal: AbortSignal;
  checkAncestors: () => void;
  dispose: () => void;
}

const RENDER_CANCELLATION_SIGNALS: readonly RenderCancellationSignal[] = [
  "SIGINT",
  "SIGTERM",
  "SIGHUP",
];

export function stoppedByCancelSignal(stop: {
  code?: unknown;
  signal?: string | null;
  killed?: boolean;
  error?: unknown;
}): boolean {
  if (stop.code || stop.killed || stop.error) return false;
  return RENDER_CANCELLATION_SIGNALS.some((signal) => signal === stop.signal);
}

export function renderCancellationAdvice(reason: string): string | null {
  if (reason !== "render_cancelled_parent_exited") return null;
  return (
    "A process that started this render (its launcher, or a shell above it) exited, so the render stopped with it. " +
    "To keep a render running after its launcher exits, start it with --background. " +
    "To detach it yourself, set HYPERFRAMES_RENDER_DETACHED=1 and start it in its own process group; " +
    "nohup or & alone does not do that."
  );
}

function captureAncestors(
  pid: number,
  lookupParentPid: (pid: number) => number | null,
  lookupIdentity: (pid: number) => string | null,
  isAlive: (pid: number) => boolean,
): RenderAncestor[] {
  const ancestors: RenderAncestor[] = [];
  const visited = new Set<number>([pid]);
  let current = pid;

  for (let depth = 0; depth < 64; depth++) {
    const parent = lookupParentPid(current);
    if (parent === null || parent <= 1 || visited.has(parent)) break;
    visited.add(parent);
    if (!isAlive(parent)) break;
    const identity = lookupIdentity(parent);
    if (identity === null) break;
    ancestors.push({ pid: parent, identity });
    current = parent;
  }

  return ancestors;
}

/** The process a caller names as the render's own: what started that process may exit without ending the render. */
function namedOwner(): number | undefined {
  const pid = Number(process.env.HYPERFRAMES_RENDER_OWNER_PID);
  return Number.isInteger(pid) && pid > 1 ? pid : undefined;
}

/** The ancestors up to and including `owner`; all of them when it is not one. */
function upToOwner(ancestors: RenderAncestor[], owner: number | undefined): RenderAncestor[] {
  const at = ancestors.findIndex((ancestor) => ancestor.pid === owner);
  return at < 0 ? ancestors : ancestors.slice(0, at + 1);
}

const isAliveOnWindows = (pid: number): boolean =>
  pid === startingParent ? startingParentAlive() : processIsAlive(pid);

function captureRenderAncestors(
  options: RenderCancellationScopeOptions,
  platform: NodeJS.Platform,
  pid: number,
  lookupIdentity: (pid: number) => string | null,
  isAlive: (pid: number) => boolean,
): RenderAncestor[] {
  if (options.detached ?? process.env.HYPERFRAMES_RENDER_DETACHED === "1") return [];
  if (platform !== "linux" && options.parentPid === undefined && options.identity === undefined) {
    return (options.ancestorSnapshot ?? processAncestorSnapshot)(pid);
  }
  return captureAncestors(pid, options.parentPid ?? processParentPid, lookupIdentity, isAlive);
}

function installSignalHandlers(
  detached: boolean,
  signalTarget: RenderSignalTarget,
  abort: (reason: string) => void,
): Map<RenderCancellationSignal, () => void> {
  const signalHandlers = new Map<RenderCancellationSignal, () => void>();
  const handledSignals = detached
    ? RENDER_CANCELLATION_SIGNALS.filter((signal) => signal !== "SIGHUP")
    : RENDER_CANCELLATION_SIGNALS;
  for (const signal of handledSignals) {
    const handler = () => abort(`render_cancelled_by_${signal.toLowerCase()}`);
    signalHandlers.set(signal, handler);
    signalTarget.on(signal, handler);
  }
  return signalHandlers;
}

export function createRenderCancellationScope(
  options: RenderCancellationScopeOptions = {},
): RenderCancellationScope {
  const controller = new AbortController();
  const signalTarget = options.signalTarget ?? process;
  const abort = (reason: string): void => {
    if (!controller.signal.aborted) controller.abort(new Error(reason));
  };

  const detached = options.detached ?? process.env.HYPERFRAMES_RENDER_DETACHED === "1";
  const signalHandlers = installSignalHandlers(detached, signalTarget, abort);
  setHostHandlesSigint(true);
  const lookupIdentity = options.identity ?? processIdentity;
  const platform = options.platform ?? process.platform;
  const isAlive = options.isAlive ?? (platform === "win32" ? isAliveOnWindows : processIsAlive);
  const pid = options.pid ?? process.pid;
  const owner = detached ? undefined : (options.ownerPid ?? namedOwner());
  const ancestors = upToOwner(
    captureRenderAncestors(options, platform, pid, lookupIdentity, isAlive),
    owner,
  );
  // An owner that ended before this look is no longer above the render, so the watch would never see it go.
  if (owner !== undefined && !isAlive(owner)) abort("render_cancelled_parent_exited");
  const checkAncestorLiveness = (): boolean => {
    for (const ancestor of ancestors) {
      if (!isAlive(ancestor.pid)) {
        abort("render_cancelled_parent_exited");
        return false;
      }
    }
    return true;
  };
  const checkAncestors = (): void => {
    if (!checkAncestorLiveness()) return;
    if (platform !== "linux") return;
    for (const ancestor of ancestors) {
      const currentIdentity = lookupIdentity(ancestor.pid);
      if (currentIdentity !== null && currentIdentity !== ancestor.identity) {
        abort("render_cancelled_parent_exited");
        return;
      }
    }
  };
  const defaultPollIntervalMs = ancestors.length > 0 && platform === "linux" ? 250 : 2_000;
  const watchdogTimer = setInterval(
    platform === "linux" ? checkAncestors : () => void checkAncestorLiveness(),
    options.parentPollIntervalMs ?? defaultPollIntervalMs,
  );

  let disposed = false;
  return {
    signal: controller.signal,
    checkAncestors,
    dispose: () => {
      if (disposed) return;
      disposed = true;
      if (watchdogTimer !== undefined) clearInterval(watchdogTimer);
      for (const [signal, handler] of signalHandlers) signalTarget.off(signal, handler);
      setHostHandlesSigint(false);
    },
  };
}
