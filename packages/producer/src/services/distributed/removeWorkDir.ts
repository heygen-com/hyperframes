import { rmSync } from "node:fs";
import { defaultLogger, type ProducerLogger } from "../../logger.js";
import { normalizeErrorMessage } from "../../utils/errorMessage.js";

/** Only for cleanup after a step's outcome is set: neither a failed removal nor its log replaces that outcome. */
export function removeWorkDir(path: string, log: ProducerLogger = defaultLogger): void {
  try {
    rmSync(path, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  } catch (error) {
    try {
      log.warn("[distributed] failed to remove work dir", {
        workDir: path,
        error: normalizeErrorMessage(error),
      });
    } catch {
      // The log is best-effort too.
    }
  }
}
