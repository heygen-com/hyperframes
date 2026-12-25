import { withOwnerPaths } from "@hyperframes/engine";

export const PLAN_V2_INTEGRITY_UNRECOVERABLE = "PLAN_V2_INTEGRITY_UNRECOVERABLE" as const;

const COMPILED = /^compiled\//;

/** The project path of a plan's file: the plan keeps the project's own files in one folder. */
export const planProjectPath = (path: string): string => path.replace(COMPILED, "");

/** `error` with the project file a plan keeps at `path` as the owner's file. No other file of a plan is the
 * owner's, nor is its index.html: that is what the render made of the entry file, whatever its name is. */
export function withPlanFile<E extends Error>(error: E, path: string | undefined): E {
  return path && COMPILED.test(path) && path !== "compiled/index.html"
    ? withOwnerPaths(error, [planProjectPath(path)])
    : error;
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
