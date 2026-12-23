import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assemble,
  assertAssembleMayStart,
  type AssembleChunkPaths,
  type AssembleResult,
} from "./assemble.js";
import { materializePlanV2Target } from "./planV2.js";
import { renderChunk, type EffectiveChunkResult, type RenderChunkOptions } from "./renderChunk.js";
import { removeWorkDir } from "./removeWorkDir.js";

/**
 * Direct v2 chunk-role entry point. Storage adapters may instead download the
 * selected blobs themselves and call `materializePlanV2Target` + `renderChunk`.
 */
export async function renderChunkV2(
  planV2Dir: string,
  chunkIndex: number,
  outputChunkPath: string,
  options?: RenderChunkOptions,
): Promise<EffectiveChunkResult> {
  const workRoot = mkdtempSync(join(tmpdir(), "hf-plan-v2-chunk-"));
  const materializedPlanDir = join(workRoot, "plan");
  try {
    materializePlanV2Target(planV2Dir, { role: "chunk", chunkIndex }, materializedPlanDir);
    return await renderChunk(materializedPlanDir, chunkIndex, outputChunkPath, options);
  } finally {
    removeWorkDir(workRoot);
  }
}

/**
 * Direct v2 assembler-role entry point. Audio is resolved exclusively from
 * the assembler dependency set and never materialized by chunk workers.
 */
export async function assembleV2(
  planV2Dir: string,
  chunkPaths: AssembleChunkPaths,
  outputPath: string,
  options?: Parameters<typeof assemble>[4],
): Promise<AssembleResult> {
  assertAssembleMayStart(options, chunkPaths.length);
  const workRoot = mkdtempSync(join(tmpdir(), "hf-plan-v2-assembler-"));
  const materializedPlanDir = join(workRoot, "plan");
  try {
    const materialized = materializePlanV2Target(
      planV2Dir,
      { role: "assembler" },
      materializedPlanDir,
    );
    return await assemble(
      materializedPlanDir,
      chunkPaths,
      materialized.audioPath,
      outputPath,
      options,
    );
  } finally {
    removeWorkDir(workRoot);
  }
}
