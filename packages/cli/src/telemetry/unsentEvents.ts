import { randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { hyperframesConfigDir } from "../utils/configDir.js";

const MOST_FILES = 20;
const folder = () => hyperframesConfigDir("unsent-events");

/** Batches earlier commands could not send, oldest first. */
export function unsentBatches(): string[] {
  try {
    return readdirSync(folder())
      .filter((name) => name.endsWith(".json"))
      .sort()
      .map((name) => join(folder(), name));
  } catch {
    // expected: nothing was ever left behind
    return [];
  }
}

/** Synchronous, for the `exit` handler. Beyond MOST_FILES the oldest go: some machines never get through. */
export function keepUnsent(batch: string): void {
  try {
    mkdirSync(folder(), { recursive: true, mode: 0o700 });
    const file = join(folder(), `${Date.now()}-${randomUUID()}.json`);
    writeFileSync(`${file}.part`, batch, { mode: 0o600 });
    renameSync(`${file}.part`, file);
    for (const old of unsentBatches().slice(0, -MOST_FILES)) rmSync(old, { force: true });
  } catch {
    // expected: a folder that cannot be written; telemetry never breaks a command
  }
}

/** Someone who turns telemetry off also takes back what was not sent yet. */
export function dropUnsent(): void {
  try {
    rmSync(folder(), { recursive: true, force: true });
  } catch {
    // expected: a file another command holds open; nothing is sent while telemetry is off
  }
}
