import { afterEach, describe, expect, it } from "vitest";
import { Hono } from "hono";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerFileRoutes } from "./files";
import type { StudioApiAdapter } from "../types";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

function app(project: string) {
  const adapter: StudioApiAdapter = {
    listProjects: () => [],
    resolveProject: async (id) => ({ id, dir: project }),
    bundle: async () => null,
    lint: async () => ({ findings: [] }),
    runtimeUrl: "/api/runtime.js",
    rendersDir: () => join(project, "renders"),
    startRender: () => ({ id: "job", status: "rendering", progress: 0, outputPath: "out.mp4" }),
  };
  const hono = new Hono();
  registerFileRoutes(hono, adapter);
  return hono;
}

// A FIFO stands in for a file on a volume that does not answer: opening it waits until a writer appears.
describe.runIf(process.platform !== "win32")(
  "reading a project file the disk is slow to give",
  () => {
    // fails without the fix: the 50 ms timer fired only after the writer came, ~1.5 s, as the read held the thread.
    it("keeps the server's thread free while the read waits", async () => {
      const project = mkdtempSync(join(tmpdir(), "hf-read-off-thread-"));
      cleanups.push(() => rmSync(project, { recursive: true, force: true }));
      const fifo = join(project, "slow.html");
      expect(spawnSync("mkfifo", [fifo]).status).toBe(0);
      const writer = spawn("sh", ["-c", `sleep 1.5; printf x > "${fifo}"`]);
      cleanups.push(() => writer.kill());

      const startedAt = Date.now();
      const timer = new Promise<number>((resolve) => setTimeout(() => resolve(Date.now()), 50));
      const answer = app(project).request("http://localhost/projects/demo/files/slow.html");
      const firedAt = await timer;
      await answer;

      expect(firedAt - startedAt).toBeLessThan(500);
    }, 10_000);
  },
);
