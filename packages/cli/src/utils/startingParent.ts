import { processIsAlive } from "./processTree.js";

const parent = process.ppid;
let seenAtEveryLook = true;

/** Windows gives an ended parent's number to a later process, so one look that misses the parent counts for good. */
export function startingParentAlive(): boolean {
  const alive = processIsAlive(parent);
  seenAtEveryLook &&= alive;
  return seenAtEveryLook;
}

startingParentAlive();
