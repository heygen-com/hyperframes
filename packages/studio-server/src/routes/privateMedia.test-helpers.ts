import { mkdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";

export async function withPrivateFilesAndStudioPreparedFile(dir: string): Promise<string[]> {
  for (const folder of [".git", ".hyperframes", ".tool", ".hyperframes/prepared-assets/gif"])
    await mkdir(join(dir, folder), { recursive: true });
  for (const file of [".env", ".git/a.wav", ".hyperframes/notes.wav", ".tool/state.db"])
    await writeFile(join(dir, file), "audio");
  await writeFile(join(dir, ".hyperframes/prepared-assets/gif/ok.wav"), "audio");
  await symlink(join(dir, ".git/a.wav"), join(dir, "alias.wav"));
  return [".env", ".git/a.wav", ".hyperframes/notes.wav", ".tool/state.db", "alias.wav"];
}
