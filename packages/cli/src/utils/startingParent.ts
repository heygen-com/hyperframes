import { processIsAlive } from "./processTree.js";

let seenAtEveryLook = true;

/** Windows gives an ended parent's number to a later process, so one look that misses the parent counts for good. */
export function startingParentAlive(): boolean {
  const alive = processIsAlive(process.ppid);
  seenAtEveryLook &&= alive;
  return seenAtEveryLook;
}

startingParentAlive();
