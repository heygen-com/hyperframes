import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const authHook = vi.hoisted(() => ({ after: undefined as (() => void) | undefined }));
const ISSUER = vi.hoisted(() => ({ client_id: "c", token_endpoint: "t", revoke_endpoint: "r" }));
vi.mock("../cloud/auth.js", () => ({
  resolveCloudAuthHeaders: async () => {
    authHook.after?.();
    return { "x-api-key": "k" };
  },
  resolveCloudBaseUrl: () => "https://api.example.test",
  refreshIfNeeded: async (credential: unknown) => credential,
}));
const signIn = vi.hoisted(() => ({
  source: "file_json",
  hints: [] as unknown[],
  stored: [] as unknown[],
  expectedGenerations: [] as unknown[],
  profiles: [] as unknown[],
  persistOpts: [] as unknown[],
  revoked: [] as unknown[],
  persistError: undefined as unknown,
  whileWaiting: undefined as (() => void) | undefined,
  options: [] as string[],
  snapshotGeneration: "gen-from-resolver",
  snapshotOAuth: undefined as { access_token: string; login_id?: string } | undefined,
  flowError: undefined as unknown,
  sameAccountAs: undefined as string | undefined,
  storeNow: undefined as unknown,
  issuers: [] as unknown[],
  resolvedLoginId: undefined as string | undefined,
}));
vi.mock("../auth/resolver.js", () => ({
  resolveCredential: async () => ({
    type: "oauth",
    access_token: "t",
    source: signIn.source,
    storeGeneration: "gen-from-resolver",
    ...(signIn.resolvedLoginId ? { loginId: signIn.resolvedLoginId } : {}),
  }),
  envCredentialVar: (source: string) => (source.startsWith("env") ? "HEYGEN_API_KEY" : undefined),
}));
vi.mock("../auth/store.js", () => ({
  readStoreSnapshot: async () => ({
    generation: signIn.snapshotGeneration,
    store: {
      credentials: signIn.snapshotOAuth ? { oauth: signIn.snapshotOAuth } : {},
      source: signIn.snapshotOAuth ? "file_json" : "absent",
    },
  }),
  readStore: async () => ({
    credentials: {
      oauth: signIn.storeNow ?? { ...(signIn.stored.at(-1) as object), login_id: "login-own" },
    },
  }),
  pinOAuthLoginId: async () => ({
    kind: "readable",
    store: { credentials: { oauth: signIn.storeNow } },
  }),
}));
vi.mock("../auth/client.js", () => ({
  bearerHeaders: (token: string) => ({ authorization: `Bearer ${token}` }),
  buildAuthHeaders: (credential: { access_token?: string; key?: string }) =>
    credential.key
      ? { "x-api-key": credential.key }
      : { authorization: `Bearer ${credential.access_token}` },
  AuthClient: class {
    getCurrentUser = async () => ({ username: "me0123" });
  },
}));
vi.mock("../auth/oauth.js", () => ({
  startAuthorizationCodeFlow: async (opts: { workspaceHint?: string; persist?: boolean }) => {
    signIn.hints.push(opts.workspaceHint);
    signIn.options = Object.keys(opts);
    signIn.issuers.push((opts as { issuer?: unknown }).issuer);
    signIn.sameAccountAs = (opts as { sameAccountAs?: string }).sameAccountAs;
    signIn.whileWaiting?.();
    if (signIn.flowError) throw signIn.flowError;
    if (opts.persist !== false) signIn.stored.push("by the flow");
    return {
      tokens: { access_token: "own", refresh_token: "own_rt" },
      user: { username: "me0123" },
    };
  },
  toStoredUserInfo: (user: { username?: string }) => ({ username: user.username }),
  persistVerifiedOAuthSession: async (
    tokens: unknown,
    profile: unknown,
    expected: unknown,
    opts?: unknown,
  ) => {
    signIn.profiles.push(profile);
    signIn.expectedGenerations.push(expected);
    signIn.persistOpts.push(opts);
    if (signIn.persistError) throw signIn.persistError;
    (opts as { onAccepted?: (id: string) => void } | undefined)?.onAccepted?.("login-own");
    signIn.stored.push(tokens);
    return "login-own";
  },
  revokeTokens: async (token: string) => {
    signIn.revoked.push(token);
    return true;
  },
  captureIssuer: () => ISSUER,
  withDiscarded: (err: unknown, discarded: string) =>
    err instanceof Error ? Object.assign(err, { discarded }) : err,
  discardIssuedGrant: async (
    tokens: { access_token: string; refresh_token?: string },
    issuer?: unknown,
  ) => {
    signIn.issuers.push(issuer);
    signIn.revoked.push(
      tokens.access_token,
      ...(tokens.refresh_token ? [tokens.refresh_token] : []),
    );
    return "revoked";
  },
}));
const returnRefused = vi.hoisted(() => vi.fn());
vi.mock("../telemetry/events.js", () => ({ trackBillingCheckoutReturnRefused: returnRefused }));

