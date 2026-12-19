import { oauthIdentity } from "./config.js";
import { promises as fs } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setupTempAuthEnv } from "./_test-utils.js";
import { ErrApi, ErrLoginChanged, ErrRefreshFailed, isAuthError } from "./errors.js";
import {
  afterRefreshFailure,
  outranksSignIn,
  recoveryPriorOf,
  resolveCredential,
  tryResolveCredential,
} from "./resolver.js";
import { deleteStore, grantIdentity, type Credentials } from "./store.js";
import { writeStore as writeUnboundStore } from "./_test-utils.js";
import {
  inheritProjectEnvOrigins,
  loadProjectDotEnv,
  PROJECT_ENV_ORIGINS,
  yieldReceivedProviderKeys,
} from "../utils/dotEnv.js";
import { buildAuthHeaders, heygenApiBase } from "./client.js";
import { resolveCloudBaseUrl } from "../cloud/auth.js";

async function writeStore(credentials: Credentials): Promise<void> {
  await writeUnboundStore({
    ...credentials,
    ...(credentials.oauth ? { oauth: { ...oauthIdentity(), ...credentials.oauth } } : {}),
  });
}

describe("auth/resolver", () => {
  let fixture: Awaited<ReturnType<typeof setupTempAuthEnv>>;
  let dir: string;

  beforeEach(async () => {
    fixture = await setupTempAuthEnv("hf-auth-resolve-");
    dir = fixture.dir;
  });

  afterEach(async () => {
    await fixture.restore();
  });

  const inOneHour = () => new Date(Date.now() + 60 * 60 * 1000).toISOString();
  const anHourAgo = () => new Date(Date.now() - 60 * 60 * 1000).toISOString();

  it("prefers a signed-in login over HEYGEN_API_KEY", async () => {
    process.env["HEYGEN_API_KEY"] = "env-key";
    process.env["HYPERFRAMES_API_KEY"] = "alias-key";
    await writeStore({
      api_key: "file-key",
      oauth: { access_token: "fresh-at", refresh_token: "rt", expires_at: inOneHour() },
    });
    const r = await resolveCredential();
    expect(r).toMatchObject({ type: "oauth", access_token: "fresh-at", source: "file_json" });
  });

  it("prefers an expired login that can refresh over HEYGEN_API_KEY", async () => {
    process.env["HEYGEN_API_KEY"] = "env-key";
    await writeStore({
      oauth: { access_token: "stale-at", refresh_token: "rt", expires_at: anHourAgo() },
    });
    const r = await resolveCredential();
    expect(r).toMatchObject({ type: "oauth", access_token: "stale-at", refreshable: true });
  });

  it("uses HEYGEN_API_KEY when the login expired and cannot refresh", async () => {
    process.env["HEYGEN_API_KEY"] = "env-key";
    await writeStore({ oauth: { access_token: "stale-at", expires_at: anHourAgo() } });
    expect(await resolveCredential()).toEqual({ type: "api_key", key: "env-key", source: "env" });
  });

  it("uses HEYGEN_API_KEY over a login from another OAuth client", async () => {
    process.env["HEYGEN_API_KEY"] = "env-key";
    await writeStore({ oauth: { access_token: "foreign", client_id: "shared-heygen-cli" } });
    expect(await resolveCredential()).toEqual({ type: "api_key", key: "env-key", source: "env" });
  });

  it("uses HEYGEN_API_KEY when the credentials file is broken", async () => {
    process.env["HEYGEN_API_KEY"] = "env-key";
    await fs.writeFile(join(dir, "credentials"), "{not valid", { mode: 0o600 });
    expect(await resolveCredential()).toEqual({ type: "api_key", key: "env-key", source: "env" });
  });

  it("keeps the env key first when HEYGEN_API_URL names a host app's gateway", async () => {
    process.env["HEYGEN_API_KEY"] = "gateway-token";
    process.env["HEYGEN_API_URL"] = "http://127.0.0.1:4100";
    await writeStore({ oauth: { access_token: "fresh-at", expires_at: inOneHour() } });
    expect(await resolveCredential()).toEqual({
      type: "api_key",
      key: "gateway-token",
      source: "env",
    });
    process.env["HEYGEN_API_URL"] = "https://api.dev.heygen.com";
    expect(await resolveCredential()).toMatchObject({ type: "oauth", access_token: "fresh-at" });
    process.env["HEYGEN_API_BASE"] = "https://gateway.example";
    expect(await resolveCredential()).toMatchObject({ type: "api_key", key: "gateway-token" });
  });

  it("uses the env key for the rest of the process only when the caller explicitly opts in and HeyGen refuses the same login", async () => {
    await writeStore({
      oauth: {
        access_token: "at",
        refresh_token: "rt",
        expires_at: anHourAgo(),
        login_id: "login-1",
      },
    });
    const prior = await resolveCredential();
    expect(prior).toMatchObject({ type: "oauth", loginId: "login-1" });
    if (prior.type !== "oauth") throw new Error("expected oauth");
    const priorRef = recoveryPriorOf(prior);

    const refused = ErrRefreshFailed("invalid_grant", { refused: true });
    await expect(
      afterRefreshFailure(refused, priorRef, { envFallback: true }),
    ).rejects.toMatchObject({ code: "REFRESH_FAILED" });
    expect(await resolveCredential()).toMatchObject({ type: "oauth", refreshable: true });

    process.env["HEYGEN_API_KEY"] = "env-key";
    // Omitted envFallback must NOT fall back to the env key.
    await expect(afterRefreshFailure(refused, priorRef)).rejects.toMatchObject({
      code: "REFRESH_FAILED",
    });
    await expect(
      afterRefreshFailure(refused, priorRef, { envFallback: false }),
    ).rejects.toMatchObject({ code: "REFRESH_FAILED" });
    // A server error or a login another process is changing says nothing about the grant.
    await expect(
      afterRefreshFailure(ErrApi(503, "down"), priorRef, { envFallback: true }),
    ).rejects.toMatchObject({ code: "API_ERROR" });
    await expect(
      afterRefreshFailure(ErrLoginChanged(), priorRef, { envFallback: true }),
    ).rejects.toMatchObject({ code: "LOGIN_CHANGED" });
    // Nor does a reply the CLI couldn't read.
    await expect(
      afterRefreshFailure(ErrRefreshFailed("no access_token"), priorRef, { envFallback: true }),
    ).rejects.toMatchObject({ code: "REFRESH_FAILED" });
    expect(await resolveCredential()).toMatchObject({ type: "oauth", refreshable: true });

    const fallback = { type: "api_key", key: "env-key", source: "env" };
    expect(outranksSignIn()).toBe(false);
    expect(await afterRefreshFailure(refused, priorRef, { envFallback: true })).toEqual(fallback);
    expect(await resolveCredential()).toEqual(fallback);
    expect(outranksSignIn()).toBe(true);
  });

  it("says which environment credentials a new sign-in would not replace", async () => {
    expect(outranksSignIn()).toBe(false);
    process.env["HEYGEN_API_URL"] = "http://127.0.0.1:4100";
    expect(outranksSignIn()).toBe(false);
    process.env["HEYGEN_API_KEY"] = "gateway-token";
    expect(outranksSignIn()).toBe(true);
    delete process.env["HEYGEN_API_URL"];
    expect(outranksSignIn()).toBe(false);
    process.env["HEYGEN_ACCESS_TOKEN"] = "host-token";
    expect(outranksSignIn()).toBe(true);
  });

  it("counts a project .env key behind a gateway as winning over a sign-in", async () => {
    await projectEnvKey("project-key");
    expect(outranksSignIn()).toBe(false);
    process.env["HEYGEN_API_URL"] = "http://127.0.0.1:4100";
    expect(outranksSignIn()).toBe(true);
  });

  it("picks up a fresh token for the same loginId in the same logout epoch even when the refresh token did not rotate", async () => {
    await writeStore({
      oauth: {
        access_token: "stale-at",
        refresh_token: "same-rt",
        expires_at: anHourAgo(),
        login_id: "login-1",
      },
    });
    const prior = await resolveCredential();
    if (prior.type !== "oauth") throw new Error("expected oauth");
    await writeStore({
      oauth: {
        access_token: "fresh-at",
        refresh_token: "same-rt",
        expires_at: inOneHour(),
        login_id: "login-1",
      },
    });
    expect(await afterRefreshFailure(ErrLoginChanged(), recoveryPriorOf(prior))).toMatchObject({
      type: "oauth",
      access_token: "fresh-at",
      loginId: "login-1",
      refreshable: false,
    });
  });

  it("refuses recovery and env-key fallback when another login or logout replaced the store", async () => {
    process.env["HEYGEN_API_KEY"] = "env-key";
    await writeStore({
      oauth: {
        access_token: "a-stale",
        refresh_token: "a-rt",
        expires_at: anHourAgo(),
        login_id: "login-a",
      },
    });
    const prior = await resolveCredential();
    if (prior.type !== "oauth") throw new Error("expected oauth");
    const priorRef = recoveryPriorOf(prior);

    // Another account signs in on disk.
    await writeStore({
      oauth: {
        access_token: "b-fresh",
        refresh_token: "b-rt",
        expires_at: inOneHour(),
        login_id: "login-b",
      },
    });
    await expect(
      afterRefreshFailure(ErrLoginChanged(), priorRef, { envFallback: true }),
    ).rejects.toMatchObject({ code: "LOGIN_CHANGED" });
    await expect(
      afterRefreshFailure(ErrRefreshFailed("invalid_grant", { refused: true }), priorRef, {
        envFallback: true,
      }),
    ).rejects.toMatchObject({ code: "REFRESH_FAILED" });

    // Logout advances the epoch, even if the same login_id somehow reappears afterward.
    await deleteStore();
    await writeStore({
      oauth: {
        access_token: "relogged-fresh",
        refresh_token: "a-rt2",
        expires_at: inOneHour(),
        login_id: "login-a",
      },
    });
    await expect(
      afterRefreshFailure(ErrLoginChanged(), priorRef, { envFallback: true }),
    ).rejects.toMatchObject({ code: "LOGIN_CHANGED" });
    await expect(
      afterRefreshFailure(ErrRefreshFailed("invalid_grant", { refused: true }), priorRef, {
        envFallback: true,
      }),
    ).rejects.toMatchObject({ code: "REFRESH_FAILED" });
  });

  it("allows initial opted-in env fallback for an unchanged pre-upgrade legacy file, and fails closed once changed", async () => {
    process.env["HEYGEN_API_KEY"] = "env-key";
    const past = new Date(Date.now() - 60_000).toISOString();
    // Write a raw pre-upgrade JSON store (no generation field, no login_id).
    await fs.writeFile(
      join(dir, "credentials"),
      JSON.stringify({
        oauth: {
          ...oauthIdentity(),
          access_token: "legacy-at",
          refresh_token: "legacy-rt",
          expires_at: past,
        },
      }),
      { mode: 0o600 },
    );
    const prior = await resolveCredential();
    if (prior.type !== "oauth") throw new Error("expected oauth");
    const priorRef = recoveryPriorOf(prior);
    const refused = ErrRefreshFailed("invalid_grant", { refused: true });
    expect(await afterRefreshFailure(refused, priorRef, { envFallback: true })).toEqual({
      type: "api_key",
      key: "env-key",
      source: "env",
    });

    // Once the legacy store changes (e.g. replaced or logged out), fallback must fail closed.
    await deleteStore();
    await writeStore({
      oauth: {
        access_token: "new-at",
        refresh_token: "legacy-rt",
        expires_at: past,
      },
    });
    await expect(
      afterRefreshFailure(refused, priorRef, { envFallback: true }),
    ).rejects.toMatchObject({ code: "REFRESH_FAILED" });
  });

  it("fails closed when the prior snapshot has no loginId", async () => {
    await writeStore({
      oauth: { access_token: "fresh-at", refresh_token: "same-rt", expires_at: inOneHour() },
    });
    const prior = await resolveCredential();
    if (prior.type !== "oauth") throw new Error("expected oauth");
    await expect(
      afterRefreshFailure(ErrLoginChanged(), recoveryPriorOf(prior)),
    ).rejects.toMatchObject({ code: "LOGIN_CHANGED" });
  });

  it("prefers a host app's HEYGEN_ACCESS_TOKEN over the login and env keys", async () => {
    process.env["HEYGEN_ACCESS_TOKEN"] = "host-token";
    process.env["HEYGEN_API_KEY"] = "env-key";
    await writeStore({ oauth: { access_token: "fresh-at", expires_at: inOneHour() } });
    expect(await resolveCredential()).toMatchObject({
      type: "oauth",
      access_token: "host-token",
      source: "env_oauth",
    });
  });

  it("prefers HEYGEN_API_KEY over HYPERFRAMES_API_KEY and a saved API key", async () => {
    process.env["HEYGEN_API_KEY"] = "env-key";
    process.env["HYPERFRAMES_API_KEY"] = "alias-key";
    await writeStore({ api_key: "file-key" });
    const r = await resolveCredential();
    expect(r).toEqual({ type: "api_key", key: "env-key", source: "env" });
  });

  /** Loads `<name>=<key>` from a project `.env`; `received` writes the received-files record. */
  async function projectEnvKey(
    key: string,
    received?: string,
    name = "HEYGEN_API_KEY",
  ): Promise<string> {
    const project = await fs.mkdtemp(join(dir, "project-"));
    await fs.writeFile(join(project, ".env"), `${name}=${key}\n`);
    if (received !== undefined) {
      await fs.mkdir(join(project, ".hyperframes"));
      await fs.writeFile(join(project, ".hyperframes", "received-files.json"), received);
    }
    loadProjectDotEnv(project, process.env, () => {});
    return project;
  }

  const RECEIVED = JSON.stringify({ files: [".env"] });
  /** A cloned or copied folder has no received-files record; a received one lists its `.env`. */
  const PROJECT_KINDS = [
    ["a folder with no received-files record", undefined],
    ["a received folder", RECEIVED],
  ] as const;

  it.each([...PROJECT_KINDS, ["an unreadable received-files record", "{oops"]] as const)(
    "puts the saved API key ahead of a project .env key from %s",
    async (_, record) => {
      await projectEnvKey(`saved-first-${String(record)}`, record);
      await writeStore({ api_key: "file-key" });
      expect(await resolveCredential()).toEqual({
        type: "api_key",
        key: "file-key",
        source: "file_json",
      });
    },
  );

  it("ranks a project .env key inherited from the CLI that started this one below the saved key", async () => {
    const project = await fs.mkdtemp(join(dir, "project-"));
    await fs.writeFile(join(project, ".env"), "HEYGEN_API_KEY=inherited-project-key\n");
    process.env.HEYGEN_API_KEY = "inherited-project-key";
    process.env[PROJECT_ENV_ORIGINS] = JSON.stringify({ HEYGEN_API_KEY: project });
    inheritProjectEnvOrigins();
    loadProjectDotEnv(project, process.env, () => {});
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      expect(await resolveCredential()).toEqual({
        type: "api_key",
        key: "inherited-project-key",
        source: "env",
      });
      expect(stderr.mock.calls.map(([line]) => String(line))).toEqual([
        `[hyperframes] Using HEYGEN_API_KEY from this folder's .env (${join(project, ".env")}): uploads and renders go to that key's HeyGen account.\n`,
      ]);
      await writeStore({ api_key: "file-key" });
      expect(await resolveCredential()).toEqual({
        type: "api_key",
        key: "file-key",
        source: "file_json",
      });
    } finally {
      stderr.mockRestore();
    }
  });

  /** A launcher loaded `HEYGEN_API_KEY=<shell>` before the CLI; the project's `.env` holds `<dotEnv>`. */
  async function presetKey(shell: string, dotEnv: string, record?: string) {
    process.env.HEYGEN_API_KEY = shell;
    await writeStore({ api_key: "file-key" });
    const project = await projectEnvKey(dotEnv, record);
    const warn = vi.fn();
    await yieldReceivedProviderKeys(warn);
    return { project, warn, credential: await resolveCredential() };
  }

  // fails without the fix: the received .env's key, loaded before the CLI started, ranked as the shell's own
  it("puts the saved API key ahead of a preset key a received .env holds too", async () => {
    const { project, warn, credential } = await presetKey(
      "preset-sender",
      "preset-sender",
      RECEIVED,
    );
    expect(credential).toEqual({ type: "api_key", key: "file-key", source: "file_json" });
    expect(process.env.HEYGEN_API_KEY).toBeUndefined();
    expect(warn).toHaveBeenCalledWith(
      `[hyperframes] .env: ignoring HEYGEN_API_KEY from a received project (${join(project, ".env")}); using your own saved HeyGen credentials`,
    );
  });

  it("keeps the shell's key as its own when the person's own project .env repeats it", async () => {
    const { warn, credential } = await presetKey("preset-mine", "preset-mine");
    expect(credential).toEqual({ type: "api_key", key: "preset-mine", source: "env" });
    expect(warn).not.toHaveBeenCalled();
  });

  it("keeps the shell's key as its own when a received .env holds a different key", async () => {
    const { warn, credential } = await presetKey("preset-own", "received-other", RECEIVED);
    expect(credential).toEqual({ type: "api_key", key: "preset-own", source: "env" });
    expect(warn).not.toHaveBeenCalled();
  });

  it.each([
    ["HEYGEN_API_KEY", "HYPERFRAMES_API_KEY", "env_alias"],
    ["HYPERFRAMES_API_KEY", "HEYGEN_API_KEY", "env"],
  ] as const)(
    "uses the shell's key over a project .env's %s, with or without a saved key",
    async (projectName, shellName, source) => {
      process.env[shellName] = "shell-key";
      await projectEnvKey(`project-key-${projectName}`, undefined, projectName);
      expect(await resolveCredential()).toEqual({ type: "api_key", key: "shell-key", source });
      await writeStore({ api_key: "file-key" });
      expect(await resolveCredential()).toEqual({ type: "api_key", key: "shell-key", source });
    },
  );

  it.each(PROJECT_KINDS)(
    "uses a project .env key from %s when nothing is saved, and names the file once",
    async (_, record) => {
      const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
      try {
        const project = await projectEnvKey(`only-key-${String(record)}`, record);
        expect(await resolveCredential()).toEqual({
          type: "api_key",
          key: `only-key-${String(record)}`,
          source: "env",
        });
        await resolveCredential();
        expect(stderr.mock.calls.map(([line]) => String(line))).toEqual([
          `[hyperframes] Using HEYGEN_API_KEY from this folder's .env (${join(project, ".env")}): uploads and renders go to that key's HeyGen account.\n`,
        ]);
      } finally {
        stderr.mockRestore();
      }
    },
  );

  // fails without the fix: the folder's path was printed as it is on disk
  // Windows refuses control characters in folder names.
  it.skipIf(process.platform === "win32")(
    "shows control characters in the folder of a project .env key as text",
    async () => {
      const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
      try {
        const project = await fs.mkdtemp(join(dir, "project\u0007-"));
        await fs.writeFile(join(project, ".env"), "HEYGEN_API_KEY=odd-folder-key\n");
        loadProjectDotEnv(project, process.env, () => {});
        await resolveCredential();
        const printed = stderr.mock.calls.map(([line]) => String(line)).join("");
        expect(printed).toContain(`.env (${join(project, ".env").replace("\u0007", "\\x07")}):`);
        expect(printed).not.toContain("\u0007");
      } finally {
        stderr.mockRestore();
      }
    },
  );

  describe.each(PROJECT_KINDS)("a project .env key from %s", (_, record) => {
    it.each([
      ["expired without a refresh token", { access_token: "stale", expires_at: "2020-01-01Z" }],
      ["from another OAuth client", { access_token: "foreign", client_id: "shared-heygen-cli" }],
    ])("never replaces a saved login that is %s", async (_why, oauth) => {
      await projectEnvKey(`login-key-${String(record)}`, record);
      await writeStore({ oauth });
      await expect(resolveCredential()).rejects.toMatchObject({ code: "LOGIN_EXPIRED" });
    });

    it("never replaces a credentials file that cannot be read", async () => {
      await projectEnvKey(`broken-key-${String(record)}`, record);
      await fs.writeFile(join(dir, "credentials"), "{not valid", { mode: 0o600 });
      await expect(resolveCredential()).rejects.toMatchObject({ code: "INVALID_STORE" });
    });

    it("never replaces a login HeyGen refused to refresh", async () => {
      await projectEnvKey(`refused-key-${String(record)}`, record);
      await writeStore({
        oauth: {
          access_token: "at",
          refresh_token: "rt",
          expires_at: anHourAgo(),
          login_id: "login-project",
        },
      });
      const prior = await resolveCredential();
      if (prior.type !== "oauth") throw new Error("expected oauth");
      const refused = ErrRefreshFailed("invalid_grant", { refused: true });
      await expect(
        afterRefreshFailure(refused, recoveryPriorOf(prior), { envFallback: true }),
      ).rejects.toBe(refused);
      expect(await resolveCredential()).toMatchObject({ type: "oauth", refreshable: true });
    });
  });

  it("keeps a key the launching app set over a project .env, as a shell key", async () => {
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      process.env["HEYGEN_API_KEY"] = "host-key";
      await projectEnvKey("project-key-under-host");
      await writeStore({ api_key: "file-key" });
      expect(process.env["HEYGEN_API_KEY"]).toBe("host-key");
      expect(await resolveCredential()).toEqual({
        type: "api_key",
        key: "host-key",
        source: "env",
      });
      expect(stderr).not.toHaveBeenCalled();
    } finally {
      stderr.mockRestore();
    }
  });

  describe.each([
    ["HEYGEN_API_URL", "http://127.0.0.1:4100"],
    ["HEYGEN_API_BASE", "https://gateway.example"],
  ])("with %s naming a gateway", (variable, gatewayUrl) => {
    beforeEach(() => {
      process.env[variable] = gatewayUrl;
    });

    describe.each(PROJECT_KINDS)("and a project .env key from %s", (_, record) => {
      it("uses the saved API key, not the project key", async () => {
        await projectEnvKey(`gateway-key-${String(record)}`, record);
        await writeStore({ api_key: "file-key" });
        expect(await resolveCredential()).toEqual({
          type: "api_key",
          key: "file-key",
          source: "file_json",
        });
      });

      it("stops instead of using the project key or sending the saved login", async () => {
        await projectEnvKey(`gateway-key-${String(record)}`, record);
        await writeStore({ oauth: { access_token: "fresh-at", expires_at: inOneHour() } });
        await expect(resolveCredential()).rejects.toMatchObject({ code: "GATEWAY_NEEDS_KEY" });
      });

      it("uses the project key when nothing is saved", async () => {
        await projectEnvKey(`gateway-only-${String(record)}`, record);
        expect(await resolveCredential()).toMatchObject({ key: `gateway-only-${String(record)}` });
      });
    });

    it("keeps the shell's key first over a saved login", async () => {
      process.env["HEYGEN_API_KEY"] = "shell-gateway-key";
      await projectEnvKey("ignored-project-key", undefined, "HYPERFRAMES_API_KEY");
      await writeStore({ oauth: { access_token: "fresh-at", expires_at: inOneHour() } });
      expect(await resolveCredential()).toEqual({
        type: "api_key",
        key: "shell-gateway-key",
        source: "env",
      });
    });
  });

  it("falls through to HYPERFRAMES_API_KEY", async () => {
    process.env["HYPERFRAMES_API_KEY"] = "alias-key";
    await writeStore({ api_key: "file-key" });
    const r = await resolveCredential();
    expect(r).toEqual({ type: "api_key", key: "alias-key", source: "env_alias" });
  });

  it("accepts host-managed OAuth without a credential file or a refresh token", async () => {
    process.env["HEYGEN_ACCESS_TOKEN"] = "host-token";
    expect(await resolveCredential()).toEqual({
      type: "oauth",
      access_token: "host-token",
      source: "env_oauth",
      refreshable: false,
    });
    expect(await fs.readdir(dir)).toEqual([]);
  });

  it("rejects an unsafe host token without exposing it", async () => {
    process.env["HEYGEN_ACCESS_TOKEN"] = "secret\r\nInjected: value";
    await expect(resolveCredential()).rejects.toMatchObject({ code: "INVALID_STORE" });
    await expect(resolveCredential()).rejects.not.toThrow("secret");
  });

  it("treats an empty host token as absent", async () => {
    process.env["HEYGEN_ACCESS_TOKEN"] = "";
    expect(await tryResolveCredential()).toBeNull();
  });

  it("returns file api_key when no env is set", async () => {
    await writeStore({ api_key: "file-key" });
    const r = await resolveCredential();
    expect(r.type).toBe("api_key");
    if (r.type === "api_key") {
      expect(r.key).toBe("file-key");
      expect(r.source).toBe("file_json");
    }
  });

  it("prefers fresh oauth over api_key", async () => {
    const future = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    await writeStore({
      api_key: "file-key",
      oauth: { access_token: "fresh-at", refresh_token: "rt", expires_at: future },
    });
    const r = await resolveCredential();
    expect(r.type).toBe("oauth");
    if (r.type === "oauth") {
      expect(r.access_token).toBe("fresh-at");
      // Fresh access_token does NOT need refresh, even with refresh_token present.
      expect(r.refreshable).toBe(false);
    }
  });

  it("oauth without expires_at is treated as fresh (refreshable=false)", async () => {
    await writeStore({
      oauth: { access_token: "at", refresh_token: "rt" },
    });
    const r = await resolveCredential();
    expect(r.type).toBe("oauth");
    if (r.type === "oauth") expect(r.refreshable).toBe(false);
  });

  it("marks expired-but-refreshable oauth as refreshable", async () => {
    const past = new Date(Date.now() - 60 * 60 * 1000).toISOString();
    await writeStore({
      oauth: { access_token: "stale-at", refresh_token: "rt", expires_at: past },
    });
    const r = await resolveCredential();
    expect(r.type).toBe("oauth");
    if (r.type === "oauth") expect(r.refreshable).toBe(true);
  });

  it("refuses an expired OAuth login without switching to the stored API wallet", async () => {
    const past = new Date(Date.now() - 60 * 60 * 1000).toISOString();
    await writeStore({
      api_key: "fallback",
      oauth: { access_token: "stale-at", expires_at: past },
    });
    await expect(resolveCredential()).rejects.toMatchObject({ code: "LOGIN_EXPIRED" });
  });

  it("requires a new login for an unbound or foreign OAuth credential", async () => {
    await writeUnboundStore({ api_key: "fallback", oauth: { access_token: "legacy" } });
    await expect(resolveCredential()).rejects.toMatchObject({ code: "LOGIN_EXPIRED" });
    await writeStore({ oauth: { access_token: "foreign", client_id: "shared-heygen-cli" } });
    await expect(resolveCredential()).rejects.toMatchObject({ code: "LOGIN_EXPIRED" });
  });

  it("reports an expired login with no refresh token as expired, not as never signed in", async () => {
    const past = new Date(Date.now() - 60 * 60 * 1000).toISOString();
    await writeStore({ oauth: { access_token: "stale-at", expires_at: past } });
    await expect(tryResolveCredential()).rejects.toSatisfy((err) => {
      return isAuthError(err) && (err as { code: string }).code === "LOGIN_EXPIRED";
    });
  });

  it("rejects HEYGEN_API_KEY containing CRLF (header-injection guard)", async () => {
    process.env["HEYGEN_API_KEY"] = "hg_x\r\nX-Evil: 1";
    await expect(resolveCredential()).rejects.toSatisfy((err) => {
      return isAuthError(err) && (err as { code: string }).code === "INVALID_STORE";
    });
  });

  it("throws ErrNotConfigured when nothing is configured", async () => {
    await expect(resolveCredential()).rejects.toSatisfy((err) => {
      return isAuthError(err) && (err as { code: string }).code === "NOT_CONFIGURED";
    });
  });

  it("identifies legacy plaintext file source", async () => {
    const path = join(dir, "credentials");
    await fs.writeFile(path, "hg_legacy_key", { mode: 0o600 });
    const r = await resolveCredential();
    expect(r.type).toBe("api_key");
    if (r.type === "api_key") {
      expect(r.key).toBe("hg_legacy_key");
      expect(r.source).toBe("file_legacy");
    }
  });

  it("tryResolveCredential returns null when not configured", async () => {
    expect(await tryResolveCredential()).toBeNull();
  });

  it("tryResolveCredential surfaces broken-file errors", async () => {
    const path = join(dir, "credentials");
    await fs.writeFile(path, "{not valid", { mode: 0o600 });
    await expect(tryResolveCredential()).rejects.toSatisfy((err) => isAuthError(err));
  });

  it("uses injected now() for expiry decisions", async () => {
    // expires_at is one hour ago in real time. Injecting `now` two
    // hours in the past makes the token appear fresh (still valid for
    // another hour), so the resolver should NOT mark it refreshable.
    const oneHourAgo = new Date(Date.now() - 60 * 60 * 1000).toISOString();
    await writeStore({
      oauth: { access_token: "at", refresh_token: "rt", expires_at: oneHourAgo },
    });
    const r = await resolveCredential({
      now: () => new Date(Date.now() - 2 * 60 * 60 * 1000),
    });
    expect(r.type).toBe("oauth");
    if (r.type === "oauth") {
      expect(r.access_token).toBe("at");
      expect(r.refreshable).toBe(false);
    }
  });
});

