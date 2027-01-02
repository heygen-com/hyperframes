// Compiles projects on a worker thread so a long compile never blocks the parent's event loop
// and can be stopped at its deadline. Reusable across clean compiles to avoid cold module loads.
import { parentPort, workerData } from "node:worker_threads";
import {
  onTrackedChildProcess,
  ownerFilesOf,
  withSourceEtags,
  type SourceEtag,
} from "@hyperframes/engine";
import { fromEmptyFolder } from "@hyperframes/parsers/ff-binaries";
import { RenderInputs } from "./render/renderInputs.js";
import { scratchOutputOf } from "./compileScratch.js";
import { AssetMediaTypeMismatchError } from "./assetMediaType.js";
import { compileForRender, type CompileForRenderOptions } from "./htmlCompiler.js";
import type { ProducerLogger } from "../logger.js";

interface CompileWorkerPayload {
  projectDir: string;
  htmlPath: string;
  downloadDir: string;
  options: Omit<CompileForRenderOptions, "log" | "abortSignal">;
  emptyFolder: boolean;
  reusable?: boolean;
  sourceEtags?: readonly SourceEtag[];
}

function post(level: string, message: string, meta?: Record<string, unknown>): void {
  try {
    parentPort?.postMessage({ type: "log", level, message, meta });
  } catch {
    let plain: Record<string, unknown> | undefined;
    try {
      plain = JSON.parse(JSON.stringify(meta)) as Record<string, unknown>;
    } catch {
      plain = undefined;
    }
    parentPort?.postMessage({ type: "log", level, message, meta: plain });
  }
}

const log: ProducerLogger = {
  error: (message, meta) => post("error", message, meta),
  warn: (message, meta) => post("warn", message, meta),
  info: (message, meta) => post("info", message, meta),
  debug: (message, meta) => post("debug", message, meta),
};

function mismatchOf(error: Error) {
  return error instanceof AssetMediaTypeMismatchError
    ? { mismatches: error.mismatches, files: error.files }
    : undefined;
}

function serializeError(error: unknown): {
  name: string;
  message: string;
  stack?: string;
  props: Record<string, unknown>;
  mismatch?: Pick<AssetMediaTypeMismatchError, "mismatches" | "files">;
  ownerFiles: string[];
} {
  const props: Record<string, unknown> = {};
  if (error instanceof Error) {
    for (const [key, value] of Object.entries(error)) {
      try {
        props[key] = structuredClone(value);
      } catch {
        // Not cloneable: the wire envelope reads only plain fields.
      }
    }
    return {
      name: error.name,
      message: error.message,
      stack: error.stack,
      props,
      mismatch: mismatchOf(error),
      ownerFiles: ownerFilesOf(error),
    };
  }
  return { name: "Error", message: String(error), props, ownerFiles: [] };
}

let activeController: AbortController | null = null;

onTrackedChildProcess((proc) => {
  const { pid } = proc;
  if (pid === undefined) return;
  parentPort?.postMessage({
    type: "child",
    pid,
    output: scratchOutputOf(proc.spawnfile, proc.spawnargs),
  });
  proc.once("exit", () => parentPort?.postMessage({ type: "childExit", pid }));
});

function executeCompile(
  payload: CompileWorkerPayload,
  abortSignal: AbortSignal,
): Promise<Awaited<ReturnType<typeof compileForRender>>> {
  const compile = () =>
    withSourceEtags(payload.sourceEtags ?? [], () =>
      compileForRender(payload.projectDir, payload.htmlPath, payload.downloadDir, {
        ...payload.options,
        log,
        abortSignal,
      }),
    );
  return payload.emptyFolder ? fromEmptyFolder(compile) : compile();
}

async function runCompile(
  port: NonNullable<typeof parentPort>,
  payload: CompileWorkerPayload,
): Promise<void> {
  const controller = new AbortController();
  activeController = controller;
  try {
    const reads = new RenderInputs();
    const compiled = await reads.run(() => executeCompile(payload, controller.signal));
    const reusable = payload.reusable === true;
    port.postMessage({ type: "result", compiled, reusable, inputFileIds: reads.ids });
    if (!reusable) port.unref();
  } catch (error) {
    port.postMessage({ type: "error", error: serializeError(error) });
    port.unref();
  } finally {
    if (activeController === controller) activeController = null;
  }
}

if (parentPort) {
  const port = parentPort;
  port.on("message", (message: { type?: string } & Partial<CompileWorkerPayload>) => {
    if (message.type === "abort") {
      activeController?.abort(new Error("compile stopped"));
      port.unref();
    } else if (message.type === "compile") {
      void runCompile(port, message as CompileWorkerPayload);
    }
  });
  if (workerData) {
    await runCompile(port, workerData as CompileWorkerPayload);
  }
}
