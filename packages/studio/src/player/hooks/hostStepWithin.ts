export const BEFORE_PROMOTE_MAX_MS = 250;

export function hostStepWithin(
  step: (shadow: HTMLIFrameElement) => Promise<void> | void,
  shadow: HTMLIFrameElement,
): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      console.warn(
        `[studio] The host did not prepare the new preview within ${BEFORE_PROMOTE_MAX_MS} ms.`,
      );
      resolve();
    }, BEFORE_PROMOTE_MAX_MS);
    const done = (error?: unknown) => {
      clearTimeout(timer);
      if (error !== undefined) console.error("[studio] Preparing the new preview failed:", error);
      resolve();
    };
    Promise.resolve()
      .then(() => step(shadow))
      .then(
        () => done(),
        (error: unknown) => done(error ?? new Error("rejected")),
      );
  });
}
