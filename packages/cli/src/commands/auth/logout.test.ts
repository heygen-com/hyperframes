import { promises as fs } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { oauthIdentity } from "../../auth/config.js";
import { readStore, writeStore } from "../../auth/store.js";
import { setupTempAuthEnv, type EnvFixture } from "../../auth/_test-utils.js";

let envFixture: EnvFixture;

beforeEach(async () => {
  envFixture = await setupTempAuthEnv("hf-logout-");
  vi.spyOn(console, "log").mockImplementation(() => {});
});

afterEach(async () => {
  vi.restoreAllMocks();
  await envFixture.restore();
});

it("keeps a login made while the previous session is being signed out", async () => {
  await writeStore({ oauth: { ...oauthIdentity(), access_token: "previous" } });
  const request = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
    await writeStore({ oauth: { access_token: "later" } });
    return new Response(null, { status: 200 });
  });
  const cmd = (await import("./logout.js")).default;
  await (cmd.run as (ctx: { args: Record<string, unknown> }) => Promise<void>)({
    args: { yes: true },
  });
  expect(request).toHaveBeenCalledOnce();
  expect((await readStore()).credentials.oauth?.access_token).toBe("later");
});

it("revokes the removed grant even if cleanup fails after the rename", async () => {
  await writeStore({
    oauth: { ...oauthIdentity(), access_token: "previous", refresh_token: "refresh" },
  });
  const revoked: string[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
    revoked.push(new URLSearchParams(String(init?.body)).get("token") ?? "");
    return new Response(null, { status: 200 });
  });
  vi.spyOn(fs, "rm").mockRejectedValueOnce(new Error("cleanup failed"));
  const cmd = (await import("./logout.js")).default;
  await expect(
    (cmd.run as (ctx: { args: Record<string, unknown> }) => Promise<void>)({ args: { yes: true } }),
  ).rejects.toThrow("cleanup failed");

  expect((await readStore()).source).toBe("absent");
  expect(revoked).toEqual(["refresh", "previous"]);
});

it("keeps the grant live if the removal itself fails", async () => {
  await writeStore({ oauth: { ...oauthIdentity(), access_token: "previous" } });
  const revoke = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null));
  const rename = fs.rename;
  vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
    if (from === join(envFixture.dir, "credentials")) throw new Error("rename failed");
    return rename(from, to);
  });
  const cmd = (await import("./logout.js")).default;
  await expect(
    (cmd.run as (ctx: { args: Record<string, unknown> }) => Promise<void>)({ args: { yes: true } }),
  ).rejects.toThrow("rename failed");

  expect((await readStore()).credentials.oauth?.access_token).toBe("previous");
  expect(revoke).not.toHaveBeenCalled();
});

it("warns that a host access token still signs commands after logout", async () => {
  process.env["HEYGEN_ACCESS_TOKEN"] = "host-token";
  const cmd = (await import("./logout.js")).default;
  await (cmd.run as (ctx: { args: Record<string, unknown> }) => Promise<void>)({
    args: { yes: true },
  });

  expect(console.log).toHaveBeenCalledWith(expect.stringContaining("Unset HEYGEN_ACCESS_TOKEN"));
});

it("requires an explicit confirmation without a terminal", async () => {
  const cmd = (await import("./logout.js")).default;
  await expect(
    (cmd.run as (ctx: { args: Record<string, unknown> }) => Promise<void>)({ args: {} }),
  ).rejects.toThrow("auth logout --yes");
});

// fails without the fix: the folder name is printed as it is on disk.
it.skipIf(process.platform === "win32")(
  "shows control characters in the removed credential file's path as text",
  async () => {
    const ESC = String.fromCharCode(27);
    process.env["HYPERFRAMES_CONFIG_DIR"] = join(envFixture.dir, `cfg od${ESC}[2Jd\x07`);
    const cmd = (await import("./logout.js")).default;
    await (cmd.run as (ctx: { args: Record<string, unknown> }) => Promise<void>)({
      args: { yes: true },
    });

    const text = vi
      .mocked(console.log)
      .mock.calls.map((call) => call.join(" "))
      .join("\n")
      .replace(new RegExp(`${ESC}\\[[0-9;]*m`, "g"), "");
    expect(text).toContain("cfg od\\x1b[2Jd\\x07");
    expect(text).not.toContain(ESC);
    expect(text).not.toContain("\x07");
  },
);
