import { open } from "node:fs/promises";
import { missingAsUndefined } from "../helpers/safePath.js";

// A same-tick rewrite can keep both timestamps. Compare every byte read before the clock settled.
const MAX_EARLY_BYTES = 16 * 1024 * 1024;

export function earlyBytes(settled: () => boolean) {
  const chunks: Buffer[] = [];
  let length = 0;
  let crossed = false;
  return {
    record(chunk: Buffer) {
      if (crossed) return;
      length += chunk.byteLength;
      if (length <= MAX_EARLY_BYTES) chunks.push(chunk);
      else chunks.length = 0;
      crossed = settled();
    },
    async check(path: string): Promise<"same" | "changed" | "unsettled"> {
      if (!chunks.length || !settled()) return "unsettled";
      const handle = await open(path, "r").catch(missingAsUndefined);
      if (!handle) return "changed";
      try {
        for (const chunk of chunks) {
          const bytes = Buffer.allocUnsafe(chunk.length);
          const read = await handle.read(bytes);
          if (read.bytesRead !== chunk.length || !chunk.equals(bytes)) return "changed";
        }
        return "same";
      } finally {
        await handle.close();
      }
    },
  };
}
