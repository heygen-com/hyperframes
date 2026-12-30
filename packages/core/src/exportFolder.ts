import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  statSync,
  readSync,
  readdirSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import {
  namesAnotherNetworkRoot,
  resolveAuthoredAssetFile,
  srcOnAnotherNetworkRoot,
  readTextFile,
} from "@hyperframes/parsers/asset-resolution";
import { isPathInside } from "@hyperframes/parsers/asset-paths";
import { fileId, outputConflict, unchangedFile } from "./fileId.js";
import {
  type Reference,
  cssReferences,
  htmlReferences,
  isFile,
  isPageOrStylesheet,
  realOrNull,
  referencePath,
} from "./fileReferences.js";
import { toWin32LongPath } from "./atomicFile.js";

const RECORD = ".hyperframes-export.json";
type FolderFormat = "png-sequence" | "hls";

function referenceFiles(project: string, file: string, ref: Reference): string[] {
  if (srcOnAnotherNetworkRoot(project, ref.raw)) return [];
  const authored = ref.composition
    ? null
    : resolveAuthoredAssetFile(project, relative(project, file), ref.raw);
  return [...new Set([referencePath(ref, file, project), authored])].filter(
    (path): path is string => !!path && !namesAnotherNetworkRoot(project, path),
  );
}

function* referencedInputs(
  project: string,
  file: string,
  rows: readonly Record<string, unknown>[],
) {
  const text = readTextFile(file);
  const refs = /\.css$/i.test(file) ? cssReferences(text) : htmlReferences(text, rows);
  for (const ref of refs) {
    const variables = ref.values ? [ref.values] : rows;
    for (const path of referenceFiles(project, file, ref)) {
      yield {
        file: path,
        follow: ref.composition || (ref.follow && isPageOrStylesheet(path)),
        variables,
      };
    }
  }
}

export function projectInputs(
  project: string,
  entry = "index.html",
  variables: readonly Record<string, unknown>[] = [{}],
): string[] {
  const root = realpathSync(project);
  const paths = new Set<string>();
  const pending = [resolve(project, "index.html"), resolve(project, entry)].map((file) => ({
    file,
    variables,
  }));
  const seen = new Set<string>();
  for (const { file, variables: rows } of pending) {
    paths.add(file);
    if (!isFile(file)) continue;
    const actual = realpathSync(file);
    const key = JSON.stringify([actual, rows]);
    if (!isPathInside(actual, root) || seen.has(key)) continue;
    seen.add(key);
    for (const input of referencedInputs(project, file, rows)) {
      paths.add(input.file);
      if (input.follow) pending.push(input);
    }
  }
  return [...paths];
}

function occupied(): never {
  throw new Error(
    "The output folder contains files outside the last export. Choose another output folder.",
  );
}

function source(): never {
  throw new Error("The project uses this output as an input. Choose a different output path.");
}

function fingerprint(dir: string, name: string) {
  const file = lstatSync(join(dir, name), { bigint: true });
  if (!file.isFile() || file.nlink !== 1n) occupied();
  return [name, fileId(file), String(file.size), String(file.mtimeNs), String(file.ctimeNs)];
}

function record(dir: string, format: FolderFormat, names: string[]) {
  return JSON.stringify({ format, files: names.sort().map((name) => fingerprint(dir, name)) });
}

export function recordExport(folder: string, format: FolderFormat) {
  const dir = toWin32LongPath(folder);
  writeFileSync(join(dir, RECORD), record(dir, format, readdirSync(dir)), { flag: "wx" });
}

function isFolderFormat(format: string): format is FolderFormat {
  return format === "png-sequence" || format === "hls";
}

function batchKey(path: string): string {
  const file = statSync(path, { bigint: true, throwIfNoEntry: false });
  if (file) return fileId(file) ?? realpathSync.native(path);
  const dir = dirname(path);
  return resolve(realOrNull(dir) ?? dir, basename(path));
}

export function checkRenderOutputs(
  outputs: readonly string[],
  format: string,
  inputs: readonly string[],
) {
  if (outputs.length === 1 && outputs[0] !== undefined) {
    checkRenderOutput(outputs[0], format, inputs);
    return;
  }
  const keys = new Set(inputs.map(batchKey));
  const folder = isFolderFormat(format);
  if (folder) {
    for (const file of inputs) {
      const path = realOrNull(file);
      if (path) keys.add(batchKey(dirname(path)));
    }
  }
  for (const out of outputs) {
    if (keys.has(batchKey(out))) source();
    if (folder) checkRenderOutput(out, format, []);
  }
}

function verifyRecord(dir: string, names: string[], format: FolderFormat) {
  const files = names.filter((name) => name !== RECORD);
  if (!files.length || files.length === names.length) occupied();
  verifyRecordBytes(join(dir, RECORD), Buffer.from(record(dir, format, files)));
}

function verifyRecordBytes(receipt: string, expected: Buffer) {
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
  const fd = openSync(receipt, flags);
  try {
    const opened = fstatSync(fd, { bigint: true });
    if (!opened.isFile() || opened.nlink !== 1n || opened.size !== BigInt(expected.length))
      occupied();
    // Windows lacks O_NOFOLLOW. Check that the name still identifies the open file.
    const verifyName = () => {
      const named = lstatSync(receipt, { bigint: true });
      if (!named.isFile() || named.nlink !== 1n || !unchangedFile(opened, named)) occupied();
    };
    verifyName();
    const bytes = Buffer.alloc(expected.length);
    if (readSync(fd, bytes, 0, bytes.length, 0) !== bytes.length || !bytes.equals(expected))
      occupied();
    verifyName();
  } finally {
    closeSync(fd);
  }
}

export function checkRenderOutput(
  out: string,
  format: string,
  inputs: readonly string[],
): string[] {
  const folder = isFolderFormat(format);
  const conflict = outputConflict(out, inputs, folder ? "directory" : "file");
  if (conflict === "source") source();
  if (conflict === "occupied") occupied();
  if (!folder) return [];
  const dir = toWin32LongPath(out);
  if (!lstatSync(dir, { throwIfNoEntry: false })) return [];
  const entries = readdirSync(dir, { withFileTypes: true });
  if (!entries.length) return [];
  if (entries.some((entry) => !entry.isFile())) occupied();
  const names = entries.map((entry) => entry.name);
  verifyRecord(dir, names, format);
  const actual = realpathSync(out);
  for (const input of inputs) {
    const path = realOrNull(input);
    if (path && dirname(path) === actual) source();
  }
  return names;
}
