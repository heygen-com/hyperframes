import { beforeEach, describe, expect, it, vi } from "vitest";

const spawnSync = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  spawnSync,
}));

const { retainedRevisionVars } = await import("./cloudrun.js");

const reply = (stdout: string, status = 0) => ({ status, stdout, stderr: "" });

beforeEach(() => spawnSync.mockReset());

describe("retainedRevisionVars", () => {
  it("keeps the newest revisions of the last deploy, so a render that started before this one can finish", () => {
    spawnSync.mockReturnValue(reply('["a1b2c3d4","e5f60718","99aabbcc","00112233","44556677"]'));
    expect(retainedRevisionVars("/tf")).toEqual([
      "-var",
      'retained_revisions=["a1b2c3d4","e5f60718","99aabbcc"]',
    ]);
    expect(spawnSync.mock.calls[0]?.[1]).toEqual(["output", "-json", "tagged_revision_ids"]);
  });

  it("keeps nothing on a first deploy or a module from before revision tags", () => {
    spawnSync.mockReturnValue(reply("", 1));
    expect(retainedRevisionVars("/tf")).toEqual([]);
    spawnSync.mockReturnValue(reply("not json"));
    expect(retainedRevisionVars("/tf")).toEqual([]);
    spawnSync.mockReturnValue(reply("[]"));
    expect(retainedRevisionVars("/tf")).toEqual([]);
  });
});