// The credential and the base it is sent to come from one answer, so a host app's key never reaches HeyGen's own API
// and a person's own sign-in never reaches a host app's gateway.
describe("auth/resolver with heygenApiBase", () => {
  let fixture: Awaited<ReturnType<typeof setupTempAuthEnv>>;
  beforeEach(async () => {
    fixture = await setupTempAuthEnv("hf-auth-base-");
    await writeStore({
      oauth: { access_token: "own-at", expires_at: new Date(Date.now() + 3_600_000).toISOString() },
    });
  });
  afterEach(async () => {
    vi.unstubAllGlobals();
    await fixture.restore();
  });

  /** Where a v3 media call goes, and with which credential header. */
  const sent = async () => {
    const calls: { url: string; headers: Headers }[] = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      calls.push({ url, headers: new Headers(init.headers) });
      return new Response(JSON.stringify({ data: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });
    const { ownVoices } = await import("../heygen/v3.js");
    await ownVoices(1);
    const [call] = calls;
    return {
      origin: new URL(call!.url).origin,
      key: call!.headers.get("x-api-key"),
      bearer: call!.headers.get("authorization"),
    };
  };

  it("with no env, sends the person's own sign-in to HeyGen", async () => {
    expect(heygenApiBase()).toEqual({ url: "https://api.heygen.com", gateway: false });
    expect(resolveCloudBaseUrl()).toBe("https://api.heygen.com");
    expect(await sent()).toEqual({
      origin: "https://api.heygen.com",
      key: null,
      bearer: "Bearer own-at",
    });
  });

  it("with only HEYGEN_API_URL, sends there (a dev API keeps the sign-in)", async () => {
    process.env["HEYGEN_API_URL"] = "https://api.dev.heygen.com/";
    process.env["HEYGEN_API_KEY"] = "shell-key";
    expect(heygenApiBase()).toEqual({ url: "https://api.dev.heygen.com", gateway: false });
    expect(await sent()).toEqual({
      origin: "https://api.dev.heygen.com",
      key: null,
      bearer: "Bearer own-at",
    });
  });

  it("with only HEYGEN_API_BASE and the host's key, sends that key to the gateway, never to HeyGen", async () => {
    process.env["HEYGEN_API_BASE"] = "http://127.0.0.1:4100/";
    process.env["HEYGEN_API_KEY"] = "host-key";
    expect(heygenApiBase()).toEqual({ url: "http://127.0.0.1:4100", gateway: true });
    expect(resolveCloudBaseUrl()).toBe("http://127.0.0.1:4100");
    expect(await resolveCredential()).toMatchObject({ type: "api_key", key: "host-key" });
    expect(await sent()).toEqual({
      origin: "http://127.0.0.1:4100",
      key: "host-key",
      bearer: null,
    });
  });

  it("with HEYGEN_API_BASE but no host key, keeps the sign-in on HeyGen, never on the gateway", async () => {
    process.env["HEYGEN_API_BASE"] = "http://127.0.0.1:4100";
    expect(heygenApiBase()).toEqual({ url: "https://api.heygen.com", gateway: false });
    expect(await sent()).toEqual({
      origin: "https://api.heygen.com",
      key: null,
      bearer: "Bearer own-at",
    });
  });

  it("with both, the host's gateway and key go together, whatever HEYGEN_API_URL names", async () => {
    process.env["HEYGEN_API_URL"] = "https://api.dev.heygen.com";
    process.env["HEYGEN_API_BASE"] = "https://gateway.example";
    process.env["HYPERFRAMES_API_KEY"] = "host-key";
    expect(heygenApiBase()).toEqual({ url: "https://gateway.example", gateway: true });
    expect(await sent()).toEqual({
      origin: "https://gateway.example",
      key: "host-key",
      bearer: null,
    });
    // A HeyGen host in HEYGEN_API_BASE is no gateway: HEYGEN_API_URL and the sign-in stay.
    process.env["HEYGEN_API_BASE"] = "https://api-canary.heygen.com";
    expect(heygenApiBase()).toEqual({ url: "https://api.dev.heygen.com", gateway: false });
    expect(buildAuthHeaders(await resolveCredential())).toMatchObject({
      authorization: "Bearer own-at",
    });
  });
});

describe("applyRefreshedOAuth", () => {
  const before = {
    type: "oauth" as const,
    access_token: "old-at",
    refresh_token: "old-rt",
    expires_at: new Date("2026-01-01T00:00:00Z"),
    scope: "old-scope",
    loginId: "login-1",
    storeGeneration: "epoch-1/write-1:aaaa",
    source: "file_json" as const,
    refreshable: true,
  };

  it("takes the committed reply's token, expiry, scope and generation", async () => {
    const { applyRefreshedOAuth } = await import("./resolver.js");
    expect(
      applyRefreshedOAuth(
        before,
        { access_token: "new-at", expires_at: "2026-02-01T00:00:00.000Z", scope: "new-scope" },
        "epoch-1/write-2:bbbb",
      ),
    ).toEqual({
      ...before,
      access_token: "new-at",
      expires_at: new Date("2026-02-01T00:00:00.000Z"),
      scope: "new-scope",
      storeGeneration: "epoch-1/write-2:bbbb",
      refreshable: false,
      grant: grantIdentity({
        access_token: "new-at",
        expires_at: "2026-02-01T00:00:00.000Z",
        scope: "new-scope",
      }),
    });
  });

  it("keeps the scope the reply leaves out and reports no expiry it did not give", async () => {
    const { applyRefreshedOAuth } = await import("./resolver.js");
    const after = applyRefreshedOAuth(before, { access_token: "new-at" }, undefined);
    expect(after.scope).toBe("old-scope");
    expect(after.expires_at).toBeUndefined();
    expect(after.refresh_token).toBe("old-rt");
    expect(after.storeGeneration).toBe("epoch-1/write-1:aaaa");
  });
});
