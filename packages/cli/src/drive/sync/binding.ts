import { createHash, randomBytes } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { DriveBinding, DriveIndex } from "./types.js";

const BINDINGS_FILE = "bindings.json";

const indexKey = (realDir: string): string => createHash("sha256").update(realDir).digest("hex");

async function writeJsonAtomic(file: string, value: unknown): Promise<void> {
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${randomBytes(6).toString("hex")}.tmp`;
  await writeFile(temp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  await rename(temp, file);
}

async function readJson(file: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(file, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    if (error instanceof SyntaxError) return null;
    throw error;
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isBinding = (value: unknown): value is DriveBinding =>
  isRecord(value) &&
  typeof value["space_id"] === "string" &&
  typeof value["project_id"] === "string" &&
  typeof value["nonce"] === "string";

export function createBindingStore(dir: string) {
  const bindingsFile = join(dir, BINDINGS_FILE);
  const indexFile = (realDir: string): string => join(dir, "index", `${indexKey(realDir)}.json`);

  async function readAll(): Promise<Record<string, DriveBinding>> {
    const raw = await readJson(bindingsFile);
    const found = isRecord(raw) && isRecord(raw["bindings"]) ? raw["bindings"] : {};
    return Object.fromEntries(
      Object.entries(found).filter(([, value]) => isBinding(value)),
    ) as Record<string, DriveBinding>;
  }

  return {
    async get(realDir: string): Promise<DriveBinding | null> {
      return (await readAll())[realDir] ?? null;
    },
    async put(realDir: string, binding: DriveBinding): Promise<void> {
      const all = await readAll();
      await writeJsonAtomic(bindingsFile, { version: 1, bindings: { ...all, [realDir]: binding } });
    },
    async readIndex(realDir: string): Promise<DriveIndex> {
      const raw = await readJson(indexFile(realDir));
      if (isRecord(raw) && raw["version"] === 1 && isRecord(raw["files"])) {
        return { version: 1, files: raw["files"] as DriveIndex["files"] };
      }
      return { version: 1, files: {} };
    },
    async writeIndex(realDir: string, index: DriveIndex): Promise<void> {
      await writeJsonAtomic(indexFile(realDir), index);
    },
  };
}

export type BindingStore = ReturnType<typeof createBindingStore>;

export function newBinding(
  fields: Pick<DriveBinding, "space_id" | "project_id" | "folder_id" | "backend" | "account">,
  nonce: string = randomBytes(16).toString("hex"),
  now: () => Date = () => new Date(),
): DriveBinding {
  return { ...fields, bound_at: now().toISOString(), nonce };
}