const {
  addonBlocks,
  bindBillingLogin,
  checkoutSkill,
  cliCheckoutLink,
  createCheckout,
  pageUrl,
  readOffer,
  readPlan,
  signInToOwnSpace,
  stripeCheckoutUrl,
} = await import("./plan.js");

const asked: string[] = [];
const answer = (data: unknown) =>
  vi.stubGlobal("fetch", async (url: string) => {
    asked.push(url);
    return new Response(JSON.stringify({ code: 100, data }));
  });

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  Object.assign(signIn, {
    source: "file_json",
    hints: [],
    stored: [],
    expectedGenerations: [],
    profiles: [],
    persistOpts: [],
    revoked: [],
    persistError: undefined,
    flowError: undefined,
    whileWaiting: undefined,
    snapshotGeneration: "gen-from-resolver",
    snapshotOAuth: undefined,
  });
});

const OWN = { loginId: "login-own" };

describe("the login billing binds", () => {
  // fails without the fix: a saved login that could not be identified ran billing unchecked.
  it("binds the saved login by its id, and a login it cannot identify to nothing", async () => {
    signIn.storeNow = { access_token: "t", login_id: "login-saved" };
    try {
      expect(await bindBillingLogin()).toEqual({ loginId: "login-saved" });
      signIn.storeNow = { access_token: "other", login_id: "login-saved" };
      expect(await bindBillingLogin()).toEqual({ loginId: "" });
      signIn.storeNow = { access_token: "t" };
      expect(await bindBillingLogin()).toEqual({ loginId: "" });
    } finally {
      signIn.storeNow = undefined;
    }
  });

  // fails without the fix: a new save of the same token between the first read and the pin was adopted.
  it("binds nothing when the login read first is replaced by a save of the same token", async () => {
    signIn.resolvedLoginId = "login-read";
    signIn.storeNow = { access_token: "t", login_id: "login-new" };
    try {
      expect(await bindBillingLogin()).toEqual({ loginId: "" });
      signIn.storeNow = { access_token: "t", login_id: "login-read" };
      expect(await bindBillingLogin()).toEqual({ loginId: "login-read" });
      signIn.resolvedLoginId = undefined;
      signIn.storeNow = { access_token: "t", refresh_token: "other", login_id: "login-new" };
      expect(await bindBillingLogin()).toEqual({ loginId: "" });
    } finally {
      signIn.resolvedLoginId = undefined;
      signIn.storeNow = undefined;
    }
  });

  // fails without the fix: the page's workspace hint came from whatever login was saved at the time.
  it("names no workspace on the page when the bound login is no longer saved", async () => {
    signedInAs("space-A");
    signIn.storeNow = { access_token: "now", login_id: "login-now" };
    try {
      const url = await pageUrl("plans", {
        credential: { loginId: "login-old" },
      });
      expect(new URL(url).searchParams.get("workspace_hint")).toBeNull();
    } finally {
      signIn.storeNow = undefined;
    }
  });
});

