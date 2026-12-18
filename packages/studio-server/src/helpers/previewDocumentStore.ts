import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { replaceFileAtomicallyAsync } from "@hyperframes/core/atomic-file";
import { mkdirOwnedWithinProjectAsync, readProjectCacheFileAsync } from "./safePath.js";
import type { PreviewDocumentStore } from "./mediaProxyPreview.js";

const MAX_DOCUMENT_BYTES = 256 * 1024 * 1024;
const MAC_HEX_LENGTH = 64;

/** One built preview document under the project's `.hyperframes/preview`. `salt` names the server build; the
 * user's private `secret` signs each document, so one the project shipped is never served. A miss costs a rebuild. */
export function createPreviewDocumentStore(
  projectDir: string,
  salt: string,
  secret: string,
): PreviewDocumentStore {
  if (!secret) return { read: async () => null, write: async () => {} };
  const dir = join(projectDir, ".hyperframes", "preview");
  const fileFor = (key: string) =>
    join(dir, `${createHash("sha256").update(`${salt}\n${key}`).digest("hex").slice(0, 32)}.html`);
  const macFor = (key: string, html: string) =>
    createHmac("sha256", secret)
      .update(`preview-document\n${salt}\n${key}\n`)
      .update(html)
      .digest("hex");
  let pending: Promise<void> = Promise.resolve();
  return {
    async read(key) {
      await pending;
      const stored = await readProjectCacheFileAsync(projectDir, fileFor(key), MAX_DOCUMENT_BYTES);
      if (!stored || stored.length <= MAC_HEX_LENGTH) return null;
      const html = stored.subarray(MAC_HEX_LENGTH + 1).toString("utf-8");
      const mac = stored.subarray(0, MAC_HEX_LENGTH);
      return timingSafeEqual(mac, Buffer.from(macFor(key, html))) ? html : null;
    },
    write(key, html) {
      const persist = async () => {
        try {
          await mkdirOwnedWithinProjectAsync(projectDir, dir);
          const file = fileFor(key);
          await replaceFileAtomicallyAsync(
            file,
            `${macFor(key, html)}\n${html}`,
            0o644,
            undefined,
            {
              durable: false,
            },
          );
          for (const name of await readdir(dir)) {
            if (join(dir, name) !== file) await rm(join(dir, name), { force: true });
          }
        } catch {
          // A document that fails to persist is rebuilt on the next open.
        }
      };
      pending = pending.then(persist, persist);
      return pending;
    },
  };
}
