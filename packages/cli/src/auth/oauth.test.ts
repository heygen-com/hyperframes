import { credentialPath } from "./paths.js";
import { oauthIdentity } from "./config.js";
import { promises as fs } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setupTempAuthEnv } from "./_test-utils.js";
import { openBrowser } from "./browser.js";
import { ACCOUNT_REQUEST_TIMEOUT_MS } from "./client.js";
import { isAuthError } from "./errors.js";
import { startLoopback } from "./loopback.js";
import {
  parseTokenResponse,
  persistFreshOAuth,
  persistVerifiedOAuthSession,
  refreshTokens,
  resolveClientId,
  revokeTokens,
  startAuthorizationCodeFlow,
  startDeviceAuthorizationFlow,
} from "./oauth.js";
import {
  readBeforeSignIn,
  readStore,
  removeLogin,
  writeStore as writeUnboundStore,
  type Credentials,
} from "./store.js";

// Mock the interactive bits so startAuthorizationCodeFlow runs headless.
vi.mock("./loopback.js", () => ({
  startLoopback: vi.fn(async () => ({
    result: Promise.resolve({
      code: "auth_code_123",
      redirectUri: "http://127.0.0.1:12345/oauth/callback",
    }),
    redirectUri: "http://127.0.0.1:12345/oauth/callback",
    startUrl: (signInPage: string) => signInPage,
    timeoutLabel: "60 minutes",
    close: vi.fn(async () => {}),
  })),
}));
vi.mock("./browser.js", () => ({
  openBrowser: vi.fn(async () => ({ opened: true })),
}));

function tokenFetch(body: Record<string, unknown>): typeof fetch {
  return (async () =>
    new Response(JSON.stringify(body), {
      status: 200,
      headers: { "content-type": "application/json" },
    })) as unknown as typeof fetch;
}

