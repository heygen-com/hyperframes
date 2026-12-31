import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export function writeEffect(library: string, name: string) {
  const folder = join(library, name);
  mkdirSync(join(folder, "template", "assets"), { recursive: true });
  writeFileSync(join(folder, "effect.json"), "{}");
  writeFileSync(join(folder, "SKILL.md"), "# effect");
  writeFileSync(join(folder, "template", "index.html"), '<video data-footage-slot="main"></video>');
  return folder;
}

export function writeLibrary(folder: string) {
  writeEffect(folder, "example");
  mkdirSync(join(folder, "styles"), { recursive: true });
  writeFileSync(join(folder, "styles", "styles.json"), JSON.stringify([{ id: "simple" }]));
}
