import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAdaptorServer } from "@hono/node-server";
import { expect, it, vi } from "vitest";
import { buildPlayApp } from "../commands/play.js";
import { createStudioServer } from "./studioServer.js";

type Fetch = Parameters<typeof createAdaptorServer>[0]["fetch"];

const cannotRefuseReads = process.platform === "win32" || process.getuid?.() === 0;

/** What the process prints while `paths` are read over HTTP, and each answer's status. */
async function printedWhileReading(fetchApp: Fetch, paths: string[]) {
  const lines: string[] = [];
  const keep = (...line: unknown[]) => void lines.push(line.map(shown).join(" "));
  const spies = (["error", "warn", "info", "log"] as const).map((method) =>
    vi.spyOn(console, method).mockImplementation(keep),
  );
  const http = createAdaptorServer({ fetch: fetchApp });
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  const { port } = http.address() as AddressInfo;
  try {
    const statuses = [];
    for (const path of paths) {
      const answer = await fetch(`http://127.0.0.1:${port}${path}`);
      statuses.push(answer.status);
      await answer.arrayBuffer().catch(() => null);
    }
    return { statuses, lines };
  } finally {
    await new Promise((resolve) => http.close(resolve));
    for (const spy of spies) spy.mockRestore();
  }
}

const shown = (value: unknown) =>
  value instanceof Error ? `${value.stack} ${"path" in value ? value.path : ""}` : String(value);

function projectWithLockedFiles() {
  const root = mkdtempSync(join(tmpdir(), "hf-failed-reads-"));
  const dir = join(root, "film\u001b[2J\u009b31m\u202egnp");
  mkdirSync(dir);
  writeFileSync(join(dir, "index.html"), "<!doctype html><html><body></body></html>");
  for (const name of ["locked.png", "locked.wav", "locked.mp4"]) {
    writeFileSync(join(dir, name), "bytes");
    chmodSync(join(dir, name), 0);
  }
  return { root, dir };
}

const RAW = /[\p{Cc}\u2028-\u202e\u2066-\u2069]/u;
const rawLines = (lines: string[]) =>
  lines.flatMap((line) => line.split("\n")).filter((line) => RAW.test(line));

it.skipIf(cannotRefuseReads)(
  "Studio's server prints a file it cannot read without its folder's control characters",
  async () => {
    const { root, dir } = projectWithLockedFiles();
    const server = createStudioServer({
      projectDir: dir,
      projectName: "p",
      historyRoot: join(root, "history"),
    });
    try {
      const { statuses, lines } = await printedWhileReading(server.app.fetch, [
        "/api/projects/p/preview/locked.png",
        "/api/projects/p/preview/locked.wav",
      ]);
      expect(statuses).toEqual([403, 200]);
      expect(lines.filter((line) => line.includes("EACCES"))).toHaveLength(2);
      expect(rawLines(lines)).toEqual([]);
    } finally {
      server.watcher.close();
      await server.shutdown();
      rmSync(root, { recursive: true, force: true });
    }
  },
);

it.skipIf(cannotRefuseReads)(
  "play prints a file it cannot read without its folder's control characters",
  async () => {
    const { root, dir } = projectWithLockedFiles();
    try {
      const app = await buildPlayApp(
        { dir, name: "p", indexPath: join(dir, "index.html") },
        false,
        { playerPath: join(dir, "index.html"), runtimePath: join(dir, "index.html") },
      );
      const { lines } = await printedWhileReading(app.fetch, [
        "/composition/locked.png",
        "/composition/locked.mp4",
      ]);
      expect(lines.filter((line) => line.includes("EACCES"))).not.toEqual([]);
      expect(rawLines(lines)).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);
