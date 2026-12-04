import { rmSync } from "node:fs";
import { defaultLogger, type ProducerLogger } from "../../logger.js";
import { normalizeErrorMessage } from "../../utils/errorMessage.js";

/** Removes a step's scratch folder; a failed removal is logged, never thrown over the step's outcome. */
export function removeWorkDir(path: string, log: ProducerLogger = defaultLogger): void {
  try {
    rmSync(path, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  } catch (error) {
    log.warn("[distributed] failed to remove work dir", {
      workDir: path,
      error: normalizeErrorMessage(error),
    });
  }
}
