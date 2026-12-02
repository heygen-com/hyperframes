import { existsSync } from "node:fs";
import { join } from "node:path";
import { withOwner } from "./historyOwner.js";

type Outcome<T> = { ok: true; value: T } | { ok: false; error: unknown };

async function settle<T>(write: () => Promise<T> | T): Promise<Outcome<T>> {
  try {
    return { ok: true, value: await write() };
  } catch (error) {
    return { ok: false, error };
  }
}

/**
 * Runs a CLI command's project writes inside a history window, so they are one entry
 * labelled with the command (`hyperframes add …`) rather than "Changed outside the app".
 * Edits made before it stay outside ones. An open agent turn already takes every write,
 * so it is left to the turn. Best effort: a history that is busy or cannot be opened
 * leaves the writes unrecorded and never fails the command; the write's own error is
 * the command's.
 */
export async function withCliWrites<T>(
  projectDir: string,
  command: string,
  write: () => Promise<T> | T,
): Promise<T> {
  let outcome: Outcome<T> | undefined;
  if (existsSync(join(projectDir, "index.html"))) {
    await withOwner(
      projectDir,
      async (owner, turn) => {
        const close = turn ? null : await owner.window(`hyperframes ${command}`);
        outcome = await settle(write);
        await close?.();
      },
      { ownerWaitMs: 0 },
    ).catch(() => {});
  }
  outcome ??= await settle(write);
  if (!outcome.ok) throw outcome.error;
  return outcome.value;
}