describe("readPlan", () => {
  // fails without the fix: a success with no plan fields reads as Free with no credits.
  it("reads no plan from a success that is not a plan answer", async () => {
    answer({});
    expect(await readPlan()).toBeNull();
  });

  // fails without the fix: the same token saved again under a new login counts as the accepted one.
  it("reads nothing for an accepted login once the saved login is a different one", async () => {
    signIn.stored.push({ access_token: "own" });
    answer({ subscription: null, usage: { remaining_units: 5 } });
    try {
      expect(await readPlan(undefined, { loginId: "login-old" })).toBeNull();
    } finally {
      signIn.stored.length = 0;
    }
  });

  // fails without the fix: a refresh of the bound login read as a replacement, so a paid run timed out.
  it("keeps reading for the bound login after its token is refreshed, with the new token", async () => {
    signIn.storeNow = { access_token: "refreshed", login_id: "login-own" };
    const seen: string[] = [];
    vi.stubGlobal("fetch", async (_url: string, init: { headers: Record<string, string> }) => {
      seen.push(init.headers.authorization ?? "");
      return Response.json({ data: { subscription: null, usage: { remaining_units: 7 } } });
    });
    try {
      expect(await readPlan(undefined, { loginId: "login-own" })).toMatchObject({ credits: 7 });
    } finally {
      signIn.storeNow = undefined;
    }
    expect(seen).toEqual(["Bearer refreshed"]);
  });

  // fails without the fix: every read left an abort listener on the caller's stop signal.
  it("leaves no abort listener on the stop signal once a read is done", async () => {
    const { getEventListeners } = await import("node:events");
    const stop = new AbortController();
    for (let i = 0; i < 3; i++) {
      answer({ subscription: null, usage: { remaining_units: 0 } });
      await readPlan(stop.signal);
    }
    expect(getEventListeners(stop.signal, "abort")).toHaveLength(0);
  });

  it("reads the plan the way the subscription route sends it", async () => {
    answer({
      subscription: { plan_name: "pro", status: "active" },
      usage: { remaining_units: 25000 },
    });
    expect(await readPlan()).toEqual({ plan: "pro", credits: 25000, canBuyAddons: false });
    expect(asked.at(-1)).toBe("https://api2.example.test/v1/payment/hyperframes/subscription");
    answer({ subscription: null, usage: { remaining_units: 0 } });
    expect(await readPlan()).toEqual({ plan: "none", credits: 0, canBuyAddons: false });
    answer({
      subscription: { plan_name: "pro", status: "incomplete" },
      usage: { remaining_units: 0 },
    });
    expect((await readPlan())?.plan).toBe("none");
  });

  // The server sells add-ons only on an active, non-internal plan; a canceled or past_due row still names a plan.
  it.each([
    ["active", true, true],
    ["canceled", false, false],
    ["past_due", false, false],
  ])("can buy add-ons on a %s plan only when the server says so", async (status, sells, can) => {
    answer({
      subscription: { plan_name: "pro", status },
      usage: { remaining_units: 100 },
      can_buy_addons: sells,
    });
    expect(await readPlan()).toEqual({ plan: "pro", credits: 100, canBuyAddons: can });
  });
});

const SPACE = "abcdef0123456789abcdef0123456789";
const signedInAs = (space: unknown) => answer({ space_info: { space_id: space } });
const signedOut = () => vi.stubGlobal("fetch", async () => new Response("{}", { status: 401 }));

describe("pageUrl", () => {
  it("links the web app for HYPERFRAMES_ENV and tells the page the buyer came from the CLI", async () => {
    signedOut();
    vi.stubEnv("HYPERFRAMES_PLANS_URL", "");
    vi.stubEnv("HYPERFRAMES_CREDITS_URL", "");
    vi.stubEnv("HYPERFRAMES_ENV", "prod");
    expect(await pageUrl("plans")).toBe(
      "https://hyperframes.studio/pricing?from=cli&utm_source=cli",
    );
    expect(await pageUrl("credits")).toBe(
      "https://hyperframes.studio/pricing?from=cli&utm_source=cli#packs",
    );
    expect(await pageUrl("plans", { feature: "reverse", rs: "rvs_x" })).toBe(
      "https://hyperframes.studio/pricing?from=cli&utm_source=cli&feature=reverse&rs=rvs_x",
    );
    expect(await pageUrl("credits", { needed: 180, tool: "reverse" })).toBe(
      "https://hyperframes.studio/pricing?from=cli&utm_source=cli&needed_credits=180&tool=reverse#packs",
    );
    vi.stubEnv("HYPERFRAMES_ENV", "dev");
    expect(await pageUrl("plans")).toBe(
      "https://hyperframes.studio/pricing?from=cli&utm_source=cli",
    );
    vi.stubEnv("HYPERFRAMES_PLANS_URL", "https://example.test/plans");
    expect(await pageUrl("plans")).toBe("https://example.test/plans?from=cli&utm_source=cli");
  });

  it("links the page that manages or cancels the plan, outside the app", async () => {
    signedOut();
    vi.stubEnv("HYPERFRAMES_BILLING_URL", "");
    expect(await pageUrl("manage")).toBe(
      "https://hyperframes.studio/billing?from=cli&utm_source=cli",
    );
    vi.stubEnv("HYPERFRAMES_BILLING_URL", "https://example.test/billing");
    expect(await pageUrl("manage")).toBe("https://example.test/billing?from=cli&utm_source=cli");
  });

  it("carries the workspace the sign-in is bound to on every link, read from account.get", async () => {
    signedInAs(SPACE);
    vi.stubEnv("HYPERFRAMES_PLANS_URL", "");
    vi.stubEnv("HYPERFRAMES_CREDITS_URL", "");
    for (const kind of ["plans", "credits"] as const) {
      const url = new URL(await pageUrl(kind, { needed: 5 }));
      expect(url.searchParams.get("workspace_hint")).toBe(SPACE);
      expect(url.searchParams.get("from")).toBe("cli");
    }
    expect(asked.at(-1)).toBe("https://api2.example.test/v1/pacific/account.get");
  });

  it("carries none when signed out, when the read fails, or when the id is not a workspace id", async () => {
    signedOut();
    expect(new URL(await pageUrl("plans")).searchParams.has("workspace_hint")).toBe(false);
    vi.stubGlobal("fetch", async () => {
      throw new Error("offline");
    });
    expect(new URL(await pageUrl("plans")).searchParams.has("workspace_hint")).toBe(false);
    for (const bad of ["a/../b", "", 7, "x".repeat(65)]) {
      signedInAs(bad);
      expect(new URL(await pageUrl("plans")).searchParams.has("workspace_hint")).toBe(false);
    }
  });
});

