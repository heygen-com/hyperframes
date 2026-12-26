let onlySteps = false;

export const workOutlivesClosedStderr = (): void => void (onlySteps = true);
export const serverEndsWithStderr = (): void => void (onlySteps = false);
export const outlivesClosedStderr = (): boolean => onlySteps;
