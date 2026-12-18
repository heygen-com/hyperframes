import { mkdir } from "node:fs/promises";
import { stripVTControlCharacters } from "node:util";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ownedProfile, writeStore } from "../../auth/_test-utils.js";
import { setupTempAuthEnv, type EnvFixture } from "../../auth/_test-utils.js";
import { persistFreshOAuth as persistAt } from "../../auth/oauth.js";
import { grantIdentity, readStore, storeGeneration, type OAuthTokens } from "../../auth/store.js";

const persistFreshOAuth = async (tokens: OAuthTokens) => persistAt(tokens, await storeGeneration());
import { consumeCommandResult } from "../../utils/commandResult.js";

// Mock only AuthClient so the live /v3/users/me probe is controllable;
// keep the real store/resolver/user helpers so the test exercises the
// actual on-disk persisted-user-block surfacing.
//   - apiReject: throw ErrApi on getCurrentUser (simulates an API blip)
//   - user:      the live identity returned on success
const probeState = vi.hoisted(
  () =>
    ({
      apiReject: false,
      apiDetail: "service unavailable",
      offline: false,
      user: { email: "live@example.com" },
      triggerRefresh: false,
      refreshExtra: {},
      refreshCalls: [] as Array<{ rt: string; opts: Record<string, unknown> | undefined }>,
      whileCheckingUser: undefined as (() => Promise<void>) | undefined,
    }) as {
      apiReject: boolean;
      apiDetail: string;
      offline: boolean;
      user: Record<string, unknown>;
      triggerRefresh: boolean;
      refreshExtra: Record<string, unknown>;
      refreshCalls: Array<{ rt: string; opts: Record<string, unknown> | undefined }>;
      whileCheckingUser?: () => Promise<void>;
    },
);

vi.mock("../../auth/index.js", async (orig) => {
  const actual = await orig<typeof import("../../auth/index.js")>();
  class MockAuthClient {
    private readonly onRefresh?: (rt: string) => Promise<unknown>;
    constructor(opts?: { onUnauthenticatedRefresh?: (rt: string) => Promise<unknown> }) {
      this.onRefresh = opts?.onUnauthenticatedRefresh;
    }
    async getCurrentUser(cred?: { refresh_token?: string }): Promise<Record<string, unknown>> {
      if (probeState.whileCheckingUser) {
        await probeState.whileCheckingUser();
      }
      if (probeState.triggerRefresh && this.onRefresh && cred?.refresh_token) {
        await this.onRefresh(cred.refresh_token);
      }
      if (probeState.offline) {
        const { explainNetworkFailure } = await import("../../utils/networkFailure.js");
        const lookup = Object.assign(new Error("getaddrinfo ENOTFOUND api.heygen.com"), {
          code: "ENOTFOUND",
        });
        throw explainNetworkFailure(
          new TypeError("fetch failed", { cause: lookup }),
          "https://api.heygen.com/v3/users/me",
        );
      }
      if (probeState.apiReject) {
        const { ErrApi } = await import("../../auth/errors.js");
        throw ErrApi(503, probeState.apiDetail);
      }
      return probeState.user;
    }
  }
  return {
    ...actual,
    AuthClient: MockAuthClient,
    refreshTokens: async (rt: string, opts?: Record<string, unknown>) => {
      if (probeState.triggerRefresh) {
        probeState.refreshCalls.push({ rt, opts });
        return { access_token: "fresh-at", refresh_token: rt, ...probeState.refreshExtra };
      }
      return actual.refreshTokens(rt, opts);
    },
  };
});

const KEY_OWNER = { type: "api_key", api_key_id: "key-1" } as const;

/** Writes `email` as the profile of the OAuth login saved now, as its sign-in would. */
async function stampOAuthProfile(email: string): Promise<void> {
  const { storeGeneration: gen, updateStore } = await import("../../auth/store.js");
  await updateStore(await gen(), async (read) => {
    const { credentials } = await read();
    const loginId = credentials.oauth?.login_id ?? "";
    return { ...credentials, user: ownedProfile({ email }, { type: "oauth", login_id: loginId }) };
  });
}

