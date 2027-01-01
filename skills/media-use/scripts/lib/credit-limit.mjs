import { readFileSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";

// A run's credit limit: the person's named total, in `.hyperframes/credit-limit.json` as {"credits": N}.
// What is spent is read back from the job log (`.hyperframes/heygen-jobs.jsonl`): the last credits a job key logged.

function read(file) {
  try {
    return readFileSync(file, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return undefined;
    throw error;
  }
}

/** The limit set for this project, or undefined when the person named none. Unreadable is an error, never "none". */
export function creditLimit(projectDir) {
  const text = read(join(projectDir, ".hyperframes", "credit-limit.json"));
  if (text === undefined) return undefined;
  const credits = text.trim() ? JSON.parse(text)?.credits : undefined;
  if (!Number.isFinite(credits) || credits < 0)
    throw new Error(`${projectDir}/.hyperframes/credit-limit.json needs {"credits": <number>}`);
  return credits;
}

/** The smallest limit set in the project or in any folder from it down to `folder`, or undefined when none is. */
export function strictestLimit(projectDir, folder = projectDir) {
  const rel = relative(projectDir, folder);
  const inside = rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
  const folders = [projectDir];
  for (const part of inside ? rel.split(sep) : []) folders.push(join(folders.at(-1), part));
  const set = folders.map(creditLimit).filter((limit) => limit !== undefined);
  return set.length ? Math.min(...set) : undefined;
}

/** Credits already committed by jobs in this project, and what each job key holds. A logged amount that is not a
 *  positive finite number holds nothing, so no row counts below zero. */
export function creditsSpent(projectDir) {
  const charged = new Map();
  const log = read(join(projectDir, ".hyperframes", "heygen-jobs.jsonl")) ?? "";
  for (const line of log.split("\n")) {
    let row;
    try {
      row = JSON.parse(line);
    } catch {
      continue;
    }
    const { key, credits } = Object(row);
    if (key && typeof credits === "number")
      charged.set(key, Number.isFinite(credits) && credits > 0 ? credits : 0);
  }
  const keys = new Map([...charged].filter(([, c]) => c > 0));
  return { total: [...keys.values()].reduce((a, b) => a + b, 0), keys };
}

/** The engine shells out to `heygen`, which prices nothing here: under a limit those calls are refused, and
 *  `media-use generate` (priced, counted against the limit) is the way to make the same piece. */
export function refuseUnderLimit(projectDir, what, generateType) {
  const limit = creditLimit(projectDir);
  if (limit === undefined) return;
  throw new Error(
    `media-use: ${what} cannot be priced here, so it cannot be kept under the run's credit limit of ${limit}; nothing was made. Make it with \`npx hyperframes media-use generate --type ${generateType}\`, which counts against the limit`,
  );
}
