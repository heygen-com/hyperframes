import { createHash } from "node:crypto";
import { open } from "node:fs/promises";

const BLOCK = 4 * 1024 * 1024;
const RACY_MS = 2000;

export interface ContentHasher {
  update(bytes: Uint8Array): void;
  digest(): string;
}

export function createContentHasher(): ContentHasher {
  const whole = createHash("sha256");
  let block = createHash("sha256");
  let filled = 0;
  return {
    update(bytes) {
      let at = 0;
      while (at < bytes.length) {
        const take = Math.min(BLOCK - filled, bytes.length - at);
        block.update(bytes.subarray(at, at + take));
        filled += take;
        at += take;
        if (filled < BLOCK) continue;
        whole.update(block.digest());
        block = createHash("sha256");
        filled = 0;
      }
    },
    digest() {
      if (filled > 0) whole.update(block.digest());
      return whole.digest("hex");
    },
  };
}

export function contentHashOfBytes(bytes: Uint8Array): string {
  const hasher = createContentHasher();
  hasher.update(bytes);
  return hasher.digest();
}

export async function contentHashOfFile(file: string): Promise<string> {
  const hasher = createContentHasher();
  const handle = await open(file, "r");
  try {
    const chunk = Buffer.alloc(BLOCK);
    for (;;) {
      const { bytesRead } = await handle.read(chunk, 0, BLOCK, null);
      if (bytesRead === 0) break;
      hasher.update(chunk.subarray(0, bytesRead));
    }
  } finally {
    await handle.close();
  }
  return hasher.digest();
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
