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
    return true;
  });
  const cmd = (await import("./logout.js")).default;
  await expect(
    (cmd.run as (ctx: { args: Record<string, unknown> }) => Promise<void>)({ args: { yes: true } }),
  ).rejects.toThrow(CliRuntimeError);
  expect((await readStore()).credentials.oauth?.access_token).toBe("new-at");
});

// fails without the fix: logout said local credentials were cleared before a clear that was then refused.
it("says nothing was cleared when the revoke is unconfirmed and the clear is refused", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  await writeStore({ oauth: { access_token: "old-at", refresh_token: "old-rt" } });
  const oauthMod = await import("../../auth/oauth.js");
  vi.spyOn(oauthMod, "revokeTokens").mockImplementationOnce(async () => {
    await writeStore({ oauth: { access_token: "new-at", refresh_token: "new-rt" } });
    return false;
  });
  const cmd = (await import("./logout.js")).default;
  await expect(
    (cmd.run as (ctx: { args: Record<string, unknown> }) => Promise<void>)({ args: { yes: true } }),
  ).rejects.toThrow(CliRuntimeError);
  const printed = vi.mocked(console.error).mock.calls.flat().join("\n");
  expect(printed).not.toContain("cleared");
  expect(printed).toContain("it was kept");
});

// fails without the fix: an unconfirmed revoke printed its note before the clear it reports.
it("notes an unconfirmed revoke after the clear succeeds", async () => {
  const order: string[] = [];
  vi.spyOn(console, "error").mockImplementation((line: string) => void order.push(`err:${line}`));
  vi.spyOn(console, "log").mockImplementation((line: string) => void order.push(`log:${line}`));
  await writeStore({ oauth: { access_token: "old-at", refresh_token: "old-rt" } });
  const oauthMod = await import("../../auth/oauth.js");
  vi.spyOn(oauthMod, "revokeTokens").mockResolvedValue(false);
  const cmd = (await import("./logout.js")).default;
  await (cmd.run as (ctx: { args: Record<string, unknown> }) => Promise<void>)({
    args: { yes: true },
  });
  const signedOut = order.findIndex((line) => line.includes("Signed out"));
  const note = order.findIndex((line) => line.includes("not confirmed"));
  expect(signedOut).toBeGreaterThanOrEqual(0);
  expect(note).toBeGreaterThan(signedOut);
  expect((await readStore()).credentials.oauth).toBeUndefined();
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
    return true;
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
    return true;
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
    return true;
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

it.each([false, true])(
  "leaves the store and newer logout epoch untouched when another logout clears OAuth mid-revoke (keepApiKey=%s)",
  async (keepApiKey) => {
    process.env["HYPERFRAMES_OAUTH_CLIENT_ID"] = "hf-test-client";
    await writeStore({ api_key: "hg_old_key" });
    await persistVerifiedOAuthSession(
      { access_token: "at_1", refresh_token: "rt_1" },
      { email: "u@example.com" },
      await storeGeneration(),
    );
    const { clearOAuth } = await import("../../auth/store.js");
    const oauthMod = await import("../../auth/oauth.js");
    let genAfterOtherLogout = "";
    vi.spyOn(oauthMod, "revokeTokens").mockImplementationOnce(async () => {
      await clearOAuth(credentialPath());
      genAfterOtherLogout = await storeGeneration();
      return true;
    });

    const cmd = (await import("./logout.js")).default;
    await expect(
      (cmd.run as (ctx: { args: Record<string, unknown> }) => Promise<void>)({
        args: { yes: true, ...(keepApiKey ? { "keep-api-key": true } : {}) },
      }),
    ).rejects.toThrow(CliRuntimeError);
    expect(await storeGeneration()).toBe(genAfterOtherLogout);
    expect((await readStore()).credentials.api_key).toBe("hg_old_key");
  },
);

it.each([false, true])(
  "leaves an unrelated logout epoch's tombstone and same-value re-saved API key untouched (keepApiKey=%s)",
  async (keepApiKey) => {
    process.env["HYPERFRAMES_OAUTH_CLIENT_ID"] = "hf-test-client";
    await writeStore({ api_key: "hg_same_key" });
    await persistVerifiedOAuthSession(
      { access_token: "at_1", refresh_token: "rt_1" },
      { email: "u@example.com" },
      await storeGeneration(),
    );
    const { deleteStore } = await import("../../auth/store.js");
    const oauthMod = await import("../../auth/oauth.js");
    let genAfterResave = "";
    vi.spyOn(oauthMod, "revokeTokens").mockImplementationOnce(async () => {
      await deleteStore();
      await writeStore({ api_key: "hg_same_key" });
      genAfterResave = await storeGeneration();
      return true;
    });

    const cmd = (await import("./logout.js")).default;
    await expect(
      (cmd.run as (ctx: { args: Record<string, unknown> }) => Promise<void>)({
        args: { yes: true, ...(keepApiKey ? { "keep-api-key": true } : {}) },
      }),
    ).rejects.toThrow(CliRuntimeError);
    expect(await storeGeneration()).toBe(genAfterResave);
    expect((await readStore()).credentials.api_key).toBe("hg_same_key");
  },
);

it("does not overwrite a newer tombstone generation when an unrelated full logout empties the store mid-revoke", async () => {
  process.env["HYPERFRAMES_OAUTH_CLIENT_ID"] = "hf-test-client";
  await persistVerifiedOAuthSession(
    { access_token: "at_1", refresh_token: "rt_1" },
    { email: "u@example.com" },
    await storeGeneration(),
  );
  const { deleteStore } = await import("../../auth/store.js");
  const oauthMod = await import("../../auth/oauth.js");
  let genAfterOtherLogout = "";
  vi.spyOn(oauthMod, "revokeTokens").mockImplementationOnce(async () => {
    await deleteStore();
    genAfterOtherLogout = await storeGeneration();
    return true;
  });

  const cmd = (await import("./logout.js")).default;
  await expect(
    (cmd.run as (ctx: { args: Record<string, unknown> }) => Promise<void>)({
      args: { yes: true },
    }),
  ).rejects.toThrow(CliRuntimeError);
  expect(await storeGeneration()).toBe(genAfterOtherLogout);
});

it("refuses full logout when an API-key-only store is re-saved with the same key value before the lock is taken", async () => {
  await writeStore({ api_key: "hg_same_only" });
  const started = await storeGeneration();
  let lockHeld!: () => void;
  const held = new Promise<void>((r) => {
    lockHeld = r;
  });
  let releaseLock!: () => void;
  const done = new Promise<void>((r) => {
    releaseLock = r;
  });
  const blocker = updateStore(started, async () => {
    lockHeld();
    await done;
    return { api_key: "hg_same_only" };
  });
  await held;

  const realOpen = fs.open.bind(fs);
  let contenderWaiting!: () => void;
  const waitingForLock = new Promise<void>((r) => {
    contenderWaiting = r;
  });
  const openSpy = vi.spyOn(fs, "open").mockImplementation(async (target, flags, mode) => {
    if (String(target) === `${credentialPath()}.lock` && flags === "wx") contenderWaiting();
    return await realOpen(target, flags, mode);
  });

  const cmd = (await import("./logout.js")).default;
  const logoutRun = (cmd.run as (ctx: { args: Record<string, unknown> }) => Promise<void>)({
    args: { yes: true },
  });
  try {
    await waitingForLock;
    releaseLock();
    await blocker;
    await expect(logoutRun).rejects.toThrow(CliRuntimeError);
  } finally {
    openSpy.mockRestore();
  }
  expect((await readStore()).credentials.api_key).toBe("hg_same_only");
});

it("preserves a newly saved same-value API key in a mixed OAuth+API-key store during full logout, while still clearing an unchanged baseline key across OAuth rotation", async () => {
  process.env["HYPERFRAMES_OAUTH_CLIENT_ID"] = "hf-test-client";
  await writeStore({ api_key: "hg_same_mixed", api_key_id: "key-id-1" });
  await persistVerifiedOAuthSession(
    { access_token: "at_1", refresh_token: "rt_1" },
    { email: "u@example.com" },
    await storeGeneration(),
  );

  const oauthMod = await import("../../auth/oauth.js");
  vi.spyOn(oauthMod, "revokeTokens").mockImplementationOnce(async () => {
    // Re-save the exact same API-key text with a new api_key_id while OAuth stays attached.
    await updateStore(await storeGeneration(), async (read) => ({
      ...(await read()).credentials,
      api_key: "hg_same_mixed",
      api_key_id: "key-id-2",
    }));
    return true;
  });

  const cmd = (await import("./logout.js")).default;
  await (cmd.run as (ctx: { args: Record<string, unknown> }) => Promise<void>)({
    args: { yes: true },
  });
  const after = await readStore();
  expect(after.credentials.oauth).toBeUndefined();
  expect(after.credentials.api_key).toBe("hg_same_mixed");
  expect(after.credentials.api_key_id).toBe("key-id-2");

  // Legacy mixed store (no api_key_id) + concurrent same-value re-save during revoke also preserves the key.
  await writeStore({ api_key: "hg_legacy_same" });
  await persistVerifiedOAuthSession(
    { access_token: "at_2", refresh_token: "rt_2" },
    { email: "u@example.com" },
    await storeGeneration(),
  );
  vi.spyOn(oauthMod, "revokeTokens").mockImplementationOnce(async () => {
    await updateStore(await storeGeneration(), async (read) => ({
      ...(await read()).credentials,
      api_key: "hg_legacy_same",
    }));
    return true;
  });
  const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
  await (cmd.run as (ctx: { args: Record<string, unknown> }) => Promise<void>)({
    args: { yes: true },
  });
  expect(log.mock.calls.flat().join("\n")).toContain("may have been saved while signing out");
  log.mockRestore();
  const afterLegacy = await readStore();
  expect(afterLegacy.credentials.oauth).toBeUndefined();
  expect(afterLegacy.credentials.api_key).toBe("hg_legacy_same");

  // Unchanged baseline api_key_id across OAuth token rotation is still cleared by full logout.
  await writeStore({ api_key: "hg_rot_key", api_key_id: "key-id-3" });
  await persistVerifiedOAuthSession(
    { access_token: "at_3", refresh_token: "rt_3" },
    { email: "u@example.com" },
    await storeGeneration(),
  );
  vi.spyOn(oauthMod, "revokeTokens").mockImplementationOnce(async () => {
    await updateStore(await storeGeneration(), async (read) => {
      const cur = (await read()).credentials;
      return {
        ...cur,
        oauth: { ...cur.oauth!, access_token: "at_3_rotated", refresh_token: "rt_3_rotated" },
      };
    });
    return true;
  });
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
    return true;
  });

  const cmd = (await import("./logout.js")).default;
  await (cmd.run as (ctx: { args: Record<string, unknown> }) => Promise<void>)({
    args: { yes: true },
  });
  expect(await readStore()).toEqual({ credentials: {}, source: "absent" });
  expect(revoked).toEqual(["rt_static", "at_static"]);
});