const PLANS = {
  plans: [
    { plan_name: "pro", period: "month", amount: 4200, currency: "usd", monthly_units: 42000 },
  ],
  addons_enabled: true,
  addon: {
    units_per_block: 1000,
    unit_amount: 100,
    currency: "usd",
    min_quantity: 1,
    max_quantity: 100,
    recommended: 25,
  },
};

describe("readOffer", () => {
  it("reads Pro's price and the credit block offer", async () => {
    answer(PLANS);
    const offer = await readOffer();
    expect(offer.pro).toEqual({ amount: 4200, currency: "usd" });
    expect(offer.addon).toMatchObject({ unitsPerBlock: 1000, unitAmount: 100, recommended: 25 });
    answer({ ...PLANS, addons_enabled: false });
    expect((await readOffer()).addon).toBeUndefined();
  });
});

describe("addonBlocks", () => {
  it("rounds the missing credits up to blocks, within the offer's limits", async () => {
    answer(PLANS);
    const addon = (await readOffer()).addon!;
    expect(addonBlocks(addon, 2500)).toBe(3);
    expect(addonBlocks(addon, 5_000_000)).toBe(100);
    expect(addonBlocks(addon)).toBe(25);
  });
});

describe("stripeCheckoutUrl", () => {
  it("opens only Stripe's own checkout page", () => {
    expect(stripeCheckoutUrl("https://checkout.stripe.com/c/pay/cs_test_1")).toBe(
      "https://checkout.stripe.com/c/pay/cs_test_1",
    );
    for (const bad of [
      "http://checkout.stripe.com/c/pay/x",
      "https://checkout.stripe.com.evil.test/c/pay/x",
      "https://evil.test/?u=checkout.stripe.com",
      "javascript:alert(1)",
      42,
    ])
      expect(stripeCheckoutUrl(bad)).toBeUndefined();
  });
});

