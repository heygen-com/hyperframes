import { randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { hyperframesConfigDir } from "../utils/configDir.js";

const MOST_FILES = 20;
const KEPT_FOR_MS = 7 * 24 * 60 * 60 * 1000;
const folder = () => hyperframesConfigDir("unsent-events");

function unlessRefused<T>(work: () => T): T | undefined {
  try {
    return work();
  } catch {
    // expected: a file missing or held open; telemetry never breaks a command
    return undefined;
  }
}

/** Batches earlier commands could not send, oldest first; one older than a week is deleted instead. */
export function unsentBatches(): string[] {
  const names = unlessRefused(() => readdirSync(folder())) ?? [];
  // A name from the future was written under a wrong clock and would never grow old.
  const isOld = (name: string) =>
    Math.abs(Date.now() - Number.parseInt(name, 10)) > KEPT_FOR_MS && /\.json(\.part)?$/.test(name);
  for (const name of names.filter(isOld)) forgetBatch(join(folder(), name));
  const batches = names.filter((name) => name.endsWith(".json") && !isOld(name)).sort();
  return batches.map((name) => join(folder(), name));
}

export const readBatch = (file: string): string | undefined =>
  unlessRefused(() => readFileSync(file, "utf8"));

export const forgetBatch = (file: string): void =>
  unlessRefused(() => rmSync(file, { force: true }));

/** Synchronous, for the `exit` handler. */
export function keepUnsent(batch: string): void {
  unlessRefused(() => {
    mkdirSync(folder(), { recursive: true, mode: 0o700 });
    const file = join(folder(), `${Date.now()}-${randomUUID()}.json`);
    try {
      writeFileSync(`${file}.part`, batch, { mode: 0o600 });
      renameSync(`${file}.part`, file);
    } finally {
      forgetBatch(`${file}.part`);
    }
  });
  unsentBatches().slice(0, -MOST_FILES).forEach(forgetBatch);
}

export const dropUnsent = (): void =>
  unlessRefused(() => rmSync(folder(), { recursive: true, force: true }));
