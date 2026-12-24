import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../drive/auth.js", () => ({
  requireDriveAuth: async () => ({ backend: "https://api.example.test", account: "tester" }),
}));
const pullProject = vi.fn();
const pushProject = vi.fn();
vi.mock("../../drive/pullProject.js", () => ({ pullProject }));
vi.mock("../../drive/pushProject.js", () => ({ pushProject }));

const plan = {
  upload: ["a.txt"],
  download: [],
  conflicts: [],
  remoteChanged: [],
  deletes: ["gone.txt"],
  adopt: [],
  remoteRemoved: [],
  forget: [],
};

describe("drive --json", () => {
  let printed: string[];
  beforeEach(() => {
    printed = [];
    vi.spyOn(console, "log").mockImplementation((text: string) => void printed.push(text));
    vi.spyOn(console, "error").mockImplementation(() => undefined);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    process.exitCode = undefined;
  });

  it("pull prints a stable shape", async () => {
    pullProject.mockResolvedValue({
      projectId: "p1",
      dir: "/work/p1",
      downloaded: ["a.txt"],
      conflicts: [{ path: "b.txt", copy: "b (conflict 2026-12-24 100000).txt" }],
      keptLocal: [],
      removed: [],
      failed: null,
    });
    const { default: command } = await import("./pull.js");
    await (command as any).run({ args: { projectId: "p1", force: false, json: true, _: [] } });
    const body = JSON.parse(printed[0]!);
    expect(body).toMatchObject({
      ok: false,
      project_id: "p1",
      dir: "/work/p1",
      downloaded: 1,
      files: ["a.txt"],
      conflicts: [{ path: "b.txt", copy: "b (conflict 2026-12-24 100000).txt" }],
      kept_local: [],
      removed: [],
      error: null,
    });
  });

  it("push prints a stable shape for a dry run", async () => {
    pushProject.mockResolvedValue({ projectId: "p1", dir: "/work/p1", dryRun: true, plan });
    const { default: command } = await import("./push.js");
    await (command as any).run({
      args: { force: false, json: true, "dry-run": true, _: [] },
    });
    expect(JSON.parse(printed[0]!)).toMatchObject({
      ok: true,
      project_id: "p1",
      dry_run: true,
      upload: ["a.txt"],
      deleted: [],
      skipped_deletes: ["gone.txt"],
      remote_changed: [],
      lost_lock: false,
      interrupted: false,
      error: null,
    });
  });
});
