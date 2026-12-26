let used = false;

/** From here on stderr carries step lines: a reader that closes it wants no more of them, not the work stopped. */
export const noteStepLines = (): void => void (used = true);
export const saysSteps = (): boolean => used;
