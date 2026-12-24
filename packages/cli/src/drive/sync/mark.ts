import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

const OWN_MARK = "drive.json";
const DESKTOP_MARK = "agentfs.json";
const MARK_DIR = ".hyperframes";

export interface FolderMark {
  project_id: string;
  nonce: string;
  space_id?: string;
}

async function readMark(dir: string, name: string): Promise<FolderMark | null> {
  try {
    const raw: unknown = JSON.parse(await readFile(join(dir, MARK_DIR, name), "utf8"));
    const mark = raw as Partial<FolderMark> | null;
    if (typeof mark?.project_id !== "string" || typeof mark.nonce !== "string") return null;
    return {
      project_id: mark.project_id,
      nonce: mark.nonce,
      ...(typeof mark.space_id === "string" ? { space_id: mark.space_id } : {}),
    };
  } catch {
    return null;
  }
}

export type MarkReading =
  | { kind: "none" }
  | { kind: "found"; mark: FolderMark; own: boolean }
  | { kind: "mixed" };

export async function readMarks(dir: string): Promise<MarkReading> {
  const own = await readMark(dir, OWN_MARK);
  const other = await readMark(dir, DESKTOP_MARK);
  if (own && other && own.project_id !== other.project_id) return { kind: "mixed" };
  if (own) return { kind: "found", mark: own, own: true };
  if (other) return { kind: "found", mark: other, own: false };
  return { kind: "none" };
}

export async function writeOwnMark(dir: string, mark: FolderMark): Promise<void> {
  await mkdir(join(dir, MARK_DIR), { recursive: true });
  await writeFile(
    join(dir, MARK_DIR, OWN_MARK),
    `${JSON.stringify({ version: 1, ...mark }, null, 2)}\n`,
  );
}
