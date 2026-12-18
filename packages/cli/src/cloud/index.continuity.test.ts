import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setupTempAuthEnv } from "../auth/_test-utils.js";
import { persistFreshOAuth as persistOAuthFenced } from "../auth/oauth.js";
import { deleteStore, storeGeneration, type OAuthTokens } from "../auth/store.js";
import { createCloudClient } from "./index.js";

const persistFreshOAuth = async (tokens: OAuthTokens): Promise<void> =>
  persistOAuthFenced(tokens, await storeGeneration());

const jsonResponse = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

describe("createCloudClient 401 retry account continuity", () => {
  let fixture: Awaited<ReturnType<typeof setupTempAuthEnv>>;

  beforeEach(async () => {
    fixture = await setupTempAuthEnv("hf-cloud-401-");
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    await fixture.restore();
  });

  it("refuses to replay a 401 request under a different account signed in during attempt 1", async () => {
    await persistFreshOAuth({ access_token: "account-a-at", refresh_token: "account-a-rt" });
    process.env["HEYGEN_API_KEY"] = "env-key";

    const apiAuthHeaders: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        const headers = new Headers(init?.headers);
        apiAuthHeaders.push(headers.get("authorization") ?? headers.get("x-api-key") ?? "");
        if (url.includes("/renders/")) {
          // Account B signs in while attempt 1 is in flight and gets 401.
          await persistFreshOAuth({ access_token: "account-b-at", refresh_token: "account-b-rt" });
          return jsonResponse(401, { error: { message: "token revoked", code: "unauthorized" } });
        }
        return jsonResponse(200, { access_token: "should-not-happen", expires_in: 3600 });
      }),
    );

    const client = await createCloudClient();
    await expect(client.getRender({ render_id: "hfr_1" })).rejects.toMatchObject({
      name: "HyperframesApiError",
      status: 401,
    });
    expect(apiAuthHeaders).toEqual(["Bearer account-a-at"]);
  });

  it("refuses to replay a 401 request after logout even when HEYGEN_API_KEY is set", async () => {
    await persistFreshOAuth({ access_token: "account-a-at", refresh_token: "account-a-rt" });
    process.env["HEYGEN_API_KEY"] = "env-key";

    const apiAuthHeaders: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        const headers = new Headers(init?.headers);
        apiAuthHeaders.push(headers.get("authorization") ?? headers.get("x-api-key") ?? "");
        if (url.includes("/renders/")) {
          await deleteStore();
          return jsonResponse(401, { error: { message: "token revoked", code: "unauthorized" } });
        }
        return new Response("invalid_grant", { status: 400 });
      }),
    );

    const client = await createCloudClient();
    await expect(client.getRender({ render_id: "hfr_1" })).rejects.toMatchObject({
      name: "HyperframesApiError",
      status: 401,
    });
    expect(apiAuthHeaders).toEqual(["Bearer account-a-at"]);
  });

  it("replays a 401 request with the refreshed token for the same account without switching to a later login", async () => {
    await persistFreshOAuth({ access_token: "account-a-at", refresh_token: "account-a-rt" });

    const renderHeaders: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        const headers = new Headers(init?.headers);
        if (url.includes("/oauth/token")) {
          return jsonResponse(200, {
            access_token: "account-a-refreshed",
            refresh_token: "account-a-rt2",
            expires_in: 3600,
          });
        }
        renderHeaders.push(headers.get("authorization") ?? "");
        if (renderHeaders.length === 1) {
          return jsonResponse(401, { error: { message: "expired", code: "unauthorized" } });
        }
        return jsonResponse(200, { data: { id: "hfr_1", status: "complete" } });
      }),
    );

    const client = await createCloudClient();
    const render = await client.getRender({ render_id: "hfr_1" });
    expect(render).toEqual({ id: "hfr_1", status: "complete" });
    expect(renderHeaders).toEqual(["Bearer account-a-at", "Bearer account-a-refreshed"]);
  });

  it("refuses to switch a bound 401 retry to HEYGEN_API_KEY when HeyGen refuses the OAuth refresh", async () => {
    await persistFreshOAuth({ access_token: "account-a-at", refresh_token: "account-a-rt" });
    process.env["HEYGEN_API_KEY"] = "env-key";

    const apiAuthHeaders: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        const headers = new Headers(init?.headers);
        if (url.includes("/oauth/token")) {
          return new Response("invalid_grant", { status: 400 });
        }
        apiAuthHeaders.push(headers.get("authorization") ?? headers.get("x-api-key") ?? "");
        return jsonResponse(401, { error: { message: "token revoked", code: "unauthorized" } });
      }),
    );

    const client = await createCloudClient();
    await expect(client.getRender({ render_id: "hfr_1" })).rejects.toMatchObject({
      name: "HyperframesApiError",
      status: 401,
    });
    expect(apiAuthHeaders).toEqual(["Bearer account-a-at"]);
  });
});
