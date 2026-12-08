import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export function withPrivateFilesAndStudioPreparedFile(dir: string): string[] {
  for (const folder of [".git", ".hyperframes", ".tool", ".hyperframes/prepared-assets/gif"])
    mkdirSync(join(dir, folder), { recursive: true });
  for (const file of [".env", ".git/a.wav", ".hyperframes/secret.wav", ".tool/state.db"])
    writeFileSync(join(dir, file), "audio");
  writeFileSync(join(dir, ".hyperframes/prepared-assets/gif/ok.wav"), "audio");
  symlinkSync(join(dir, ".git/a.wav"), join(dir, "alias.wav"));
  return [".env", ".git/a.wav", ".hyperframes/secret.wav", ".tool/state.db", "alias.wav"];
}
