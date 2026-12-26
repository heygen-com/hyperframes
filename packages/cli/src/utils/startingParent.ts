import { processIsAlive } from "./processTree.js";

export const startingParent = process.ppid;
let seenAtEveryLook = true;

/** Windows gives an ended parent's number to a later process, so one look that misses the parent counts for good. */
export function startingParentAlive(): boolean {
  const alive = processIsAlive(startingParent);
  seenAtEveryLook &&= alive;
  return seenAtEveryLook;
}

startingParentAlive();
