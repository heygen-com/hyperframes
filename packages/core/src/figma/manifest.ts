import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { replaceFileAtomically } from "../atomicFile";
import { readJsonlValues } from "./jsonl";
import { appendWithoutFollowing, ownProjectDir } from "./projectFiles";
import type { FigmaManifestRecord } from "./types";

const MANIFEST_FILE = "manifest.jsonl";

// Mirrors the media-use `.media/` layout for interop (one shared inventory).
const TYPE_DIRS: Record<FigmaManifestRecord["type"], string> = {
  image: "images",
  video: "video",
};

export function mediaDir(projectDir: string): string {
  return join(projectDir, ".media");
}

export function manifestPath(projectDir: string): string {
  return join(mediaDir(projectDir), MANIFEST_FILE);
}

export function typeDirPath(projectDir: string, type: FigmaManifestRecord["type"]): string {
  return join(mediaDir(projectDir), TYPE_DIRS[type]);
}

export function ownMediaDir(projectDir: string): string {
  return ownProjectDir(projectDir, mediaDir(projectDir));
}

export function ownTypeDir(projectDir: string, type: FigmaManifestRecord["type"]): string {
  return ownProjectDir(projectDir, typeDirPath(projectDir, type));
}

/**
 * Guards figma-OWNED rows only — media-use rows (bgm/sfx/icon, no
 * provenance.source) legitimately fail this and are filtered out of
 * figma's read-view. The shared file is the inventory; each writer
 * reads its own rows. `nextId` is the one cross-writer concern and
 * scans the full file.
 */
export function isFigmaManifestRecord(value: unknown): value is FigmaManifestRecord {
  if (typeof value !== "object" || value === null) return false;
  if (!("id" in value) || !("type" in value) || !("path" in value) || !("source" in value))
    return false;
  if (
    typeof value.id !== "string" ||
    (value.type !== "image" && value.type !== "video") ||
    typeof value.path !== "string"
  )
    return false;
  if (typeof value.source !== "string") return false;
  if (!("provenance" in value)) return false;

  const provenance = value.provenance;
  if (typeof provenance !== "object" || provenance === null) return false;
  if (!("source" in provenance) || !("fileKey" in provenance) || !("nodeId" in provenance))
    return false;
  return (
    provenance.source === "figma" &&
    typeof provenance.fileKey === "string" &&
    typeof provenance.nodeId === "string"
  );
}

export function readManifest(projectDir: string): FigmaManifestRecord[] {
  return readJsonlValues(manifestPath(projectDir)).filter(isFigmaManifestRecord);
}

export function appendRecord(projectDir: string, record: FigmaManifestRecord): void {
  ownTypeDir(projectDir, record.type);
  appendWithoutFollowing(manifestPath(projectDir), JSON.stringify(record) + "\n");
}

export function findByFigmaNode(
  projectDir: string,
  fileKey: string,
  nodeId: string,
): FigmaManifestRecord | null {
  return findAllByFigmaNode(projectDir, fileKey, nodeId)[0] ?? null;
}

/** EVERY row for a node — reuse gates must check all (format, scale, version)
 * tuples, not just the oldest, or a second tuple defeats idempotency forever. */
export function findAllByFigmaNode(
  projectDir: string,
  fileKey: string,
  nodeId: string,
): FigmaManifestRecord[] {
  return readManifest(projectDir).filter(
    (r) =>
      r.provenance.source === "figma" &&
      r.provenance.fileKey === fileKey &&
      r.provenance.nodeId === nodeId,
  );
}

/** Rewrite one row in place by id, preserving every other line (other
 * writers' rows included) byte-for-byte. */
export function updateRecord(projectDir: string, record: FigmaManifestRecord): void {
  const p = manifestPath(projectDir);
  const lines = readFileSync(p, "utf8").split(/\r?\n/);
  const out = lines.map((line) => {
    const trimmed = line.trim();
    if (trimmed.length === 0) return line;
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (isFigmaManifestRecord(parsed) && parsed.id === record.id) return JSON.stringify(record);
    } catch {
      // non-JSON line — preserve untouched
    }
    return line;
  });
  ownMediaDir(projectDir);
  replaceFileAtomically(p, out.join("\n"));
}

export function nextId(projectDir: string, type: FigmaManifestRecord["type"]): string {
  // media-use only recognizes ids with up to nine digits, including temporary reservations.
  const re = new RegExp(`^${type}_(\\d{1,9})$`, "i");
  const taken = new Set<number>();
  let max = 0;
  function include(id: string): void {
    const digits = re.exec(id)?.[1];
    if (digits === undefined) return;
    const n = Number(digits);
    taken.add(n);
    max = Math.max(max, n);
  }

  // The inventory is shared with other writers, including rows without Figma provenance.
  for (const row of readJsonlValues(manifestPath(projectDir))) {
    if (row && typeof row === "object" && "id" in row && typeof row.id === "string")
      include(row.id);
  }
  // Unlisted files and pending image_NNN.ext.hfXXXXXX.tmp reservations also own the id.
  if (existsSync(typeDirPath(projectDir, type))) {
    for (const name of readdirSync(ownTypeDir(projectDir, type)))
      include(name.split(".", 1)[0] ?? "");
  }
  let next = max === 999_999_999 ? 1 : max + 1;
  while (taken.has(next)) next++;
  return `${type}_${String(next).padStart(3, "0")}`;
}