describe("createCheckout", () => {
  it("sends no checkout once the wait it belongs to has ended", async () => {
    const fetchImpl = vi.fn(async () => new Response("{}"));
    vi.stubGlobal("fetch", fetchImpl);
    const stop = new AbortController();
    stop.abort();
    await expect(
      createCheckout("plans", { pro: { amount: 2900, currency: "usd" } }, undefined, {
        stop: stop.signal,
      }),
    ).rejects.toBeDefined();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("asks for Pro with the CLI's own token and returns Stripe's page", async () => {
    const sent: { url: string; body: Record<string, unknown> }[] = [];
    vi.stubGlobal("fetch", async (url: string, init: { body: string }) => {
      sent.push({ url, body: JSON.parse(init.body) });
      return new Response(
        JSON.stringify({ data: { url: "https://checkout.stripe.com/c/pay/cs_test_1" } }),
      );
    });
    expect(await createCheckout("plans", {})).toBe("https://checkout.stripe.com/c/pay/cs_test_1");
    expect(sent[0]!.url).toBe("https://api2.example.test/v1/payment/hyperframes/checkout");
    expect(sent[0]!.body).toMatchObject({ plan_name: "pro", period: "month" });
  });

  it("asks for the credit blocks the offer showed, and refuses a page that is not Stripe's", async () => {
    answer(PLANS);
    const offer = await readOffer();
    const sent: Record<string, unknown>[] = [];
    vi.stubGlobal("fetch", async (_url: string, init: { body: string }) => {
      sent.push(JSON.parse(init.body));
      return new Response(JSON.stringify({ data: { url: "https://evil.test/pay" } }));
    });
    await expect(createCheckout("credits", offer, 2500)).rejects.toMatchObject({
      answered: false,
      message: expect.stringMatching(/may still have been created/),
    });
    expect(sent[0]).toEqual({ quantity: 3, currency: "usd", unit_amount: 100 });
  });
});

describe("a team member's checkout", () => {
  // fails without the fix: the role refusal read as any other, so billing could not move to the person's own space.
  it("tells HeyGen's refusal of a team member below admin apart from any other", async () => {
    vi.stubGlobal(
      "fetch",
      async () =>
        new Response(
          JSON.stringify({
            code: 400573,
            message: "Your current role (Member) does not have permission",
          }),
          { status: 403 },
        ),
    );
    await expect(createCheckout("plans", {})).rejects.toMatchObject({
      reason: "checkout_team_role",
      message: expect.stringMatching(/hyperframes auth login/),
    });
  });

  const stop = new AbortController().signal;

  it("signs in again with the person's own space picked, and says whether it landed there", async () => {
    signedInAs("me0123");
    const switching = vi.fn();
    expect(await signInToOwnSpace(OWN, 60_000, stop, switching)).toMatchObject({
      state: "confirmed",
    });
    expect(signIn.hints).toEqual(["me0123"]);
    // fails without the fix: the renewal was judged against the saved profile, not the account it verified.
    expect(signIn.sameAccountAs).toBe("me0123");
    expect(signIn.stored).toEqual([{ access_token: "own", refresh_token: "own_rt" }]);
    expect(signIn.expectedGenerations).toEqual(["gen-from-resolver"]);
    // fails without the fix: the new login was saved without the profile its sign-in verified.
    expect(signIn.profiles).toEqual([{ username: "me0123" }]);
    expect(signIn.persistOpts).toEqual([{ issuer: ISSUER, signal: stop, onAccepted: switching }]);
    expect(switching).toHaveBeenCalledOnce();
    signedInAs("team-space");
    expect(await signInToOwnSpace(OWN, 60_000, stop, switching)).toMatchObject({
      state: "elsewhere",
    });
  });

  it("revokes the new login when another sign-in won first, telling billing before it revokes", async () => {
    signedInAs("me0123");
    signIn.persistError = new Error("Your HeyGen login changed while this command ran");
    const switching = vi.fn();
    const saveFailed = vi.fn(() => expect(signIn.revoked).toEqual([]));
    await expect(signInToOwnSpace(OWN, 60_000, stop, switching, saveFailed)).rejects.toThrow(
      /login changed/,
    );
    expect(saveFailed).toHaveBeenCalledOnce();
    expect(signIn.expectedGenerations).toEqual(["gen-from-resolver"]);
    expect(signIn.revoked).toEqual(["own", "own_rt"]);
    expect(switching).not.toHaveBeenCalled();
  });

  // fails without the fix: billing stopped while the browser was open, and the sign-in still stored its login.
  it("stores no login once billing stops it during the sign-in", async () => {
    signedInAs("me0123");
    const stopping = new AbortController();
    signIn.whileWaiting = () => stopping.abort();
    const switching = vi.fn();
    await expect(signInToOwnSpace(OWN, 60_000, stopping.signal, switching)).rejects.toThrow();
    expect(signIn.stored).toEqual([]);
    expect(switching).not.toHaveBeenCalled();
  });

  it("tells billing nothing when the browser sign-in fails before any save", async () => {
    signedInAs("me0123");
    signIn.flowError = new Error("the browser sign-in timed out");
    const switching = vi.fn();
    const saveFailed = vi.fn();
    await expect(signInToOwnSpace(OWN, 60_000, stop, switching, saveFailed)).rejects.toThrow(
      /timed out/,
    );
    expect(switching).not.toHaveBeenCalled();
    expect(saveFailed).not.toHaveBeenCalled();
  });

  // Billing never means to change accounts, so its sign-in gets nobody to ask and a different account is refused.
  // fails without the fix: the flow captured its own issuer, apart from the one billing revokes with.
  it("hands the browser flow the issuer it revokes with", async () => {
    signedInAs("me0123");
    signIn.issuers.length = 0;
    signIn.persistError = new Error("Your HeyGen login changed while this command ran");
    try {
      await expect(signInToOwnSpace(OWN, 60_000, stop, vi.fn())).rejects.toThrow();
    } finally {
      signIn.persistError = undefined;
    }
    const [flow, cleanup] = signIn.issuers;
    expect(flow).toBeDefined();
    expect(cleanup).toBe(flow);
  });

  it("gives its sign-in no way to accept a different account", async () => {
    signedInAs("me0123");
    await signInToOwnSpace(OWN, 60_000, stop, vi.fn());
    expect(signIn.options).not.toContain("confirmAccountSwitch");
  });

  // fails without the fix: a failed workspace lookup could still name a workspace and count as a match.
  it("proves nothing from a workspace lookup that did not succeed", async () => {
    vi.stubGlobal("fetch", async () =>
      Response.json({ data: { space_info: { space_id: "me0123" } } }, { status: 500 }),
    );
    expect(await signInToOwnSpace(OWN, 60_000, stop, vi.fn())).toMatchObject({ state: "unknown" });
  });

  // fails without the fix: the lookup used whatever login was saved by then, not the one this sign-in saved.
  it("proves nothing when the saved login changed before the workspace lookup", async () => {
    signedInAs("me0123");
    const lookups = () => asked.filter((url) => url.includes("account.get")).length;
    const before = lookups();
    const replaced = () => void (signIn.storeNow = { access_token: "someone-else" });
    try {
      expect(await signInToOwnSpace(OWN, 60_000, stop, replaced)).toMatchObject({
        state: "unknown",
      });
    } finally {
      signIn.storeNow = undefined;
    }
    expect(lookups()).toBe(before);
  });

  // fails without the fix: a lookup answered for a login that is no longer saved confirms the workspace.
  it("proves nothing when the login is replaced while the workspace lookup is in flight", async () => {
    vi.stubGlobal("fetch", async () => {
      signIn.storeNow = { access_token: "own", login_id: "login-other" };
      return Response.json({ data: { space_info: { space_id: "me0123" } } });
    });
    try {
      expect(await signInToOwnSpace(OWN, 60_000, stop, vi.fn())).toMatchObject({
        state: "unknown",
      });
    } finally {
      signIn.storeNow = undefined;
    }
  });

  // fails without the fix: the sign-in started for whichever login was saved by then, not the run's.
  it("starts no sign-in once the run's bound login is no longer saved", async () => {
    signedInAs("me0123");
    signIn.storeNow = { access_token: "t", login_id: "login-now" };
    try {
      expect(await signInToOwnSpace({ loginId: "login-run" }, 60_000, stop, vi.fn())).toBeNull();
    } finally {
      signIn.storeNow = undefined;
    }
    expect(signIn.hints).toEqual([]);
  });

  // fails without the fix: a run bound to a key started a sign-in for a login saved after it bound.
  it("starts no sign-in for a run bound to a key", async () => {
    signedInAs("me0123");
    const key = { type: "api_key", key: "team-key", source: "file_json" } as const;
    expect(await signInToOwnSpace(key, 60_000, stop, vi.fn())).toBeNull();
    expect(signIn.hints).toEqual([]);
  });

  it("never opens a sign-in for a key or token from the environment, which a new sign-in cannot replace", async () => {
    signIn.source = "env";
    signedInAs("me0123");
    expect(await signInToOwnSpace(OWN, 60_000, stop, vi.fn())).toBeNull();
    expect(signIn.hints).toEqual([]);
  });

  it("passes priorOAuth from the matching snapshot and never borrows a newer snapshot's login", async () => {
    signedInAs("me0123");
    signIn.snapshotGeneration = "gen-from-resolver";
    signIn.snapshotOAuth = { access_token: "prior-at", login_id: "login-1" };
    await signInToOwnSpace(OWN, 60_000, stop, vi.fn());
    expect(signIn.persistOpts).toEqual([
      {
        issuer: ISSUER,
        signal: stop,
        onAccepted: expect.any(Function),
        priorOAuth: { access_token: "prior-at", login_id: "login-1" },
      },
    ]);

    signIn.persistOpts.length = 0;
    signIn.snapshotGeneration = "gen-newer-login";
    signIn.snapshotOAuth = { access_token: "other-at", login_id: "login-2" };
    await signInToOwnSpace(OWN, 60_000, stop, vi.fn());
    expect(signIn.persistOpts).toEqual([
      { issuer: ISSUER, signal: stop, onAccepted: expect.any(Function) },
    ]);
  });
});

describe("where a purchase came from", () => {
  const project = (skill: unknown) => {
    const dir = mkdtempSync(join(tmpdir(), "hf-plan-"));
    writeFileSync(join(dir, "hyperframes.json"), JSON.stringify({ authoringSkill: skill }));
    return dir;
  };

  it("names the skill passed in, else the project's own, never a non-slug", () => {
    expect(checkoutSkill("style-sampling", project("hyperframes"))).toBe("style-sampling");
    expect(checkoutSkill(undefined, project("hyperframes"))).toBe("hyperframes");
    expect(checkoutSkill("not a slug", project("hyperframes"))).toBe("hyperframes");
    expect(checkoutSkill(undefined, project("../etc"))).toBeUndefined();
    expect(checkoutSkill(undefined, mkdtempSync(join(tmpdir(), "hf-plan-")))).toBeUndefined();
  });

  it("puts the skill on the plans page", async () => {
    signedOut();
    vi.stubEnv("HYPERFRAMES_PLANS_URL", "");
    expect(await pageUrl("plans", { skill: "media-use" })).toBe(
      "https://hyperframes.studio/pricing?from=cli&utm_source=cli&skill=media-use",
    );
  });

  it("marks any HyperFrames pricing link as the CLI's, keeping what it already says", () => {
    expect(cliCheckoutLink("https://hyperframes.studio/pricing?feature=reverse&rs=1", "x")).toBe(
      "https://hyperframes.studio/pricing?feature=reverse&rs=1&from=cli&skill=x&utm_source=cli",
    );
    expect(
      cliCheckoutLink("https://dev.hyperframes.studio/pricing?feature=reverse&rs=1", "x"),
    ).toBe(
      "https://dev.hyperframes.studio/pricing?feature=reverse&rs=1&from=cli&skill=x&utm_source=cli",
    );
    expect(cliCheckoutLink("https://hyperframes.dev/pricing?entry=local_studio_share", "")).toBe(
      "https://hyperframes.dev/pricing?entry=local_studio_share&from=cli&utm_source=cli",
    );
    expect(cliCheckoutLink("https://dev.hyperframes.dev/pricing", "")).toBe(
      "https://dev.hyperframes.dev/pricing?from=cli&utm_source=cli",
    );
    expect(cliCheckoutLink("https://hyperframes.heygen.com/pricing", "")).toBe(
      "https://hyperframes.heygen.com/pricing?from=cli&utm_source=cli",
    );
    expect(cliCheckoutLink("https://hyperframes.studio/pricing?from=desktop&skill=y", "x")).toBe(
      "https://hyperframes.studio/pricing?from=desktop&skill=y&utm_source=cli",
    );
    expect(cliCheckoutLink("https://pay.test/credits", "x")).toBe("https://pay.test/credits");
    expect(cliCheckoutLink("https://evil-hyperframes.studio/pricing", "x")).toBe(
      "https://evil-hyperframes.studio/pricing",
    );
    expect(cliCheckoutLink("https://hyperframes.dev.evil.test/pricing", "x")).toBe(
      "https://hyperframes.dev.evil.test/pricing",
    );
    expect(cliCheckoutLink("http://hyperframes.studio/pricing", "x")).toBe(
      "http://hyperframes.studio/pricing",
    );
  });

  it("sends a terminal Pro checkout back to the plans page marked as the CLI's, with the skill", async () => {
    vi.stubEnv("HYPERFRAMES_PLANS_URL", "");
    const sent: Record<string, unknown>[] = [];
    vi.stubGlobal("fetch", async (_url: string, init: { body: string }) => {
      sent.push(JSON.parse(init.body));
      return new Response(
        JSON.stringify({ data: { url: "https://checkout.stripe.com/c/pay/cs_test_2" } }),
      );
    });
    await createCheckout("plans", {}, undefined, { skill: "style-sampling", baseline: 120 });
    expect(sent[0]!.return_url).toBe(
      "https://hyperframes.studio/pricing?from=cli&skill=style-sampling&checkout=pro&from_credits=120",
    );
  });

  it("still sells Pro, without the return page, when the server does not allow it", async () => {
    const sent: Record<string, unknown>[] = [];
    vi.stubGlobal("fetch", async (_url: string, init: { body: string }) => {
      const body = JSON.parse(init.body) as Record<string, unknown>;
      sent.push(body);
      return body.return_url
        ? new Response(
            JSON.stringify({ code: 400, message: "This return address is not allowed" }),
            {
              status: 400,
            },
          )
        : new Response(
            JSON.stringify({ data: { url: "https://checkout.stripe.com/c/pay/cs_test_3" } }),
          );
    });
    const dispatched: boolean[] = [];
    const onDispatch = (sent: boolean) => void dispatched.push(sent);
    expect(await createCheckout("plans", {}, undefined, { onDispatch })).toBe(
      "https://checkout.stripe.com/c/pay/cs_test_3",
    );
    // fails without the fix: the refused first attempt still counted as a sent checkout during the retry.
    expect(dispatched).toEqual([true, false, true]);
    expect(sent).toHaveLength(2);
    expect(sent[1]).not.toHaveProperty("return_url");
    expect(sent[1]!.request_id).not.toBe(sent[0]!.request_id);
    expect(returnRefused).toHaveBeenCalledTimes(1);
  });

  // fails without the fix: billing stopped right after the headers were ready, and the checkout was still sent.
  it("dispatches nothing when billing stops just after the sign-in headers are ready", async () => {
    const stopping = new AbortController();
    authHook.after = () => queueMicrotask(() => stopping.abort());
    const fetched = vi.fn();
    vi.stubGlobal("fetch", fetched);
    const dispatched: boolean[] = [];
    try {
      await expect(
        createCheckout("plans", {}, undefined, {
          stop: stopping.signal,
          onDispatch: (sent) => void dispatched.push(sent),
        }),
      ).rejects.toThrow();
    } finally {
      authHook.after = undefined;
    }
    expect(dispatched).toEqual([]);
    expect(fetched).not.toHaveBeenCalled();
  });

  // fails without the fix: a gateway failure or an unreadable reply after dispatch read as a definite refusal.
  it.each([
    ["a gateway failure", false, () => new Response("bad gateway", { status: 502 })],
    ["an unreadable success", false, () => new Response("not json", { status: 200 })],
    ["a refusal with a reason", true, () => Response.json({ message: "no" }, { status: 400 })],
    ["a client error with no reason", false, () => Response.json({ foo: 1 }, { status: 400 })],
  ])("marks %s as answered: %s", async (_label, answered, reply) => {
    vi.stubGlobal("fetch", async () => reply());
    await expect(createCheckout("plans", {})).rejects.toMatchObject({ answered });
  });

  // fails without the fix: a link answered for a login that is no longer saved is handed on.
  it("withholds a checkout link when the login is replaced while the checkout is created", async () => {
    signIn.stored.push({ access_token: "own" });
    const login = { loginId: "login-own" };
    vi.stubGlobal("fetch", async () => {
      signIn.storeNow = { access_token: "own", login_id: "login-other" };
      return Response.json({ data: { url: "https://checkout.stripe.com/c/pay/cs_test_9" } });
    });
    const dispatched: boolean[] = [];
    try {
      await expect(
        createCheckout("plans", {}, undefined, {
          login,
          onDispatch: (s) => void dispatched.push(s),
        }),
      ).rejects.toMatchObject({ answered: false, message: expect.stringMatching(/not opened/) });
    } finally {
      signIn.storeNow = undefined;
      signIn.stored.length = 0;
    }
    expect(dispatched).toEqual([true]);
  });

  it("does not retry any other refusal", async () => {
    returnRefused.mockClear();
    let calls = 0;
    vi.stubGlobal("fetch", async () => {
      calls += 1;
      return new Response(JSON.stringify({ message: "HyperFrames purchases are unavailable" }), {
        status: 400,
      });
    });
    await expect(createCheckout("plans", {})).rejects.toThrow(/purchases are unavailable/);
    expect(calls).toBe(1);
    expect(returnRefused).not.toHaveBeenCalled();
  });
});
