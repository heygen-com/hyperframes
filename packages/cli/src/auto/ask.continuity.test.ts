import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setupTempAuthEnv } from "../auth/_test-utils.js";
import { persistFreshOAuth as persistOAuthFenced } from "../auth/oauth.js";
import { deleteStore, storeGeneration, type OAuthTokens } from "../auth/store.js";
import { HttpAsker } from "./ask.js";

const persistFreshOAuth = async (tokens: OAuthTokens): Promise<void> =>
  persistOAuthFenced(tokens, await storeGeneration());

const sampleRequest = {
  run_id: "r1",
  job: "plan" as const,
  attempt: 0,
  parts: [{ text: "hello" }],
  refused: null,
};

describe("HttpAsker 401 retry account continuity", () => {
  let fixture: Awaited<ReturnType<typeof setupTempAuthEnv>>;

  beforeEach(async () => {
    fixture = await setupTempAuthEnv("hf-ask-401-");
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    await fixture.restore();
  });

  it("refuses to replay a 401 ask under a different account signed in during attempt 1", async () => {
    await persistFreshOAuth({ access_token: "account-a-at", refresh_token: "account-a-rt" });
    process.env["HEYGEN_API_KEY"] = "env-key";

    const askHeaders: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        const headers = new Headers(init?.headers);
        if (url.includes("/auto/ask")) {
          askHeaders.push(headers.get("authorization") ?? headers.get("x-api-key") ?? "");
          await persistFreshOAuth({ access_token: "account-b-at", refresh_token: "account-b-rt" });
          return new Response("unauthorized", { status: 401 });
        }
        return new Response("unexpected", { status: 500 });
      }),
    );

    const asker = new HttpAsker("https://auto.test");
    await expect(asker.ask(sampleRequest)).rejects.toMatchObject({ code: "LOGIN_CHANGED" });
    expect(askHeaders).toEqual(["Bearer account-a-at"]);
  });

  it("refuses to replay a 401 ask after logout even when HEYGEN_API_KEY is set", async () => {
    await persistFreshOAuth({ access_token: "account-a-at", refresh_token: "account-a-rt" });
    process.env["HEYGEN_API_KEY"] = "env-key";

    const askHeaders: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        const headers = new Headers(init?.headers);
        if (url.includes("/auto/ask")) {
          askHeaders.push(headers.get("authorization") ?? headers.get("x-api-key") ?? "");
          await deleteStore();
          return new Response("unauthorized", { status: 401 });
        }
        return new Response("invalid_grant", { status: 400 });
      }),
    );

    const asker = new HttpAsker("https://auto.test");
    await expect(asker.ask(sampleRequest)).rejects.toMatchObject({ code: "LOGIN_CHANGED" });
    expect(askHeaders).toEqual(["Bearer account-a-at"]);
  });

  it("replays a 401 ask with the refreshed token for the same account", async () => {
    await persistFreshOAuth({ access_token: "account-a-at", refresh_token: "account-a-rt" });

    const askHeaders: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        const headers = new Headers(init?.headers);
        if (url.includes("/oauth/token")) {
          return new Response(
            JSON.stringify({
              access_token: "account-a-refreshed",
              refresh_token: "account-a-rt2",
              expires_in: 3600,
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        askHeaders.push(headers.get("authorization") ?? "");
        if (askHeaders.length === 1) return new Response("unauthorized", { status: 401 });
        return new Response(JSON.stringify({ text: "{}", model: "m", last: true }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }),
    );

    const asker = new HttpAsker("https://auto.test");
    const answer = await asker.ask(sampleRequest);
    expect(answer.text).toBe("{}");
    expect(askHeaders).toEqual(["Bearer account-a-at", "Bearer account-a-refreshed"]);
  });

  it("refuses to switch a bound 401 ask retry to HEYGEN_API_KEY when HeyGen refuses the OAuth refresh", async () => {
    await persistFreshOAuth({ access_token: "account-a-at", refresh_token: "account-a-rt" });
    process.env["HEYGEN_API_KEY"] = "env-key";

    const askHeaders: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        const headers = new Headers(init?.headers);
        if (url.includes("/oauth/token")) {
          return new Response("invalid_grant", { status: 400 });
        }
        askHeaders.push(headers.get("authorization") ?? headers.get("x-api-key") ?? "");
        return new Response("unauthorized", { status: 401 });
      }),
    );

    const asker = new HttpAsker("https://auto.test");
    await expect(asker.ask(sampleRequest)).rejects.toMatchObject({ code: "REFRESH_FAILED" });
    expect(askHeaders).toEqual(["Bearer account-a-at"]);
  });
});
