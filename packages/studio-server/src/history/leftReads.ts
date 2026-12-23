import { createHash } from "node:crypto";
import { open } from "node:fs/promises";
import { isUncopied } from "./uncopied.js";

/** Read before a command answers, smallest first; past this in all, a file waits however many there are. */
export const READ_BEFORE_ANSWER_BYTES = 256 * 1024 ** 2;

export interface LeftFile {
  path: string;
  stat: string;
  turnsSpent: number;
}

export function tooLargeToWaitFor<T extends { path: string; size: number }>(
  unread: readonly T[],
  atMostBytes: number,
): T[] {
  let bytes = 0;
  return unread
    .filter((file) => isUncopied(file.path, file.size))
    .sort((a, b) => a.size - b.size)
    .filter((file) => (bytes += file.size) > atMostBytes);
}

export interface LeftNote {
  stat: string;
  sample: string | null;
}

const SAMPLE_BLOCKS = 16;
const SAMPLE_BLOCK_BYTES = 64 * 1024;

async function contentSample(path: string, size: number): Promise<string | null> {
  const file = await open(path, "r").catch(() => null);
  if (!file) return null;
  try {
    const hash = createHash("sha256");
    const block = Buffer.alloc(SAMPLE_BLOCK_BYTES);
    const step = Math.max(0, size - SAMPLE_BLOCK_BYTES) / (SAMPLE_BLOCKS - 1);
    for (let i = 0; i < SAMPLE_BLOCKS; i += 1) {
      const { bytesRead } = await file.read(block, 0, SAMPLE_BLOCK_BYTES, Math.floor(i * step));
      hash.update(block.subarray(0, bytesRead));
    }
    return hash.digest("hex");
  } catch {
    return null;
  } finally {
    await file.close();
  }
}

const sizeIn = (stat: string) => Number(stat.split(":")[0]);

export const noteOf = async (path: string, stat: string): Promise<LeftNote> => ({
  stat,
  sample: await contentSample(path, sizeIn(stat)),
});

/** Another size or sample proves another content. The same sample under another stat proves nothing: "unsure". */
export async function comparedWithNote(
  path: string,
  stat: string,
  note: LeftNote,
): Promise<"same" | "unsure" | "replaced"> {
  if (stat === note.stat) return "same";
  if (sizeIn(stat) !== sizeIn(note.stat)) return "replaced";
  const sample = await contentSample(path, sizeIn(stat));
  return sample === null || note.sample === null || sample === note.sample ? "unsure" : "replaced";
}
