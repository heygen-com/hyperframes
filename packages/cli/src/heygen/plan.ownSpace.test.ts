import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setupTempAuthEnv } from "../auth/_test-utils.js";
import { persistFreshOAuth } from "../auth/oauth.js";
import { readStore, storeGeneration } from "../auth/store.js";

vi.mock("../auth/loopback.js", () => ({
  startLoopback: vi.fn(async () => ({
    result: Promise.resolve({
      code: "auth_code",
      redirectUri: "http://127.0.0.1:12345/oauth/callback",
    }),
    redirectUri: "http://127.0.0.1:12345/oauth/callback",
    startUrl: (signInPage: string) => signInPage,
    timeoutLabel: "5 minutes",
    close: vi.fn(async () => {}),
  })),
}));
vi.mock("../auth/browser.js", () => ({ openBrowser: vi.fn(async () => ({ opened: true })) }));

const { signInToOwnSpace } = await import("./plan.js");

const savedLogin = async () => ({ loginId: (await readStore()).credentials.oauth?.login_id ?? "" });

const json = (body: unknown) =>
  new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });

describe("signInToOwnSpace through the real browser sign-in and store", () => {
  let fixture: Awaited<ReturnType<typeof setupTempAuthEnv>>;
  const revoked: string[] = [];

  beforeEach(async () => {
    fixture = await setupTempAuthEnv("hf-plan-own-space-");
    revoked.length = 0;
    let issued = 0;
    vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.includes("/revoke")) {
        revoked.push(new URLSearchParams(String(init?.body)).get("token") ?? "");
        return new Response(null, { status: 200 });
      }
      if (url.includes("/token")) {
        issued += 1;
        return json({
          access_token: `own_at_${issued}`,
          refresh_token: "own_rt",
          expires_in: 3600,
        });
      }
      if (url.includes("/users/me")) return json({ code: 100, data: { username: "me0123" } });
      if (url.includes("/v1/pacific/account.get")) {
        return json({ code: 100, data: { space_info: { space_id: "me0123" } } });
      }
      return json({});
    });
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    await fixture.restore();
  });

  // fails without the fix: a saved login with no owned profile was refused, so it could never renew.
  it("renews a login saved without an owned profile, then renews it again", async () => {
    await persistFreshOAuth(
      {
        access_token: "saved_at",
        refresh_token: "saved_rt",
        expires_at: new Date(Date.now() + 3_600_000).toISOString(),
      },
      await storeGeneration(),
    );
    const stop = new AbortController().signal;

    expect(await signInToOwnSpace(await savedLogin(), 5000, stop, () => {})).toMatchObject({
      state: "confirmed",
    });
    const first = (await readStore()).credentials;
    expect(first.oauth?.access_token).toBe("own_at_1");
    expect(first.user?.owner).toMatchObject({ type: "oauth", login_id: first.oauth?.login_id });

    expect(await signInToOwnSpace(await savedLogin(), 5000, stop, () => {})).toMatchObject({
      state: "confirmed",
    });
    expect((await readStore()).credentials.oauth?.access_token).toBe("own_at_2");
    expect(revoked).toEqual([]);
  });
});
