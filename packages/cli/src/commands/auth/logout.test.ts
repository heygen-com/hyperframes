import { promises as fs } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { setupTempAuthEnv, writeStore, type EnvFixture } from "../../auth/_test-utils.js";
import { persistVerifiedOAuthSession, refreshTokens } from "../../auth/oauth.js";
import { credentialPath } from "../../auth/paths.js";
import { readStore, storeGeneration, updateStore } from "../../auth/store.js";
import { CliRuntimeError } from "../../utils/commandResult.js";

let envFixture: EnvFixture;

beforeEach(async () => {
  envFixture = await setupTempAuthEnv("hf-logout-");
  vi.spyOn(console, "log").mockImplementation(() => {});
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

it("keeps a replacement sign-in that landed while logout was revoking", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  await writeStore({ oauth: { access_token: "old-at", refresh_token: "old-rt" } });
  const oauthMod = await import("../../auth/oauth.js");
  vi.spyOn(oauthMod, "revokeTokens").mockImplementationOnce(async () => {
    await writeStore({ oauth: { access_token: "new-at", refresh_token: "new-rt" } });
  });
  const cmd = (await import("./logout.js")).default;
  await expect(
    (cmd.run as (ctx: { args: Record<string, unknown> }) => Promise<void>)({ args: { yes: true } }),
  ).rejects.toThrow(CliRuntimeError);
  expect((await readStore()).credentials.oauth?.access_token).toBe("new-at");
});

it("keeps a newer valid login that repaired a corrupt credential file before full logout takes the lock", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const path = credentialPath();
  await fs.writeFile(path, "{corrupt-json", { mode: 0o600 });
  let repaired = false;
  const origReadFile = fs.readFile.bind(fs);
  const spy = vi.spyOn(fs, "readFile").mockImplementation(async (...args) => {
    const res = await origReadFile(...args);
    if (!repaired && String(args[0]) === path) {
      repaired = true;
      await writeStore({ api_key: "hg_repaired_login" }, path);
    }
    return res;
  });
  try {
    const cmd = (await import("./logout.js")).default;
    await expect(
      (cmd.run as (ctx: { args: Record<string, unknown> }) => Promise<void>)({
        args: { yes: true },
      }),
    ).rejects.toThrow(CliRuntimeError);
  } finally {
    spy.mockRestore();
  }
  expect((await readStore(path)).credentials.api_key).toBe("hg_repaired_login");
});

it.skipIf(process.platform === "win32")(
  "keeps a newer valid login that replaced a mode-000 unreadable file before full logout takes the lock",
  async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const path = credentialPath();
    await writeStore({ api_key: "hg_old_unreadable" }, path);
    await fs.chmod(path, 0o000);
    let replaced = false;
    const origReadFile = fs.readFile.bind(fs);
    const spy = vi.spyOn(fs, "readFile").mockImplementation(async (...args) => {
      try {
        return await origReadFile(...args);
      } catch (err) {
        if (!replaced && String(args[0]) === path) {
          replaced = true;
          const tmp = `${path}.replacement.tmp`;
          await fs.writeFile(
            tmp,
            JSON.stringify({ generation: "repaired-gen", api_key: "hg_new_after_unreadable" }),
            { mode: 0o600 },
          );
          await fs.rename(tmp, path);
        }
        throw err;
      }
    });
    try {
      const cmd = (await import("./logout.js")).default;
      await expect(
        (cmd.run as (ctx: { args: Record<string, unknown> }) => Promise<void>)({
          args: { yes: true },
        }),
      ).rejects.toThrow(CliRuntimeError);
    } finally {
      spy.mockRestore();
      await fs.chmod(path, 0o600).catch(() => {});
    }
    expect((await readStore(path)).credentials.api_key).toBe("hg_new_after_unreadable");
  },
);

