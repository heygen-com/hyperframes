import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync, writeFileSync } from "node:fs";
import { setupTempAuthEnv } from "../auth/_test-utils.js";
import { persistFreshOAuth, refreshTokens } from "../auth/oauth.js";
import { credentialPath } from "../auth/paths.js";
import { readStore, storeGeneration } from "../auth/store.js";

const startFlow = vi.hoisted(() => vi.fn());

vi.mock("../auth/oauth.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../auth/oauth.js")>();
  return {
    ...actual,
    startAuthorizationCodeFlow: startFlow,
  };
});

const { readPlan, signInToOwnSpace } = await import("./plan.js");

const savedLogin = async () => ({ loginId: (await readStore()).credentials.oauth?.login_id ?? "" });

const anHourAgo = () => new Date(Date.now() - 60 * 60 * 1000).toISOString();
const inAnHour = () => new Date(Date.now() + 60 * 60 * 1000).toISOString();

describe("a billing read for a bound login whose token expires mid-wait", () => {
  let fixture: Awaited<ReturnType<typeof setupTempAuthEnv>>;

  beforeEach(async () => {
    fixture = await setupTempAuthEnv("hf-plan-renew-");
  });

  afterEach(async () => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    await fixture.restore();
  });

  // fails without the fix: the expired token was sent as it was, so a payment made during the wait read as nothing.
  it("renews the same login and reads with its new token", async () => {
    await persistFreshOAuth(
      {
        access_token: "first_at",
        refresh_token: "first_rt",
        expires_at: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
      },
      await storeGeneration(),
    );
    const loginId = (await readStore()).credentials.oauth?.login_id ?? "";
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 2 * 60 * 60 * 1000);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.includes("/token")) {
          return Response.json({
            access_token: "renewed_at",
            refresh_token: "renewed_rt",
            expires_in: 3600,
          });
        }
        const auth = new Headers(init?.headers).get("authorization");
        if (auth !== "Bearer renewed_at") return new Response("{}", { status: 401 });
        return Response.json({ data: { subscription: null, usage: { remaining_units: 9 } } });
      }),
    );
    expect(await readPlan(undefined, { loginId })).toMatchObject({ credits: 9 });
    expect((await readStore()).credentials.oauth?.login_id).toBe(loginId);
  });
});