it.each([false, true])(
  "preserves a newer sign-in that replaces a legacy record while pinOAuthLoginId waits for the lock (keepApiKey=%s)",
  async (keepApiKey) => {
    process.env["HYPERFRAMES_OAUTH_CLIENT_ID"] = "hf-test-client";
    await fs.writeFile(
      credentialPath(),
      JSON.stringify({
        api_key: "hg_keep",
        oauth: {
          access_token: "legacy_at",
          refresh_token: "legacy_rt",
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
      return true;
    });

    // Hold the store lock while logout enters pinOAuthLoginId and install a newer login before releasing.
    let lockHeld!: () => void;
    const held = new Promise<void>((r) => {
      lockHeld = r;
    });
    let releaseLock!: () => void;
    const done = new Promise<void>((r) => {
      releaseLock = r;
    });
    const started = await storeGeneration();
    const blocker = updateStore(started, async () => {
      lockHeld();
      await done;
      return {
        api_key: "hg_keep",
        oauth: {
          access_token: "newer_at",
          refresh_token: "newer_rt",
          client_id: "hf-test-client",
          token_endpoint: "https://api2.heygen.com/v1/oauth/token",
          login_id: "login-new",
        },
      };
    });
    await held;

    const cmd = (await import("./logout.js")).default;
    const realOpen = fs.open.bind(fs);
    let contenderWaiting!: () => void;
    const waitingForLock = new Promise<void>((r) => {
      contenderWaiting = r;
    });
    const openSpy = vi.spyOn(fs, "open").mockImplementation(async (target, flags, mode) => {
      if (String(target) === `${credentialPath()}.lock` && flags === "wx") {
        contenderWaiting();
      }
      return await realOpen(target, flags, mode);
    });
    const logoutRun = (cmd.run as (ctx: { args: Record<string, unknown> }) => Promise<void>)({
      args: { yes: true, ...(keepApiKey ? { "keep-api-key": true } : {}) },
    });
    try {
      await waitingForLock;
      releaseLock();
      await blocker;
      await expect(logoutRun).rejects.toThrow(CliRuntimeError);
    } finally {
      openSpy.mockRestore();
    }
    expect(revoked).toEqual([]);
    expect((await readStore()).credentials.oauth?.access_token).toBe("newer_at");
  },
);

it("preserves a newer API key saved while pinOAuthLoginId waits for the lock on a legacy record", async () => {
  process.env["HYPERFRAMES_OAUTH_CLIENT_ID"] = "hf-test-client";
  await fs.writeFile(
    credentialPath(),
    JSON.stringify({
      api_key: "hg_old_key",
      oauth: {
        access_token: "legacy_at",
        refresh_token: "legacy_rt",
        client_id: "hf-test-client",
        token_endpoint: "https://api2.heygen.com/v1/oauth/token",
      },
    }),
    { mode: 0o600 },
  );

  const oauthMod = await import("../../auth/oauth.js");
  vi.spyOn(oauthMod, "revokeTokens").mockResolvedValue(true);

  let lockHeld!: () => void;
  const held = new Promise<void>((r) => {
    lockHeld = r;
  });
  let releaseLock!: () => void;
  const done = new Promise<void>((r) => {
    releaseLock = r;
  });
  const started = await storeGeneration();
  const blocker = updateStore(started, async (read) => {
    lockHeld();
    await done;
    const cur = (await read()).credentials;
    return { ...cur, api_key: "hg_new_concurrent_key" };
  });
  await held;

  const realOpen = fs.open.bind(fs);
  let contenderWaiting!: () => void;
  const waitingForLock = new Promise<void>((r) => {
    contenderWaiting = r;
  });
  const openSpy = vi.spyOn(fs, "open").mockImplementation(async (target, flags, mode) => {
    if (String(target) === `${credentialPath()}.lock` && flags === "wx") {
      contenderWaiting();
    }
    return await realOpen(target, flags, mode);
  });

  const cmd = (await import("./logout.js")).default;
  const logoutRun = (cmd.run as (ctx: { args: Record<string, unknown> }) => Promise<void>)({
    args: { yes: true },
  });
  try {
    await waitingForLock;
    releaseLock();
    await blocker;
    await logoutRun;
  } finally {
    openSpy.mockRestore();
  }
  const after = await readStore();
  expect(after.credentials.oauth).toBeUndefined();
  expect(after.credentials.api_key).toBe("hg_new_concurrent_key");
});

it("refuses to clear a newer API key written after a partial logout while pinOAuthLoginId waits for the lock", async () => {
  process.env["HYPERFRAMES_OAUTH_CLIENT_ID"] = "hf-test-client";
  await fs.writeFile(
    credentialPath(),
    JSON.stringify({
      api_key: "hg_old_key",
      oauth: {
        access_token: "legacy_at",
        refresh_token: "legacy_rt",
        client_id: "hf-test-client",
        token_endpoint: "https://api2.heygen.com/v1/oauth/token",
      },
    }),
    { mode: 0o600 },
  );

  const oauthMod = await import("../../auth/oauth.js");
  vi.spyOn(oauthMod, "revokeTokens").mockResolvedValue(true);

  let lockHeld!: () => void;
  const held = new Promise<void>((r) => {
    lockHeld = r;
  });
  let releaseLock!: () => void;
  const done = new Promise<void>((r) => {
    releaseLock = r;
  });
  const started = await storeGeneration();
  const blocker = updateStore(
    started,
    async () => {
      lockHeld();
      await done;
      return { api_key: "hg_new_after_partial_logout" };
    },
    undefined,
    { bumpLogoutEpoch: true },
  );
  await held;

  const realOpen = fs.open.bind(fs);
  let contenderWaiting!: () => void;
  const waitingForLock = new Promise<void>((r) => {
    contenderWaiting = r;
  });
  const openSpy = vi.spyOn(fs, "open").mockImplementation(async (target, flags, mode) => {
    if (String(target) === `${credentialPath()}.lock` && flags === "wx") {
      contenderWaiting();
    }
    return await realOpen(target, flags, mode);
  });

  const cmd = (await import("./logout.js")).default;
  const logoutRun = (cmd.run as (ctx: { args: Record<string, unknown> }) => Promise<void>)({
    args: { yes: true },
  });
  try {
    await waitingForLock;
    releaseLock();
    await blocker;
    await expect(logoutRun).rejects.toThrow(CliRuntimeError);
  } finally {
    openSpy.mockRestore();
  }
  const after = await readStore();
  expect(after.credentials.oauth).toBeUndefined();
  expect(after.credentials.api_key).toBe("hg_new_after_partial_logout");
});

it("validates captured OAuth client_id and token_endpoint before sending post-clear rotated token revocations", async () => {
  process.env["HYPERFRAMES_OAUTH_CLIENT_ID"] = "hf-test-client";
  await persistVerifiedOAuthSession(
    { access_token: "at_1", refresh_token: "rt_1" },
    { email: "u@example.com" },
    await storeGeneration(),
  );
  const installed = (await readStore()).credentials.oauth!;
  const posted: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/revoke")) {
        const body = String(init?.body ?? "");
        posted.push(body);
        if (body.includes("rt_1")) {
          // Simulate a mid-revoke rotation that carried a mismatched client_id on the rotated record.
          await updateStore(await storeGeneration(), async (read) => {
            const cur = (await read()).credentials;
            return {
              ...cur,
              oauth: {
                ...installed,
                access_token: "at_other_env",
                refresh_token: "rt_other_env",
                client_id: "foreign-client-id",
              },
            };
          });
        }
      }
      return new Response("", { status: 200 });
    }),
  );

  try {
    const cmd = (await import("./logout.js")).default;
    await (cmd.run as (ctx: { args: Record<string, unknown> }) => Promise<void>)({
      args: { yes: true },
    });
  } finally {
    vi.unstubAllGlobals();
  }
  expect(await readStore()).toEqual({ credentials: {}, source: "absent" });
  expect(posted.some((b) => b.includes("rt_1"))).toBe(true);
  expect(posted.some((b) => b.includes("rt_other_env"))).toBe(false);
  expect(posted.some((b) => b.includes("at_other_env"))).toBe(false);
});
