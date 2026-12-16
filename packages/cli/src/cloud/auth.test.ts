import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { promises as fs } from "node:fs";
import { setupTempAuthEnv } from "../auth/_test-utils.js";
import { oauthIdentity } from "../auth/config.js";
import { persistFreshOAuth as persistOAuthFenced } from "../auth/oauth.js";
import { resolveCredential } from "../auth/resolver.js";
import {
  deleteStore,
  readStore,
  storeGeneration,
  updateStore,
  type OAuthTokens,
} from "../auth/store.js";
import { forceRefreshCredentials, refreshIfNeeded, resolveCloudAuthHeaders } from "./auth.js";

const persistFreshOAuth = async (tokens: OAuthTokens): Promise<void> =>
  persistOAuthFenced(tokens, await storeGeneration());

const anHourAgo = () => new Date(Date.now() - 60 * 60 * 1000).toISOString();

function tokenResponse(): Response {
  return new Response(
    JSON.stringify({ access_token: "refreshed", refresh_token: "rotated", expires_in: 3600 }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

describe("cloud auth: login vs HEYGEN_API_KEY", () => {
  let fixture: Awaited<ReturnType<typeof setupTempAuthEnv>>;
  beforeEach(async () => {
    fixture = await setupTempAuthEnv("hf-cloud-auth-");
  });
  afterEach(async () => {
    vi.unstubAllGlobals();
    await fixture.restore();
  });

  it("signs with the login when HEYGEN_API_KEY is also set", async () => {
    await persistFreshOAuth({ access_token: "login-at", refresh_token: "rt" });
    process.env["HEYGEN_API_KEY"] = "env-key";
    const headers = await resolveCloudAuthHeaders();
    expect(headers["authorization"]).toBe("Bearer login-at");
    expect(headers["x-api-key"]).toBeUndefined();
  });

  it("signs with HEYGEN_API_KEY when no login is stored", async () => {
    process.env["HEYGEN_API_KEY"] = "env-key";
    const headers = await resolveCloudAuthHeaders();
    expect(headers["x-api-key"]).toBe("env-key");
    expect(headers["authorization"]).toBeUndefined();
  });

  it("refreshes an expired login instead of using HEYGEN_API_KEY", async () => {
    await persistFreshOAuth({
      access_token: "stale",
      refresh_token: "rt",
      expires_at: anHourAgo(),
    });
    process.env["HEYGEN_API_KEY"] = "env-key";
    const fetchMock = vi.fn(async () => tokenResponse());
    vi.stubGlobal("fetch", fetchMock);
    const headers = await resolveCloudAuthHeaders();
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(headers["authorization"]).toBe("Bearer refreshed");
  });

  it("falls back to HEYGEN_API_KEY when the refresh fails, and does not retry it", async () => {
    await persistFreshOAuth({
      access_token: "stale",
      refresh_token: "rt",
      expires_at: anHourAgo(),
    });
    process.env["HEYGEN_API_KEY"] = "env-key";
    const fetchMock = vi.fn(async () => new Response("invalid_grant", { status: 400 }));
    vi.stubGlobal("fetch", fetchMock);
    expect((await resolveCloudAuthHeaders())["x-api-key"]).toBe("env-key");
    expect((await resolveCloudAuthHeaders())["x-api-key"]).toBe("env-key");
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("keeps the login through a server error, and refreshes again on the next call", async () => {
    await persistFreshOAuth({
      access_token: "stale",
      refresh_token: "rt",
      expires_at: anHourAgo(),
    });
    process.env["HEYGEN_API_KEY"] = "env-key";
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response("unavailable", { status: 503 }))
      .mockResolvedValueOnce(tokenResponse());
    vi.stubGlobal("fetch", fetchMock);
    await expect(resolveCloudAuthHeaders()).rejects.toMatchObject({ code: "API_ERROR" });
    expect((await resolveCloudAuthHeaders())["authorization"]).toBe("Bearer refreshed");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("keeps the login through a reply it cannot read", async () => {
    await persistFreshOAuth({
      access_token: "stale",
      refresh_token: "rt",
      expires_at: anHourAgo(),
    });
    process.env["HEYGEN_API_KEY"] = "env-key";
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ token_type: "Bearer" }), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
        )
        .mockResolvedValueOnce(tokenResponse()),
    );
    await expect(resolveCloudAuthHeaders()).rejects.toMatchObject({ code: "REFRESH_FAILED" });
    expect((await resolveCloudAuthHeaders())["authorization"]).toBe("Bearer refreshed");
  });

  it("keeps the login through a network error", async () => {
    await persistFreshOAuth({
      access_token: "stale",
      refresh_token: "rt",
      expires_at: anHourAgo(),
    });
    process.env["HEYGEN_API_KEY"] = "env-key";
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockRejectedValueOnce(new TypeError("fetch failed"))
        .mockResolvedValueOnce(tokenResponse()),
    );
    await expect(resolveCloudAuthHeaders()).rejects.toThrow("fetch failed");
    expect((await resolveCloudAuthHeaders())["authorization"]).toBe("Bearer refreshed");
  });

  it("sends one refresh for requests that overlap, and signs both with the login", async () => {
    await persistFreshOAuth({
      access_token: "stale",
      refresh_token: "rt",
      expires_at: anHourAgo(),
    });
    process.env["HEYGEN_API_KEY"] = "env-key";
    // The server rotates the token, so a second refresh with "rt" would be refused.
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(tokenResponse())
      .mockResolvedValue(new Response("invalid_grant", { status: 400 }));
    vi.stubGlobal("fetch", fetchMock);
    const both = await Promise.all([resolveCloudAuthHeaders(), resolveCloudAuthHeaders()]);
    expect(both.map((headers) => headers["authorization"])).toEqual([
      "Bearer refreshed",
      "Bearer refreshed",
    ]);
    expect(fetchMock).toHaveBeenCalledOnce();
    expect((await resolveCloudAuthHeaders())["authorization"]).toBe("Bearer refreshed");
  });

  it("adopts a sibling refresh of the same login instead of the env key, but refuses a different saved login", async () => {
    await persistFreshOAuth({
      access_token: "stale",
      refresh_token: "rt",
      expires_at: anHourAgo(),
    });
    process.env["HEYGEN_API_KEY"] = "env-key";
    const fetchMock = vi.fn(async () => new Response("invalid_grant", { status: 400 }));
    vi.stubGlobal("fetch", fetchMock);
    const credential = await resolveCredential();
    const sameLoginId = (await readStore()).credentials.oauth?.login_id;
    expect(sameLoginId).toBeTruthy();

    // Same login_id refreshed by another process in the same logout epoch -> adopted.
    await updateStore(await storeGeneration(), async (read) => {
      const cur = (await read()).credentials;
      return {
        ...cur,
        oauth: {
          ...cur.oauth!,
          access_token: "other-process-same-login",
          refresh_token: "rt2",
          expires_at: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
        },
      };
    });
    expect(await refreshIfNeeded(credential)).toMatchObject({
      type: "oauth",
      access_token: "other-process-same-login",
      loginId: sameLoginId,
    });
    expect(fetchMock).not.toHaveBeenCalled();

    // A different login_id installed by another process -> refused (neither adopted nor env fallback).
    await persistFreshOAuth({ access_token: "different-account", refresh_token: "rt-other" });
    await expect(refreshIfNeeded(credential, { envFallback: true })).rejects.toMatchObject({
      code: "LOGIN_CHANGED",
    });
    expect((await resolveCloudAuthHeaders())["authorization"]).toBe("Bearer different-account");
  });

  it("surfaces the refresh error when no env key is set", async () => {
    await persistFreshOAuth({
      access_token: "stale",
      refresh_token: "rt",
      expires_at: anHourAgo(),
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("invalid_grant", { status: 400 })),
    );
    await expect(resolveCloudAuthHeaders()).rejects.toMatchObject({ code: "REFRESH_FAILED" });
  });

  it("does not fall back to HEYGEN_API_KEY unless the caller explicitly opts in", async () => {
    await persistFreshOAuth({
      access_token: "stale",
      refresh_token: "rt",
      expires_at: anHourAgo(),
    });
    process.env["HEYGEN_API_KEY"] = "env-key";
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("invalid_grant", { status: 400 })),
    );
    const credential = await resolveCredential();
    await expect(refreshIfNeeded(credential)).rejects.toMatchObject({
      code: "REFRESH_FAILED",
    });
    await expect(refreshIfNeeded(credential, { envFallback: false })).rejects.toMatchObject({
      code: "REFRESH_FAILED",
    });
    expect(await refreshIfNeeded(credential, { envFallback: true })).toEqual({
      type: "api_key",
      key: "env-key",
      source: "env",
    });
  });

  it("switches to HEYGEN_API_KEY after explicit opt-in forceRefreshCredentials, and refuses after account switch or logout", async () => {
    await persistFreshOAuth({ access_token: "revoked", refresh_token: "rt" });
    process.env["HEYGEN_API_KEY"] = "env-key";
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("invalid_grant", { status: 400 })),
    );
    const prior = await resolveCredential();
    // Omitted envFallback does not switch credentials.
    await expect(forceRefreshCredentials(prior)).rejects.toMatchObject({
      code: "REFRESH_FAILED",
    });
    expect((await resolveCloudAuthHeaders())["authorization"]).toBe("Bearer revoked");

    // Explicit opt-in switches to HEYGEN_API_KEY when the same login is still on disk.
    expect(await forceRefreshCredentials(prior, { envFallback: true })).toEqual({
      type: "api_key",
      key: "env-key",
      source: "env",
    });
    expect((await resolveCloudAuthHeaders())["x-api-key"]).toBe("env-key");

    // After logout, forceRefreshCredentials refuses env fallback for the prior login.
    await deleteStore();
    await expect(forceRefreshCredentials(prior, { envFallback: true })).rejects.toMatchObject({
      code: "LOGIN_CHANGED",
    });
  });

  describe("a credentials file from before logout epochs", () => {
    const writeLegacyFile = async () => {
      const { credentialPath } = await import("../auth/paths.js");
      const oauth = { access_token: "legacy_at", refresh_token: "legacy_rt", ...oauthIdentity() };
      await fs.writeFile(credentialPath(), JSON.stringify({ oauth }), { mode: 0o600 });
    };
    const refusedAfter = (during: () => Promise<unknown>) =>
      vi.fn(async () => {
        await during();
        return new Response("invalid_grant", { status: 400 });
      });

    // fails without the fix: the refresh tagged the file first, and recovery read the tag as a logout.
    it("switches to the opted-in shell key when the refresh is refused", async () => {
      await writeLegacyFile();
      process.env["HEYGEN_API_KEY"] = "env-key";
      vi.stubGlobal(
        "fetch",
        refusedAfter(async () => {}),
      );
      expect(
        await forceRefreshCredentials(await resolveCredential(), { envFallback: true }),
      ).toEqual({ type: "api_key", key: "env-key", source: "env" });
    });

    // fails without the fix: a newer saved token with the same refresh token still let the refusal switch keys.
    it("refuses the shell key when another refresh saved a newer token before the refusal", async () => {
      await writeLegacyFile();
      process.env["HEYGEN_API_KEY"] = "env-key";
      const prior = await resolveCredential();
      vi.stubGlobal(
        "fetch",
        refusedAfter(async () =>
          updateStore(await storeGeneration(), async (read) => {
            const { oauth } = (await read()).credentials;
            return { oauth: { ...oauth!, access_token: "newer_at", login_id: "login-1" } };
          }),
        ),
      );
      await expect(forceRefreshCredentials(prior, { envFallback: true })).rejects.toMatchObject({
        code: "REFRESH_FAILED",
      });
    });

    // fails without the fix: a file from before revisions matched on its tokens alone after an expiry-only change.
    it("sends nothing for a caller whose file changed only its expiry since it was read", async () => {
      await writeLegacyFile();
      const prior = await resolveCredential();
      await updateStore(await storeGeneration(), async (read) => {
        const { oauth } = (await read()).credentials;
        return { oauth: { ...oauth!, expires_at: new Date(Date.now() + 3_600_000).toISOString() } };
      });
      const fetchMock = vi.fn(async () => tokenResponse());
      vi.stubGlobal("fetch", fetchMock);
      await expect(forceRefreshCredentials(prior)).rejects.toMatchObject({ code: "LOGIN_CHANGED" });
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("refuses the shell key when a logout lands during the refused refresh", async () => {
      await writeLegacyFile();
      process.env["HEYGEN_API_KEY"] = "env-key";
      const prior = await resolveCredential();
      vi.stubGlobal(
        "fetch",
        refusedAfter(async () => {
          await deleteStore();
          await persistFreshOAuth({ access_token: "other_at", refresh_token: "other_rt" });
        }),
      );
      await expect(forceRefreshCredentials(prior, { envFallback: true })).rejects.toMatchObject({
        code: "REFRESH_FAILED",
      });
    });
  });

  // fails without the fix: the same login id let a refusal of the old refresh token switch to the shell key.
  it("refuses the shell key when only the refresh token rotated before the refusal", async () => {
    await persistFreshOAuth({ access_token: "revoked", refresh_token: "rt" });
    process.env["HEYGEN_API_KEY"] = "env-key";
    const prior = await resolveCredential();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        await updateStore(await storeGeneration(), async (read) => {
          const { oauth } = (await read()).credentials;
          return { oauth: { ...oauth!, refresh_token: "rt-rotated" } };
        });
        return new Response("invalid_grant", { status: 400 });
      }),
    );
    expect(await forceRefreshCredentials(prior, { envFallback: true })).toMatchObject({
      type: "oauth",
      refresh_token: "rt-rotated",
    });
  });

  describe("after a renewal that changed only the expiry", () => {
    const renewal = () =>
      new Response(JSON.stringify({ access_token: "at0", expires_in: 3600 }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });

    // fails without the fix: the stale caller matched the renewed grant's tokens and exchanged again.
    it("takes the renewed login for a caller that read the earlier one, without a second exchange", async () => {
      await persistFreshOAuth({
        access_token: "at0",
        refresh_token: "rt0",
        expires_at: anHourAgo(),
      });
      const stale = await resolveCredential();
      const fetchMock = vi.fn(async () => renewal());
      vi.stubGlobal("fetch", fetchMock);
      await forceRefreshCredentials(await resolveCredential());
      const adopted = await forceRefreshCredentials(stale);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(adopted).toMatchObject({ type: "oauth", access_token: "at0" });
    });

    // fails without the fix: the old grant's tokens still matched, so its refusal picked the shell key.
    it("never switches to the shell key when a renewal saved a newer expiry before the refusal", async () => {
      await persistFreshOAuth({ access_token: "at0", refresh_token: "rt0" });
      process.env["HEYGEN_API_KEY"] = "env-key";
      const prior = await resolveCredential();
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => {
          await updateStore(await storeGeneration(), async (read) => {
            const { oauth } = (await read()).credentials;
            const later = new Date(Date.now() + 3_600_000).toISOString();
            return { oauth: { ...oauth!, expires_at: later } };
          });
          return new Response("invalid_grant", { status: 400 });
        }),
      );
      const after = await forceRefreshCredentials(prior, { envFallback: true });
      expect(after).toMatchObject({ type: "oauth", access_token: "at0" });
    });
  });

  it("returns the post-refresh storeGeneration so a fenced follow-up write succeeds", async () => {
    await persistFreshOAuth({
      access_token: "stale",
      refresh_token: "rt",
      expires_at: anHourAgo(),
    });
    const before = await storeGeneration();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => tokenResponse()),
    );
    const credential = await resolveCredential();
    const refreshed = await refreshIfNeeded(credential);
    const after = await storeGeneration();

    expect(after).not.toBe(before);
    expect(refreshed.type).toBe("oauth");
    if (refreshed.type !== "oauth") throw new Error("expected oauth credential");
    expect(refreshed.storeGeneration).toBe(after);
    await expect(
      persistOAuthFenced(
        { access_token: "next", refresh_token: "next_rt" },
        refreshed.storeGeneration!,
      ),
    ).resolves.toBeUndefined();
  });

  it("delivers the post-refresh storeGeneration to overlapping callers sharing one refresh", async () => {
    await persistFreshOAuth({
      access_token: "stale",
      refresh_token: "rt",
      expires_at: anHourAgo(),
    });
    const fetchMock = vi.fn(async () => tokenResponse());
    vi.stubGlobal("fetch", fetchMock);
    const first = await resolveCredential();
    const second = await resolveCredential();

    const [a, b] = await Promise.all([refreshIfNeeded(first), refreshIfNeeded(second)]);
    const after = await storeGeneration();
    expect(fetchMock).toHaveBeenCalledOnce();
    if (a.type !== "oauth" || b.type !== "oauth") throw new Error("expected oauth credentials");
    expect(a.storeGeneration).toBe(after);
    expect(b.storeGeneration).toBe(after);
  });
});