it("mints login_id on fresh install, preserves it across token rotation, and clears it on --keep-api-key logout", async () => {
  process.env["HYPERFRAMES_OAUTH_CLIENT_ID"] = "hf-test-client";
  await writeStore({ api_key: "hg_keep" });
  await persistVerifiedOAuthSession(
    { access_token: "at_1", refresh_token: "rt_1" },
    { email: "u@example.com" },
    await storeGeneration(),
  );
  const installed = (await readStore()).credentials.oauth;
  expect(installed?.login_id).toBeTruthy();

  const oauthMod = await import("../../auth/oauth.js");
  vi.spyOn(oauthMod, "revokeTokens").mockImplementationOnce(async () => {
    await refreshTokens("rt_1", {
      fetchImpl: (async () =>
        new Response(JSON.stringify({ access_token: "at_2", refresh_token: "rt_2" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        })) as typeof fetch,
    });
  });

  const cmd = (await import("./logout.js")).default;
  await (cmd.run as (ctx: { args: Record<string, unknown> }) => Promise<void>)({
    args: { yes: true, "keep-api-key": true },
  });
  const after = await readStore();
  expect(after.credentials.oauth).toBeUndefined();
  expect(after.credentials.api_key).toBe("hg_keep");
});

it("clears a pre-upgrade OAuth record (no login_id) that rotates mid-revoke under full logout and revokes the rotated tokens", async () => {
  process.env["HYPERFRAMES_OAUTH_CLIENT_ID"] = "hf-test-client";
  await fs.writeFile(
    credentialPath(),
    JSON.stringify({
      api_key: "hg_old",
      oauth: {
        access_token: "legacy_at_1",
        refresh_token: "legacy_rt_1",
        client_id: "hf-test-client",
        token_endpoint: "https://api2.heygen.com/v1/oauth/token",
      },
    }),
    { mode: 0o600 },
  );

  const revoked: string[] = [];
  const oauthMod = await import("../../auth/oauth.js");
  vi.spyOn(oauthMod, "revokeTokens").mockImplementation(async (token: string) => {
    revoked.push(token);
    if (token === "legacy_rt_1") {
      await refreshTokens("legacy_rt_1", {
        fetchImpl: (async () =>
          new Response(
            JSON.stringify({ access_token: "legacy_at_2", refresh_token: "legacy_rt_2" }),
            { status: 200, headers: { "content-type": "application/json" } },
          )) as typeof fetch,
      });
    }
  });

  const cmd = (await import("./logout.js")).default;
  await (cmd.run as (ctx: { args: Record<string, unknown> }) => Promise<void>)({
    args: { yes: true },
  });
  expect(await readStore()).toEqual({ credentials: {}, source: "absent" });
  expect(revoked).toContain("legacy_rt_1");
  expect(revoked).toContain("legacy_at_1");
  expect(revoked).toContain("legacy_rt_2");
  expect(revoked).toContain("legacy_at_2");
});

it("clears a pre-upgrade OAuth record (no login_id) that rotates mid-revoke under --keep-api-key and revokes the rotated tokens", async () => {
  process.env["HYPERFRAMES_OAUTH_CLIENT_ID"] = "hf-test-client";
  await fs.writeFile(
    credentialPath(),
    JSON.stringify({
      api_key: "hg_keep_legacy",
      oauth: {
        access_token: "legacy_at_1",
        refresh_token: "legacy_rt_1",
        client_id: "hf-test-client",
        token_endpoint: "https://api2.heygen.com/v1/oauth/token",
      },
    }),
    { mode: 0o600 },
  );

  const revoked: string[] = [];
  const oauthMod = await import("../../auth/oauth.js");
  vi.spyOn(oauthMod, "revokeTokens").mockImplementation(async (token: string) => {
    revoked.push(token);
    if (token === "legacy_rt_1") {
      await refreshTokens("legacy_rt_1", {
        fetchImpl: (async () =>
          new Response(
            JSON.stringify({ access_token: "legacy_at_2", refresh_token: "legacy_rt_2" }),
            { status: 200, headers: { "content-type": "application/json" } },
          )) as typeof fetch,
      });
    }
  });

  const cmd = (await import("./logout.js")).default;
  await (cmd.run as (ctx: { args: Record<string, unknown> }) => Promise<void>)({
    args: { yes: true, "keep-api-key": true },
  });
  const after = await readStore();
  expect(after.credentials.oauth).toBeUndefined();
  expect(after.credentials.api_key).toBe("hg_keep_legacy");
  expect(revoked).toContain("legacy_rt_2");
  expect(revoked).toContain("legacy_at_2");
});

it("logout --keep-api-key fences an in-flight OAuth sign-in even when no OAuth is currently stored", async () => {
  await writeStore({ api_key: "hg_only_key" });
  const started = await storeGeneration();

  const cmd = (await import("./logout.js")).default;
  await (cmd.run as (ctx: { args: Record<string, unknown> }) => Promise<void>)({
    args: { yes: true, "keep-api-key": true },
  });
  await expect(
    persistVerifiedOAuthSession(
      { access_token: "late_at", refresh_token: "late_rt" },
      { email: "late@example.com" },
      started,
    ),
  ).rejects.toMatchObject({ code: "LOGIN_CHANGED" });
  const after = await readStore();
  expect(after.credentials.oauth).toBeUndefined();
  expect(after.credentials.api_key).toBe("hg_only_key");
});

it("logout --keep-api-key fails with INVALID_STORE on a corrupt credential file instead of reporting success", async () => {
  await fs.writeFile(credentialPath(), "{broken json", { mode: 0o600 });
  const cmd = (await import("./logout.js")).default;
  await expect(
    (cmd.run as (ctx: { args: Record<string, unknown> }) => Promise<void>)({
      args: { yes: true, "keep-api-key": true },
    }),
  ).rejects.toMatchObject({ code: "INVALID_STORE" });
});

it("full logout still clears the unchanged API key when a concurrent --keep-api-key removes the same OAuth mid-revoke", async () => {
  process.env["HYPERFRAMES_OAUTH_CLIENT_ID"] = "hf-test-client";
  await writeStore({ api_key: "hg_old_key" });
  await persistVerifiedOAuthSession(
    { access_token: "at_1", refresh_token: "rt_1" },
    { email: "u@example.com" },
    await storeGeneration(),
  );
  const { clearOAuth } = await import("../../auth/store.js");
  const oauthMod = await import("../../auth/oauth.js");
  vi.spyOn(oauthMod, "revokeTokens").mockImplementationOnce(async () => {
    await clearOAuth(credentialPath());
  });

  const cmd = (await import("./logout.js")).default;
  await (cmd.run as (ctx: { args: Record<string, unknown> }) => Promise<void>)({
    args: { yes: true },
  });
  expect(await readStore()).toEqual({ credentials: {}, source: "absent" });
});

it("does not double-revoke tokens when no rotation occurred during logout", async () => {
  process.env["HYPERFRAMES_OAUTH_CLIENT_ID"] = "hf-test-client";
  await persistVerifiedOAuthSession(
    { access_token: "at_static", refresh_token: "rt_static" },
    { email: "u@example.com" },
    await storeGeneration(),
  );
  const revoked: string[] = [];
  const oauthMod = await import("../../auth/oauth.js");
  vi.spyOn(oauthMod, "revokeTokens").mockImplementation(async (token: string) => {
    revoked.push(token);
  });

  const cmd = (await import("./logout.js")).default;
  await (cmd.run as (ctx: { args: Record<string, unknown> }) => Promise<void>)({
    args: { yes: true },
  });
  expect(await readStore()).toEqual({ credentials: {}, source: "absent" });
  expect(revoked).toEqual(["rt_static", "at_static"]);
});
