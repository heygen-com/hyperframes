import { createHash } from "node:crypto";
import { open } from "node:fs/promises";

const BLOCK = 4 * 1024 * 1024;
const RACY_MS = 2000;

function contentHashOfBlocks(blocks: Iterable<Uint8Array>): string {
  const whole = createHash("sha256");
  for (const block of blocks) whole.update(createHash("sha256").update(block).digest());
  return whole.digest("hex");
}

export function contentHashOfBytes(bytes: Uint8Array): string {
  const blocks: Uint8Array[] = [];
  for (let at = 0; at < bytes.length; at += BLOCK) blocks.push(bytes.subarray(at, at + BLOCK));
  return contentHashOfBlocks(blocks);
}

export async function contentHashOfFile(file: string): Promise<string> {
  const whole = createHash("sha256");
  const handle = await open(file, "r");
  try {
    const block = Buffer.alloc(BLOCK);
    for (;;) {
      let filled = 0;
      while (filled < BLOCK) {
        const { bytesRead } = await handle.read(block, filled, BLOCK - filled, null);
        if (bytesRead === 0) break;
        filled += bytesRead;
      }
      if (filled === 0) break;
      whole.update(createHash("sha256").update(block.subarray(0, filled)).digest());
      if (filled < BLOCK) break;
    }
  } finally {
    await handle.close();
  }
  return whole.digest("hex");
}

export interface Stamp {
  size: number;
  mtimeMs: number;
  hash: string;
  hashedAt: number;
}

export function reusableHash(
  stat: { size: number; mtimeMs: number },
  known: Stamp | undefined,
): string | null {
  if (!known) return null;
  if (known.size !== stat.size || known.mtimeMs !== stat.mtimeMs) return null;
  return known.hashedAt - known.mtimeMs >= RACY_MS ? known.hash : null;
}
