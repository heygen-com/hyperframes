import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { recordedHistoryDir } from "@hyperframes/studio-server/history";
import { afterEach, expect, it, vi } from "vitest";
import { createStudioServer, type StudioServer } from "./studioServer.js";

const made: string[] = [];
let server: StudioServer | undefined;

afterEach(() => {
  vi.unstubAllEnvs();
  server?.watcher.close();
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  made.push(dir);
  return dir;
}

// fails without the fix: the preview kept its history under the default root whatever HYPERFRAMES_HISTORY_ROOT said,
// so the CLI, which reads that variable, kept an agent's turn beside a different history than the preview's.
it("keeps a project's history under HYPERFRAMES_HISTORY_ROOT, where the CLI keeps its turns", async () => {
  const dir = tempDir("hf-preview-history-root-");
  writeFileSync(join(dir, "index.html"), "<html><body></body></html>");
  const historyRoot = tempDir("hf-preview-history-root-home-");
  vi.stubEnv("HYPERFRAMES_HISTORY_ROOT", historyRoot);
  server = createStudioServer({ projectDir: dir, projectName: "p" });

  expect((await server.app.request("/api/projects/p/history")).status).toBe(200);
  expect(await recordedHistoryDir(dir, historyRoot)).not.toBeNull();
});
