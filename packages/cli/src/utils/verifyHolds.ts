import type { CheckAuditDriver, CraftFinding } from "./checkTypes.js";
import { deadStretch } from "./craftAudit.js";
import { filmFinding } from "./craftFinding.js";

export class ReplayBudgetExceeded extends Error {}

const PAGES_AT_ONCE = 3;

function sampleTimes(start: number, end: number) {
  const step = end - start > 12 ? 1.5 : 0.5;
  const times = [start];
  for (let t = start + step; t < end; t += step) times.push(t);
  return [...times, end];
}

function matchingRuns(times: number[], cuts: Set<number>, floor: number) {
  const runs: CraftFinding[] = [];
  let start = times[0]!;
  let last = start;
  for (const time of times) {
    if (cuts.has(time)) {
      if (last - start > floor) runs.push(deadStretch(start, last));
      start = time;
    }
    last = time;
  }
  if (last - start > floor) runs.push(deadStretch(start, last));
  return runs;
}

async function compare(driver: CheckAuditDriver, a?: string, b?: string) {
  if (!a || !b) return undefined;
  return driver.framesDiffer(a, b).catch(() => undefined);
}

type Restore = NonNullable<CheckAuditDriver["restoredFrame"]>;

async function* replayed(restore: Restore, times: number[]) {
  for (let at = 0; at < times.length; at += PAGES_AT_ONCE) {
    const batch = times.slice(at, at + PAGES_AT_ONCE);
    const frames = await Promise.all(batch.map(restore));
    for (const [i, time] of batch.entries())
      yield { time, frame: frames[i] ?? (await restore(time)) };
  }
}

// Each frame is a fresh page in its own browser context, so stopping early never changes what another one shows.
async function sample(driver: CheckAuditDriver, restore: Restore, times: number[]) {
  const cuts = new Set<number>();
  const first = await restore(times[0]!);
  const firstFrameRepeats = async () =>
    (await compare(driver, first, await restore(times[0]!))) === false;
  if (!first || !(await firstFrameRepeats())) return undefined;
  let reference: string | undefined = first;
  for await (const { time, frame } of replayed(restore, times.slice(1))) {
    const changed = await compare(driver, reference, frame);
    if (changed === undefined) return undefined;
    if (changed) {
      cuts.add(time);
      reference = frame;
    }
  }
  return !cuts.size || (await firstFrameRepeats()) ? cuts : undefined;
}

async function redrawsYetStaysStill(
  driver: CheckAuditDriver,
  restore: Restore,
  times: number[],
  duration: number,
) {
  const [start, end] = [times[0]!, times.at(-1)!];
  const mustChangeAt = [start - 0.5, end + 0.5, start - 2, end + 2].filter(
    (t) => t >= 0 && t < duration,
  );
  const still = await driver.stillFrame?.(times, mustChangeAt);
  return !!still && (await compare(driver, still, await restore(end))) === false;
}

async function verify(
  driver: CheckAuditDriver,
  hold: CraftFinding,
  duration: number,
): Promise<CraftFinding[]> {
  const { time, until, floorSeconds } = hold;
  if (!driver.restoredFrame || until === undefined || floorSeconds === undefined) return [hold];
  const times = sampleTimes(time, until);
  let reason = "the page could not reproduce a frame";
  try {
    if (await redrawsYetStaysStill(driver, driver.restoredFrame, times, duration))
      return matchingRuns(times, new Set(), floorSeconds);
    const cuts = await sample(driver, driver.restoredFrame, times);
    if (cuts) return matchingRuns(times, cuts, floorSeconds);
  } catch (error) {
    if (!(error instanceof ReplayBudgetExceeded)) throw error;
    reason = "the check reached its 30 s replay budget";
  }
  return [
    filmFinding(
      "hold_unverified",
      time,
      `Could not verify stillness from ${time} to ${until} s because ${reason}. Inspect this span in preview.`,
      { severity: "info", until },
    ),
  ];
}

export async function verifyHolds(
  driver: CheckAuditDriver,
  findings: CraftFinding[],
  sweepReported: boolean,
  duration = Number.POSITIVE_INFINITY,
) {
  if (sweepReported) return findings.filter((finding) => finding.code !== "dead_stretch");
  const result: CraftFinding[] = [];
  for (const finding of findings) {
    if (finding.code !== "dead_stretch") result.push(finding);
    else result.push(...(await verify(driver, finding, duration)));
  }
  return result;
}