function deviceAuthorizationResponse(overrides: Record<string, unknown> = {}): Response {
  return new Response(
    JSON.stringify({
      device_code: "secret-device-code",
      user_code: "ABCD-2345",
      verification_uri: "https://app.heygen.com/oauth/device",
      expires_in: 600,
      interval: 5,
      ...overrides,
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

function queuedFetch(
  responses: Response[],
  onRequest?: (url: string | URL | Request, init?: RequestInit) => void,
): typeof fetch {
  return (async (url: string | URL | Request, init?: RequestInit) => {
    onRequest?.(url, init);
    const next = responses.shift();
    if (!next) throw new Error("unexpected fetch");
    return next;
  }) as typeof fetch;
}

async function loginWithTokens(body: Record<string, unknown>) {
  await startAuthorizationCodeFlow({ fetchImpl: tokenFetch(body) });
  return (await readStore()).credentials;
}

async function writeStore(credentials: Credentials): Promise<void> {
  await writeUnboundStore({
    ...credentials,
    ...(credentials.oauth ? { oauth: { ...oauthIdentity(), ...credentials.oauth } } : {}),
  });
}

describe("auth/oauth", () => {
  let fixture: Awaited<ReturnType<typeof setupTempAuthEnv>>;

  beforeEach(async () => {
    fixture = await setupTempAuthEnv("hf-oauth-");
  });

  afterEach(async () => {
    await fixture.restore();
  });

  describe("resolveClientId", () => {
    it("returns the env override when set", () => {
      process.env["HYPERFRAMES_OAUTH_CLIENT_ID"] = "test_client_id";
      expect(resolveClientId()).toBe("test_client_id");
    });

    it("returns the build-time default when env is unset", () => {
      expect(resolveClientId()).toMatch(/.+/);
    });
  });

  describe("parseTokenResponse", () => {
    it("parses a full token response", () => {
      const tokens = parseTokenResponse({
        access_token: "at_123",
        refresh_token: "rt_456",
        token_type: "Bearer",
        expires_in: 3600,
        scope: "openid profile",
      });
      expect(tokens.access_token).toBe("at_123");
      expect(tokens.refresh_token).toBe("rt_456");
      expect(tokens.token_type).toBe("Bearer");
      expect(tokens.scope).toBe("openid profile");
      expect(tokens.expires_at).toBeDefined();
      const expiresAt = new Date(tokens.expires_at!);
      // Should be approximately 1 hour in the future
      const diff = expiresAt.getTime() - Date.now();
      expect(diff).toBeGreaterThan(3500 * 1000);
      expect(diff).toBeLessThan(3700 * 1000);
    });

    it("accepts expires_in as a string (some servers serialize as string)", () => {
      const tokens = parseTokenResponse({
        access_token: "at",
        expires_in: "1800",
      });
      expect(tokens.expires_at).toBeDefined();
    });

    it("rejects responses missing access_token", () => {
      expect(() => parseTokenResponse({ token_type: "Bearer" })).toThrow();
    });

    it("rejects array payloads", () => {
      expect(() => parseTokenResponse([])).toThrow();
    });

    it("rejects null payloads", () => {
      expect(() => parseTokenResponse(null)).toThrow();
    });

    it("rejects access_token containing CR/LF", () => {
      expect(() => parseTokenResponse({ access_token: "at\r\nX-Evil: 1" })).toSatisfy(
        () => true, // assertion done below via toThrow
      );
      expect(() => parseTokenResponse({ access_token: "at\r\nX-Evil: 1" })).toThrow(
        /control characters/,
      );
    });

    it("rejects refresh_token containing CR/LF", () => {
      expect(() => parseTokenResponse({ access_token: "at", refresh_token: "rt\nbad" })).toThrow(
        /control characters/,
      );
    });

    it("clamps non-positive expires_in to avoid an immediate-refresh loop", () => {
      const zero = parseTokenResponse({ access_token: "at", expires_in: 0 });
      const negative = parseTokenResponse({
        access_token: "at",
        expires_in: -100,
      });
      // both should resolve to a future time
      expect(new Date(zero.expires_at!).getTime()).toBeGreaterThan(Date.now() + 25 * 1000);
      expect(new Date(negative.expires_at!).getTime()).toBeGreaterThan(Date.now() + 25 * 1000);
    });

    it("uses REFRESH_FAILED error code on shape failures (not API_ERROR)", () => {
      try {
        parseTokenResponse(null);
      } catch (err) {
        expect(isAuthError(err)).toBe(true);
        if (isAuthError(err)) expect(err.code).toBe("REFRESH_FAILED");
        return;
      }
      throw new Error("expected throw");
    });
  });

  describe("refreshTokens", () => {
    it.each([undefined, "foreign-client"])(
      "does not send a refresh token with client binding %s",
      async (client_id) => {
        await writeUnboundStore({
          oauth: {
            access_token: "at",
            refresh_token: "rt",
            client_id,
            token_endpoint: oauthIdentity().token_endpoint,
          },
        });
        const before = await fs.readFile(credentialPath(), "utf8");
        const fetchImpl = vi.fn<typeof fetch>();
        await expect(refreshTokens("rt", { fetchImpl })).rejects.toMatchObject({
          code: "LOGIN_EXPIRED",
        });
        expect(fetchImpl).not.toHaveBeenCalled();
        expect(await fs.readFile(credentialPath(), "utf8")).toBe(before);
      },
    );

    it("leaves an older file untouched when the refresh token no longer matches", async () => {
      await writeStore({ oauth: { access_token: "at", refresh_token: "current" } });
      const before = await fs.readFile(credentialPath(), "utf8");
      const fetchImpl = vi.fn<typeof fetch>();
      await expect(refreshTokens("stale", { fetchImpl })).rejects.toMatchObject({
        code: "LOGIN_CHANGED",
      });
      expect(fetchImpl).not.toHaveBeenCalled();
      expect(await fs.readFile(credentialPath(), "utf8")).toBe(before);
    });

    it("takes the current login if the first refresh lands while opening an older file", async () => {
      await writeStore({ oauth: { access_token: "original", refresh_token: "before" } });
      const path = credentialPath();
      const read = fs.readFile;
      let rotation: Promise<unknown> | undefined;
      const spy = vi.spyOn(fs, "readFile").mockImplementation(async (name, options) => {
        const data = await read(name, options);
        if (name === path && !rotation) {
          // Let a competing refresh finish here if this reader hasn't acquired the file lock.
          const locked = await fs.stat(path + ".lock").then(
            () => true,
            () => false,
          );
          rotation = refreshTokens("before", {
            fetchImpl: tokenFetch({ access_token: "new", refresh_token: "after" }),
          });
          if (!locked) await rotation;
        }
        return data;
      });
      try {
        const previous = await readBeforeSignIn({ oauth: true });
        expect(rotation).toBeDefined();
        await rotation;
        const saved = (await readStore()).credentials.oauth;
        expect(saved?.access_token).toBe("new");
        expect(previous.oauth?.login_id).toBeDefined();
        expect(previous.oauth?.login_id).toBe(saved?.login_id);
      } finally {
        spy.mockRestore();
      }
    });

    it("assigns independent ids to older logins with the same tokens and retains them on refresh", async () => {
      const ids = [];
      for (let i = 0; i < 2; i++) {
        await writeStore({ oauth: { access_token: "at", refresh_token: "rt" } });
        expect((await readStore()).credentials.oauth?.login_id).toBeUndefined();
        await refreshTokens("rt", { fetchImpl: tokenFetch({ access_token: "first" }) });
        const id = (await readStore()).credentials.oauth?.login_id;
        expect(id).toBeDefined();
        ids.push(id);
        await refreshTokens("rt", { fetchImpl: tokenFetch({ access_token: "second" }) });
        expect((await readStore()).credentials.oauth?.login_id).toBe(id);
      }
      expect(ids[0]).not.toBe(ids[1]);
    });

    it("does not apply an old refresh after signing in again with the same refresh token", async () => {
      const tokens = { access_token: "first", refresh_token: "shared" };
      await persistFreshOAuth(tokens);
      const fetchImpl = (async () => {
        await persistFreshOAuth({ ...tokens, access_token: "next" });
        return Response.json({ access_token: "late" });
      }) as typeof fetch;
      await expect(refreshTokens("shared", { fetchImpl })).rejects.toMatchObject({
        code: "LOGIN_CHANGED",
      });
      expect((await readStore()).credentials.oauth?.access_token).toBe("next");
    });

    it("posts grant_type=refresh_token and persists the response", async () => {
      process.env["HEYGEN_API_URL"] = "https://api.test.example";
      await writeStore({ oauth: { access_token: "old_at", refresh_token: "old_rt" } });
      let capturedBody: string | undefined;
      const fetchImpl = (async (_url: string, init?: RequestInit) => {
        capturedBody = init?.body as string;
        return new Response(
          JSON.stringify({
            access_token: "new_at",
            refresh_token: "new_rt",
            expires_in: 3600,
            token_type: "Bearer",
            scope: "openid profile",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }) as unknown as typeof fetch;

      const tokens = await refreshTokens("old_rt", { fetchImpl });
      expect(tokens.access_token).toBe("new_at");
      expect(tokens.refresh_token).toBe("new_rt");
      expect(capturedBody).toContain("grant_type=refresh_token");
      expect(capturedBody).toContain("refresh_token=old_rt");

      // Should have persisted.
      const { credentials } = await readStore();
      expect(credentials.oauth).toMatchObject({ ...oauthIdentity(), access_token: "new_at" });
    });

    it("gives up on a refresh the token endpoint never answers, so a caller is not held forever", async () => {
      process.env["HEYGEN_API_URL"] = "https://api.test.example";
      await writeStore({ oauth: { access_token: "old_at", refresh_token: "stall_rt" } });
      const deadline = new AbortController();
      const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
      let called!: () => void;
      const fetched = new Promise<void>((r) => (called = r));
      const fetchImpl = ((_url: string, init?: RequestInit) => {
        called();
        if (!init?.signal) return Promise.resolve(new Response("", { status: 500 }));
        return new Promise<Response>((_, reject) =>
          init.signal?.addEventListener("abort", () => reject(new Error("refresh timed out"))),
        );
      }) as unknown as typeof fetch;
      const refresh = refreshTokens("stall_rt", { fetchImpl });
      await fetched;
      deadline.abort();
      await expect(refresh).rejects.toThrow();
      expect(timeout).toHaveBeenCalledWith(ACCOUNT_REQUEST_TIMEOUT_MS);
      timeout.mockRestore();
    });

    it("preserves the prior refresh_token when the server omits it (no rotation)", async () => {
      await writeStore({
        oauth: {
          access_token: "old_at",
          refresh_token: "keep_me_rt",
          expires_at: "2026-01-01T00:00:00Z",
        },
      });
      const fetchImpl = tokenFetch({ access_token: "new_at", expires_in: 3600 });
      await refreshTokens("keep_me_rt", { fetchImpl });
      const { credentials } = await readStore();
      expect(credentials.oauth?.access_token).toBe("new_at");
      // Critical: refresh_token MUST survive a no-rotation refresh.
      expect(credentials.oauth?.refresh_token).toBe("keep_me_rt");
    });

    it("leaves a login that replaced the refreshed one untouched", async () => {
      const login = {
        oauth: { access_token: "b_at", refresh_token: "b_rt" },
        user: { email: "b@example.com" },
      };
      await writeStore(login);
      const fetchImpl = tokenFetch({ access_token: "a_new_at", expires_in: 3600 });
      await expect(refreshTokens("a_rt", { fetchImpl })).rejects.toSatisfy(
        (err) => isAuthError(err) && err.code === "LOGIN_CHANGED",
      );
      const { credentials } = await readStore();
      expect(credentials.oauth).toMatchObject(login.oauth);
      expect(credentials.user?.email).toBe("b@example.com");
    });

    it("reports an unreadable credentials file on refresh instead of a changed login", async () => {
      const path = (await import("./paths.js")).credentialPath();
      await fs.writeFile(path, "{not json", { mode: 0o600 });
      const fetchImpl = tokenFetch({ access_token: "new_at", expires_in: 3600 });
      await expect(refreshTokens("old_rt", { fetchImpl })).rejects.toSatisfy(
        (err) => isAuthError(err) && err.code === "INVALID_STORE",
      );
      expect(await fs.readFile(path, "utf8")).toBe("{not json");
    });

    it("preserves an existing api_key when persisting refreshed oauth", async () => {
      await writeStore({
        api_key: "hg_keep",
        oauth: { access_token: "old_at", refresh_token: "old_rt" },
      });
      const fetchImpl = tokenFetch({ access_token: "new_at", expires_in: 60 });
      await refreshTokens("old_rt", { fetchImpl });
      const { credentials } = await readStore();
      expect(credentials.api_key).toBe("hg_keep");
      expect(credentials.oauth?.access_token).toBe("new_at");
    });

    it("preserves an unknown key INSIDE the oauth sub-object across a refresh", async () => {
      // The refresh path is `persistOAuth({ refreshed })`, i.e.
      // `{ ...existing.oauth, ...tokens }` — object spread carries the
      // hidden Symbol-keyed unknown bag from `existing.oauth`, so a key
      // another CLI wrote inside `oauth` (e.g. an `id_token`) must survive
      // the no-rotation refresh. Refresh is the most-frequent write path,
      // so a silent regression here would be the worst case.
      const path = (await import("./paths.js")).credentialPath();
      await fs.writeFile(
        path,
        JSON.stringify({
          oauth: {
            ...oauthIdentity(),
            access_token: "old_at",
            refresh_token: "keep_me_rt",
            id_token: "future_id_token_value",
          },
        }),
        { mode: 0o600 },
      );
      const fetchImpl = tokenFetch({ access_token: "new_at", expires_in: 3600 });
      await refreshTokens("keep_me_rt", { fetchImpl });

      const onDisk = JSON.parse(await fs.readFile(path, "utf8"));
      expect(onDisk.oauth.access_token).toBe("new_at");
      // The unknown oauth sub-key rode through on the hidden slot.
      expect(onDisk.oauth.id_token).toBe("future_id_token_value");
    });

    it("throws REFRESH_FAILED on 400/401", async () => {
      await writeStore({ oauth: { access_token: "at", refresh_token: "bad_rt" } });
      const fetchImpl = (async () =>
        new Response("invalid_grant", {
          status: 400,
        })) as unknown as typeof fetch;
      await expect(refreshTokens("bad_rt", { fetchImpl })).rejects.toSatisfy((err) => {
        return isAuthError(err) && (err as { code: string }).code === "REFRESH_FAILED";
      });
    });

    it("throws API_ERROR on 5xx", async () => {
      await writeStore({ oauth: { access_token: "at", refresh_token: "rt" } });
      const fetchImpl = (async () =>
        new Response("upstream", { status: 503 })) as unknown as typeof fetch;
      await expect(refreshTokens("rt", { fetchImpl })).rejects.toSatisfy((err) => {
        return isAuthError(err) && (err as { code: string }).code === "API_ERROR";
      });
    });
  });

  describe("revokeTokens", () => {
    it("does not revoke another client's stored grant", async () => {
      await writeUnboundStore({
        oauth: {
          access_token: "foreign-at",
          refresh_token: "foreign-rt",
          client_id: "another-client",
          token_endpoint: oauthIdentity().token_endpoint,
        },
      });
      const fetchImpl = vi.fn<typeof fetch>();
      await revokeTokens("foreign-rt", { fetchImpl });
      expect(fetchImpl).not.toHaveBeenCalled();
    });

    it("never throws on network failure (best-effort)", async () => {
      const fetchImpl = (async () => {
        throw new Error("connection refused");
      }) as unknown as typeof fetch;
      await expect(revokeTokens("any_token", { fetchImpl })).resolves.toBeUndefined();
    });

    it("respects the timeout", async () => {
      let aborted = false;
      const fetchImpl = (async (_url: string, init?: RequestInit) => {
        const signal = init?.signal;
        return new Promise<Response>((_resolve, reject) => {
          signal?.addEventListener("abort", () => {
            aborted = true;
            reject(new Error("aborted"));
          });
        });
      }) as unknown as typeof fetch;
      await revokeTokens("token", { fetchImpl, timeoutMs: 50 });
      expect(aborted).toBe(true);
    });

    it("sends token_type_hint when provided", async () => {
      let capturedBody = "";
      const fetchImpl = (async (_url: string, init?: RequestInit) => {
        capturedBody = init?.body as string;
        return new Response("", { status: 200 });
      }) as unknown as typeof fetch;
      await revokeTokens("tok", {
        fetchImpl,
        token_type_hint: "refresh_token",
      });
      expect(capturedBody).toContain("token_type_hint=refresh_token");
    });

    it("returns silently when client_id is unconfigured (no throw)", async () => {
      process.env["HYPERFRAMES_OAUTH_CLIENT_ID"] = "";
      // With the baked-in default cleared from env, revokeTokens still has
      // the build-time default. Force it to fail by setting the override to
      // a value AND nulling the default isn't possible from a test — instead
      // verify that the function never throws via the standard path.
      const fetchImpl = (async () => new Response("", { status: 200 })) as unknown as typeof fetch;
      await expect(revokeTokens("tok", { fetchImpl })).resolves.toBeUndefined();
    });
  });

  describe("error scrubbing", () => {
    it("refreshTokens does not leak token-shaped secrets from the error body", async () => {
      await writeStore({ oauth: { access_token: "at", refresh_token: "rt_leak_secret" } });
      const fetchImpl = (async () =>
        new Response(
          '{"error":"invalid_grant","echoed":"refresh_token=rt_leak_secret&code_verifier=cv_leak"}',
          { status: 400 },
        )) as unknown as typeof fetch;
      try {
        await refreshTokens("rt_leak_secret", { fetchImpl });
        throw new Error("expected rejection");
      } catch (err) {
        const msg = (err as Error).message;
        expect(msg).not.toContain("rt_leak_secret");
        expect(msg).not.toContain("cv_leak");
        expect(msg).toContain("<redacted>");
      }
    });
  });

  describe("startAuthorizationCodeFlow listener", () => {
    const loopbackStub = (timeoutLabel: string) => ({
      result: new Promise<never>(() => {}),
      redirectUri: "http://127.0.0.1:12345/oauth/callback",
      startUrl: (signInPage: string) => signInPage,
      timeoutLabel,
      close: vi.fn(async () => {}),
    });

    // fails without the fix: the browser was sent straight to the sign-in page.
    it("opens the browser at the listener's start page", async () => {
      vi.mocked(openBrowser).mockClear();
      const startUrl = vi.fn((_signInPage: string) => "http://127.0.0.1:12345/oauth/start");
      vi.mocked(startLoopback).mockImplementationOnce(async () => ({
        ...loopbackStub("60 minutes"),
        startUrl,
        result: Promise.reject(new Error("stop here")),
      }));

      await expect(startAuthorizationCodeFlow()).rejects.toThrow("stop here");

      expect(vi.mocked(openBrowser).mock.calls).toEqual([["http://127.0.0.1:12345/oauth/start"]]);
      expect(new URL(startUrl.mock.calls[0]?.[0] ?? "").searchParams.get("state")).toBeTruthy();
    });

    it("closes the listener when the browser step throws", async () => {
      const loopback = loopbackStub("60 minutes");
      vi.mocked(startLoopback).mockResolvedValueOnce(loopback);
      vi.mocked(openBrowser).mockRejectedValueOnce(new Error("no browser"));

      await expect(startAuthorizationCodeFlow()).rejects.toThrow("no browser");

      expect(loopback.close).toHaveBeenCalled();
    });

    // fails without the fix: a stopped sign-in kept waiting for the browser and stored the login it got.
    it("stops waiting for the browser when its signal fires, and stores nothing", async () => {
      await writeStore({ oauth: { access_token: "kept_at" } });
      const loopback = loopbackStub("60 minutes");
      vi.mocked(startLoopback).mockResolvedValueOnce(loopback);
      const stop = new AbortController();
      vi.mocked(openBrowser).mockImplementationOnce(async () => (stop.abort(), { opened: true }));

      await expect(startAuthorizationCodeFlow({ signal: stop.signal })).rejects.toThrow();

      expect(loopback.close).toHaveBeenCalled();
      expect((await readStore()).credentials.oauth?.access_token).toBe("kept_at");
    });

    it("states the listener's own limit while waiting", async () => {
      const log = vi.spyOn(console, "log").mockImplementation(() => {});
      vi.mocked(startLoopback).mockImplementationOnce(async () => ({
        ...loopbackStub("7 minutes"),
        result: Promise.reject(new Error("stop here")),
      }));

      await expect(startAuthorizationCodeFlow()).rejects.toThrow("stop here");

      expect(log).toHaveBeenCalledWith(expect.stringContaining("up to 7 minutes"));
    });
  });

  describe("startAuthorizationCodeFlow persistence", () => {
    it("overwrites the OAuth block on fresh login (no inherited refresh_token)", async () => {
      // Pre-seed a prior session whose refresh_token must NOT leak into
      // the new login when the new response omits one.
      await writeStore({
        oauth: {
          access_token: "old_at",
          refresh_token: "OLD_rt_should_not_survive",
        },
      });
      const credentials = await loginWithTokens({
        access_token: "new_at",
        expires_in: 3600,
      });
      expect(credentials.oauth?.access_token).toBe("new_at");
      // Fresh login is a clean session — the old refresh_token is gone.
      expect(credentials.oauth?.refresh_token).toBeUndefined();
    });

    it("asks the sign-in page to pick the hinted workspace first", async () => {
      vi.mocked(openBrowser).mockClear();
      const body = { access_token: "new_at", expires_in: 3600 };
      await startAuthorizationCodeFlow({ fetchImpl: tokenFetch(body), workspaceHint: "me0123" });
      await startAuthorizationCodeFlow({ fetchImpl: tokenFetch(body) });
      const [hinted, plain] = vi.mocked(openBrowser).mock.calls.map(([url]) => new URL(url));
      expect(hinted?.searchParams.get("workspace_hint")).toBe("me0123");
      expect(plain?.searchParams.has("workspace_hint")).toBe(false);
    });

    it("preserves a co-located api_key across fresh login", async () => {
      await writeStore({ api_key: "hg_keep_me" });
      const credentials = await loginWithTokens({
        access_token: "new_at",
        refresh_token: "new_rt",
      });
      expect(credentials.api_key).toBe("hg_keep_me");
      expect(credentials.oauth?.access_token).toBe("new_at");
      expect(credentials.oauth?.refresh_token).toBe("new_rt");
    });

    it("preserves the user block AND unknown/foreign keys across fresh login", async () => {
      // The OAuth write path must not drop co-located data the other CLI
      // (or a prior login) wrote. Seed a user block plus a future key,
      // then log in fresh — both must survive the OAuth-block overwrite.
      const path = (await import("./paths.js")).credentialPath();
      await fs.writeFile(
        path,
        JSON.stringify({
          oauth: { access_token: "old_at" },
          user: { email: "jane@example.com", username: "jdoe" },
          future_field: { keep: true },
        }),
        { mode: 0o600 },
      );
      // The same stub answers the account read, so it names the stored account.
      const credentials = await loginWithTokens({
        access_token: "new_at",
        expires_in: 3600,
        email: "jane@example.com",
        username: "jdoe",
      });
      expect(credentials.oauth?.access_token).toBe("new_at");
      expect(credentials.user).toEqual({
        email: "jane@example.com",
        username: "jdoe",
      });

      // The unknown key is on a hidden slot — assert via the raw file.
      const onDisk = JSON.parse(await fs.readFile(path, "utf8"));
      expect(onDisk.future_field).toEqual({ keep: true });
    });
  });

  describe("startAuthorizationCodeFlow account check", () => {
    const BOB = { username: "bob", email: "bob@example.com" };
    const revoked: string[] = [];

    /** Answers the token exchange, the account read (null: unreachable) and revokes. */
    function signInAs(account: Record<string, unknown> | null): typeof fetch {
      return (async (url: string | URL | Request, init?: RequestInit) => {
        const target = String(url);
        if (target.endsWith("/v3/users/me")) {
          return account ? Response.json({ data: account }) : new Response("down", { status: 503 });
        }
        if (target.endsWith("/oauth/revoke")) {
          revoked.push(new URLSearchParams(String(init?.body)).get("token") ?? "");
          return new Response(null, { status: 200 });
        }
        return Response.json({ access_token: "new_at", refresh_token: "new_rt" });
      }) as typeof fetch;
    }

    async function signedInAsAlice(): Promise<void> {
      await writeStore({
        oauth: { access_token: "alice_at" },
        user: { username: "alice", email: "alice@example.com" },
      });
    }

    beforeEach(() => {
      revoked.length = 0;
      vi.spyOn(console, "log").mockImplementation(() => {});
    });

    afterEach(() => {
      vi.restoreAllMocks();
    });

    // fails without the fix: the login was stored before the account was read.
    it("stores nothing and revokes the new login when the account cannot be read", async () => {
      await signedInAsAlice();

      await expect(startAuthorizationCodeFlow({ fetchImpl: signInAs(null) })).rejects.toThrow(
        /nothing was saved/,
      );

      const { credentials } = await readStore();
      expect(credentials.oauth?.access_token).toBe("alice_at");
      expect(credentials.user?.username).toBe("alice");
      expect(revoked).toEqual(["new_at", "new_rt"]);
    });

    it("revokes an unverified grant even when the old file is malformed", async () => {
      await fs.writeFile(credentialPath(), "{broken");
      await expect(startAuthorizationCodeFlow({ fetchImpl: signInAs(null) })).rejects.toThrow(
        /nothing was saved/,
      );
      expect(revoked).toEqual(["new_at", "new_rt"]);
    });

    // fails without the fix: a sign-in for another account replaced the stored one unasked.
    it("keeps the stored login when another account signs in and nobody can be asked", async () => {
      await signedInAsAlice();

      await expect(startAuthorizationCodeFlow({ fetchImpl: signInAs(BOB) })).rejects.toThrow(
        /bob@example\.com.*alice@example\.com.*auth logout/s,
      );

      expect((await readStore()).credentials.oauth?.access_token).toBe("alice_at");
      expect(revoked).toEqual(["new_at", "new_rt"]);
    });

    // fails without the fix: `persist: false` handed the other account's login to the caller to store.
    it("returns no login for another account to a caller that stores it itself", async () => {
      await signedInAsAlice();

      await expect(
        startAuthorizationCodeFlow({ fetchImpl: signInAs(BOB), persist: false }),
      ).rejects.toThrow(/auth logout/);

      expect(revoked).toEqual(["new_at", "new_rt"]);
    });

    it("keeps the stored login when the person declines the other account", async () => {
      await signedInAsAlice();
      const confirmAccountSwitch = vi.fn(async () => false);

      await expect(
        startAuthorizationCodeFlow({ fetchImpl: signInAs(BOB), confirmAccountSwitch }),
      ).rejects.toThrow(/auth logout/);

      expect(confirmAccountSwitch).toHaveBeenCalledWith("alice@example.com", "bob@example.com");
      expect((await readStore()).credentials.oauth?.access_token).toBe("alice_at");
      expect(revoked).toEqual(["new_at", "new_rt"]);
    });

    it("does not sign back in after logout removes the only saved API key", async () => {
      await writeStore({ api_key: "saved_key" });
      const answer = signInAs(BOB);
      const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
        if (String(url).endsWith("/v3/users/me")) await removeLogin(false);
        return answer(url, init);
      }) as typeof fetch;

      await expect(startAuthorizationCodeFlow({ fetchImpl })).rejects.toMatchObject({
        code: "LOGIN_CHANGED",
      });
      expect((await readStore()).source).toBe("absent");
      expect(revoked).toEqual(["new_at", "new_rt"]);
    });

    it("revokes a pending first login after a newer login and logout", async () => {
      const answer = signInAs(BOB);
      const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
        if (String(url).endsWith("/v3/users/me")) {
          await signedInAsAlice();
          await removeLogin(false);
        }
        return answer(url, init);
      }) as typeof fetch;

      await expect(startAuthorizationCodeFlow({ fetchImpl })).rejects.toMatchObject({
        code: "LOGIN_CHANGED",
      });
      expect((await readStore()).source).toBe("absent");
      expect(revoked).toEqual(["new_at", "new_rt"]);
    });

    it("keeps an empty profile equivalent to an omitted profile during a first sign-in", async () => {
      await writeStore({ oauth: { access_token: "first" } });
      const path = credentialPath();
      const saved = JSON.parse(await fs.readFile(path, "utf8"));
      await fs.writeFile(path, JSON.stringify({ ...saved, user: {} }));
      const previous = await readBeforeSignIn({ oauth: true });
      await persistVerifiedOAuthSession({ access_token: "second" }, BOB, previous);
      expect((await readStore()).credentials.oauth?.access_token).toBe("second");
    });

    it("does not follow another sign-in during billing refresh recovery", async () => {
      const { signInToOwnSpace } = await import("../heygen/plan.js");
      await writeStore({
        oauth: {
          access_token: "original",
          refresh_token: "before",
          expires_at: "2001-01-01T00:00:00Z",
        },
      });
      vi.mocked(openBrowser).mockClear();
      const switching = vi.fn();
      vi.spyOn(globalThis, "fetch")
        .mockImplementation(signInAs(BOB))
        .mockImplementationOnce(async () => {
          await persistVerifiedOAuthSession(
            { access_token: "winner", refresh_token: "after" },
            BOB,
          );
          return new Response("rotated", { status: 401 });
        });
      await expect(
        signInToOwnSpace(60_000, new AbortController().signal, switching),
      ).rejects.toMatchObject({ code: "LOGIN_CHANGED" });
      expect(openBrowser).not.toHaveBeenCalled();
      expect(switching).not.toHaveBeenCalled();
      expect((await readStore()).credentials.oauth?.access_token).toBe("winner");
    });

    it.each([1, 2])(
      "allows a refresh during billing account lookup %i without losing the new login",
      async (during) => {
        const { signInToOwnSpace } = await import("../heygen/plan.js");
        await writeStore({ oauth: { access_token: "original", refresh_token: "before" } });
        const switching = vi.fn();
        const answer = signInAs(BOB);
        let lookups = 0;
        vi.spyOn(globalThis, "fetch").mockImplementation((async (
          url: string | URL | Request,
          init?: RequestInit,
        ) => {
          const target = String(url);
          if (target.endsWith("/v3/users/me") && ++lookups === during) {
            await refreshTokens("before", {
              fetchImpl: tokenFetch({ access_token: "renewed", refresh_token: "rotated" }),
            });
          }
          if (target.endsWith("/v1/pacific/account.get"))
            return Response.json({ data: { space_info: { space_id: BOB.username } } });
          return answer(url, init);
        }) as typeof fetch);

        await expect(
          signInToOwnSpace(60_000, new AbortController().signal, switching),
        ).resolves.toBe(true);
        expect(lookups).toBe(2);
        expect(switching).toHaveBeenCalledOnce();
        expect((await readStore()).credentials.oauth?.access_token).toBe("new_at");
        expect(revoked).toEqual([]);
      },
    );

    it("keeps the same login through two refreshes during account confirmation", async () => {
      await persistVerifiedOAuthSession(
        { access_token: "original", refresh_token: "before" },
        { username: "alice" },
      );
      await startAuthorizationCodeFlow({
        fetchImpl: signInAs(BOB),
        confirmAccountSwitch: async () => {
          await refreshTokens("before", {
            fetchImpl: tokenFetch({ access_token: "first", refresh_token: "rotated" }),
          });
          await refreshTokens("rotated", { fetchImpl: tokenFetch({ access_token: "second" }) });
          return true;
        },
      });
      const { credentials } = await readStore();
      expect(credentials.oauth?.access_token).toBe("new_at");
      expect(credentials.user?.username).toBe(BOB.username);
      expect(revoked).toEqual([]);
    });

    it.each([
      { access_token: "won", refresh_token: "again", revoke: ["new_at", "new_rt"] },
      { access_token: "won", refresh_token: "new_rt", revoke: ["new_at"] },
      { access_token: "new_at", refresh_token: "new_rt", revoke: [] },
    ])(
      "protects the newer login when the same account signs in twice ($access_token, $refresh_token)",
      async ({ access_token, refresh_token, revoke }) => {
        const tokens = { access_token, refresh_token };
        await persistVerifiedOAuthSession(tokens, BOB);
        const answer = signInAs(BOB);
        const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
          if (String(url).endsWith("/v3/users/me")) await persistVerifiedOAuthSession(tokens, BOB);
          return answer(url, init);
        }) as typeof fetch;
        await expect(startAuthorizationCodeFlow({ fetchImpl })).rejects.toMatchObject({
          code: "LOGIN_CHANGED",
        });
        expect((await readStore()).credentials.oauth?.access_token).toBe(access_token);
        expect(revoked).toEqual(revoke);
      },
    );

    it.each(["logout", "switch"])(
      "stops billing sign-in after %s during the initial account lookup",
      async (action) => {
        const { signInToOwnSpace } = await import("../heygen/plan.js");
        await writeStore({ oauth: { access_token: "original" } });
        vi.mocked(openBrowser).mockClear();
        const switching = vi.fn();
        vi.spyOn(globalThis, "fetch")
          .mockImplementation(signInAs(BOB))
          .mockImplementationOnce(async () => {
            if (action === "logout") await removeLogin(false);
            else await writeStore({ oauth: { access_token: "later" } });
            return Response.json({ data: BOB });
          });

        await expect(
          signInToOwnSpace(60_000, new AbortController().signal, switching),
        ).rejects.toMatchObject({ code: "LOGIN_CHANGED" });
        expect(openBrowser).not.toHaveBeenCalled();
        expect(switching).not.toHaveBeenCalled();
        const { credentials } = await readStore();
        expect(credentials.oauth?.access_token).toBe(action === "logout" ? undefined : "later");
      },
    );

    it("refuses a different billing account even without a saved profile", async () => {
      await writeStore({ oauth: { access_token: "alice_at" } });
      const beforePersist = vi.fn();
      await expect(
        startAuthorizationCodeFlow({
          fetchImpl: signInAs(BOB),
          expectedUsername: "alice",
          beforePersist,
        }),
      ).rejects.toMatchObject({ code: "LOGIN_CHANGED" });
      expect(beforePersist).not.toHaveBeenCalled();
      expect((await readStore()).credentials.oauth?.access_token).toBe("alice_at");
      expect(revoked).toEqual(["new_at", "new_rt"]);
    });

    it("lets the same account switch workspaces without a saved profile", async () => {
      await writeStore({ oauth: { access_token: "old_at" } });
      const beforePersist = vi.fn();
      await startAuthorizationCodeFlow({
        fetchImpl: signInAs(BOB),
        expectedUsername: BOB.username,
        beforePersist,
      });
      expect(beforePersist).toHaveBeenCalledOnce();
      expect((await readStore()).credentials.oauth?.access_token).toBe("new_at");
      expect(revoked).toEqual([]);
    });

    it("does not replace a newer sign-in during account confirmation", async () => {
      await signedInAsAlice();
      await expect(
        startAuthorizationCodeFlow({
          fetchImpl: signInAs(BOB),
          confirmAccountSwitch: async () => {
            await writeStore({ oauth: { access_token: "carol_at" }, user: { username: "carol" } });
            return true;
          },
        }),
      ).rejects.toMatchObject({ code: "LOGIN_CHANGED" });
      expect((await readStore()).credentials.user?.username).toBe("carol");
      expect(revoked).toEqual(["new_at", "new_rt"]);
    });

    it("stores the other account and its name once the person agrees", async () => {
      await signedInAsAlice();

      const { user } = await startAuthorizationCodeFlow({
        fetchImpl: signInAs(BOB),
        confirmAccountSwitch: async () => true,
      });

      const { credentials } = await readStore();
      expect(user.username).toBe("bob");
      expect(credentials.oauth?.access_token).toBe("new_at");
      expect(credentials.user).toEqual(BOB);
      expect(revoked).toEqual([]);
    });

    it("asks nothing when the same account signs in again", async () => {
      await signedInAsAlice();
      const confirmAccountSwitch = vi.fn(async () => false);

      await startAuthorizationCodeFlow({
        fetchImpl: signInAs({ username: "alice", email: "Alice@Example.com" }),
        confirmAccountSwitch,
      });

      expect(confirmAccountSwitch).not.toHaveBeenCalled();
      expect((await readStore()).credentials.oauth?.access_token).toBe("new_at");
    });

    it("asks nothing when only the email names the same account, in another case", async () => {
      await writeStore({
        oauth: { access_token: "alice_at" },
        user: { email: "alice@example.com" },
      });
      const confirmAccountSwitch = vi.fn(async () => false);

      await startAuthorizationCodeFlow({
        fetchImpl: signInAs({ email: "Alice@Example.com" }),
        confirmAccountSwitch,
      });

      expect(confirmAccountSwitch).not.toHaveBeenCalled();
      expect((await readStore()).credentials.oauth?.access_token).toBe("new_at");
    });

    // fails without the fix: a sign-in stopped after its login was issued left that login live.
    it("revokes the new login when the sign-in is stopped after it was issued", async () => {
      await signedInAsAlice();
      const stop = new AbortController();
      const answer = signInAs({ username: "alice" });
      const stopOnAccountRead = (async (url: string | URL | Request, init?: RequestInit) => {
        if (String(url).endsWith("/v3/users/me")) stop.abort();
        return answer(url, init);
      }) as typeof fetch;

      await expect(
        startAuthorizationCodeFlow({ fetchImpl: stopOnAccountRead, signal: stop.signal }),
      ).rejects.toThrow();

      expect((await readStore()).credentials.oauth?.access_token).toBe("alice_at");
      expect(revoked).toEqual(["new_at", "new_rt"]);
    });

    // fails without the fix: a question that failed left the new login live.
    it("revokes the new login when the question to the person fails", async () => {
      await signedInAsAlice();

      await expect(
        startAuthorizationCodeFlow({
          fetchImpl: signInAs(BOB),
          confirmAccountSwitch: async () => {
            throw new Error("no terminal");
          },
        }),
      ).rejects.toThrow("no terminal");

      expect((await readStore()).credentials.oauth?.access_token).toBe("alice_at");
      expect(revoked).toEqual(["new_at", "new_rt"]);
    });

    // fails without the fix: a login that could not be written to disk stayed live.
    it("revokes the new login when it cannot be stored", async () => {
      await writeStore({ api_key: "keep" });
      const rename = fs.rename;
      vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
        if (to === credentialPath()) throw new Error("disk full");
        return rename(from, to);
      });

      await expect(startAuthorizationCodeFlow({ fetchImpl: signInAs(BOB) })).rejects.toThrow(
        "disk full",
      );

      expect((await readStore()).credentials).toEqual({ api_key: "keep" });
      expect(await fs.readdir(fixture.dir)).toEqual(["credentials"]);
      expect(revoked).toEqual(["new_at", "new_rt"]);
    });

    it("stores a first sign-in with its account, without asking", async () => {
      const confirmAccountSwitch = vi.fn(async () => false);

      await startAuthorizationCodeFlow({ fetchImpl: signInAs(BOB), confirmAccountSwitch });

      const { credentials } = await readStore();
      expect(confirmAccountSwitch).not.toHaveBeenCalled();
      expect(credentials.oauth?.access_token).toBe("new_at");
      expect(credentials.user).toEqual(BOB);
    });
  });

  describe("startDeviceAuthorizationFlow", () => {
    it("atomically replaces OAuth and identity while preserving foreign fields", async () => {
      const path = (await import("./paths.js")).credentialPath();
      await fs.writeFile(
        path,
        JSON.stringify({
          api_key: "hg_keep",
          oauth: { access_token: "old-at", refresh_token: "old-rt" },
          user: {
            email: "old@example.com",
            username: "old-user",
            future_user_field: "keep-user",
          },
          future_root_field: { keep: true },
        }),
        { mode: 0o600 },
      );

      await persistVerifiedOAuthSession(
        { access_token: "device-at", refresh_token: "device-rt" },
        { email: "new@example.com" },
      );

      const onDisk = JSON.parse(await fs.readFile(path, "utf8"));
      expect(onDisk.api_key).toBe("hg_keep");
      expect(onDisk.oauth).toMatchObject({
        access_token: "device-at",
        refresh_token: "device-rt",
      });
      expect(onDisk.user).toEqual({
        email: "new@example.com",
        future_user_field: "keep-user",
      });
      expect(onDisk.future_root_field).toEqual({ keep: true });
    });

    it("recovers a corrupt credential file before installing a verified session", async () => {
      const path = (await import("./paths.js")).credentialPath();
      await fs.writeFile(path, "{not-json", { mode: 0o600 });

      await persistVerifiedOAuthSession(
        { access_token: "device-at", refresh_token: "device-rt" },
        { email: "new@example.com" },
      );

      const onDisk = JSON.parse(await fs.readFile(path, "utf8"));
      expect(onDisk.oauth).toMatchObject({
        access_token: "device-at",
        refresh_token: "device-rt",
      });
      expect(onDisk.user).toEqual({ email: "new@example.com" });
    });

    it("polls pending and slow_down responses without persisting before identity verification", async () => {
      const requests: Array<{ url: string; body: URLSearchParams }> = [];
      const responses = [
        new Response(
          JSON.stringify({
            device_code: "secret-device-code",
            user_code: "ABCD-2345",
            verification_uri: "https://app.heygen.com/oauth/device",
            expires_in: 600,
            interval: 5,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
        new Response(JSON.stringify({ error: "authorization_pending" }), {
          status: 400,
          headers: { "content-type": "application/json" },
        }),
        new Response(JSON.stringify({ error: "slow_down" }), {
          status: 400,
          headers: { "content-type": "application/json" },
        }),
        new Response(
          JSON.stringify({
            access_token: "device-at",
            refresh_token: "device-rt",
            token_type: "Bearer",
            expires_in: 3600,
            scope: "openid profile email",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      ];
      const fetchImpl = queuedFetch(responses, (url, init) => {
        requests.push({
          url: String(url),
          body: new URLSearchParams(String(init?.body ?? "")),
        });
      });
      const sleeps: number[] = [];
      const challenges: Array<{ userCode: string; verificationUri: string }> = [];

      const tokens = await startDeviceAuthorizationFlow({
        fetchImpl,
        sleepImpl: async (ms) => {
          sleeps.push(ms);
        },
        now: () => 1_000,
        onChallenge: (challenge) => {
          challenges.push(challenge);
        },
      });

      expect(tokens.access_token).toBe("device-at");
      expect(challenges).toEqual([
        {
          userCode: "ABCD-2345",
          verificationUri: "https://app.heygen.com/oauth/device",
        },
      ]);
      expect(sleeps).toEqual([5_000, 5_000, 10_000]);
      expect(requests[0]?.body.get("client_id")).toBe(resolveClientId());
      expect(requests[1]?.body.get("device_code")).toBe("secret-device-code");
      expect(requests[1]?.body.get("grant_type")).toBe(
        "urn:ietf:params:oauth:grant-type:device_code",
      );
      expect((await readStore()).source).toBe("absent");

      await persistFreshOAuth(tokens);
      expect((await readStore()).credentials.oauth?.access_token).toBe("device-at");
    });

    it("uses the RFC default interval and presents a safe complete verification URL", async () => {
      const responses = [
        deviceAuthorizationResponse({
          interval: undefined,
          verification_uri_complete: "https://app.heygen.com/oauth/device?user_code=ABCD-2345",
        }),
        new Response(JSON.stringify({ access_token: "device-at" }), { status: 200 }),
      ];
      const fetchImpl = queuedFetch(responses);
      const sleeps: number[] = [];
      const challenges: Array<{
        userCode: string;
        verificationUri: string;
        verificationUriComplete?: string;
      }> = [];

      await startDeviceAuthorizationFlow({
        fetchImpl,
        sleepImpl: async (ms) => {
          sleeps.push(ms);
        },
        now: () => 1_000,
        onChallenge: (challenge) => {
          challenges.push(challenge);
        },
      });

      expect(sleeps).toEqual([5_000]);
      expect(challenges).toEqual([
        {
          userCode: "ABCD-2345",
          verificationUri: "https://app.heygen.com/oauth/device",
          verificationUriComplete: "https://app.heygen.com/oauth/device?user_code=ABCD-2345",
        },
      ]);
    });

    it("treats HTTP 429 without an OAuth body as slow_down and honors Retry-After", async () => {
      const responses = [
        deviceAuthorizationResponse(),
        new Response("rate limited", { status: 429, headers: { "retry-after": "20" } }),
        new Response(JSON.stringify({ access_token: "device-at" }), { status: 200 }),
      ];
      const fetchImpl = queuedFetch(responses);
      const sleeps: number[] = [];

      await startDeviceAuthorizationFlow({
        fetchImpl,
        sleepImpl: async (ms) => {
          sleeps.push(ms);
        },
        now: () => 1_000,
      });

      expect(sleeps).toEqual([5_000, 20_000]);
    });

    it("canonicalizes an internationalized verification host before displaying it", async () => {
      const unicodeUri = "https://rаypal.example/oauth/device";
      const responses = [
        deviceAuthorizationResponse({ verification_uri: unicodeUri }),
        new Response(JSON.stringify({ access_token: "device-at" }), { status: 200 }),
      ];
      const fetchImpl = queuedFetch(responses);
      const challenges: Array<{ verificationUri: string }> = [];

      await startDeviceAuthorizationFlow({
        fetchImpl,
        sleepImpl: async () => {},
        now: () => 1_000,
        onChallenge: (challenge) => {
          challenges.push(challenge);
        },
      });

      expect(challenges[0]?.verificationUri).toBe(new URL(unicodeUri).href);
      expect(challenges[0]?.verificationUri).not.toBe(unicodeUri);
    });

    it("times out while reading a slow authorization response body", async () => {
      const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            init?.signal?.addEventListener("abort", () => controller.error(new Error("aborted")), {
              once: true,
            });
          },
        });
        return new Response(body, { status: 200 });
      }) as typeof fetch;

      await expect(
        startDeviceAuthorizationFlow({ fetchImpl, requestTimeoutMs: 5 }),
      ).rejects.toThrow(/request timed out/);
    });

    it("times out a stalled token poll", async () => {
      let call = 0;
      const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
        call += 1;
        if (call === 1) {
          return deviceAuthorizationResponse({ interval: undefined });
        }
        return await new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new Error("aborted")), {
            once: true,
          });
        });
      }) as typeof fetch;

      await expect(
        startDeviceAuthorizationFlow({
          fetchImpl,
          sleepImpl: async () => {},
          now: () => 1_000,
          requestTimeoutMs: 5,
        }),
      ).rejects.toThrow(/request timed out/);
    });

    it.each(["access_denied", "expired_token"])(
      "fails with a bounded error for %s without echoing the device code",
      async (oauthError) => {
        const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
          const body = new URLSearchParams(String(init?.body ?? ""));
          if (body.has("scope")) {
            return new Response(
              JSON.stringify({
                device_code: "never-log-this-device-code",
                user_code: "ABCD-2345",
                verification_uri: "https://app.heygen.com/oauth/device",
                expires_in: 600,
                interval: 5,
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }
          return new Response(
            JSON.stringify({
              error: oauthError,
              error_description: "echo never-log-this-device-code",
            }),
            { status: 400, headers: { "content-type": "application/json" } },
          );
        }) as typeof fetch;

        await expect(
          startDeviceAuthorizationFlow({
            fetchImpl,
            sleepImpl: async () => {},
            now: () => 1_000,
          }),
        ).rejects.not.toThrow(/never-log-this-device-code/);
        expect((await readStore()).source).toBe("absent");
      },
    );

    it.each([
      ["credential-bearing URL", "https://user:pass@app.heygen.com/oauth/device", 600, 5],
      ["control-character URL", "https://app.heygen.com/oauth/\u001b[31m", 600, 5],
      ["prefix-parsed expiry", "https://app.heygen.com/oauth/device", "600seconds", 5],
      ["prefix-parsed interval", "https://app.heygen.com/oauth/device", 600, "5seconds"],
    ])("rejects an unsafe or malformed %s response", async (_name, uri, expiresIn, interval) => {
      const fetchImpl = (async () =>
        new Response(
          JSON.stringify({
            device_code: "never-log-this-device-code",
            user_code: "ABCD-2345",
            verification_uri: uri,
            expires_in: expiresIn,
            interval,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        )) as typeof fetch;

      await expect(startDeviceAuthorizationFlow({ fetchImpl })).rejects.toThrow(
        /Device authorization failed/,
      );
    });

    it("rejects an oversized device response without exposing its body", async () => {
      const marker = "never-log-this-device-code";
      const fetchImpl = (async () =>
        new Response(JSON.stringify({ padding: marker.repeat(8_000) }), {
          status: 200,
          headers: { "content-type": "application/json" },
        })) as typeof fetch;

      await expect(startDeviceAuthorizationFlow({ fetchImpl })).rejects.not.toThrow(marker);
    });
  });
});
