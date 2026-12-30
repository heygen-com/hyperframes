import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export function writeLibrary(folder: string) {
  mkdirSync(join(folder, "styles"), { recursive: true });
  writeFileSync(join(folder, "styles", "styles.json"), JSON.stringify([{ id: "simple" }]));
}
