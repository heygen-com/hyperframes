import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import {
  HistoryBusyError,
  filesLeftAt,
  hashInStretches,
  liveHolder,
  recordedHistoryDir,
  takeHistoryOwnership,
} from "@hyperframes/studio-server/history";
import { historyDeps, readTurn, withOwner } from "./historyOwner.js";
import { commandsStillRun } from "./startLeftReader.js";

const LOOK_EVERY_MS = 250;
const READS_AT_MOST_MS = 30 * 60_000;
const FILES_HASHES_ONLY = { readsAtMostBytes: 0 };

function commandsUse(home: string): () => Promise<boolean> {
  const stillRun = commandsStillRun(home);
  return async () => stillRun() || (await liveHolder(home)) !== null;
}

/** Lets the caller go on once no command runs, looking at most every LOOK_EVERY_MS. */
function whileNoCommandRuns(isCommandRunning: () => Promise<boolean>): () => Promise<void> {
  const deadline = performance.now() + READS_AT_MOST_MS;
  let lookedAt = 0;
  return async () => {
    if (performance.now() - lookedAt < LOOK_EVERY_MS) return;
    while (await isCommandRunning()) {
      if (performance.now() > deadline) break;
      await sleep(LOOK_EVERY_MS);
    }
    if (performance.now() > deadline)
      throw new Error("The large files are left for the next command.");
    lookedAt = performance.now();
  };
}

async function readEach(projectDir: string, home: string, mayGoOn: () => Promise<void>) {
  // An open during a turn would cut it in two, and one after the project moved would start a second history.
  const mayFile = async () =>
    !(await readTurn(projectDir)) &&
    (await recordedHistoryDir(projectDir, historyDeps.historyRoot)) === home;
  for (const { path, stat } of await filesLeftAt(home)) {
    if (!(await mayFile())) return;
    const hash = await hashInStretches(join(projectDir, path), mayGoOn).catch(() => null);
    if (hash === null) continue;
    await mayGoOn();
    if (!(await mayFile())) return;
    await withOwner(projectDir, (owner) => owner.takeRead(path, stat, hash), FILES_HASHES_ONLY);
  }
}

/** Reads the large files the last commands left; one reader per project, and it rests while a command runs. */
export async function readLeftFiles(
  projectDir: string,
  isCommandRunning?: () => Promise<boolean>,
): Promise<void> {
  const home = await recordedHistoryDir(projectDir, historyDeps.historyRoot);
  if (!home) return;
  const release = await takeHistoryOwnership(join(home, "reader"), 0).catch((error: unknown) => {
    if (error instanceof HistoryBusyError) return null;
    throw error;
  });
  if (!release) return;
  try {
    await readEach(projectDir, home, whileNoCommandRuns(isCommandRunning ?? commandsUse(home)));
  } finally {
    await release();
  }
}