describe("auth status — persisted user block surface", () => {
  let envFixture: EnvFixture;
  let stdout: string[];

  beforeEach(async () => {
    envFixture = await setupTempAuthEnv("hf-status-99-");
    probeState.apiReject = false;
    probeState.apiDetail = "service unavailable";
    probeState.offline = false;
    probeState.user = { email: "live@example.com" };
    probeState.triggerRefresh = false;
    probeState.refreshExtra = {};
    probeState.refreshCalls = [];
    probeState.whileCheckingUser = undefined;
    stdout = [];
    consumeCommandResult();
    vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      stdout.push(args.join(" "));
    });
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(async () => {
    consumeCommandResult();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    await envFixture.restore();
  });

  async function runStatus(asJson: boolean): Promise<number> {
    const cmd = (await import("./status.js")).default;
    await (cmd.run as (ctx: { args: Record<string, unknown> }) => Promise<void>)({
      args: { json: asJson },
    });
    return consumeCommandResult().exitCode;
  }

  function lastJson(): Record<string, unknown> {
    return JSON.parse(stdout[stdout.length - 1] ?? "{}");
  }

  it("reports host-managed OAuth without showing its token or a stored identity", async () => {
    process.env["HEYGEN_ACCESS_TOKEN"] = "fixture-host-secret";
    await writeStore({ user: { email: "stored@example.com" } });
    expect(await runStatus(true)).toBe(0);
    expect(lastJson()).toMatchObject({ source: "env_oauth", persisted_user: null });
    expect(await runStatus(false)).toBe(0);
    expect(stdout.join("\n")).toContain("env (HEYGEN_ACCESS_TOKEN)");
    expect(stdout.join("\n")).not.toContain("fixture-host-secret");
    expect(stdout.join("\n")).not.toContain("stored@example.com");
  });

  it("reports the HyperFrames balance it read and a login that holds a refresh token as refreshable", async () => {
    vi.stubGlobal("fetch", async (url: string) =>
      String(url).includes("/v1/payment/hyperframes/subscription")
        ? new Response(
            JSON.stringify({
              data: {
                subscription: { plan_name: "pro", status: "active" },
                usage: { remaining_units: 1234 },
              },
            }),
          )
        : new Response("{}"),
    );
    const expires_at = new Date(Date.now() + 3_600_000).toISOString();
    await persistFreshOAuth({ access_token: "at", refresh_token: "rt", expires_at });
    expect(await runStatus(true)).toBe(0);
    expect(lastJson()).toMatchObject({
      hyperframes: { plan: "pro", credits: 1234 },
      hyperframes_balance: 1234,
      refreshable: true,
    });
  });

  it("lines every value of the human rows up in one column", async () => {
    probeState.user = {
      email: "live@example.com",
      billing_type: "wallet",
      wallet: { remaining_balance: 5 },
    };
    await writeStore({ api_key: "hg_x" });
    expect(await runStatus(false)).toBe(0);
    const plain = stdout.map((line) => stripVTControlCharacters(line));
    const starts = plain.map((line) => line.search(/(?<=: +)\S/));
    expect(plain.length).toBeGreaterThan(2);
    expect(new Set(starts).size).toBe(1);
  });

  async function configureBillingCredential(mode: string): Promise<void> {
    if (mode === "api_key") {
      await writeStore({ api_key: "hg_x" });
      return;
    }
    if (mode === "host") {
      process.env["HEYGEN_ACCESS_TOKEN"] = "host-at";
      return;
    }
    if (mode === "hyperframes_dev") process.env["HYPERFRAMES_ENV"] = "dev";
    if (mode === "custom") process.env["HYPERFRAMES_OAUTH_CLIENT_ID"] = "custom-client";
    await persistFreshOAuth({ access_token: "at", refresh_token: "rt" });
  }

  it.each([
    ["hyperframes", "hyperframes"],
    ["hyperframes_dev", "hyperframes"],
    ["custom", "unknown"],
    ["host", "unknown"],
    ["api_key", "heygen"],
  ])("keeps %s billing distinct from generic account balances", async (mode, product) => {
    probeState.user = {
      email: "live@example.com",
      billing_type: "subscription",
      wallet: { remaining_balance: 99 },
      subscription: { plan: "HeyGen Pro" },
    };
    await configureBillingCredential(mode);
    expect(await runStatus(true)).toBe(0);
    const payload = lastJson();
    expect(payload["billing_product"]).toBe(product);
    expect(payload["user"]).toEqual(probeState.user);
    if (mode !== "api_key") {
      expect(payload["hyperframes_balance"]).toBeNull();
      expect(payload["billing_notice"]).toContain("HeyGen account");
    }
    stdout = [];
    expect(await runStatus(false)).toBe(0);
    const text = stdout.join("\n");
    if (mode === "hyperframes_dev") expect(text).toContain(join("dev", "credentials"));
    if (mode === "api_key") {
      expect(text).toContain("Wallet:");
      expect(text).toMatch(/^Wallet:\s+99$/m);
    } else {
      expect(text).not.toMatch(/^Wallet:/m);
      expect(text).not.toContain("HeyGen Pro");
      expect(text).toContain(
        mode.startsWith("hyperframes")
          ? "HyperFrames balance unavailable"
          : "OAuth product not verified",
      );
    }
  });

  it("names `hyperframes` as the plan, not the HeyGen app's, when the HyperFrames plan is shown", async () => {
    vi.stubGlobal(
      "fetch",
      async () =>
        new Response(
          JSON.stringify({
            data: {
              subscription: { plan_name: "pro", status: "active" },
              usage: { remaining_units: 25000 },
            },
          }),
        ),
    );
    await configureBillingCredential("hyperframes");
    expect(await runStatus(true)).toBe(0);
    const payload = lastJson();
    expect(payload["hyperframes"]).toEqual({ plan: "pro", credits: 25000 });
    expect(payload["billing_notice"]).toContain("`hyperframes` is the HyperFrames plan");
    expect(payload["billing_notice"]).not.toContain("unavailable");
    stdout = [];
    expect(await runStatus(false)).toBe(0);
    const text = stdout.join("\n");
    expect(text).toContain("pro plan, 25,000 credits");
    expect(text).not.toContain("balance unavailable");
    expect(text).toMatch(/^Manage or cancel your plan: https:\/\/hyperframes\.studio\/billing\?/m);
  });

  it("surfaces the persisted user block (with resolved display_name) for a file credential", async () => {
    await writeStore({
      api_key: "hg_x",
      api_key_id: "key-1",
      user: ownedProfile(
        { email: "jane@example.com", first_name: "Jane", last_name: "Doe", username: "jdoe" },
        KEY_OWNER,
      ),
    });

    const code = await runStatus(true);
    expect(code).toBe(0);
    const payload = lastJson();
    expect(payload["source"]).toBe("file_json");
    expect(payload["persisted_user"]).toEqual({
      email: "jane@example.com",
      first_name: "Jane",
      last_name: "Doe",
      username: "jdoe",
      display_name: "jane@example.com",
    });
  });

  it("backwards-compat: a file credential with no user block reports persisted_user: null", async () => {
    await writeStore({ api_key: "hg_legacy" });

    const code = await runStatus(true);
    expect(code).toBe(0);
    const payload = lastJson();
    expect(payload["persisted_user"]).toBeNull();
    // The live `user` field (from the API probe) is unchanged / additive.
    expect(payload["user"]).toEqual({ email: "live@example.com" });
  });

  it("skips the persisted block for an env-sourced credential (could be a different key)", async () => {
    // Seed a file-side user block, then resolve via the env key — the
    // active credential is env, so the file block must NOT be surfaced.
    await writeStore({ api_key: "hg_file", user: { email: "file-user@example.com" } });
    process.env["HEYGEN_API_KEY"] = "hg_env_key";

    const code = await runStatus(true);
    expect(code).toBe(0);
    const payload = lastJson();
    expect(payload["source"]).toBe("env");
    expect(payload["persisted_user"]).toBeNull();
  });

  it("falls back to the cached identity in human output when the live probe fails", async () => {
    await writeStore({
      api_key: "hg_x",
      api_key_id: "key-1",
      user: ownedProfile({ email: "cached@example.com" }, KEY_OWNER),
    });
    probeState.apiReject = true;

    const code = await runStatus(false);
    expect(code).toBe(1); // API failure → non-zero exit
    const text = stdout.join("\n");
    expect(text).toContain("API check failed");
    expect(text).toContain("cached@example.com");
    expect(text).toContain("cached");
  });

  it("reports an unreachable API as such, with the host and a next step, instead of a bare fetch failure", async () => {
    await writeStore({
      api_key: "hg_x",
      api_key_id: "key-1",
      user: ownedProfile({ email: "cached@example.com" }, KEY_OWNER),
    });
    probeState.offline = true;

    expect(await runStatus(true)).toBe(1);
    expect(String(lastJson()["api_error"])).toMatch(
      /^Could not reach api\.heygen\.com: .*offline\. Check the internet connection/,
    );
    expect(await runStatus(false)).toBe(1);
    expect(stdout.join("\n")).toContain("cached@example.com");
  });

  describe("rows printed for people", () => {
    const ESC = String.fromCharCode(27);
    const ODD = `od${ESC}[2Jd\x07`;
    const SHOWN = "od\\x1b[2Jd\\x07";
    const expectNoRawCodes = (text: string): void => {
      expect(text.replace(new RegExp(`${ESC}\\[[0-9;]*m`, "g"), "")).not.toContain(ESC);
      expect(text).not.toContain("\x07");
    };

    // fails without the fix: the account and billing values are printed as they arrived.
    it("shows control characters in the account and billing rows as text", async () => {
      probeState.user = {
        email: `${ODD}@example.com`,
        billing_type: `type ${ODD}`,
        wallet: { remaining_balance: 5, currency: `cur ${ODD}` },
        subscription: {
          plan: `plan ${ODD}`,
          credits: { premium_credits: { remaining: 3, resets_at: `${ODD}-01` } },
        },
        usage_based: { spending_current_usd: 1, spending_cap_usd: `cap ${ODD}` },
      };
      await writeStore({ api_key: "hg_x" });
      expect(await runStatus(false)).toBe(0);
      const text = stdout.join("\n");
      for (const row of [
        `${SHOWN}@example.com`,
        `type ${SHOWN}`,
        `5 cur ${SHOWN}`,
        `plan ${SHOWN}`,
        `3 (resets ${SHOWN}`,
        `$1 / $cap ${SHOWN}`,
      ])
        expect(text).toContain(row);
      expectNoRawCodes(text);
    });

    // fails without the fix: the scope and the plan name are printed as they arrived.
    it("shows control characters in the scope and plan rows as text", async () => {
      vi.stubGlobal(
        "fetch",
        async () =>
          new Response(
            JSON.stringify({
              data: {
                subscription: { plan_name: `pro ${ODD}`, status: "active" },
                usage: { remaining_units: 7 },
              },
            }),
          ),
      );
      await persistFreshOAuth({ access_token: "at", refresh_token: "rt", scope: `openid ${ODD}` });
      expect(await runStatus(false)).toBe(0);
      const text = stdout.join("\n");
      expect(text).toContain(`openid ${SHOWN}`);
      expect(text).toContain(`pro ${SHOWN} plan, 7 credits`);
      expectNoRawCodes(text);
    });

    // fails without the fix: the failure reason and the cached name are printed as they arrived.
    it("shows control characters in a failed check and the cached account as text", async () => {
      await writeStore({
        api_key: "hg_x",
        api_key_id: "key-1",
        user: ownedProfile({ email: `${ODD}@example.com` }, KEY_OWNER),
      });
      probeState.apiReject = true;
      probeState.apiDetail = `down ${ODD}`;
      expect(await runStatus(false)).toBe(1);
      const text = stdout.join("\n");
      expect(text).toContain(`HeyGen API error (503): down ${SHOWN}`);
      expect(text).toContain(`${SHOWN}@example.com`);
      expectNoRawCodes(text);
    });

    // fails without the fix: the folder name is printed as it is on disk.
    it.skipIf(process.platform === "win32")(
      "shows control characters in the credential file's path as text",
      async () => {
        const odd = join(envFixture.dir, `cfg ${ODD}`);
        process.env["HYPERFRAMES_CONFIG_DIR"] = odd;
        await writeStore({ api_key: "hg_x" });
        expect(await runStatus(false)).toBe(0);
        expect(stdout.join("\n")).toContain(`cfg ${SHOWN}`);
        expectNoRawCodes(stdout.join("\n"));
      },
    );

    // fails without the fix: the unreadable file's path is printed as it is on disk.
    it.skipIf(process.platform === "win32")(
      "shows control characters in an unreadable credential file's message as text",
      async () => {
        const odd = join(envFixture.dir, `cfg ${ODD}`);
        process.env["HYPERFRAMES_CONFIG_DIR"] = odd;
        await mkdir(join(odd, "credentials"), { recursive: true });
        const stderr: string[] = [];
        vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
          stderr.push(args.join(" "));
        });
        const cmd = (await import("./status.js")).default;
        await expect(
          (cmd.run as (ctx: { args: Record<string, unknown> }) => Promise<void>)({
            args: { json: false },
          }),
        ).rejects.toThrow();
        expect(stderr.join("\n")).toContain(`cfg ${SHOWN}`);
        expectNoRawCodes(stderr.join("\n"));
      },
    );

    it("forwards the saved grant when retrying an unauthenticated status check", async () => {
      const expires_at = new Date(Date.now() + 3_600_000).toISOString();
      await persistFreshOAuth({ access_token: "at", refresh_token: "rt", expires_at });
      probeState.triggerRefresh = true;
      expect(await runStatus(true)).toBe(0);
      expect(probeState.refreshCalls).toHaveLength(1);
      expect(probeState.refreshCalls[0]).toMatchObject({
        rt: "rt",
        opts: {
          expectedGrant: grantIdentity((await readStore()).credentials.oauth!),
        },
      });
    });

    it("sends the verified credential to readPlan instead of re-reading a concurrent login from disk", async () => {
      const expires_at = new Date(Date.now() + 3_600_000).toISOString();
      await persistFreshOAuth({ access_token: "at_A", refresh_token: "rt_A", expires_at });
      await stampOAuthProfile("a@example.com");

      const planAuthHeaders: Array<string | null> = [];
      vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
        if (String(url).includes("/v1/payment/hyperframes/subscription")) {
          const headers = new Headers(init?.headers);
          planAuthHeaders.push(headers.get("authorization"));
          return new Response(
            JSON.stringify({
              data: {
                subscription: { plan_name: "pro", status: "active" },
                usage: { remaining_units: 99 },
              },
            }),
          );
        }
        return new Response("{}");
      });

      probeState.whileCheckingUser = async () => {
        await persistFreshOAuth({ access_token: "at_B", refresh_token: "rt_B", expires_at });
        await stampOAuthProfile("b@example.com");
      };

      expect(await runStatus(true)).toBe(0);
      expect(planAuthHeaders).toEqual(["Bearer at_A"]);
      expect(lastJson()).toMatchObject({
        persisted_user: { email: "a@example.com" },
        hyperframes: { plan: "pro", credits: 99 },
      });
    });

    // fails without the fix: the billing link's workspace was looked up with the login saved mid-check.
    it("looks up the billing link's workspace with the verified credential", async () => {
      const expires_at = new Date(Date.now() + 3_600_000).toISOString();
      await persistFreshOAuth({ access_token: "at_A", refresh_token: "rt_A", expires_at });
      vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
        const auth = new Headers(init?.headers).get("authorization");
        if (String(url).includes("/v1/payment/hyperframes/subscription")) {
          return new Response(
            JSON.stringify({
              data: {
                subscription: { plan_name: "pro", status: "active" },
                usage: { remaining_units: 0 },
              },
            }),
          );
        }
        if (String(url).includes("/v1/pacific/account.get")) {
          const space = auth === "Bearer at_A" ? "space-A" : "space-B";
          return new Response(JSON.stringify({ data: { space_info: { space_id: space } } }));
        }
        return new Response("{}");
      });
      probeState.whileCheckingUser = async () => {
        await persistFreshOAuth({ access_token: "at_B", refresh_token: "rt_B", expires_at });
      };

      expect(await runStatus(false)).toBe(0);
      const out = stdout.join("\n");
      expect(out).toContain("workspace_hint=space-A");
      expect(out).not.toContain("space-B");
    });

    // fails without the fix: an API-key save kept the OAuth grant and overwrote the shared user block.
    it("omits the cached account when an API key and an OAuth grant share the file", async () => {
      const expires_at = new Date(Date.now() + 3_600_000).toISOString();
      await persistFreshOAuth({ access_token: "at", refresh_token: "rt", expires_at });
      const { storeGeneration: gen, updateStore } = await import("../../auth/store.js");
      await updateStore(await gen(), async (read) => ({
        ...(await read()).credentials,
        api_key: "hg_key_owner",
        api_key_id: "key-1",
        user: { email: "key-owner@example.com" },
      }));

      expect(await runStatus(true)).toBe(0);
      expect(lastJson()).toMatchObject({ type: "oauth", persisted_user: null });
    });

    // fails without the fix: status kept the old token's expiry and scope after a reactive refresh.
    it("reports the expiry and scope of the token a reactive refresh verified", async () => {
      const oldExpiry = new Date(Date.now() + 3_600_000).toISOString();
      const newExpiry = new Date(Date.now() + 7_200_000).toISOString();
      await persistFreshOAuth({
        access_token: "at",
        refresh_token: "rt",
        expires_at: oldExpiry,
        scope: "old-scope",
      });
      probeState.triggerRefresh = true;
      probeState.refreshExtra = { expires_at: newExpiry, scope: "new-scope" };

      expect(await runStatus(true)).toBe(0);
      expect(lastJson()).toMatchObject({ expires_at: newExpiry, scope: "new-scope" });
    });

    // fails without the fix: keep-key logout left the OAuth sign-in's profile, shown as the key's account.
    it("shows no cached account for a key once the OAuth sign-in that wrote the profile is gone (T3)", async () => {
      await writeStore({
        api_key: "hg_key",
        api_key_id: "key-1",
        user: ownedProfile({ email: "key-owner@example.com" }, KEY_OWNER),
      });
      const { persistVerifiedOAuthSession } = await import("../../auth/oauth.js");
      const { clearOAuth } = await import("../../auth/store.js");
      const expires_at = new Date(Date.now() + 3_600_000).toISOString();
      await persistVerifiedOAuthSession(
        { access_token: "at", refresh_token: "rt", expires_at },
        { email: "oauth-owner@example.com" },
        await storeGeneration(),
      );
      expect(await clearOAuth()).toBe("cleared");

      expect(await runStatus(true)).toBe(0);
      expect(lastJson()).toMatchObject({ type: "api_key", persisted_user: null });
      probeState.offline = true;
      await runStatus(false);
      expect(stdout.join("\n")).not.toContain("oauth-owner@example.com");
    });

    it("shows a profile only to the sign-in that wrote it as the credentials change hands (T4)", async () => {
      const expires_at = new Date(Date.now() + 3_600_000).toISOString();
      await persistFreshOAuth({ access_token: "at", refresh_token: "rt", expires_at });
      await stampOAuthProfile("oauth-owner@example.com");
      const { storeGeneration: gen, updateStore, clearOAuth } = await import("../../auth/store.js");
      const { withUserInfo } = await import("../../auth/user.js");
      await updateStore(await gen(), async (read) =>
        withUserInfo(
          { ...(await read()).credentials, api_key: "hg_key", api_key_id: "key-1" },
          { email: "key-owner@example.com" },
          KEY_OWNER,
        ),
      );

      expect(await runStatus(true)).toBe(0);
      expect(lastJson()).toMatchObject({ type: "oauth", persisted_user: null });
      expect(await clearOAuth()).toBe("cleared");
      expect(await runStatus(true)).toBe(0);
      expect(lastJson()).toMatchObject({
        type: "api_key",
        persisted_user: { email: "key-owner@example.com" },
      });
    });

    // fails without the fix: a profile from before owners were recorded was shown as the key's account.
    it("shows no cached account from a profile that records no owner (T5)", async () => {
      await writeStore({ api_key: "hg_key", user: { email: "legacy@example.com" } });
      expect(await runStatus(true)).toBe(0);
      expect(lastJson()).toMatchObject({ persisted_user: null });
    });

    // fails without the fix: the refresh before the check kept the old token's scope.
    it("reports the scope and expiry of the token a proactive refresh committed (T6)", async () => {
      const newExpiry = Date.now() + 7_200_000;
      vi.stubGlobal("fetch", async (url: string) =>
        String(url).includes("/token")
          ? Response.json({
              access_token: "fresh-at",
              refresh_token: "fresh-rt",
              expires_in: 7_200,
              scope: "new-scope",
              token_type: "Bearer",
            })
          : new Response("{}"),
      );
      await persistFreshOAuth({
        access_token: "old-at",
        refresh_token: "old-rt",
        expires_at: new Date(Date.now() - 60_000).toISOString(),
        scope: "old-scope",
      });

      expect(await runStatus(true)).toBe(0);
      const json = lastJson();
      expect(json).toMatchObject({ scope: "new-scope" });
      expect(Math.abs(Date.parse(String(json["expires_at"])) - newExpiry)).toBeLessThan(60_000);
    });
  });
});
