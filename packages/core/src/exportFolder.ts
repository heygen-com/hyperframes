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
import { basename, dirname, extname, join, relative, resolve, sep } from "node:path";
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
  type ReferenceScope,
  PageMedia,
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
  // Variable bindings set src after inlining, relative to the page the browser loaded.
  const origin = ref.boundMedia ? join(project, "index.html") : file;
  const authored = ref.composition
    ? null
    : resolveAuthoredAssetFile(project, relative(project, origin), ref.raw);
  return [...new Set([referencePath(ref, origin, project), authored])].filter(
    (path): path is string => !!path && !namesAnotherNetworkRoot(project, path),
  );
}

function* referencedInputs(project: string, file: string, scope: ReferenceScope) {
  const text = readTextFile(file);
  const refs = /\.css$/i.test(file) ? cssReferences(text) : htmlReferences(text, scope);
  for (const ref of refs) {
    for (const path of referenceFiles(project, file, ref)) {
      yield {
        file: path,
        follow: ref.composition || (ref.follow && isPageOrStylesheet(path)),
        scope: ref.scope ?? scope,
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
  const entryScope: ReferenceScope = { page: new PageMedia() };
  const pending = [resolve(project, "index.html"), resolve(project, entry)].map((file) => ({
    file,
    scope: entryScope,
  }));
  const seen = new Set<string>();
  for (const { file, scope } of pending) {
    paths.add(file);
    if (!isFile(file)) continue;
    const actual = realpathSync(file);
    const key = JSON.stringify([actual, scope.instance]);
    if (!isPathInside(actual, root) || seen.has(key)) continue;
    seen.add(key);
    for (const input of referencedInputs(project, file, scope)) {
      paths.add(input.file);
      if (input.follow) pending.push(input);
    }
  }
  for (const ref of entryScope.page.references(variables)) {
    for (const path of referenceFiles(project, entry, ref)) paths.add(path);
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

function outputExtension(path: string, format: string) {
  return isFolderFormat(format) ? "" : extname(path);
}

export function numberedOutput(path: string, format: string, index: number): string {
  const ext = outputExtension(path, format);
  return join(dirname(path), `${basename(path, ext)} (${index})${ext}`);
}

// Reserve by name across the batch so aliases and Docker mount paths share the same exclusions.
export function plannedOutputIndexes(paths: readonly string[], format: string) {
  const key = (name: string) => basename(name).normalize().toLowerCase();
  const reserved = new Map<string, number[]>();
  const names = new Set(paths.flatMap((path) => path.split(sep)));
  for (const component of names) {
    const ext = outputExtension(component, format);
    const stem = basename(component, ext);
    const match = / \(([1-9]\d*)\)$/.exec(stem);
    if (!match) continue;
    const name = key(stem.slice(0, match.index) + ext);
    const indexes = reserved.get(name) ?? [];
    indexes.push(Number(match[1]));
    reserved.set(name, indexes);
  }
  return (path: string) => reserved.get(key(path));
}

function pathKey(path: string): string {
  const file = statSync(path, { bigint: true, throwIfNoEntry: false });
  if (file) return fileId(file) ?? realpathSync.native(path);
  const dir = dirname(path);
  return resolve(realOrNull(dir) ?? dir, basename(path));
}

function* inputFolders(inputs: readonly string[]) {
  for (const input of inputs) {
    const path = realOrNull(input);
    if (path) yield pathKey(dirname(path));
  }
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
  const keys = new Set(inputs.map(pathKey));
  const folder = isFolderFormat(format);
  if (folder) for (const key of inputFolders(inputs)) keys.add(key);
  for (const out of outputs) {
    if (keys.has(pathKey(out))) source();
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
  const actual = pathKey(out);
  for (const key of inputFolders(inputs)) if (key === actual) source();
  return names;
}