describe("signInToOwnSpace with real refresh and store modules", () => {
  let fixture: Awaited<ReturnType<typeof setupTempAuthEnv>>;

  beforeEach(async () => {
    fixture = await setupTempAuthEnv("hf-plan-signin-");
    startFlow.mockReset();
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    await fixture.restore();
  });

  it("persists the workspace login after refreshing an expired saved token", async () => {
    await persistFreshOAuth(
      { access_token: "expired_at", refresh_token: "saved_rt", expires_at: anHourAgo() },
      await storeGeneration(),
    );
    startFlow.mockResolvedValueOnce({
      tokens: { access_token: "own_at", refresh_token: "own_rt", expires_in: 3600 },
      user: { username: "me0123" },
    });

    const urls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        urls.push(url);
        if (url.includes("/token")) {
          return new Response(
            JSON.stringify({
              access_token: "refreshed_at",
              refresh_token: "rotated_rt",
              expires_in: 3600,
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (url.includes("/users/me")) {
          return new Response(JSON.stringify({ code: 100, data: { username: "me0123" } }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        if (url.includes("/v1/pacific/account.get")) {
          return new Response(
            JSON.stringify({ code: 100, data: { space_info: { space_id: "me0123" } } }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(JSON.stringify({}), { status: 200 });
      }),
    );

    // fails without the fix: billing's poll could read the new workspace against the old baseline.
    const savedAtSwitch: string[] = [];
    const switched = vi.fn(() => void savedAtSwitch.push(readFileSync(credentialPath(), "utf8")));
    const ok = await signInToOwnSpace(
      await savedLogin(),
      5000,
      new AbortController().signal,
      switched,
    );
    expect(ok).toMatchObject({ state: "confirmed", login: { loginId: expect.any(String) } });
    expect(switched).toHaveBeenCalledOnce();
    expect(savedAtSwitch[0]).toContain("refreshed_at");
    expect(savedAtSwitch[0]).not.toContain("own_at");
    expect(urls.filter((u) => u.includes("/token"))).toHaveLength(1);
    expect(urls.filter((u) => u.includes("/revoke"))).toHaveLength(0);
    expect((await readStore()).credentials.oauth?.access_token).toBe("own_at");
  });

  // fails without the fix: revocation reread the unreadable file and gave up, so the unsaved login stayed live.
  it("revokes the unsaved login with its issuer when the credentials file became unreadable", async () => {
    await persistFreshOAuth(
      { access_token: "saved_at", refresh_token: "saved_rt" },
      await storeGeneration(),
    );
    startFlow.mockImplementationOnce(async () => {
      writeFileSync(credentialPath(), "{not json", { mode: 0o600 });
      return {
        tokens: { access_token: "own_at", refresh_token: "own_rt", expires_in: 3600 },
        user: { username: "me0123" },
      };
    });
    const revoked: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.includes("/revoke"))
          revoked.push(new URLSearchParams(String(init?.body)).get("token") ?? "");
        if (url.includes("/users/me")) {
          return new Response(JSON.stringify({ code: 100, data: { username: "me0123" } }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response(JSON.stringify({}), { status: 200 });
      }),
    );
    await expect(
      signInToOwnSpace(await savedLogin(), 5000, new AbortController().signal, () => {}),
    ).rejects.toMatchObject({ code: "LOGIN_CHANGED", discarded: "revoked" });
    expect(revoked.sort()).toEqual(["own_at", "own_rt"]);
  });

  // fails without the fix: a renewal of the same login during the browser wait refused and revoked the new sign-in.
  it("saves the workspace login when the bound login is only renewed during the browser wait", async () => {
    await persistFreshOAuth(
      { access_token: "saved_at", refresh_token: "saved_rt", expires_at: inAnHour() },
      await storeGeneration(),
    );
    const bound = await savedLogin();
    startFlow.mockImplementationOnce(async () => {
      await refreshTokens("saved_rt");
      return {
        tokens: { access_token: "own_at", refresh_token: "own_rt", expires_in: 3600 },
        user: { username: "me0123" },
      };
    });
    const urls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        urls.push(url);
        if (url.includes("/token")) {
          return Response.json({
            access_token: "renewed_at",
            refresh_token: "renewed_rt",
            expires_in: 3600,
          });
        }
        if (url.includes("/users/me"))
          return Response.json({ code: 100, data: { username: "me0123" } });
        if (url.includes("/v1/pacific/account.get")) {
          return Response.json({ code: 100, data: { space_info: { space_id: "me0123" } } });
        }
        return Response.json({});
      }),
    );

    const ok = await signInToOwnSpace(bound, 5000, new AbortController().signal, vi.fn());
    expect(ok).toMatchObject({ state: "confirmed" });
    expect(urls.filter((u) => u.includes("/revoke"))).toHaveLength(0);
    expect((await readStore()).credentials.oauth?.access_token).toBe("own_at");
  });

  it("still refuses and revokes if another login lands during the browser wait after refresh", async () => {
    await persistFreshOAuth(
      { access_token: "expired_at", refresh_token: "saved_rt", expires_at: anHourAgo() },
      await storeGeneration(),
    );
    startFlow.mockImplementationOnce(async () => {
      await persistFreshOAuth(
        { access_token: "concurrent_at", refresh_token: "concurrent_rt" },
        await storeGeneration(),
      );
      return {
        tokens: { access_token: "own_at", refresh_token: "own_rt", expires_in: 3600 },
        user: { username: "me0123" },
      };
    });

    const urls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        urls.push(url);
        if (url.includes("/token")) {
          return new Response(
            JSON.stringify({
              access_token: "refreshed_at",
              refresh_token: "rotated_rt",
              expires_in: 3600,
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (url.includes("/users/me")) {
          return new Response(JSON.stringify({ code: 100, data: { username: "me0123" } }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response(JSON.stringify({}), { status: 200 });
      }),
    );

    const switched = vi.fn();
    await expect(
      signInToOwnSpace(await savedLogin(), 5000, new AbortController().signal, switched),
    ).rejects.toMatchObject({
      code: "LOGIN_CHANGED",
    });
    // fails without the fix: a refused save still told billing to drop the baseline of the login it kept.
    expect(switched).not.toHaveBeenCalled();
    expect(urls.filter((u) => u.includes("/revoke"))).toHaveLength(2);
    expect((await readStore()).credentials.oauth?.access_token).toBe("concurrent_at");
  });
});
