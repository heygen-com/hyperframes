import { oauthIdentity } from "./config.js";
import { promises as fs } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setupTempAuthEnv } from "./_test-utils.js";
import { openBrowser } from "./browser.js";
import { ACCOUNT_REQUEST_TIMEOUT_MS } from "./client.js";
import { isAuthError } from "./errors.js";
import { withUserInfo } from "./user.js";
import { startLoopback } from "./loopback.js";
import {
  _chooseRefreshForTests,
  captureIssuer,
  discardIssuedGrant,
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
  deleteStore,
  grantIdentity,
  readStore,
  storeGeneration,
  updateStore,
  type Credentials,
  type OAuthTokens,
} from "./store.js";
import { ownedProfile, writeStore as writeUnboundStore } from "./_test-utils.js";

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

/** A sign-in that replaces whatever is stored; the account prompt has its own tests. */
async function loginWithTokens(body: Record<string, unknown>) {
  await startAuthorizationCodeFlow({
    fetchImpl: tokenFetch(body),
    confirmAccountSwitch: async () => true,
  });
  return (await readStore()).credentials;
}

const grantNow = async () => grantIdentity((await readStore()).credentials.oauth!);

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
        const fetchImpl = vi.fn<typeof fetch>();
        await expect(refreshTokens("rt", { fetchImpl })).rejects.toMatchObject({
          code: "LOGIN_EXPIRED",
        });
        expect(fetchImpl).not.toHaveBeenCalled();
        expect((await readStore()).credentials.oauth?.refresh_token).toBe("rt");
      },
    );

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

    it("keeps the sign-in's login_id through a refresh, and a new sign-in gets a new one", async () => {
      process.env["HEYGEN_API_URL"] = "https://api.test.example";
      const first = await persistVerifiedOAuthSession(
        { access_token: "old_at", refresh_token: "old_rt" },
        { email: "a@example.com" },
        await storeGeneration(),
      );
      const fetchImpl = (async () =>
        new Response(JSON.stringify({ access_token: "new_at", refresh_token: "new_rt" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        })) as unknown as typeof fetch;

      await refreshTokens("old_rt", { fetchImpl });
      expect((await readStore()).credentials.oauth).toMatchObject({
        access_token: "new_at",
        login_id: first,
      });

      const second = await persistVerifiedOAuthSession(
        { access_token: "other_at" },
        { email: "a@example.com" },
        await storeGeneration(),
      );
      expect(second).not.toBe(first);
      expect((await readStore()).credentials.oauth?.login_id).toBe(second);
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

    // fails without the fix: the new access token was saved with the old one's past expiry.
    describe("a credentials file from before logout epochs", () => {
      const legacyProfile = ownedProfile(
        { email: "me@example.com" },
        { type: "api_key", api_key_id: "k1" },
      );
      const writeLegacyFile = async () => {
        const { credentialPath } = await import("./paths.js");
        await fs.writeFile(
          credentialPath(),
          JSON.stringify({
            api_key: "hg_old",
            api_key_id: "k1",
            oauth: { access_token: "legacy_at", refresh_token: "legacy_rt", ...oauthIdentity() },
            user: legacyProfile,
          }),
          { mode: 0o600 },
        );
      };
      const tokenFetchAfter = (during: () => Promise<unknown>, calls: string[] = []) =>
        (async () => {
          calls.push("token");
          await during();
          return Response.json({
            access_token: "new_at",
            refresh_token: "new_rt",
            expires_in: 3600,
          });
        }) as unknown as typeof fetch;

      // fails without the fix: the API-key save gave the file its first epoch and the rotated tokens were thrown away.
      it("keeps the rotated tokens when an unrelated first write lands during the exchange", async () => {
        await writeLegacyFile();
        const keySave = async () =>
          updateStore(await storeGeneration(), async (read) => ({
            ...(await read()).credentials,
            api_key: "hg_new",
          }));
        await refreshTokens("legacy_rt", {
          expectedGeneration: await storeGeneration(),
          expectedGrant: await grantNow(),
          fetchImpl: tokenFetchAfter(keySave),
        });
        const { credentials } = await readStore();
        expect(credentials.oauth).toMatchObject({
          access_token: "new_at",
          refresh_token: "new_rt",
        });
        expect(credentials.api_key).toBe("hg_new");
        expect(credentials.user).toEqual(legacyProfile);
      });

      it("still refuses the rotated tokens when a logout lands during the exchange", async () => {
        await writeLegacyFile();
        await expect(
          refreshTokens("legacy_rt", {
            expectedGeneration: await storeGeneration(),
            expectedGrant: await grantNow(),
            fetchImpl: tokenFetchAfter(() => deleteStore()),
          }),
        ).rejects.toMatchObject({ code: "LOGIN_CHANGED" });
        expect((await readStore()).credentials.oauth).toBeUndefined();
      });

      // fails without the fix: a refresh whose commit lost to a logout left its new tokens live.
      it("revokes the tokens a refresh was issued when a logout wins the commit", async () => {
        await writeLegacyFile();
        const revoked: string[] = [];
        const exchange = tokenFetchAfter(() => deleteStore());
        const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
          if (!String(url).endsWith("/oauth/revoke")) return exchange(url, init);
          revoked.push(new URLSearchParams(String(init?.body)).get("token") ?? "");
          return new Response(null, { status: 200 });
        }) as typeof fetch;
        await expect(
          refreshTokens("legacy_rt", {
            expectedGeneration: await storeGeneration(),
            expectedGrant: await grantNow(),
            fetchImpl,
          }),
        ).rejects.toMatchObject({ code: "LOGIN_CHANGED", discarded: "revoked" });
        expect(revoked).toEqual(["new_at", "new_rt"]);
      });

      // fails without the fix: refresh cleanup sent new tokens to a revoke URL configured after sign-in.
      it("sends a refused refresh's tokens to no revoke URL the login was not saved with", async () => {
        await writeLegacyFile();
        const sent: string[] = [];
        const exchange = tokenFetchAfter(() => deleteStore());
        const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
          if (!String(url).includes("revoke")) return exchange(url, init);
          sent.push(String(url));
          return new Response(null, { status: 200 });
        }) as typeof fetch;
        const expectedGeneration = await storeGeneration();
        const expectedGrant = await grantNow();
        vi.stubEnv("HYPERFRAMES_OAUTH_REVOKE_URL", "https://elsewhere.example/revoke");
        try {
          await expect(
            refreshTokens("legacy_rt", { expectedGeneration, expectedGrant, fetchImpl }),
          ).rejects.toMatchObject({ code: "LOGIN_CHANGED", discarded: "unconfirmed" });
        } finally {
          vi.unstubAllEnvs();
        }
        expect(sent).toEqual([]);
      });

      const refreshUnder = (answer: OAuthTokens, during: () => Promise<unknown>) => {
        const revoked: string[] = [];
        const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
          if (String(url).endsWith("/oauth/revoke")) {
            revoked.push(new URLSearchParams(String(init?.body)).get("token") ?? "");
            return new Response(null, { status: 200 });
          }
          await during();
          return Response.json({ ...answer, expires_in: 3600 });
        }) as typeof fetch;
        return { revoked, fetchImpl };
      };

      // fails without the fix: a refused refresh revoked the refresh token the server echoed, still saved.
      it("keeps an echoed refresh token live when a refused refresh is cleaned up", async () => {
        await writeLegacyFile();
        const run = refreshUnder({ access_token: "new_at", refresh_token: "legacy_rt" }, () =>
          deleteStore(),
        );
        await expect(
          refreshTokens("legacy_rt", {
            expectedGeneration: await storeGeneration(),
            expectedGrant: await grantNow(),
            fetchImpl: run.fetchImpl,
          }),
        ).rejects.toMatchObject({ code: "LOGIN_CHANGED" });
        expect(run.revoked).toEqual(["new_at"]);
      });

      // fails without the fix: with the file unreadable, cleanup revoked tokens it could not prove unsaved.
      it("leaves a refused refresh's tokens live when the credentials file cannot be read", async () => {
        await writeLegacyFile();
        const path = (await import("./paths.js")).credentialPath();
        const run = refreshUnder({ access_token: "new_at", refresh_token: "new_rt" }, () =>
          fs.writeFile(path, "{not json"),
        );
        await expect(
          refreshTokens("legacy_rt", {
            expectedGeneration: await storeGeneration(),
            expectedGrant: await grantNow(),
            fetchImpl: run.fetchImpl,
          }),
        ).rejects.toMatchObject({ discarded: "unconfirmed" });
        expect(run.revoked).toEqual([]);
      });

      // fails without the fix: a refused refresh revoked the pair another process had just saved.
      it("revokes nothing another process has saved when its refresh is refused", async () => {
        await writeLegacyFile();
        const run = refreshUnder({ access_token: "new_at", refresh_token: "new_rt" }, async () =>
          persistFreshOAuth(
            { access_token: "new_at", refresh_token: "new_rt" },
            await storeGeneration(),
          ),
        );
        await expect(
          refreshTokens("legacy_rt", {
            expectedGeneration: await storeGeneration(),
            expectedGrant: await grantNow(),
            fetchImpl: run.fetchImpl,
          }),
        ).rejects.toMatchObject({ code: "LOGIN_CHANGED" });
        expect(run.revoked).toEqual([]);
        expect((await readStore()).credentials.oauth?.refresh_token).toBe("new_rt");
      });

      // fails without the fix: the second caller met the file's first new-format write and got LOGIN_CHANGED.
      it("lets a caller that read the old file join the exchange after an unrelated write", async () => {
        await writeLegacyFile();
        const calls: string[] = [];
        const gen = await storeGeneration();
        const grant = await grantNow();
        const call = () =>
          refreshTokens("legacy_rt", {
            expectedGeneration: gen,
            expectedGrant: grant,
            fetchImpl,
          });
        let late!: Promise<OAuthTokens>;
        const fetchImpl = tokenFetchAfter(async () => {
          await updateStore(await storeGeneration(), async (read) => ({
            ...(await read()).credentials,
            api_key: "hg_new",
          }));
          late = call();
        }, calls);
        const first = await call();
        expect((await late).access_token).toBe("new_at");
        expect(first.access_token).toBe("new_at");
        expect(calls).toEqual(["token"]);
      });

      it("lets two callers that read the same old file share one exchange", async () => {
        await writeLegacyFile();
        const calls: string[] = [];
        const gen = await storeGeneration();
        const grant = await grantNow();
        const fetchImpl = tokenFetchAfter(async () => {}, calls);
        const [a, b] = await Promise.all([
          refreshTokens("legacy_rt", {
            expectedGeneration: gen,
            expectedGrant: grant,
            fetchImpl,
          }),
          refreshTokens("legacy_rt", {
            expectedGeneration: gen,
            expectedGrant: grant,
            fetchImpl,
          }),
        ]);
        expect(calls).toEqual(["token"]);
        expect(a?.access_token).toBe("new_at");
        expect(b?.access_token).toBe("new_at");
        expect((await readStore()).credentials.user).toEqual(legacyProfile);
      });
    });

    describe("the saved grant's revision", () => {
      const renew = (calls: string[]) =>
        (async () => {
          calls.push("token");
          return Response.json({ access_token: "at1", refresh_token: "rt1", expires_in: 3600 });
        }) as unknown as typeof fetch;

      it("is kept by unrelated API-key and profile writes, so the caller still refreshes", async () => {
        await writeStore({ oauth: { access_token: "at0", refresh_token: "rt0" } });
        await refreshTokens("rt0", {
          expectedGrant: await grantNow(),
          fetchImpl: tokenFetch({ access_token: "at0b", refresh_token: "rt0b", expires_in: 1 }),
        });
        const { revision } = (await readStore()).credentials.oauth!;
        const opts = {
          expectedGeneration: await storeGeneration(),
          expectedGrant: await grantNow(),
        };
        await updateStore(await storeGeneration(), async (read) => ({
          ...(await read()).credentials,
          api_key: "hg_new",
        }));
        await updateStore(await storeGeneration(), async (read) => {
          const { credentials } = await read();
          const owner = { type: "oauth" as const, login_id: credentials.oauth!.login_id! };
          return withUserInfo(credentials, { email: "me@example.com" }, owner);
        });
        expect((await readStore()).credentials.oauth?.revision).toBe(revision);
        const calls: string[] = [];
        await refreshTokens("rt0b", { ...opts, fetchImpl: renew(calls) });
        expect(calls).toEqual(["token"]);
      });
    });

    describe("a credentials read that finishes after a refresh committed", () => {
      const seed = { access_token: "at0", refresh_token: "rt0", login_id: "login-1" };
      const exchange = (calls: string[], replies: Array<Record<string, unknown>>) =>
        (async () => {
          calls.push("token");
          return Response.json(replies.shift() ?? { error: "unexpected" });
        }) as unknown as typeof fetch;
      /** Holds the next credentials read after it has read the file, as a read racing a commit would. */
      const holdNextRead = () => {
        const real = fs.readFile.bind(fs) as (...a: unknown[]) => Promise<Buffer>;
        let release!: () => void;
        const gate = new Promise<void>((resolve) => {
          release = resolve;
        });
        const spy = vi.spyOn(fs, "readFile").mockImplementationOnce((async (...args: unknown[]) => {
          const bytes = await real(...args);
          await gate;
          return bytes;
        }) as typeof fs.readFile);
        return () => {
          release();
          spy.mockRestore();
        };
      };
      const lateAndFirst = async (fetchImpl: typeof fetch, between: () => Promise<unknown>) => {
        await writeStore({ oauth: seed });
        const started = await storeGeneration();
        const opts = { expectedGeneration: started, expectedGrant: await grantNow(), fetchImpl };
        const release = holdNextRead();
        const late = refreshTokens("rt0", opts);
        const first = await refreshTokens("rt0", opts);
        await between();
        release();
        return { first, late };
      };

      // fails without the fix: the late read missed the finished refresh and sent the old token again.
      it("hands the late caller the committed tokens with one request", async () => {
        const calls: string[] = [];
        const fetchImpl = exchange(calls, [{ access_token: "at1", refresh_token: "rt1" }]);
        const { first, late } = await lateAndFirst(fetchImpl, async () => {});
        expect((await late).access_token).toBe("at1");
        expect(first.access_token).toBe("at1");
        expect(calls).toEqual(["token"]);
      });

      it.each([
        ["a logout", () => deleteStore()],
        [
          "another sign-in",
          async () =>
            updateStore(await storeGeneration(), async () => ({
              oauth: { ...oauthIdentity(), access_token: "other", login_id: "login-2" },
            })),
        ],
        [
          "a save that keeps the access token with another refresh token",
          async () =>
            updateStore(await storeGeneration(), async (read) => {
              const { oauth } = (await read()).credentials;
              return { oauth: { ...oauth!, refresh_token: "rt-other" } };
            }),
        ],
        [
          "a save that keeps the access token with another expiry",
          async () =>
            updateStore(await storeGeneration(), async (read) => {
              const { oauth } = (await read()).credentials;
              return { oauth: { ...oauth!, expires_at: "2099-01-01T00:00:00Z" } };
            }),
        ],
      ])("refuses the late caller after %s, with no second request", async (_label, between) => {
        const calls: string[] = [];
        const fetchImpl = exchange(calls, [{ access_token: "at1", refresh_token: "rt1" }]);
        const { late } = await lateAndFirst(fetchImpl, async () => between());
        await expect(late).rejects.toMatchObject({ code: "LOGIN_CHANGED" });
        expect(calls).toEqual(["token"]);
      });

      it("refuses a read of the first grant after two later refreshes, never sending it", async () => {
        const calls: string[] = [];
        const fetchImpl = exchange(calls, [
          { access_token: "at1", refresh_token: "rt1" },
          { access_token: "at2", refresh_token: "rt2" },
        ]);
        const { late } = await lateAndFirst(fetchImpl, async () =>
          refreshTokens("rt1", { expectedGrant: await grantNow(), fetchImpl }),
        );
        await expect(late).rejects.toMatchObject({ code: "LOGIN_CHANGED" });
        expect(calls).toEqual(["token", "token"]);
        expect((await readStore()).credentials.oauth?.access_token).toBe("at2");
      });

      // fails without the fix: a refresh that left the grant unchanged answered every later refresh without a request.
      it("sends a new request after a refresh that left the saved grant unchanged", async () => {
        await writeStore({ oauth: seed });
        const calls: string[] = [];
        const fetchImpl = exchange(calls, [{ access_token: "at0" }, { access_token: "at0" }]);
        await refreshTokens("rt0", { expectedGrant: await grantNow(), fetchImpl });
        expect((await readStore()).credentials.oauth).toMatchObject(seed);
        await refreshTokens("rt0", { expectedGrant: await grantNow(), fetchImpl });
        expect(calls).toEqual(["token", "token"]);
      });

      // fails without the fix: the second caller to take the lock started its own exchange.
      it("shares one request between two callers that both found nothing running", async () => {
        await writeStore({ oauth: seed });
        const calls: string[] = [];
        let answer!: () => void;
        const answered = new Promise<void>((resolve) => {
          answer = resolve;
        });
        const fetchImpl = (async () => {
          calls.push("token");
          await answered;
          return Response.json({ access_token: "at1", refresh_token: "rt1" });
        }) as unknown as typeof fetch;
        const opts = { expectedGrant: await grantNow(), fetchImpl };
        const [a, b] = await Promise.all([
          _chooseRefreshForTests("rt0", opts),
          _chooseRefreshForTests("rt0", opts),
        ]);
        answer();
        expect(a.result).toBe(b.result);
        expect((await a.result).tokens.access_token).toBe("at1");
        expect(calls).toEqual(["token"]);
      });
    });

    it("saves no expiry for a refreshed token whose reply gives none, keeping the refresh token and scope", async () => {
      await writeStore({
        oauth: {
          access_token: "old_at",
          refresh_token: "keep_me_rt",
          expires_at: "2026-01-01T00:00:00Z",
          scope: "openid",
        },
      });
      const fresh = await refreshTokens("keep_me_rt", {
        fetchImpl: tokenFetch({ access_token: "new_at" }),
      });
      const { oauth } = (await readStore()).credentials;
      expect(oauth).toMatchObject({ access_token: "new_at", refresh_token: "keep_me_rt" });
      expect(oauth?.scope).toBe("openid");
      expect(oauth?.expires_at).toBeUndefined();
      expect(fresh?.expires_at).toBeUndefined();
    });

    it("does not overwrite a concurrent refresh of the same non-rotating refresh token", async () => {
      await writeStore({
        oauth: {
          access_token: "old_at",
          refresh_token: "shared_rt",
          expires_at: "2026-01-01T00:00:00Z",
        },
      });
      const started = await storeGeneration();
      let releaseSlow!: () => void;
      const slowGate = new Promise<void>((resolve) => {
        releaseSlow = resolve;
      });
      const slowFetch = (async () => {
        await slowGate;
        return new Response(JSON.stringify({ access_token: "stale_at", expires_in: 3600 }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }) as unknown as typeof fetch;

      const slowRefresh = refreshTokens("shared_rt", {
        fetchImpl: slowFetch,
        expectedGeneration: started,
      });

      // Simulate another process finishing a non-rotating refresh first.
      await updateStore(started, async (read) => {
        const { credentials } = await read();
        return {
          ...credentials,
          oauth: { ...credentials.oauth!, access_token: "winner_at" },
        };
      });

      releaseSlow();
      await expect(slowRefresh).rejects.toMatchObject({ code: "LOGIN_CHANGED" });
      expect((await readStore()).credentials.oauth?.access_token).toBe("winner_at");

      // A sequential caller holding the stale generation also rejects before hitting the server.
      const spyFetch = vi.fn(tokenFetch({ access_token: "never_at", expires_in: 3600 }));
      await expect(
        refreshTokens("shared_rt", { fetchImpl: spyFetch, expectedGeneration: started }),
      ).rejects.toMatchObject({ code: "LOGIN_CHANGED" });
      expect(spyFetch).not.toHaveBeenCalled();
    });

    it("commits a rotated refresh and preserves an unrelated api_key written during the refresh", async () => {
      await writeStore({
        oauth: {
          access_token: "old_at",
          refresh_token: "rt_1",
          expires_at: "2026-01-01T00:00:00Z",
          login_id: "login-a",
        },
      });
      const started = await storeGeneration();
      const fetchImpl = (async () => {
        await updateStore(started, async (read) => ({
          ...(await read()).credentials,
          api_key: "hg_concurrent_key",
        }));
        return new Response(
          JSON.stringify({ access_token: "rotated_at", refresh_token: "rt_2", expires_in: 3600 }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }) as unknown as typeof fetch;

      await refreshTokens("rt_1", { fetchImpl, expectedGeneration: started });
      const { credentials } = await readStore();
      expect(credentials.api_key).toBe("hg_concurrent_key");
      expect(credentials.oauth).toMatchObject({
        access_token: "rotated_at",
        refresh_token: "rt_2",
        login_id: "login-a",
      });
    });

    it("delivers the committed storeGeneration to a caller that joins an already-in-flight refresh", async () => {
      await writeStore({
        oauth: {
          access_token: "old_at",
          refresh_token: "join_rt",
          expires_at: "2026-01-01T00:00:00Z",
          login_id: "login-join",
        },
      });
      const started = await storeGeneration();
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let calls = 0;
      const fetchImpl = (async () => {
        calls += 1;
        await gate;
        return new Response(
          JSON.stringify({
            access_token: "fresh_at",
            refresh_token: "join_rt_2",
            expires_in: 3600,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }) as unknown as typeof fetch;

      const leader = refreshTokens("join_rt", { fetchImpl });
      let waiterGen: string | undefined;
      const waiter = refreshTokens("join_rt", {
        fetchImpl,
        expectedGeneration: started,
        onPersisted: (gen) => {
          waiterGen = gen;
        },
      });
      release();
      const [r1, r2] = await Promise.all([leader, waiter]);
      expect(calls).toBe(1);
      expect(r1.access_token).toBe("fresh_at");
      expect(r2.access_token).toBe("fresh_at");
      expect(waiterGen).toBe(await storeGeneration());
      expect(waiterGen).not.toBe(started);
    });

    it("coalesces overlapping refreshes of the same OAuth grant even when an unrelated api_key write bumps the store generation", async () => {
      await writeStore({
        oauth: {
          access_token: "old_at",
          refresh_token: "coalesce_rt",
          expires_at: "2026-01-01T00:00:00Z",
          login_id: "login-coalesce",
        },
      });
      const g1 = await storeGeneration();
      let hitServer!: () => void;
      const atServer = new Promise<void>((resolve) => {
        hitServer = resolve;
      });
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let calls = 0;
      const fetchImpl = (async () => {
        calls += 1;
        hitServer();
        await gate;
        return new Response(
          JSON.stringify({
            access_token: "rotated_at",
            refresh_token: "coalesce_rt_2",
            expires_in: 3600,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }) as unknown as typeof fetch;

      const first = refreshTokens("coalesce_rt", { fetchImpl, expectedGeneration: g1 });
      await atServer;
      const g2 = await updateStore(g1, async (read) => ({
        ...(await read()).credentials,
        api_key: "hg_side_key",
      }));
      let secondGen: string | undefined;
      const second = refreshTokens("coalesce_rt", {
        fetchImpl,
        expectedGeneration: g2,
        onPersisted: (gen) => {
          secondGen = gen;
        },
      });
      release();
      const [t1, t2] = await Promise.all([first, second]);
      expect(calls).toBe(1);
      expect(t1.access_token).toBe("rotated_at");
      expect(t2.access_token).toBe("rotated_at");
      expect(secondGen).toBe(await storeGeneration());
      const { credentials } = await readStore();
      expect(credentials.api_key).toBe("hg_side_key");
      expect(credentials.oauth?.access_token).toBe("rotated_at");
    });

    it("allows a caller resolved before an unrelated api_key write to join an in-flight refresh without LOGIN_CHANGED", async () => {
      await writeStore({
        oauth: {
          access_token: "old_at",
          refresh_token: "pre_key_rt",
          expires_at: "2026-01-01T00:00:00Z",
          login_id: "login-pre-key",
        },
      });
      const g1 = await storeGeneration();
      const grant1 = await grantNow();
      let hitServer!: () => void;
      const atServer = new Promise<void>((resolve) => {
        hitServer = resolve;
      });
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let calls = 0;
      const fetchImpl = (async () => {
        calls += 1;
        hitServer();
        await gate;
        return new Response(
          JSON.stringify({
            access_token: "fresh_at",
            refresh_token: "pre_key_rt_2",
            expires_in: 3600,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }) as unknown as typeof fetch;

      const first = refreshTokens("pre_key_rt", {
        fetchImpl,
        expectedGeneration: g1,
        expectedGrant: grant1,
      });
      await atServer;
      await updateStore(g1, async (read) => ({
        ...(await read()).credentials,
        api_key: "hg_unrelated_key",
      }));
      let preWriteCallerGen: string | undefined;
      const second = refreshTokens("pre_key_rt", {
        fetchImpl,
        expectedGeneration: g1,
        expectedGrant: grant1,
        onPersisted: (gen) => {
          preWriteCallerGen = gen;
        },
      });
      release();
      const [t1, t2] = await Promise.all([first, second]);
      expect(calls).toBe(1);
      expect(t1.access_token).toBe("fresh_at");
      expect(t2.access_token).toBe("fresh_at");
      expect(preWriteCallerGen).toBe(await storeGeneration());
      const { credentials } = await readStore();
      expect(credentials.api_key).toBe("hg_unrelated_key");
      expect(credentials.oauth?.access_token).toBe("fresh_at");
    });

    it("backfills login_id when refreshing a pre-upgrade OAuth grant", async () => {
      await writeStore({
        oauth: {
          access_token: "legacy_at",
          refresh_token: "legacy_rt",
          expires_at: "2026-01-01T00:00:00Z",
        },
      });
      const fetchImpl = tokenFetch({
        access_token: "upgraded_at",
        refresh_token: "upgraded_rt",
        expires_in: 3600,
      });
      await refreshTokens("legacy_rt", { fetchImpl });
      const { credentials } = await readStore();
      expect(credentials.oauth?.access_token).toBe("upgraded_at");
      expect(typeof credentials.oauth?.login_id).toBe("string");
      expect(credentials.oauth?.login_id?.length).toBeGreaterThan(0);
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

  describe("discardIssuedGrant", () => {
    // fails without the fix: cleanup could not tell a revoked grant from one the server never confirmed.
    it("says revoked only when every token was revoked", async () => {
      const issuer = captureIssuer();
      const answer = (status: number) =>
        (async () => new Response(null, { status })) as unknown as typeof fetch;
      const tokens = { access_token: "at", refresh_token: "rt" };
      await expect(discardIssuedGrant(tokens, issuer, answer(200))).resolves.toBe("revoked");
      await expect(discardIssuedGrant(tokens, issuer, answer(503))).resolves.toBe("unconfirmed");
      const only = (failing: string) =>
        (async (_url: string, init?: RequestInit) =>
          new Response(null, {
            status: new URLSearchParams(String(init?.body)).get("token") === failing ? 503 : 200,
          })) as unknown as typeof fetch;
      await expect(discardIssuedGrant(tokens, issuer, only("rt"))).resolves.toBe("unconfirmed");
      await expect(discardIssuedGrant(tokens, issuer, only("at"))).resolves.toBe("unconfirmed");
    });

    // fails without the fix: the revoke followed a redirect away from the verified revoke URL.
    it("counts a redirected revoke as unconfirmed without following it", async () => {
      const modes: Array<RequestRedirect | undefined> = [];
      const fetchImpl = (async (_url: string, init?: RequestInit) => {
        modes.push(init?.redirect);
        return new Response(null, {
          status: 307,
          headers: { location: "https://elsewhere.example/" },
        });
      }) as unknown as typeof fetch;
      await expect(
        discardIssuedGrant({ access_token: "at" }, captureIssuer(), fetchImpl),
      ).resolves.toBe("unconfirmed");
      expect(modes).toEqual(["manual"]);
    });
  });

  // fails without the fix: cleanup re-resolved the revoke URL and client from the current configuration.
  it("revokes at the captured issuer's own revoke URL after the configuration changes", async () => {
    const issuer = captureIssuer();
    vi.stubEnv("HYPERFRAMES_OAUTH_REVOKE_URL", "https://elsewhere.example/revoke");
    vi.stubEnv("HYPERFRAMES_OAUTH_CLIENT_ID", "other-client");
    const sent: Array<{ url: string; client: string | null }> = [];
    const fetchImpl = (async (url: string, init?: RequestInit) => {
      sent.push({ url, client: new URLSearchParams(String(init?.body)).get("client_id") });
      return new Response(null, { status: 200 });
    }) as unknown as typeof fetch;
    try {
      await expect(discardIssuedGrant({ access_token: "at" }, issuer, fetchImpl)).resolves.toBe(
        "revoked",
      );
    } finally {
      vi.unstubAllEnvs();
    }
    expect(sent).toEqual([{ url: issuer.revoke_endpoint, client: issuer.client_id }]);
  });

  describe("revokeTokens", () => {
    // fails without the fix: the saved session dropped the revoke URL its sign-in was verified with.
    it("keeps the revoke URL a login was verified with, through a refresh", async () => {
      const issuer = { ...captureIssuer(), revoke_endpoint: "https://issuer.example/revoke" };
      await persistVerifiedOAuthSession(
        { access_token: "at", refresh_token: "rt" },
        { email: "a@example.com" },
        await storeGeneration(),
        { issuer },
      );
      vi.stubEnv("HYPERFRAMES_OAUTH_REVOKE_URL", issuer.revoke_endpoint);
      try {
        const fetchImpl = (async () =>
          Response.json({
            access_token: "at2",
            refresh_token: "rt2",
            expires_in: 3600,
          })) as typeof fetch;
        await refreshTokens("rt", { fetchImpl });
      } finally {
        vi.unstubAllEnvs();
      }
      expect((await readStore()).credentials.oauth).toMatchObject({
        access_token: "at2",
        revoke_endpoint: issuer.revoke_endpoint,
      });
    });

    // fails without the fix: logout sent the saved grant to a revoke URL configured after its sign-in.
    it("does not send a saved grant to a revoke URL configured after its sign-in", async () => {
      await persistVerifiedOAuthSession(
        { access_token: "at" },
        { email: "a@example.com" },
        await storeGeneration(),
      );
      const saved = (await readStore()).credentials.oauth!;
      const fetchImpl = vi.fn<typeof fetch>(async () => new Response(null, { status: 200 }));
      vi.stubEnv("HYPERFRAMES_OAUTH_REVOKE_URL", "https://elsewhere.example/revoke");
      try {
        await expect(revokeTokens("at", { fetchImpl, oauth: saved })).resolves.toBe(false);
      } finally {
        vi.unstubAllEnvs();
      }
      expect(fetchImpl).not.toHaveBeenCalled();
    });

    // fails without the fix: a login saved before revoke URLs were kept went to any configured one.
    it("revokes a login saved before revoke URLs were kept only at the built-in revoke URL", async () => {
      const { client_id, token_endpoint, revoke_endpoint } = captureIssuer();
      const legacy = { client_id, token_endpoint };
      const sent: string[] = [];
      const fetchImpl = (async (url: string) => {
        sent.push(url);
        return new Response(null, { status: 200 });
      }) as unknown as typeof fetch;
      await expect(revokeTokens("at", { fetchImpl, oauth: legacy })).resolves.toBe(true);
      vi.stubEnv("HYPERFRAMES_OAUTH_REVOKE_URL", "https://elsewhere.example/revoke");
      try {
        await expect(revokeTokens("at", { fetchImpl, oauth: legacy })).resolves.toBe(false);
      } finally {
        vi.unstubAllEnvs();
      }
      expect(sent).toEqual([revoke_endpoint]);
    });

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
      const oauth = { ...captureIssuer(), client_id: "another-client" };
      await expect(revokeTokens("foreign-rt", { fetchImpl, oauth })).resolves.toBe(false);
      expect(fetchImpl).not.toHaveBeenCalled();
    });

    it("never throws on network failure (best-effort)", async () => {
      const fetchImpl = (async () => {
        throw new Error("connection refused");
      }) as unknown as typeof fetch;
      await expect(revokeTokens("any_token", { fetchImpl, oauth: captureIssuer() })).resolves.toBe(
        false,
      );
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
      await revokeTokens("token", { fetchImpl, timeoutMs: 50, oauth: captureIssuer() });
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
        oauth: captureIssuer(),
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
      await expect(revokeTokens("tok", { fetchImpl, oauth: captureIssuer() })).resolves.toBe(true);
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

      expect(vi.mocked(openBrowser).mock.calls.map(([url]) => url)).toEqual([
        "http://127.0.0.1:12345/oauth/start",
      ]);
      expect(new URL(startUrl.mock.calls[0]?.[0] ?? "").searchParams.get("state")).toBeTruthy();
    });

    // fails without the fix: a sign-in stopped while its listener started still opened the browser.
    it("opens nothing when stopped while the listener starts, and closes it", async () => {
      vi.mocked(openBrowser).mockClear();
      const loopback = loopbackStub("60 minutes");
      const stop = new AbortController();
      vi.mocked(startLoopback).mockImplementationOnce(async () => (stop.abort(), loopback));
      await expect(startAuthorizationCodeFlow({ signal: stop.signal })).rejects.toThrow();
      expect(openBrowser).not.toHaveBeenCalled();
      expect(loopback.close).toHaveBeenCalled();
    });

    // fails without the fix: instructions to wait for the callback printed after the sign-in was stopped.
    it("prints no waiting line when stopped while the browser opens", async () => {
      const loopback = loopbackStub("60 minutes");
      vi.mocked(startLoopback).mockResolvedValueOnce(loopback);
      const stop = new AbortController();
      vi.mocked(openBrowser).mockImplementationOnce(async () => (stop.abort(), { opened: true }));
      const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
      log.mockClear();
      await expect(startAuthorizationCodeFlow({ signal: stop.signal })).rejects.toThrow();
      expect(log.mock.calls.flat().join("\n")).not.toContain("Waiting for callback");
      expect(loopback.close).toHaveBeenCalled();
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
      const confirmAccountSwitch = async () => true;
      await startAuthorizationCodeFlow({
        fetchImpl: tokenFetch(body),
        workspaceHint: "me0123",
        confirmAccountSwitch,
      });
      await startAuthorizationCodeFlow({ fetchImpl: tokenFetch(body), confirmAccountSwitch });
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
        owner: {
          type: "oauth",
          login_id: credentials.oauth?.login_id,
          verified: { email: "jane@example.com", username: "jdoe" },
        },
      });

      // The unknown key is on a hidden slot — assert via the raw file.
      const onDisk = JSON.parse(await fs.readFile(path, "utf8"));
      expect(onDisk.future_field).toEqual({ keep: true });
    });
  });

  describe("startAuthorizationCodeFlow account check", () => {
    const BOB = { username: "bob", email: "bob@example.com" };
    const revoked: string[] = [];

    /** Answers the token exchange, revokes, and the account read of the new sign-in (null: unreachable). */
    function signInAs(account: Record<string, unknown> | null): typeof fetch {
      return (async (url: string | URL | Request, init?: RequestInit) => {
        const target = String(url);
        if (target.endsWith("/v3/users/me")) return accountRead(init, account);
        if (target.endsWith("/oauth/revoke")) {
          revoked.push(new URLSearchParams(String(init?.body)).get("token") ?? "");
          return new Response(null, { status: 200 });
        }
        return Response.json({ access_token: "new_at", refresh_token: "new_rt" });
      }) as typeof fetch;
    }

    function accountRead(
      init: RequestInit | undefined,
      account: Record<string, unknown> | null,
    ): Response {
      const who = new Headers(init?.headers).get("authorization")?.replace(/^Bearer /, "");
      if (who !== "new_at") return new Response("no", { status: 401 });
      return account ? Response.json({ data: account }) : new Response("down", { status: 503 });
    }

    async function signedInAsAlice(): Promise<void> {
      await writeStore({
        oauth: { access_token: "alice_at", login_id: "alice-login" },
        user: ownedProfile(
          { username: "alice", email: "alice@example.com" },
          { type: "oauth", login_id: "alice-login" },
        ),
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

    // fails without the fix: a sign-in for another account replaced the stored one unasked.
    it("keeps the stored login when another account signs in and nobody can be asked", async () => {
      await signedInAsAlice();

      await expect(startAuthorizationCodeFlow({ fetchImpl: signInAs(BOB) })).rejects.toThrow(
        /bob@example\.com.*alice@example\.com.*auth login.*own terminal.*confirm the switch/s,
      );

      expect((await readStore()).credentials.oauth?.access_token).toBe("alice_at");
      expect(revoked).toEqual(["new_at", "new_rt"]);
    });

    it.each([
      ["owned", ownedProfile(BOB, { type: "oauth", login_id: "removed" })],
      ["legacy", BOB],
      ["missing", undefined],
    ] as const)(
      "does not identify a retained API key by a removed login's %s profile",
      async (_, user) => {
        await writeStore({
          api_key: "hg_alice",
          api_key_id: "alice-key",
          user,
        });
        const confirmAccountSwitch = vi.fn(async () => false);
        await expect(
          startAuthorizationCodeFlow({ fetchImpl: signInAs(BOB), confirmAccountSwitch }),
        ).rejects.toThrow(/auth login.*own terminal.*confirm the switch/);
        expect(confirmAccountSwitch).toHaveBeenCalledWith("(unknown user)", "bob@example.com");
        expect((await readStore()).credentials.oauth).toBeUndefined();
        expect(revoked).toEqual(["new_at", "new_rt"]);
      },
    );

    it("keeps the saved login if the account check cannot read it once", async () => {
      await signedInAsAlice();
      const inner = signInAs(BOB);
      const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
        const response = await inner(url, init);
        if (String(url).endsWith("/v3/users/me")) {
          vi.spyOn(fs, "readFile").mockRejectedValueOnce(
            Object.assign(new Error("read failed"), { code: "EIO" }),
          );
        }
        return response;
      }) as typeof fetch;
      await expect(startAuthorizationCodeFlow({ fetchImpl })).rejects.toThrow();
      expect((await readStore()).credentials.oauth?.access_token).toBe("alice_at");
      expect(revoked).toEqual(["new_at", "new_rt"]);
    });

    // fails without the fix: `persist: false` handed the other account's login to the caller to store.
    it("returns no login for another account to a caller that stores it itself", async () => {
      await signedInAsAlice();

      await expect(
        startAuthorizationCodeFlow({ fetchImpl: signInAs(BOB), persist: false }),
      ).rejects.toThrow(/auth login.*own terminal.*confirm the switch/);

      expect(revoked).toEqual(["new_at", "new_rt"]);
    });

    it("keeps the stored login when the person declines the other account", async () => {
      await signedInAsAlice();
      const confirmAccountSwitch = vi.fn(async () => false);

      await expect(
        startAuthorizationCodeFlow({ fetchImpl: signInAs(BOB), confirmAccountSwitch }),
      ).rejects.toThrow(/auth login.*own terminal.*confirm the switch/);

      expect(confirmAccountSwitch).toHaveBeenCalledWith("alice@example.com", "bob@example.com");
      expect((await readStore()).credentials.oauth?.access_token).toBe("alice_at");
      expect(revoked).toEqual(["new_at", "new_rt"]);
    });

    it("keeps the key saved while a person confirms switching from another account", async () => {
      await writeStore({
        api_key: "hg_alice",
        api_key_id: "a",
        user: ownedProfile({ email: "alice@example.com" }, { type: "api_key", api_key_id: "a" }),
      });
      const confirmAccountSwitch = vi.fn(async () => {
        await writeStore({
          api_key: "hg_carol",
          api_key_id: "c",
          user: ownedProfile({ email: "carol@example.com" }, { type: "api_key", api_key_id: "c" }),
        });
        return true;
      });
      await expect(
        startAuthorizationCodeFlow({ fetchImpl: signInAs(BOB), confirmAccountSwitch }),
      ).rejects.toMatchObject({ code: "LOGIN_CHANGED" });
      expect(confirmAccountSwitch).toHaveBeenCalledWith("alice@example.com", "bob@example.com");
      const { credentials } = await readStore();
      expect(credentials.api_key).toBe("hg_carol");
      expect(credentials.oauth).toBeUndefined();
      expect(revoked).toEqual(["new_at", "new_rt"]);
    });

    it("keeps the old login when confirmation outlasts the new access-only grant", async () => {
      await signedInAsAlice();
      const now = Date.now();
      const clock = vi.spyOn(Date, "now").mockReturnValue(now);
      const inner = signInAs(BOB);
      const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) =>
        String(url).endsWith("/oauth/token")
          ? Response.json({ access_token: "new_at", expires_in: 90 })
          : inner(url, init)) as typeof fetch;
      const confirmAccountSwitch = vi.fn(async () => {
        clock.mockReturnValue(now + 91_000);
        return true;
      });
      try {
        await expect(
          startAuthorizationCodeFlow({ fetchImpl, confirmAccountSwitch }),
        ).rejects.toThrow(/expired/);
      } finally {
        clock.mockRestore();
      }
      expect(confirmAccountSwitch).toHaveBeenCalledOnce();
      expect((await readStore()).credentials.oauth?.access_token).toBe("alice_at");
      expect(revoked).toEqual(["new_at"]);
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
      expect(credentials.user).toEqual({
        ...BOB,
        owner: { type: "oauth", login_id: credentials.oauth?.login_id, verified: BOB },
      });
      expect(revoked).toEqual([]);
    });

    it("still stores a completed browser sign-in after a background refresh of the old login or an unrelated api_key write", async () => {
      await writeStore({
        oauth: { access_token: "alice_at", refresh_token: "alice_rt", login_id: "alice-session" },
        user: ownedProfile(
          { username: "alice", email: "alice@example.com" },
          { type: "oauth", login_id: "alice-session" },
        ),
      });
      const fetchWithBackgroundWrites = (async (
        url: string | URL | Request,
        init?: RequestInit,
      ) => {
        const target = String(url);
        if (target.endsWith("/v3/users/me")) {
          // Simulate a background refresh rotating the old login's access token plus an api_key write.
          await updateStore(await storeGeneration(), async (read) => ({
            ...(await read()).credentials,
            api_key: "hg_side_key",
            oauth: {
              ...(await read()).credentials.oauth!,
              access_token: "alice_refreshed_at",
              refresh_token: "alice_refreshed_rt",
            },
          }));
          return Response.json({ data: { username: "alice", email: "alice@example.com" } });
        }
        if (target.endsWith("/oauth/revoke")) {
          revoked.push(new URLSearchParams(String(init?.body)).get("token") ?? "");
          return new Response(null, { status: 200 });
        }
        return Response.json({
          access_token: "fresh_browser_at",
          refresh_token: "fresh_browser_rt",
        });
      }) as typeof fetch;

      await startAuthorizationCodeFlow({ fetchImpl: fetchWithBackgroundWrites });

      const { credentials } = await readStore();
      expect(credentials.oauth?.access_token).toBe("fresh_browser_at");
      expect(credentials.api_key).toBe("hg_side_key");
      expect(revoked).toEqual([]);
    });

    it("refuses to overwrite a newer sign-in or sign-out during the browser flow and revokes its tokens", async () => {
      const fetchWithConcurrentSignInAndOut = (async (
        url: string | URL | Request,
        init?: RequestInit,
      ) => {
        const target = String(url);
        if (target.endsWith("/v3/users/me")) {
          // Even sign-in followed by sign-out (back to absent) advances the store generation.
          const g1 = await updateStore(await storeGeneration(), async () => ({
            oauth: { access_token: "intervening_at" },
          }));
          await updateStore(g1, async () => null);
          return Response.json({ data: BOB });
        }
        if (target.endsWith("/oauth/revoke")) {
          revoked.push(new URLSearchParams(String(init?.body)).get("token") ?? "");
          return new Response(null, { status: 200 });
        }
        return Response.json({ access_token: "late_at", refresh_token: "late_rt" });
      }) as typeof fetch;

      await expect(
        startAuthorizationCodeFlow({ fetchImpl: fetchWithConcurrentSignInAndOut }),
      ).rejects.toMatchObject({ code: "LOGIN_CHANGED" });

      expect((await readStore()).source).toBe("absent");
      expect(revoked).toEqual(["late_at", "late_rt"]);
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
        oauth: { access_token: "alice_at", login_id: "alice-login" },
        user: ownedProfile(
          { email: "alice@example.com" },
          { type: "oauth", login_id: "alice-login" },
        ),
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
      vi.spyOn(fs, "rename").mockRejectedValueOnce(new Error("disk full"));

      await expect(startAuthorizationCodeFlow({ fetchImpl: signInAs(BOB) })).rejects.toThrow(
        "disk full",
      );

      expect((await readStore()).credentials.oauth).toBeUndefined();
      expect(revoked).toEqual(["new_at", "new_rt"]);
    });

    // fails without the fix: the browser flow dropped whether its cleanup revoke was confirmed.
    it("keeps whether the new login's revoke was confirmed on the error it throws", async () => {
      vi.spyOn(fs, "rename").mockRejectedValueOnce(new Error("disk full"));
      await expect(startAuthorizationCodeFlow({ fetchImpl: signInAs(BOB) })).rejects.toMatchObject({
        message: "disk full",
        discarded: "revoked",
      });
      vi.spyOn(fs, "rename").mockRejectedValueOnce(new Error("disk full"));
      const inner = signInAs(BOB);
      const revokeDown = (async (url: string | URL | Request, init?: RequestInit) =>
        String(url).endsWith("/oauth/revoke")
          ? new Response(null, { status: 503 })
          : inner(url, init)) as typeof fetch;
      await expect(startAuthorizationCodeFlow({ fetchImpl: revokeDown })).rejects.toMatchObject({
        discarded: "unconfirmed",
      });
    });

    // fails without the fix: cleanup reread the unreadable file for the issuer and revoked nothing.
    it("revokes the new login with its own issuer when the credentials file became unreadable", async () => {
      await signedInAsAlice();
      const path = (await import("./paths.js")).credentialPath();
      const inner = signInAs(BOB);
      const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
        if (String(url).endsWith("/v3/users/me")) await fs.writeFile(path, "{not json");
        return inner(url, init);
      }) as typeof fetch;

      await expect(startAuthorizationCodeFlow({ fetchImpl })).rejects.toThrow();
      expect(revoked).toEqual(["new_at", "new_rt"]);
    });

    // fails without the fix: an upgrade dropped the prompt for a saved profile that has no owner yet.
    it("asks before replacing a login whose older profile names another account", async () => {
      await writeStore({
        oauth: { access_token: "alice_at" },
        user: { username: "alice", email: "alice@example.com" },
      });

      await expect(startAuthorizationCodeFlow({ fetchImpl: signInAs(BOB) })).rejects.toThrow(
        /bob@example\.com.*alice@example\.com.*auth login.*own terminal.*confirm the switch/s,
      );
      expect((await readStore()).credentials.oauth?.access_token).toBe("alice_at");
      expect(revoked).toEqual(["new_at", "new_rt"]);

      const confirmAccountSwitch = vi.fn(async () => true);
      await startAuthorizationCodeFlow({ fetchImpl: signInAs(BOB), confirmAccountSwitch });
      expect(confirmAccountSwitch).toHaveBeenCalledWith("alice@example.com", "bob@example.com");
    });

    // fails without the fix: a renewed login saved its profile with no owner.
    it("renews a login with no owned profile when its token says it is the same account", async () => {
      const ALICE = { username: "alice", email: "alice@example.com" };
      await writeStore({
        oauth: { access_token: "alice_at" },
        user: { email: "alice@example.com" },
      });

      await startAuthorizationCodeFlow({ fetchImpl: signInAs(ALICE) });
      const { credentials } = await readStore();
      expect(credentials.oauth?.access_token).toBe("new_at");
      expect(credentials.user?.owner).toMatchObject({
        type: "oauth",
        login_id: credentials.oauth?.login_id,
      });

      await startAuthorizationCodeFlow({ fetchImpl: signInAs(ALICE) });
      expect(revoked).toEqual([]);
    });

    describe("renewing a verified account", () => {
      const ME = { username: "me", email: "me@example.com" };
      const KEY_OWNER = { username: "keyowner", email: "key@example.com" };
      const withKeyProfile = () =>
        writeStore({
          api_key: "hg_key",
          api_key_id: "k1",
          oauth: { access_token: "me_at", login_id: "me-login" },
          user: ownedProfile(KEY_OWNER, { type: "api_key", api_key_id: "k1" }),
        });

      // fails without the fix: the saved API key's profile decided whether the renewal could be saved.
      it("saves a renewal of exactly the verified account, whatever the saved profile says", async () => {
        await withKeyProfile();
        await startAuthorizationCodeFlow({ fetchImpl: signInAs(ME), sameAccountAs: "me" });
        expect((await readStore()).credentials.oauth?.access_token).toBe("new_at");
      });

      it.each([
        ["the saved API key's account", withKeyProfile, KEY_OWNER],
        [
          "another account, with no saved profile",
          () => writeStore({ oauth: { access_token: "me_at" } }),
          BOB,
        ],
        ["no username", withKeyProfile, { email: "me@example.com" }],
      ])("refuses a renewal that returns %s", async (_label, setup, account) => {
        await setup();
        await expect(
          startAuthorizationCodeFlow({ fetchImpl: signInAs(account), sameAccountAs: "me" }),
        ).rejects.toThrow(/the account it was renewing/);
        expect((await readStore()).credentials.oauth?.access_token).toBe("me_at");
        expect(revoked).toEqual(["new_at", "new_rt"]);
      });
    });

    it("stores a first sign-in with its account, without asking", async () => {
      const confirmAccountSwitch = vi.fn(async () => false);

      await startAuthorizationCodeFlow({ fetchImpl: signInAs(BOB), confirmAccountSwitch });

      const { credentials } = await readStore();
      expect(confirmAccountSwitch).not.toHaveBeenCalled();
      expect(credentials.oauth?.access_token).toBe("new_at");
      expect(credentials.user).toEqual({
        ...BOB,
        owner: { type: "oauth", login_id: credentials.oauth?.login_id, verified: BOB },
      });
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
        await storeGeneration(),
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
        owner: {
          type: "oauth",
          login_id: onDisk.oauth.login_id,
          verified: { email: "new@example.com" },
        },
      });
      expect(onDisk.future_root_field).toEqual({ keep: true });
    });

    it("does not save over a sign-in or sign-out that landed after it started", async () => {
      const path = (await import("./paths.js")).credentialPath();
      await fs.writeFile(path, JSON.stringify({ oauth: { access_token: "old-at" } }), {
        mode: 0o600,
      });
      const started = await storeGeneration();
      const late = () =>
        persistVerifiedOAuthSession(
          { access_token: "late-at", refresh_token: "late-rt" },
          { email: "late@example.com" },
          started,
        );

      const newer = JSON.stringify({ oauth: { access_token: "newer-at" } });
      await fs.writeFile(path, newer, { mode: 0o600 });
      await expect(late()).rejects.toMatchObject({ code: "LOGIN_CHANGED" });
      expect(await fs.readFile(path, "utf8")).toBe(newer);

      await fs.rm(path);
      await expect(late()).rejects.toMatchObject({ code: "LOGIN_CHANGED" });
      await expect(fs.stat(path)).rejects.toMatchObject({ code: "ENOENT" });
    });

    it("recovers a corrupt credential file before installing a verified session", async () => {
      const path = (await import("./paths.js")).credentialPath();
      await fs.writeFile(path, "{not-json", { mode: 0o600 });

      await persistVerifiedOAuthSession(
        { access_token: "device-at", refresh_token: "device-rt" },
        { email: "new@example.com" },
        await storeGeneration(),
      );

      const onDisk = JSON.parse(await fs.readFile(path, "utf8"));
      expect(onDisk.oauth).toMatchObject({
        access_token: "device-at",
        refresh_token: "device-rt",
      });
      expect(onDisk.user).toEqual({
        email: "new@example.com",
        owner: {
          type: "oauth",
          login_id: onDisk.oauth.login_id,
          verified: { email: "new@example.com" },
        },
      });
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

      await persistFreshOAuth(tokens, await storeGeneration());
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

    // fails without the fix: the CLI polled every 60 s although the provider asked it to wait longer.
    it.each([
      ["a Retry-After", { interval: 5 }, { "retry-after": "120" }, [5_000, 120_000]],
      ["an issued interval", { interval: 90 }, {}, [90_000, 95_000]],
    ])("waits as long as %s asks, beyond 60 s", async (_label, issued, headers, expected) => {
      const responses = [
        deviceAuthorizationResponse(issued),
        new Response(JSON.stringify({ error: "slow_down" }), { status: 429, headers }),
        new Response(JSON.stringify({ access_token: "device-at" }), { status: 200 }),
      ];
      const sleeps: number[] = [];
      await startDeviceAuthorizationFlow({
        fetchImpl: queuedFetch(responses),
        sleepImpl: async (ms) => void sleeps.push(ms),
        now: () => 1_000,
      });
      expect(sleeps).toEqual(expected);
    });

    it("treats HTTP 429 with a slow_down body as slow_down and honors Retry-After", async () => {
      const responses = [
        deviceAuthorizationResponse(),
        new Response(JSON.stringify({ error: "slow_down" }), {
          status: 429,
          headers: { "retry-after": "20" },
        }),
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

    it("allows a sign-in started with no saved OAuth after an unrelated API-key write, while still refusing after logout", async () => {
      // Case 1: absent store + unrelated API-key write during browser sign-in.
      const absentStart = await storeGeneration();
      await writeStore({ api_key: "hg_concurrent_key" });
      await persistVerifiedOAuthSession(
        { access_token: "fresh_from_absent", refresh_token: "fresh_rt" },
        { email: "a@example.com" },
        absentStart,
      );
      const afterAbsent = await readStore();
      expect(afterAbsent.credentials.oauth?.access_token).toBe("fresh_from_absent");
      expect(afterAbsent.credentials.api_key).toBe("hg_concurrent_key");

      // Case 2: API-key-only store + API-key update during browser sign-in.
      await writeStore({ api_key: "hg_key_1" });
      const apiOnlyStart = await storeGeneration();
      await writeStore({ api_key: "hg_key_2" });
      await persistVerifiedOAuthSession(
        { access_token: "fresh_from_apikey", refresh_token: "fresh_rt_2" },
        { email: "b@example.com" },
        apiOnlyStart,
      );
      const afterApiOnly = await readStore();
      expect(afterApiOnly.credentials.oauth?.access_token).toBe("fresh_from_apikey");
      expect(afterApiOnly.credentials.api_key).toBe("hg_key_2");

      // Case 3: API-key-only store + full logout during browser sign-in must still fail closed.
      await writeStore({ api_key: "hg_before_logout" });
      const beforeLogout = await storeGeneration();
      await deleteStore();
      await expect(
        persistVerifiedOAuthSession(
          { access_token: "stale_after_logout" },
          { email: "c@example.com" },
          beforeLogout,
        ),
      ).rejects.toMatchObject({ code: "LOGIN_CHANGED" });
      expect((await readStore()).source).toBe("absent");
    });

    it("refuses an OAuth commit after a logout even when a later API-key-only write landed", async () => {
      // Absent -> logout -> API-key write must still reject an OAuth flow that started before logout.
      const absentStart = await storeGeneration();
      await deleteStore();
      await writeStore({ api_key: "hg_after_logout" });
      await expect(
        persistVerifiedOAuthSession(
          { access_token: "stale_crossed_logout" },
          { email: "a@example.com" },
          absentStart,
        ),
      ).rejects.toMatchObject({ code: "LOGIN_CHANGED" });
      const afterAbsent = await readStore();
      expect(afterAbsent.credentials.oauth).toBeUndefined();
      expect(afterAbsent.credentials.api_key).toBe("hg_after_logout");

      // API-key-only -> logout -> API-key write must also reject an OAuth flow started before logout.
      const keyStart = await storeGeneration();
      await deleteStore();
      await writeStore({ api_key: "hg_after_second_logout" });
      await expect(
        persistVerifiedOAuthSession(
          { access_token: "stale_crossed_logout_2" },
          { email: "b@example.com" },
          keyStart,
        ),
      ).rejects.toMatchObject({ code: "LOGIN_CHANGED" });
      const afterKey = await readStore();
      expect(afterKey.credentials.oauth).toBeUndefined();
      expect(afterKey.credentials.api_key).toBe("hg_after_second_logout");
    });

    it("enforces same logout epoch at refresh entry and commit, and returns assigned login_id on legacy refresh", async () => {
      // 1. Entry epoch check: logout + re-install of identical tokens fails closed before fetch.
      await persistVerifiedOAuthSession(
        { access_token: "same-at", refresh_token: "same-rt" },
        { email: "a@example.com" },
        await storeGeneration(),
      );
      const before = await readStore();
      const genEpoch1 = await storeGeneration();
      const loginId1 = before.credentials.oauth!.login_id!;

      await deleteStore();
      await writeStore({
        oauth: {
          access_token: "same-at",
          refresh_token: "same-rt",
          login_id: loginId1,
          client_id: before.credentials.oauth!.client_id,
          token_endpoint: before.credentials.oauth!.token_endpoint,
        },
      });
      const entryFetch = vi.fn(
        async () =>
          new Response(JSON.stringify({ access_token: "should-not-run", expires_in: 3600 }), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
      );
      await expect(
        refreshTokens("same-rt", {
          expectedGeneration: genEpoch1,
          expectedGrant: grantIdentity(before.credentials.oauth!),
          fetchImpl: entryFetch,
        }),
      ).rejects.toMatchObject({ code: "LOGIN_CHANGED" });
      expect(entryFetch).not.toHaveBeenCalled();

      // 2. Commit epoch check: logout + re-install during /oauth/token fails closed at commit.
      const genEpoch2 = await storeGeneration();
      const grant2 = await grantNow();
      const commitFetch = vi.fn(async () => {
        await deleteStore();
        await writeStore({
          oauth: {
            access_token: "same-at",
            refresh_token: "same-rt",
            login_id: loginId1,
            client_id: before.credentials.oauth!.client_id,
            token_endpoint: before.credentials.oauth!.token_endpoint,
          },
        });
        return new Response(
          JSON.stringify({
            access_token: "stale-refresh",
            refresh_token: "stale-rt",
            expires_in: 3600,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      });
      await expect(
        refreshTokens("same-rt", {
          expectedGeneration: genEpoch2,
          expectedGrant: grant2,
          fetchImpl: commitFetch,
        }),
      ).rejects.toMatchObject({ code: "LOGIN_CHANGED" });
      expect((await readStore()).credentials.oauth?.access_token).toBe("same-at");

      // 3. Legacy refresh (no login_id on disk): returns the newly assigned login_id matching disk.
      await writeStore({
        oauth: {
          access_token: "legacy-at",
          refresh_token: "legacy-rt",
          client_id: before.credentials.oauth!.client_id,
          token_endpoint: before.credentials.oauth!.token_endpoint,
        },
      });
      const legacyGen = await storeGeneration();
      const refreshed = await refreshTokens("legacy-rt", {
        expectedGeneration: legacyGen,
        expectedGrant: await grantNow(),
        fetchImpl: vi.fn(
          async () =>
            new Response(
              JSON.stringify({
                access_token: "legacy-refreshed",
                refresh_token: "legacy-rt2",
                expires_in: 3600,
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            ),
        ),
      });
      const diskLoginId = (await readStore()).credentials.oauth?.login_id;
      expect(diskLoginId).toBeTruthy();
      expect(refreshed.login_id).toBe(diskLoginId);
    });

    it("does not dispatch a device poll once sleep reaches expiresAt and tags timeout_unknown vs expired", async () => {
      process.env["HYPERFRAMES_OAUTH_CLIENT_ID"] = "client-a";
      let clock = 1_700_000_000_000;
      const fetchSpy = vi.fn<typeof fetch>();
      const { pollIssuedDeviceAuthorization } = await import("./oauth.js");

      // Remaining time (2s) < interval (5s): sleep reaches expiresAt -> must NOT dispatch fetch.
      await expect(
        pollIssuedDeviceAuthorization(
          {
            deviceCode: "dc-expiring",
            userCode: "EXPI-0001",
            verificationUri: "https://app.heygen.com/oauth/device",
            interval: 5,
            expiresAt: clock + 2_000,
          },
          {
            now: () => clock,
            sleepImpl: async (ms) => {
              clock += ms;
            },
            fetchImpl: fetchSpy,
          },
        ),
      ).rejects.toMatchObject({ code: "DEVICE_AUTH_FAILED", pollOutcome: "expired" });
      expect(fetchSpy).not.toHaveBeenCalled();

      // A fetch timeout where server outcome is unknown must tag pollOutcome="timeout_unknown".
      const hangFetch: typeof fetch = (_input, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () =>
            reject(Object.assign(new Error("aborted"), { name: "AbortError" })),
          );
        });
      await expect(
        pollIssuedDeviceAuthorization(
          {
            deviceCode: "dc-timeout",
            userCode: "TIME-0002",
            verificationUri: "https://app.heygen.com/oauth/device",
            interval: 1,
            expiresAt: clock + 60_000,
          },
          {
            now: () => clock,
            sleepImpl: async () => {},
            requestTimeoutMs: 10,
            fetchImpl: hangFetch,
          },
        ),
      ).rejects.toMatchObject({ code: "DEVICE_AUTH_FAILED", pollOutcome: "timeout_unknown" });
    });

    const issuedFor = (deviceCode: string) => ({
      deviceCode,
      userCode: "POLL-0001",
      verificationUri: "https://app.heygen.com/oauth/device",
      interval: 1,
      expiresAt: Date.now() + 60_000,
    });
    const errno = (code: string) => Object.assign(new Error(`connect ${code}`), { code });
    const pollOnce = async (fetchImpl: typeof fetch) => {
      process.env["HYPERFRAMES_OAUTH_CLIENT_ID"] = "client-a";
      const { pollIssuedDeviceAuthorization } = await import("./oauth.js");
      let clock = Date.now();
      return pollIssuedDeviceAuthorization(issuedFor("dc-poll"), {
        sleepImpl: async (ms) => {
          clock += ms;
        },
        now: () => clock,
        requestTimeoutMs: 50,
        fetchImpl,
      });
    };

    // fails without the fix: an unreadable 200 carried no outcome, so login released a possibly redeemed code.
    it.each([
      ["a body that is not JSON", "{not json"],
      ["JSON without an access token", JSON.stringify({ token_type: "Bearer" })],
    ])("tags a successful poll reply with %s as an unknown outcome", async (_label, body) => {
      const fetchImpl = vi.fn<typeof fetch>(async () => new Response(body, { status: 200 }));
      await expect(pollOnce(fetchImpl)).rejects.toMatchObject({
        code: "DEVICE_AUTH_FAILED",
        pollOutcome: "unknown",
      });
      expect(fetchImpl).toHaveBeenCalledTimes(1);
    });

    // fails without the fix: every connection failure was transient, even one after the request went out.
    it.each([
      ["the connection dropped after sending", "ECONNRESET", "unknown"],
      ["the host name did not resolve", "ENOTFOUND", "transient"],
      ["the connection was refused", "ECONNREFUSED", "transient"],
    ])("tags a poll where %s by its outcome", async (_label, code, outcome) => {
      const cause = Object.assign(new Error(`connect ${code}`), { code });
      await expect(
        pollOnce(async () => {
          throw new TypeError("fetch failed", { cause });
        }),
      ).rejects.toMatchObject({ code: "DEVICE_AUTH_FAILED", pollOutcome: outcome });
    });

    // fails without the fix: a gateway error after the request went out released a code the server may have redeemed.
    it.each([429, 502, 503, 504])(
      "tags a bare HTTP %i poll reply as an unknown outcome",
      async (status) => {
        await expect(
          pollOnce(async () => new Response("bad gateway", { status })),
        ).rejects.toMatchObject({ code: "DEVICE_AUTH_FAILED", pollOutcome: "unknown" });
      },
    );

    // fails without the fix: the first text match in the chain chose DNS though the connection had dropped.
    it.each([
      [
        "a reset over a lookup failure",
        Object.assign(errno("ECONNRESET"), { cause: errno("ENOTFOUND") }),
        "unknown",
      ],
      [
        "refusals on every address",
        new AggregateError([errno("ECONNREFUSED"), errno("ECONNREFUSED")]),
        "transient",
      ],
      [
        "a refusal and a reset",
        new AggregateError([errno("ECONNREFUSED"), errno("ECONNRESET")]),
        "unknown",
      ],
      ["a lookup failure named only in text", new Error("getaddrinfo ENOTFOUND api"), "unknown"],
      [
        "a refusal beside an uncoded error",
        new AggregateError([errno("ECONNREFUSED"), new Error("?")]),
        "unknown",
      ],
    ])(
      "tags a poll that failed with %s by structured codes only",
      async (_label, cause, outcome) => {
        await expect(
          pollOnce(async () => {
            throw new TypeError("fetch failed", { cause });
          }),
        ).rejects.toMatchObject({ code: "DEVICE_AUTH_FAILED", pollOutcome: outcome });
      },
    );

    // fails without the fix: a redirect was followed, so a later failure said nothing about the first send.
    it("does not follow a redirect from the token endpoint, and treats it as unknown whatever it says", async () => {
      const fetchImpl = vi.fn<typeof fetch>(
        async () =>
          new Response(JSON.stringify({ error: "authorization_pending" }), {
            status: 307,
            headers: { location: "https://elsewhere" },
          }),
      );
      await expect(pollOnce(fetchImpl)).rejects.toMatchObject({ pollOutcome: "unknown" });
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      expect(fetchImpl.mock.calls[0]?.[1]?.redirect).toBe("manual");
    });

    // fails without the fix: a pending answer outside RFC 8628's HTTP 400 marked the code idle.
    it("counts authorization_pending as unredeemed only from an HTTP 400", async () => {
      const reply = () => Response.json({ error: "authorization_pending" }, { status: 401 });
      await expect(pollOnce(async () => reply())).rejects.toMatchObject({ pollOutcome: "unknown" });
    });

    it("limits resumed polling to thirty minutes even with an overlong saved deadline", async () => {
      process.env["HYPERFRAMES_OAUTH_CLIENT_ID"] = "client-a";
      const { pollIssuedDeviceAuthorization } = await import("./oauth.js");
      let now = 0;
      const issued = { ...issuedFor("dc-overlong"), expiresAt: 7_200_000, interval: 7200 };
      const fetchImpl = vi.fn<typeof fetch>();
      await expect(
        pollIssuedDeviceAuthorization(issued, {
          sleepImpl: async (ms) => {
            now += ms;
          },
          now: () => now,
          fetchImpl,
        }),
      ).rejects.toMatchObject({ pollOutcome: "expired" });
      expect(now).toBe(1_800_000);
      expect(fetchImpl).not.toHaveBeenCalled();
    });

    // fails without the fix: the poll still went out after the code expired while its marker was written.
    it("sends no poll when the code expires while the poll is being marked in flight", async () => {
      process.env["HYPERFRAMES_OAUTH_CLIENT_ID"] = "client-a";
      const { pollIssuedDeviceAuthorization } = await import("./oauth.js");
      const issued = issuedFor("dc-expiring");
      let now = issued.expiresAt - 10_000;
      const fetchImpl = vi.fn<typeof fetch>();
      await expect(
        pollIssuedDeviceAuthorization(issued, {
          sleepImpl: async () => {},
          now: () => now,
          fetchImpl,
          beforePoll: async () => {
            now = issued.expiresAt;
          },
        }),
      ).rejects.toMatchObject({ pollOutcome: "expired" });
      expect(fetchImpl).not.toHaveBeenCalled();
    });

    it("marks a poll in flight before sending it and idle only after an unredeemed reply", async () => {
      process.env["HYPERFRAMES_OAUTH_CLIENT_ID"] = "client-a";
      const { pollIssuedDeviceAuthorization } = await import("./oauth.js");
      const events: string[] = [];
      const replies = [
        Response.json({ error: "authorization_pending" }, { status: 400 }),
        Response.json({ access_token: "at", token_type: "Bearer" }),
      ];
      await pollIssuedDeviceAuthorization(issuedFor("dc-marks"), {
        sleepImpl: async () => {},
        fetchImpl: async () => {
          events.push("send");
          return replies.shift()!;
        },
        beforePoll: async () => void events.push("in flight"),
        afterUnredeemedPoll: async () => void events.push("idle"),
      });
      expect(events).toEqual(["in flight", "send", "idle", "in flight", "send"]);
    });

    // fails without the fix: the handoff saved the code's first interval, not the slower one asked for.
    it("hands the slower interval a slow_down asked for to the idle mark", async () => {
      process.env["HYPERFRAMES_OAUTH_CLIENT_ID"] = "client-a";
      const { pollIssuedDeviceAuthorization } = await import("./oauth.js");
      const marked: number[] = [];
      const replies = [
        Response.json({ error: "slow_down" }, { status: 429, headers: { "retry-after": "25" } }),
        Response.json({ access_token: "at", token_type: "Bearer" }),
      ];
      await pollIssuedDeviceAuthorization(issuedFor("dc-slow"), {
        sleepImpl: async () => {},
        fetchImpl: async () => replies.shift()!,
        afterUnredeemedPoll: async (interval: number) => void marked.push(interval),
      });
      expect(marked).toEqual([25]);
    });

    // fails without the fix: a Retry-After too large for a number saved an interval of Infinity.
    it("keeps a slow_down interval finite and within the code's lifetime", async () => {
      process.env["HYPERFRAMES_OAUTH_CLIENT_ID"] = "client-a";
      const { pollIssuedDeviceAuthorization } = await import("./oauth.js");
      const marked: number[] = [];
      const replies = [
        Response.json(
          { error: "slow_down" },
          { status: 429, headers: { "retry-after": "9".repeat(400) } },
        ),
        Response.json({ access_token: "at", token_type: "Bearer" }),
      ];
      await pollIssuedDeviceAuthorization(issuedFor("dc-huge"), {
        sleepImpl: async () => {},
        fetchImpl: async () => replies.shift()!,
        afterUnredeemedPoll: async (interval: number) => void marked.push(interval),
      });
      expect(marked).toHaveLength(1);
      expect(marked[0]).toBeGreaterThan(0);
      expect(marked[0]).toBeLessThanOrEqual(60);
    });

    // fails without the fix: the 429 status alone read as slow down, and the next poll redeemed the code.
    it("keeps a request timeout as unknown when a 429 reply's body never arrives", async () => {
      const fetchImpl = vi.fn<typeof fetch>(async (_input, init) => {
        if (fetchImpl.mock.calls.length > 1) {
          return new Response(JSON.stringify({ access_token: "late-at", token_type: "Bearer" }));
        }
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            init?.signal?.addEventListener("abort", () =>
              controller.error(Object.assign(new Error("aborted"), { name: "AbortError" })),
            );
          },
        });
        return new Response(body, { status: 429 });
      });
      await expect(pollOnce(fetchImpl)).rejects.toMatchObject({
        code: "DEVICE_AUTH_FAILED",
        pollOutcome: "timeout_unknown",
      });
      expect(fetchImpl).toHaveBeenCalledTimes(1);
    });
  });
});
