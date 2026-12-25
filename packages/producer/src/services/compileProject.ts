import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { resolveConfig } from "@hyperframes/engine";
import { defaultLogger, type ProducerLogger } from "../logger.js";
import { buildSyntheticRenderJob } from "./distributed/shared.js";
import type { CompiledComposition } from "./htmlCompiler.js";
import { runCompileStage } from "./render/stages/compileStage.js";

export interface CompileProjectOptions {
  /** A new directory owned by the caller. Keep it and projectDir while using the result. */
  workDir: string;
  entryFile?: string;
  /** Overrides are passed through without browser validation. */
  variables?: Record<string, unknown>;
  /** Cancellation checkpoints throw the signal’s reason. */
  abortSignal?: AbortSignal;
  logger?: ProducerLogger;
}

/** Run the producer's static compilation stage without browser probing or encoding. */
export async function compileProject(
  projectDir: string,
  options: CompileProjectOptions,
): Promise<CompiledComposition> {
  const { abortSignal, entryFile = "index.html", variables, logger: log = defaultLogger } = options;
  const assertNotAborted = () => abortSignal?.throwIfAborted();
  assertNotAborted();
  const workDir = resolve(options.workDir);
  await mkdir(workDir);
  await mkdir(resolve(workDir, "downloads"));
  const cfg = resolveConfig();
  const job = buildSyntheticRenderJob({
    fps: { num: 30, den: 1 },
    format: "mp4",
    quality: "standard",
    hdrMode: "force-sdr",
    entryFile,
    producerConfig: cfg,
    variables,
    logger: log,
  });
  const { compiled, composition } = await runCompileStage({
    projectDir: resolve(projectDir),
    workDir,
    entryFile,
    job,
    cfg,
    needsAlpha: false,
    log,
    assertNotAborted,
    abortSignal,
    failClosedFontFetch: true,
    allowSystemFontCapture: false,
    variables,
  });
  const { videos, audios, images } = composition;
  return { ...compiled, videos, audios, images };
}
