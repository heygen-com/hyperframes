import { withOwnerPaths } from "@hyperframes/engine";

export const PLAN_V2_INTEGRITY_UNRECOVERABLE = "PLAN_V2_INTEGRITY_UNRECOVERABLE" as const;

const COMPILED = /^compiled\//;

/** The project path of a plan's file: the plan keeps the project's own files in one folder. */
export const planProjectPath = (path: string): string => path.replace(COMPILED, "");

/** Whether a plan's file is the project's. Its index.html is not: that is what the render made of the entry file. */
export const isPlanProjectFile = (path: string): boolean =>
  COMPILED.test(path) && path !== "compiled/index.html";

/** `error` with the project file a plan keeps at `path` as the owner's file. */
export function withPlanFile<E extends Error>(error: E, path: string | undefined): E {
  return path && isPlanProjectFile(path) ? withOwnerPaths(error, [planProjectPath(path)]) : error;
}

/**
 * A deterministic plan-v2 validation or integrity failure. Distributed
 * adapters classify both the class name and code as terminal so immutable
 * corruption does not consume the retry budget.
 */
export class PlanV2IntegrityError extends Error {
  // Public adapters inspect this typed code even though OSS producer does not.
  // fallow-ignore-next-line unused-class-member
  readonly code: typeof PLAN_V2_INTEGRITY_UNRECOVERABLE = PLAN_V2_INTEGRITY_UNRECOVERABLE;

  /** `path` is the plan's file the message is about. */
  constructor(message: string, path?: string) {
    super(`[planV2] ${message}`);
    this.name = "PlanV2IntegrityError";
    withPlanFile(this, path);
  }
}
