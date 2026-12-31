import { existsSync } from "node:fs";
import { join } from "node:path";
import { OUTLASTS_THE_READER, withOwner, withPreviewCommit } from "./historyOwner.js";

type Outcome<T> = { ok: true; value: T } | { ok: false; error: unknown };

async function settle<T>(write: () => Promise<T> | T): Promise<Outcome<T>> {
  try {
    return { ok: true, value: await write() };
  } catch (error) {
    return { ok: false, error };
  }
}

// One history entry labelled with the command; an open agent turn already takes the writes.
// Best effort: a busy or unreadable history never fails the command.
export async function withCliWrites<T>(
  projectDir: string,
  command: string,
  write: () => Promise<T> | T,
  page?: { path: string; version: string },
): Promise<T> {
  let outcome: Outcome<T> | undefined;
  if (existsSync(join(projectDir, "index.html"))) {
    await withOwner(
      projectDir,
      async (owner, turn) => {
        const label = `hyperframes ${command}`;
        if (page && !turn) {
          await owner.checkpoint();
          const save = async () => {
            outcome = await settle(write);
            if (outcome.ok) await owner.claimPage(label, page.path, page.version);
          };
          return owner.via === "preview" ? withPreviewCommit(projectDir, save) : save();
        }
        const close = turn ? null : await owner.window(label);
        outcome = await settle(write);
        await close?.();
      },
      OUTLASTS_THE_READER,
    ).catch(() => {});
  }
  outcome ??= await settle(write);
  if (!outcome.ok) throw outcome.error;
  return outcome.value;
}
