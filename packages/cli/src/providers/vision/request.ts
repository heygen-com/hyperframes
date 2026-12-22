const DEFAULT_VISION_REQUEST_TIMEOUT_MS = 30_000;

export class VisionRequestTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`Vision request timed out after ${timeoutMs}ms`);
    this.name = "VisionRequestTimeoutError";
  }
}

/** Per-request timeout: `HYPERFRAMES_VISION_TIMEOUT_MS`, else 30 s. */
export function resolveVisionRequestTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const configured = Number(env.HYPERFRAMES_VISION_TIMEOUT_MS);
  return Number.isFinite(configured) && configured > 0
    ? configured
    : DEFAULT_VISION_REQUEST_TIMEOUT_MS;
}

/**
 * Runs one provider request and rejects with VisionRequestTimeoutError after `timeoutMs`,
 * aborting the request. The race also covers a response body that stalls after the headers.
 */
export async function runBoundedVisionRequest<T>(
  request: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new VisionRequestTimeoutError(timeoutMs));
      controller.abort();
    }, timeoutMs);
  });

  try {
    return await Promise.race([request(controller.signal), timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
