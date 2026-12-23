import { isUncopied } from "./uncopied.js";

/** Read before a command answers, smallest first; past this in all, a file waits however many there are. */
export const READ_BEFORE_ANSWER_BYTES = 256 * 1024 ** 2;

export interface LeftFile {
  path: string;
  stat: string;
  isOutgrown: boolean;
}

/** The files history copies nothing of whose reads would hold the answer up, smallest first. */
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
