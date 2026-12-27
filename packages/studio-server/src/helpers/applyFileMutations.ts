import { readFileSync, statSync } from "node:fs";
import { replaceFileAtomically } from "@hyperframes/core/atomic-file";
import { backupPathForResponse, snapshotBeforeWrite } from "./backupJournal.js";
import { isSafePath } from "./safePath.js";
import {
  clearFileWriteReceipt,
  createWriteToken,
  fileContentVersion,
  recordFileWriteReceipt,
} from "./fileVersion.js";

export interface FileMutationInput {
  sourceFile: string;
  absPath: string;
  before?: string;
  after: string;
  expectedVersion?: string;
}

export interface AppliedFileMutation {
  sourceFile: string;
  changed: boolean;
  before: string;
  after: string;
  backupPath: string | null;
  version: string;
  writeToken: string | null;
}

/** Applies prepared HTML mutations with the same journal and receipt semantics as Studio. */
export function applyFileMutations(
  projectDir: string,
  mutations: readonly FileMutationInput[],
  requestToken?: string,
  writeFile: MutationWriter = writeAtomically,
): AppliedFileMutation[] {
  for (const mutation of mutations)
    if (!isSafePath(projectDir, mutation.absPath))
      throw new FileOutsideProjectError(mutation.sourceFile);
  const prepared = mutations.map((mutation) => {
    const rawCurrent = readFileSync(mutation.absPath);
    const current = rawCurrent.toString("utf-8");
    const entry = {
      ...mutation,
      before: mutation.before ?? current,
    };
    assertExpectedVersion(entry, current);
    return { entry, rawCurrent, current };
  });
  const results: AppliedFileMutation[] = [];
  const attempted: AttemptedMutation[] = [];
  try {
    for (let i = 0; i < prepared.length; i++) {
      const { entry, rawCurrent, current } = prepared[i]!;
      if (i > 0) assertUnchanged(entry, rawCurrent);
      results.push(
        applyOneMutation(
          projectDir,
          entry,
          requestToken,
          writeFile,
          attempted,
          rawCurrent,
          current,
        ),
      );
    }
    return results;
  } catch (error) {
    const rollbackErrors = rollBack(attempted, writeFile);
    if (rollbackErrors.length > 0) {
      throw new AggregateError(
        [error, ...rollbackErrors],
        "File mutation failed and rollback did not complete",
      );
    }
    throw error;
  }
}

type PreparedMutation = FileMutationInput & { before: string };
export type MutationWriter = (
  path: string,
  content: string | Uint8Array,
  encoding: "utf-8",
) => void;
const writeAtomically: MutationWriter = (path, content) =>
  replaceFileAtomically(path, content, statSync(path).mode);

type AttemptedMutation = PreparedMutation & {
  original: Buffer;
  version: string;
  writeToken: string;
  written: boolean;
};

function rollBack(attempted: AttemptedMutation[], writeFile: MutationWriter): unknown[] {
  const errors: unknown[] = [];
  for (const mutation of attempted.reverse()) {
    if (!mutation.written && writeFile === writeAtomically) continue;
    try {
      const current = readFileSync(mutation.absPath);
      const restore = mutation.written
        ? current.equals(Buffer.from(mutation.after))
        : !current.equals(mutation.original);
      if (restore) writeFile(mutation.absPath, mutation.original, "utf-8");
      clearFileWriteReceipt(mutation.absPath, mutation.version, mutation.writeToken);
    } catch (rollbackError) {
      errors.push(rollbackError);
    }
  }
  return errors;
}

function assertUnchanged(mutation: PreparedMutation, original: Buffer): void {
  if (!readFileSync(mutation.absPath).equals(original))
    throw new FileChangedError(mutation.sourceFile);
}

function applyOneMutation(
  projectDir: string,
  mutation: PreparedMutation,
  requestToken: string | undefined,
  writeFile: MutationWriter,
  attempted: AttemptedMutation[],
  rawCurrent: Buffer,
  current: string,
): AppliedFileMutation {
  if (mutation.after === mutation.before) {
    return {
      ...mutation,
      before: current,
      changed: false,
      backupPath: null,
      version: fileContentVersion(mutation.before),
      writeToken: null,
    };
  }
  const backup = snapshotBeforeWrite(projectDir, mutation.absPath, {
    content: rawCurrent,
  });
  if (backup.error) throw new Error(`backup failed: ${backup.error}`);
  assertUnchanged(mutation, rawCurrent);
  const before = current;
  const version = fileContentVersion(mutation.after);
  const writeToken = createWriteToken(requestToken);
  const attempt = {
    ...mutation,
    before,
    original: rawCurrent,
    version,
    writeToken,
    written: false,
  };
  attempted.push(attempt);
  writeFile(mutation.absPath, mutation.after, "utf-8");
  attempt.written = true;
  recordFileWriteReceipt(mutation.absPath, {
    path: mutation.sourceFile,
    version,
    writeToken,
    overwrote: rawCurrent,
  });
  return {
    ...mutation,
    before,
    changed: true,
    backupPath: backupPathForResponse(projectDir, backup.backupPath),
    version,
    writeToken,
  };
}

export class FileOutsideProjectError extends Error {
  constructor(readonly sourceFile: string) {
    super("file is outside the project");
  }
}

export class FileChangedError extends Error {
  constructor(readonly sourceFile: string) {
    super("file changed since the timeline was read");
  }
}

function assertExpectedVersion(mutation: PreparedMutation, current: string): void {
  const stale =
    mutation.expectedVersion === undefined
      ? current !== mutation.before
      : fileContentVersion(current) !== mutation.expectedVersion;
  if (stale) throw new FileChangedError(mutation.sourceFile);
}
