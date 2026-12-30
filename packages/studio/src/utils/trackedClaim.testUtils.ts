import { setImmediate } from "node:timers";
import { vi } from "vitest";
import type { RecordEditInput } from "./studioFileHistory";
import { flushStudioPendingEdits } from "./studioPendingEdits";

export const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((res) => (resolve = res));
  return { promise, resolve };
}

export async function claimIdsSeenByFlush(
  start: (recordEdit: (entry: RecordEditInput) => Promise<void>) => Promise<unknown>,
): Promise<{ claimed: string[]; flushed: string[] }> {
  const claimSeen = deferred<RecordEditInput>();
  const answer = deferred();
  const recordEdit = vi.fn(async (entry: RecordEditInput) => {
    claimSeen.resolve(entry);
    await answer.promise;
  });
  const running = start(recordEdit);
  const { editIds: claimed } = await claimSeen.promise;
  const flushing = flushStudioPendingEdits();
  answer.resolve();
  const { editIds: flushed } = await flushing;
  await running;
  return { claimed, flushed };
}

export async function claimIdsSeenByEarlyFlush(
  start: (recordEdit: (entry: RecordEditInput) => Promise<void>) => Promise<unknown>,
): Promise<{ claimed: string[]; flushed: string[] }> {
  const claimSeen = deferred<RecordEditInput>();
  const recordEdit = vi.fn(async (entry: RecordEditInput) => claimSeen.resolve(entry));
  const running = start(recordEdit);
  const flushing = flushStudioPendingEdits();
  const { editIds: claimed } = await claimSeen.promise;
  const { editIds: flushed } = await flushing;
  await running;
  return { claimed, flushed };
}

export async function claimSeenByFlushAtStart(
  start: (recordEdit: (entry: RecordEditInput) => Promise<void>) => Promise<unknown>,
): Promise<{ claimed: string[] | null; flushed: string[]; flushWaitedForClaim: boolean }> {
  const claimSeen = deferred<RecordEditInput>();
  const answer = deferred();
  let answered = false;
  const recordEdit = vi.fn(async (entry: RecordEditInput) => {
    claimSeen.resolve(entry);
    await answer.promise;
    answered = true;
  });
  const running = start(recordEdit);
  const flushing = flushStudioPendingEdits({ onlyCurrent: true }).then((result) => ({
    ...result,
    answered,
  }));
  const first = await Promise.race([claimSeen.promise, flushing.then(() => null)]);
  await new Promise<void>((resolve) => setImmediate(resolve));
  answer.resolve();
  const drained = await flushing;
  await running;
  return {
    claimed: first?.editIds ?? null,
    flushed: drained.editIds,
    flushWaitedForClaim: drained.answered,
  };
}
