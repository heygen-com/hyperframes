// @vitest-environment node
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { createStudioApi } from "../createStudioApi";
import type { StudioApiAdapter } from "../types";

it("answers an error, not held, from the state route when the history fails for another reason", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const dir = mkdtempSync(join(tmpdir(), "hf-state-fail-"));
  try {
    const api = createStudioApi({
      listProjects: () => [],
      resolveProject: (id: string) => (id === "demo" ? { id, dir } : null),
      historyState: () => Promise.reject(new Error("disk full")),
    } as unknown as StudioApiAdapter);
    const reply = await api.request("/projects/demo/history/state");
    expect(reply.status).toBe(500);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
