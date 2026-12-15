import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { setupTempAuthEnv, writeStore, type EnvFixture } from "../../auth/_test-utils.js";
import { readStore, storeGeneration, updateStore } from "../../auth/store.js";
import { CliRuntimeError } from "../../utils/commandResult.js";

const revokeHook = vi.hoisted(() => ({
  whileRevoking: undefined as (() => Promise<void>) | undefined,
}));
vi.mock("../../auth/index.js", async (orig) => {
  const actual = await orig<typeof import("../../auth/index.js")>();
  return {
    ...actual,
    revokeTokens: async () => {
      await revokeHook.whileRevoking?.();
    },
  };
});

let envFixture: EnvFixture;

beforeEach(async () => {
  envFixture = await setupTempAuthEnv("hf-logout-");
  revokeHook.whileRevoking = undefined;
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(async () => {
  vi.restoreAllMocks();
  await envFixture.restore();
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

it("advances the store generation on full logout even when already absent", async () => {
  const before = await storeGeneration();
  expect(before).toBe("absent");
  const cmd = (await import("./logout.js")).default;
  await (cmd.run as (ctx: { args: Record<string, unknown> }) => Promise<void>)({
    args: { yes: true },
  });
  expect(await storeGeneration()).not.toBe(before);
  await expect(
    updateStore(before, async () => ({ api_key: "hg_stale_login" })),
  ).rejects.toMatchObject({ code: "LOGIN_CHANGED" });
});

it("keeps a newer sign-in that finished while logout was revoking the previous session", async () => {
  await writeStore({ oauth: { access_token: "old_at", refresh_token: "old_rt" } });
  let ran = false;
  revokeHook.whileRevoking = async () => {
    if (ran) return;
    ran = true;
    await updateStore(await storeGeneration(), async () => ({
      oauth: { access_token: "new_at", refresh_token: "new_rt" },
    }));
  };

  const cmd = (await import("./logout.js")).default;
  await expect(
    (cmd.run as (ctx: { args: Record<string, unknown> }) => Promise<void>)({ args: { yes: true } }),
  ).rejects.toThrow(CliRuntimeError);

  expect((await readStore()).credentials.oauth?.access_token).toBe("new_at");
});

it("still clears the revoked session when a background refresh rotated the same login_id", async () => {
  await writeStore({
    oauth: { access_token: "old_at", refresh_token: "old_rt", login_id: "same-login" },
  });
  let ran = false;
  revokeHook.whileRevoking = async () => {
    if (ran) return;
    ran = true;
    await updateStore(await storeGeneration(), async () => ({
      oauth: { access_token: "refreshed_at", refresh_token: "rotated_rt", login_id: "same-login" },
    }));
  };

  const cmd = (await import("./logout.js")).default;
  await (cmd.run as (ctx: { args: Record<string, unknown> }) => Promise<void>)({
    args: { yes: true },
  });

  expect((await readStore()).source).toBe("absent");
});

it("removes the revoked oauth while keeping a new api_key added during full logout", async () => {
  await writeStore({
    oauth: { access_token: "old_at", refresh_token: "old_rt", login_id: "same-login" },
  });
  let ran = false;
  revokeHook.whileRevoking = async () => {
    if (ran) return;
    ran = true;
    await updateStore(await storeGeneration(), async (read) => ({
      ...(await read()).credentials,
      api_key: "hg_added_during_logout",
      user: { email: "newkey@example.com" },
    }));
  };

  const cmd = (await import("./logout.js")).default;
  await (cmd.run as (ctx: { args: Record<string, unknown> }) => Promise<void>)({
    args: { yes: true },
  });

  const { credentials } = await readStore();
  expect(credentials.oauth).toBeUndefined();
  expect(credentials.api_key).toBe("hg_added_during_logout");
  expect(credentials.user?.email).toBe("newkey@example.com");
});

it("removes a pre-upgrade revoked oauth without login_id while keeping a concurrent api_key", async () => {
  await writeStore({
    oauth: { access_token: "legacy_at", refresh_token: "legacy_rt" },
  });
  let ran = false;
  revokeHook.whileRevoking = async () => {
    if (ran) return;
    ran = true;
    await updateStore(await storeGeneration(), async (read) => ({
      ...(await read()).credentials,
      api_key: "hg_concurrent_after_legacy",
    }));
  };

  const cmd = (await import("./logout.js")).default;
  await (cmd.run as (ctx: { args: Record<string, unknown> }) => Promise<void>)({
    args: { yes: true },
  });

  const { credentials } = await readStore();
  expect(credentials.oauth).toBeUndefined();
  expect(credentials.api_key).toBe("hg_concurrent_after_legacy");
});

it("keeps a newer OAuth login during --keep-api-key logout", async () => {
  await writeStore({
    api_key: "hg_keep",
    oauth: { access_token: "old_at", refresh_token: "old_rt" },
  });
  let ran = false;
  revokeHook.whileRevoking = async () => {
    if (ran) return;
    ran = true;
    await updateStore(await storeGeneration(), async () => ({
      api_key: "hg_keep",
      oauth: { access_token: "new_at", refresh_token: "new_rt" },
    }));
  };

  const cmd = (await import("./logout.js")).default;
  await expect(
    (cmd.run as (ctx: { args: Record<string, unknown> }) => Promise<void>)({
      args: { yes: true, "keep-api-key": true },
    }),
  ).rejects.toThrow(CliRuntimeError);

  expect((await readStore()).credentials.oauth?.access_token).toBe("new_at");
});

it("advances generation on repeat full logout so a pending sign-in holding the old tombstone fails", async () => {
  await writeStore({ api_key: "hg_first" });
  const cmd = (await import("./logout.js")).default;
  await (cmd.run as (ctx: { args: Record<string, unknown> }) => Promise<void>)({
    args: { yes: true },
  });
  const afterFirst = await storeGeneration();

  await (cmd.run as (ctx: { args: Record<string, unknown> }) => Promise<void>)({
    args: { yes: true },
  });
  const afterSecond = await storeGeneration();

  expect(afterSecond).not.toBe(afterFirst);
  await expect(
    updateStore(afterFirst, async () => ({ api_key: "hg_late_sign_in" })),
  ).rejects.toMatchObject({ code: "LOGIN_CHANGED" });
});
