import { mkdtempSync, rmSync, statSync } from "node:fs";
import { appendFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";

const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const step of cleanup.splice(0).reverse()) step();
});

it("the undici downloads use saves, chunk by chunk, a body that ends when the server hangs up", async () => {
  const bodySize = 1024 * 1024;
  let serverGone!: () => void;
  const gone = new Promise<void>((resolve) => (serverGone = resolve));
  const server = createServer((_req, res) => {
    res.useChunkedEncodingByDefault = false;
    res.writeHead(200, { connection: "close" });
    res.socket?.once("close", serverGone);
    res.end(Buffer.alloc(bodySize, 1));
  });
  cleanup.push(() => server.close());
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;

  const { Agent, fetch } = await import("undici/index.js");
  const dispatcher = new Agent({ allowH2: false });
  cleanup.push(() => void dispatcher.close());
  const response = await fetch(`http://127.0.0.1:${port}/`, { dispatcher });
  await gone;
  const dir = mkdtempSync(join(tmpdir(), "hf-slow-reader-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  // Each chunk reaches the disk before the next is read, as a download's does.
  for await (const chunk of response.body!) await appendFile(join(dir, "body"), chunk);
  expect(statSync(join(dir, "body")).size).toBe(bodySize);
});
