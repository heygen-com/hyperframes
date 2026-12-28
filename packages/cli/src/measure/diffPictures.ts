import { createFileAtomically, replaceFileAtomically } from "@hyperframes/core/atomic-file";
import { fileId } from "@hyperframes/core/file-id";
import { plainTailSync } from "../utils/fsSteps.js";
import { lstatSync, readdirSync, readFileSync, unlinkSync } from "node:fs";
import { basename, extname, join } from "node:path";
import { contentHash } from "../utils/contentHashing.js";

const pictureName = /^worst(?:-\d{2,}-(?:cell|original|yours)(?:-\d+)?\.png|(?:-\d+)?\.jpg)$/;
const header = "hyperframes-diff-v1\n";

function receipt(path: string): string | null {
  const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (!stat?.isFile()) return null;
  const hash = contentHash(path);
  return hash && `${fileId(stat)}:${stat.mtimeNs}:${hash}`;
}

function pictureRecord(dir: string) {
  const base = ".hyperframes-diff-pictures";
  const names = new Set(readdirSync(dir));
  for (const name of names) {
    if (!/^\.hyperframes-diff-pictures(?:-\d+)?$/.test(name)) continue;
    const index = join(dir, name);
    const record = plainTailSync(index, 2 * 1024 * 1024);
    if (!record?.whole) continue;
    const text = record.text.replaceAll("\r\n", "\n");
    if (text.startsWith(header)) return { index, text };
  }
  let free = base;
  for (let n = 1; names.has(free); n++) free = `${base}-${n}`;
  return { index: join(dir, free), text: "" };
}

function recordedPictures(text: string) {
  const entries = new Map<string, string>();
  for (const line of text.slice(header.length).split("\n")) {
    const [name, id] = line.split(" ");
    if (name && id && pictureName.test(name)) entries.set(name, id);
  }
  return entries;
}

/** Only a picture still matching the previous result belongs to the comparison. */
export function publishDiffPictures(stage: string, dir: string) {
  const { index, text } = pictureRecord(dir);
  const prior = recordedPictures(text);
  const published = new Map<string, string>();
  const lines: string[] = [];
  for (const name of readdirSync(stage)) {
    if (!pictureName.test(name)) continue;
    const dest = publishPicture(dir, name, readFileSync(join(stage, name)), prior);
    published.set(name, dest);
    const id = receipt(dest);
    if (id) lines.push(`${basename(dest)} ${id}`);
  }

  for (const [name, id] of prior) {
    const path = join(dir, name);
    if (receipt(path) === id) unlinkSync(path);
  }
  const next = header + lines.join("\n");
  if (text) replaceFileAtomically(index, next);
  else if (lines.length) createFileAtomically(index, next);
  return (path: string) => {
    const result = published.get(basename(path));
    if (!result) throw new Error("Could not save comparison picture.");
    return result;
  };
}

function publishPicture(dir: string, name: string, bytes: Buffer, prior: Map<string, string>) {
  const ext = extname(name);
  for (let i = 0; ; i++) {
    const candidate = i ? `${basename(name, ext)}-${i}${ext}` : name;
    const path = join(dir, candidate);
    if (!lstatSync(path, { throwIfNoEntry: false })) createFileAtomically(path, bytes);
    else if (prior.get(candidate) === receipt(path)) replaceFileAtomically(path, bytes);
    else continue;
    prior.delete(candidate);
    return path;
  }
}
