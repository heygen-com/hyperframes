import { runCommand } from "citty";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { consumeCommandResult } from "../utils/commandResult.js";

const opened = vi.hoisted(() => [] as string[]);
const plan = vi.hoisted(() => ({ calls: 0 }));
const terminal = vi.hoisted(() => ({
  attended: false,
  checkouts: 0,
  checkoutError: null as unknown,
  args: [] as unknown[][],
  enter: false,
  headless: false,
  errorOnce: false,
  switches: 0,
  lands: true as boolean | "unknown",
  asked: 0,
  inOwn: false,
  signInWaits: false,
  signInStopped: false,
  saveFails: false as false | "refused" | "after accepting",
  cleanupMs: 0,
  cleanedUp: false,
}));
const events = vi.hoisted(() => ({ failed: [] as unknown[], timeout: [] as unknown[] }));
const never = vi.hoisted(() => ({ paid: true }));
const held = vi.hoisted(() => ({
  offer: undefined as Promise<object> | undefined,
  checkout: undefined as Promise<string> | undefined,
  realOffer: false,
  stallPoll: false,
  reads: undefined as
    | Array<{ plan: string; credits: number; canBuyAddons?: boolean } | null>
    | undefined,
  team: undefined as { plan: string; credits: number } | undefined,
  own: undefined as { plan: string; credits: number } | undefined,
  signedOut: false,
  releaseRead: undefined as (() => void) | undefined,
  keepRead: false,
  readSignal: undefined as AbortSignal | undefined,
  cleanup: undefined as Promise<void> | undefined,
  firstRead: undefined as Promise<null> | undefined,
  commit: undefined as Promise<boolean> | undefined,
  dispatch: undefined as Promise<void> | undefined,
  lastStop: undefined as AbortSignal | undefined,
  loginsRead: [] as unknown[],
  replaced: false,
  replaceOnCheckout: false,
  firstOwnRead: undefined as Promise<unknown> | undefined,
}));

vi.mock("../telemetry/events.js", () => ({
  trackBillingCheckoutFailed: (p: unknown) => void events.failed.push(p),
  trackBillingWaitTimeout: (p: unknown) => void events.timeout.push(p),
}));

vi.mock("../utils/attendedTerminal.js", () => ({
  isUnattended: () => !terminal.attended,
  isRemoteOrHeadless: () => terminal.headless,
}));
vi.mock("node:readline/promises", () => ({
  createInterface: () => ({
    question: (_q: string, opts: { signal: AbortSignal }) => {
      terminal.asked++;
      return new Promise((resolve, reject) =>
        terminal.enter
          ? resolve("")
          : opts.signal.addEventListener("abort", () =>
              reject(Object.assign(new Error("aborted"), { name: "AbortError" })),
            ),
      );
    },
    close: () => undefined,
  }),
}));

vi.mock("../auth/browser.js", () => ({
  openBrowser: async (url: string) => void opened.push(url),
}));
vi.mock("../cloud/auth.js", () => ({
  resolveCloudAuthHeaders: () =>
    held.signedOut
      ? import("../auth/errors.js").then(({ ErrNotConfigured }) =>
          Promise.reject(ErrNotConfigured()),
        )
      : Promise.resolve({ "x-api-key": "k" }),
  resolveCloudBaseUrl: () => "https://api.example.test",
}));
const scriptedRead = (calls: number) =>
  held.team
    ? terminal.inOwn
      ? held.own
      : held.team
    : held.reads?.[Math.min(calls, held.reads.length) - 1];

/** The poll's read stays open until the failing sign-in releases it with a paid plan. */
function heldPollRead(stop?: AbortSignal) {
  if (!terminal.saveFails || plan.calls !== 2) return undefined;
  plan.calls++;
  held.readSignal = stop;
  return new Promise((resolve) => {
    held.releaseRead = () => resolve({ plan: "pro", credits: 500, canBuyAddons: true });
  });
}

function planRead(stop?: AbortSignal) {
  held.lastStop = stop;
  if (++plan.calls > 1 && held.stallPoll)
    return new Promise((resolve) => stop?.addEventListener("abort", () => resolve(null)));
  const scripted = scriptedRead(plan.calls);
  if (scripted) return { canBuyAddons: scripted.plan !== "none", ...scripted };
  if (scripted !== undefined) return scripted;
  const paid = plan.calls > 1 && never.paid;
  return { plan: paid ? "pro" : "none", credits: paid ? 500 : 0, canBuyAddons: paid };
}

/** The save waits for the lock until `stop` aborts it, which reports a failed save as the real one does. */
function saveCancelledBy(stop?: AbortSignal, saveFailed?: () => void) {
  return new Promise((_, reject) =>
    stop?.addEventListener(
      "abort",
      () => {
        saveFailed?.();
        reject((terminal.signInStopped = true));
      },
      { once: true },
    ),
  );
}

/** The store accepted the save; the rename's outcome is `commit`, as a pending commit would be. */
async function commitHeld(
  commit: Promise<boolean>,
  switching?: () => void,
  saveFailed?: () => void,
) {
  switching?.();
  try {
    await commit;
  } catch (error) {
    saveFailed?.();
    throw error;
  }
}

async function failSave(switching?: () => void, saveFailed?: () => void) {
  await new Promise((r) => setTimeout(r, 3000));
  if (terminal.saveFails === "after accepting") switching?.();
  saveFailed?.();
  if (!held.keepRead) held.releaseRead?.();
  await (held.cleanup ?? new Promise((r) => setTimeout(r, terminal.cleanupMs)));
  terminal.cleanedUp = true;
  throw new Error("could not save the new login");
}

const TEAM_LOGIN = vi.hoisted(() => ({
  type: "api_key" as const,
  key: "team-key",
  source: "file_json" as const,
}));

vi.mock("../heygen/plan.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../heygen/plan.js")>();
  return {
    ...real,
    bindBillingLogin: async () => TEAM_LOGIN,
    isLoginCurrent: async () => !held.replaced,
    assertLinkLogin: async () => {
      if (held.replaced) throw new real.CheckoutError("checkout_network", "link not opened", false);
    },
    readOffer: async (stop?: AbortSignal) =>
      held.realOffer ? real.readOffer(stop) : (held.offer ?? {}),
    signInToOwnSpace: async (
      _ms: number,
      stop?: AbortSignal,
      switching?: () => void,
      saveFailed?: () => void,
      bound?: unknown,
    ) => {
      if (bound !== TEAM_LOGIN || held.replaced) return null;
      terminal.switches++;
      if (terminal.signInWaits) await saveCancelledBy(stop, saveFailed);
      if (terminal.saveFails) await failSave(switching, saveFailed);
      if (held.commit) await commitHeld(held.commit, switching, saveFailed);
      switching?.();
      terminal.inOwn = true;
      const state =
        terminal.lands === "unknown" ? "unknown" : terminal.lands ? "confirmed" : "elsewhere";
      return { state, login: { loginId: "own-login" } };
    },
    createCheckout: async (...args: unknown[]) => {
      if (held.dispatch) await held.dispatch;
      (args[3] as { onDispatch?: (sent: boolean) => void } | undefined)?.onDispatch?.(true);
      if (held.replaceOnCheckout) held.replaced = true;
      const error = terminal.checkoutError;
      if (terminal.errorOnce) terminal.checkoutError = null;
      if (error) throw error;
      terminal.checkouts++;
      terminal.args.push(args);
      return held.checkout ?? "https://checkout.stripe.com/c/pay/cs_test_1";
    },
    readPlan: async (stop?: AbortSignal, login?: unknown) => {
      held.loginsRead.push(login);
      if (
        (login as { loginId?: string } | undefined)?.loginId === "own-login" &&
        held.firstOwnRead
      ) {
        const first = held.firstOwnRead;
        held.firstOwnRead = undefined;
        return first;
      }
      if (plan.calls === 0 && held.firstRead) {
        plan.calls++;
        return held.firstRead;
      }
      return heldPollRead(stop) ?? planRead(stop);
    },
  };
});

const { default: billing } = await import("./billing.js");

beforeEach(() => {
  vi.stubGlobal(
    "fetch",
    async () => new Response(JSON.stringify({ data: { space_info: { space_id: "sp-1" } } })),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  opened.length = 0;
  plan.calls = 0;
  terminal.attended = false;
  terminal.checkouts = 0;
  terminal.args.length = 0;
  terminal.checkoutError = null;
  terminal.enter = false;
  Object.assign(terminal, {
    headless: false,
    errorOnce: false,
    switches: 0,
    lands: true,
    asked: 0,
    inOwn: false,
    signInWaits: false,
    signInStopped: false,
    saveFails: false,
    cleanupMs: 0,
    cleanedUp: false,
  });
  events.failed.length = 0;
  events.timeout.length = 0;
  never.paid = true;
  Object.assign(held, {
    offer: undefined,
    checkout: undefined,
    realOffer: false,
    stallPoll: false,
    reads: undefined,
    team: undefined,
    own: undefined,
    signedOut: false,
    releaseRead: undefined,
    keepRead: false,
    readSignal: undefined,
    cleanup: undefined,
    firstRead: undefined,
    commit: undefined,
    dispatch: undefined,
    loginsRead: [],
    replaced: false,
    replaceOnCheckout: false,
    firstOwnRead: undefined,
  });
  vi.restoreAllMocks();
  consumeCommandResult();
});

describe("billing subscribe", () => {
  it("opens the plans page credited to the feature and run that sent the person", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.useFakeTimers();
    const done = runCommand(billing, {
      rawArgs: ["subscribe", "--feature", "reverse", "--session", "rvs_abc"],
    });
    await vi.advanceTimersByTimeAsync(2000);
    await done;
    vi.useRealTimers();
    const url = new URL(opened[0] ?? "");
    expect(url.searchParams.get("feature")).toBe("reverse");
    expect(url.searchParams.get("rs")).toBe("rvs_abc");
    expect(url.searchParams.get("workspace_hint")).toBe("sp-1");
  });

  it("names the skill that sent the person on the page and on the terminal checkout", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.useFakeTimers();
    const done = runCommand(billing, {
      rawArgs: ["subscribe", "--feature", "templates", "--skill", "style-sampling"],
    });
    await vi.advanceTimersByTimeAsync(2000);
    await done;
    vi.useRealTimers();
    const url = new URL(opened[0] ?? "");
    expect(url.searchParams.get("from")).toBe("cli");
    expect(url.searchParams.get("skill")).toBe("style-sampling");
    expect(terminal.args).toEqual([
      [
        "plans",
        {},
        undefined,
        {
          skill: "style-sampling",
          baseline: 0,
          stop: expect.any(AbortSignal),
          login: TEAM_LOGIN,
          onDispatch: expect.any(Function),
        },
      ],
    ]);
  });
});

describe("billing add-credits", () => {
  it("opens the credits page", async () => {
    vi.stubEnv("HYPERFRAMES_PLANS_URL", "https://plans.test/p");
    vi.stubEnv("HYPERFRAMES_CREDITS_URL", "https://credits.test/c");
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.useFakeTimers();
    const done = runCommand(billing, { rawArgs: ["add-credits"] });
    await vi.advanceTimersByTimeAsync(2000);
    await done;
    vi.useRealTimers();
    vi.unstubAllEnvs();
    expect(new URL(opened[0] ?? "").origin).toBe("https://credits.test");
    expect(error).not.toHaveBeenCalled();
    expect(log.mock.calls.flat().join("\n")).not.toMatch(/deprecat|renamed|top-up/i);
  });

  // The server answers a Free account's add-on checkout 400 "An active HyperFrames plan is required".
  it("offers a Free account no add-on from the terminal; the open page shows it the plans", async () => {
    terminal.attended = true;
    terminal.enter = true;
    never.paid = false;
    held.offer = Promise.resolve({
      addon: {
        unitsPerBlock: 100,
        unitAmount: 100,
        currency: "usd",
        min: 1,
        max: 100,
        recommended: 10,
      },
    });
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.useFakeTimers();
    const done = runCommand(billing, { rawArgs: ["add-credits", "--timeout", "4"] });
    await vi.advanceTimersByTimeAsync(6000);
    await done;
    vi.useRealTimers();
    expect(terminal.checkouts).toBe(0);
    expect(log.mock.calls.flat().join("\n")).not.toContain("add-on credits:");
    expect(events.failed).toEqual([]);
  });

  // A past_due or canceled row still names a plan, but the server sells add-ons only on an active one.
  it.each(["past_due", "canceled"])(
    "offers a %s plan no add-on from the terminal, as the server would refuse it",
    async () => {
      terminal.attended = true;
      terminal.enter = true;
      held.reads = [{ plan: "pro", credits: 0, canBuyAddons: false }];
      held.offer = Promise.resolve({
        addon: {
          unitsPerBlock: 100,
          unitAmount: 100,
          currency: "usd",
          min: 1,
          max: 100,
          recommended: 10,
        },
      });
      const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
      vi.spyOn(console, "error").mockImplementation(() => undefined);
      vi.useFakeTimers();
      const done = runCommand(billing, { rawArgs: ["add-credits", "--timeout", "4"] });
      await vi.advanceTimersByTimeAsync(6000);
      await done;
      vi.useRealTimers();
      expect(terminal.checkouts).toBe(0);
      expect(log.mock.calls.flat().join("\n")).not.toContain("add-on credits:");
      expect(events.failed).toEqual([]);
    },
  );

  it("refuses the old name `top-up` like any unknown action, naming the valid ones", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await expect(runCommand(billing, { rawArgs: ["top-up"] })).rejects.toThrow();
    expect(error.mock.calls.flat().join("\n")).toContain(
      "Use `billing subscribe` or `billing add-credits`.",
    );
    expect(opened).toEqual([]);
  });
});

describe("billing with no action", () => {
  const printed = async (rawArgs: string[], read: { plan: string; credits: number } | null) => {
    held.reads = [read];
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    await runCommand(billing, { rawArgs });
    return log.mock.calls.flat().join("\n");
  };
  const MANAGE =
    /^Manage or cancel your plan: https:\/\/hyperframes\.studio\/billing\?from=cli&utm_source=cli&workspace_hint=sp-1$/m;

  it("shows a paid plan and the page that manages or cancels it, opening nothing", async () => {
    const out = await printed([], { plan: "pro", credits: 500 });
    expect(out).toContain("HyperFrames: pro plan, 500 credits");
    expect(out).toMatch(MANAGE);
    expect(opened).toEqual([]);
  });

  // fails without the fix: the plan name reached the terminal with its control characters live.
  it("shows a plan name's control characters as visible escapes", async () => {
    const esc = String.fromCharCode(27);
    const out = await printed([], { plan: `pro${esc}[2J`, credits: 500 });
    expect(out).toContain("HyperFrames: pro\\x1b[2J");
    expect(out).not.toContain(esc);
  });

  it("shows Free with no manage line", async () => {
    const out = await printed([], { plan: "none", credits: 0 });
    expect(out).toContain("HyperFrames: Free");
    expect(out).not.toContain("Manage or cancel");
  });

  it("--manage opens that page at a terminal", async () => {
    terminal.attended = true;
    expect(await printed(["--manage"], { plan: "pro", credits: 500 })).toMatch(MANAGE);
    expect(new URL(opened[0] ?? "").pathname).toBe("/billing");
  });

  it("says the person is not signed in and fails, instead of printing an unavailable plan", async () => {
    held.signedOut = true;
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await expect(runCommand(billing, { rawArgs: [] })).rejects.toMatchObject({
      code: "not_signed_in",
      result: { exitCode: 1 },
    });
    expect(log).not.toHaveBeenCalled();
    const said = error.mock.calls.flat().join("\n");
    expect(said).toContain("Not signed in to HyperFrames.");
    expect(said).toContain("hyperframes auth login");
    expect(plan.calls).toBe(0);
  });

  it("--manage only prints the link when no one is at the terminal", async () => {
    expect(await printed(["--manage"], null)).toMatch(MANAGE);
    expect(opened).toEqual([]);
  });
});

describe("billing numeric flags", () => {
  it.each([
    ["--timeout", "abc"],
    ["--timeout", "-5"],
    ["--timeout", "0"],
    ["--timeout", "2.5"],
    ["--needed", "abc"],
    ["--needed", "-1"],
    ["--needed", "0"],
  ])("rejects %s %s as a usage error before opening any page", async (flag, value) => {
    await expect(
      runCommand(billing, { rawArgs: ["add-credits", flag, value] }),
    ).rejects.toMatchObject({ result: { exitCode: 2, kind: "usage_error" } });
    expect(opened).toEqual([]);
    expect(plan.calls).toBe(0);
  });

  it("still waits for a valid --needed and --timeout", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.useFakeTimers();
    const done = runCommand(billing, {
      rawArgs: ["add-credits", "--needed", "100", "--timeout", "30"],
    });
    await vi.advanceTimersByTimeAsync(2000);
    await done;
    vi.useRealTimers();
    expect(opened).toHaveLength(1);
    expect(new URL(opened[0] ?? "").searchParams.get("needed_credits")).toBe("100");
  });
});

describe("billing without a terminal", () => {
  // fails without the fix: the checkout link reached the terminal with its control characters live.
  it("prints a checkout link's control characters as visible escapes", async () => {
    const esc = String.fromCharCode(27);
    held.checkout = Promise.resolve(`https://checkout.example.test/c${esc}[2J`);
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.useFakeTimers();
    const done = runCommand(billing, { rawArgs: ["subscribe"] });
    await vi.advanceTimersByTimeAsync(2000);
    await done;
    vi.useRealTimers();
    const printed = log.mock.calls.flat().join("\n");
    expect(printed).toContain("Checkout link: https://checkout.example.test/c\\x1b[2J");
    expect(printed).not.toContain(esc);
  });

  it("prints Stripe's checkout link instead of waiting for Enter, and opens only the pricing page", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.useFakeTimers();
    const done = runCommand(billing, { rawArgs: ["subscribe"] });
    await vi.advanceTimersByTimeAsync(2000);
    await done;
    vi.useRealTimers();
    expect(log.mock.calls.flat().join("\n")).toContain(
      "Checkout link: https://checkout.stripe.com/c/pay/cs_test_1",
    );
    expect(opened.map((u) => new URL(u).hostname)).toEqual(["hyperframes.studio"]);
  });
});

describe("billing bound to one login", () => {
  // fails without the fix: the first read, the quote and the checkout each resolved whatever login was saved then.
  it("reads and buys with the login bound at the first read", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.useFakeTimers();
    const done = runCommand(billing, { rawArgs: ["subscribe"] });
    await vi.advanceTimersByTimeAsync(2000);
    await done;
    vi.useRealTimers();
    expect(held.loginsRead[0]).toEqual(TEAM_LOGIN);
    expect(terminal.args[0]?.[3]).toMatchObject({ login: TEAM_LOGIN });
  });

  // fails without the fix: a link answered for a login replaced in the meantime is printed.
  it("prints no checkout link once the bound login is replaced while the checkout is created", async () => {
    held.replaceOnCheckout = true;
    never.paid = false;
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.useFakeTimers();
    const done = runCommand(billing, { rawArgs: ["subscribe", "--timeout", "3"] }).catch(
      () => undefined,
    );
    await vi.advanceTimersByTimeAsync(4000);
    await done;
    vi.useRealTimers();
    expect(log.mock.calls.flat().join("\n")).not.toContain("Checkout link:");
  });

  // fails without the fix: the browser opens a checkout whose login is no longer the saved one.
  it("opens no checkout page once the bound login is replaced while the checkout is created", async () => {
    terminal.attended = true;
    terminal.enter = true;
    held.replaceOnCheckout = true;
    never.paid = false;
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.useFakeTimers();
    const done = runCommand(billing, { rawArgs: ["subscribe", "--timeout", "3"] }).catch(
      () => undefined,
    );
    await vi.advanceTimersByTimeAsync(4000);
    await done;
    vi.useRealTimers();
    expect(opened).not.toContain("https://checkout.stripe.com/c/pay/cs_test_1");
  });
});

describe("billing at a terminal", () => {
  it("finishes when the purchase lands while Press Enter is still waiting, and makes no second checkout", async () => {
    terminal.attended = true;
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.useFakeTimers();
    const done = runCommand(billing, { rawArgs: ["subscribe"] });
    await vi.advanceTimersByTimeAsync(2000);
    await done;
    vi.useRealTimers();
    expect(terminal.checkouts).toBe(0);
    expect(opened.map((u) => new URL(u).hostname)).toEqual(["hyperframes.studio"]);
  });
});

describe("billing when the page may already have been paid", () => {
  it("makes no second checkout when Enter is pressed after the page took the payment", async () => {
    terminal.attended = true;
    terminal.enter = true;
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.useFakeTimers();
    const done = runCommand(billing, { rawArgs: ["subscribe"] });
    await vi.advanceTimersByTimeAsync(2000);
    await done;
    vi.useRealTimers();
    expect(terminal.checkouts).toBe(0);
    expect(log.mock.calls.flat().join("\n")).toContain("✓ Done");
  });

  it("buys only what is still short when the page sold part of it before Enter", async () => {
    terminal.attended = true;
    terminal.enter = true;
    never.paid = false;
    held.reads = [
      { plan: "pro", credits: 1000 },
      { plan: "pro", credits: 4000 },
      { plan: "pro", credits: 4000 },
    ];
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.useFakeTimers();
    const done = runCommand(billing, {
      rawArgs: ["add-credits", "--needed", "5000", "--timeout", "4"],
    });
    await vi.advanceTimersByTimeAsync(6000);
    await done;
    vi.useRealTimers();
    expect(terminal.args.map((a) => a[2])).toEqual([1000]);
  });

  it("sells nothing from the terminal when the account's plan cannot be read", async () => {
    never.paid = false;
    held.reads = [null];
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.useFakeTimers();
    const done = runCommand(billing, {
      rawArgs: ["add-credits", "--needed", "5000", "--timeout", "6"],
    });
    await vi.advanceTimersByTimeAsync(8000);
    await done;
    vi.useRealTimers();
    expect(terminal.checkouts).toBe(0);
    expect(error.mock.calls.flat().join("\n")).toContain("Could not read this account's plan");
  });

  it("prices from the balance when the first plan read fails once, not from zero", async () => {
    never.paid = false;
    held.reads = [null, { plan: "pro", credits: 4000 }];
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.useFakeTimers();
    const done = runCommand(billing, {
      rawArgs: ["add-credits", "--needed", "5000", "--timeout", "4"],
    });
    await vi.advanceTimersByTimeAsync(6000);
    await done;
    vi.useRealTimers();
    expect(terminal.args.map((a) => a[2])).toEqual([1000]);
  });
});

describe("billing from a team space", () => {
  const teamRefusal = async () => {
    const { CheckoutError } = await import("../heygen/plan.js");
    return new CheckoutError("checkout_team_role", "Only this team's admin can buy its plan.");
  };
  const subscribe = async () => {
    terminal.attended = true;
    terminal.enter = true;
    never.paid = false;
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.useFakeTimers();
    const done = runCommand(billing, { rawArgs: ["subscribe", "--timeout", "4"] }).catch(
      () => undefined,
    );
    await vi.advanceTimersByTimeAsync(6000);
    await done;
    vi.useRealTimers();
    return log.mock.calls.flat().join("\n");
  };

  // fails without the fix: a team member's checkout ended at the refusal, with nothing to buy from.
  it("signs in to the person's own space and opens the checkout there", async () => {
    terminal.checkoutError = await teamRefusal();
    terminal.errorOnce = true;
    const printed = await subscribe();
    expect(terminal.switches).toBe(1);
    expect(opened).toContain("https://checkout.stripe.com/c/pay/cs_test_1");
    expect(printed).toContain("your own workspace");
    expect(events.failed).toEqual([]);
  });

  it("opens no checkout when the sign-in did not land in the person's own space", async () => {
    terminal.checkoutError = await teamRefusal();
    terminal.errorOnce = true;
    terminal.lands = false;
    await subscribe();
    expect(terminal.checkouts).toBe(0);
    expect(opened).not.toContain("https://checkout.stripe.com/c/pay/cs_test_1");
    expect(events.failed).toEqual([{ reason: "checkout_team_role" }]);
  });

  // fails without the fix: the wait saw the other workspace's paid plan and reported success.
  it.each([
    [["subscribe"], { plan: "none", credits: 0 }],
    [["add-credits", "--needed", "400"], { plan: "pro", credits: 100 }],
  ])(
    "fails, never Done, when %j signs in to another workspace already paid",
    async (rawArgs, team) => {
      terminal.attended = true;
      terminal.enter = true;
      terminal.checkoutError = await teamRefusal();
      terminal.errorOnce = true;
      terminal.lands = false;
      held.team = team;
      held.own = { plan: "pro", credits: 500 };
      const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
      vi.spyOn(console, "error").mockImplementation(() => undefined);
      vi.useFakeTimers();
      const done = runCommand(billing, { rawArgs: [...rawArgs, "--timeout", "4"] });
      const settled = expect(done).rejects.toThrow();
      await vi.advanceTimersByTimeAsync(6000);
      await settled;
      vi.useRealTimers();
      expect(terminal.checkouts).toBe(0);
      expect(log.mock.calls.flat().join("\n")).not.toContain("Done");
      expect(events.timeout).toEqual([]);
    },
  );

  const addCredits = async (...extra: string[]) => {
    terminal.attended = true;
    terminal.enter = true;
    terminal.checkoutError = await teamRefusal();
    terminal.errorOnce = true;
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.useFakeTimers();
    const done = runCommand(billing, {
      rawArgs: ["add-credits", ...extra, "--timeout", "4"],
    }).catch(() => undefined);
    await vi.advanceTimersByTimeAsync(6000);
    await done;
    vi.useRealTimers();
    return log.mock.calls.flat().join("\n");
  };

  // fails without the fix: the checkout in the person's own space still bought the team's shortfall.
  it("sizes the purchase from the person's own balance and asks again before buying it", async () => {
    held.team = { plan: "pro", credits: 100 };
    held.own = { plan: "pro", credits: 250 };
    const printed = await addCredits("--needed", "400");
    expect(terminal.args.map((a) => a[2])).toEqual([150]);
    expect(terminal.asked).toBe(2);
    expect(printed).toContain("Signed in to your own workspace: pro plan, 250 credits.");
  });

  it("opens no checkout when the person's own space already covers the run", async () => {
    held.team = { plan: "pro", credits: 100 };
    held.own = { plan: "pro", credits: 500 };
    const printed = await addCredits("--needed", "400");
    expect(terminal.checkouts).toBe(0);
    expect(printed).toContain("✓ Already covered: pro plan, 500 credits.");
  });

  // fails without the fix: the command said the own workspace covered the run, then waited and timed out.
  it("settles as covered when the own workspace's first read covers the run and later reads fail", async () => {
    held.team = { plan: "pro", credits: 100 };
    held.own = { plan: "pro", credits: 500 };
    const own = held.own;
    let ownReads = 0;
    Object.defineProperty(held, "own", {
      configurable: true,
      get: () => (ownReads++ === 0 ? own : null),
    });
    try {
      const printed = await addCredits("--needed", "400");
      expect(printed).toContain("✓ Already covered: pro plan, 500 credits.");
      expect(events.timeout).toEqual([]);
      expect(consumeCommandResult().exitCode ?? 0).toBe(0);
    } finally {
      Object.defineProperty(held, "own", { configurable: true, writable: true, value: undefined });
    }
  });

  it("waits for the person's own balance to grow, not past the team's", async () => {
    held.team = { plan: "pro", credits: 100 };
    held.own = { plan: "pro", credits: 500 };
    const printed = await addCredits();
    expect(printed).not.toContain("✓ Done");
    expect(terminal.args.map((a) => (a[3] as { baseline?: number }).baseline)).toEqual([500]);
  });

  // fails without the fix: a failed save left the wait running, and a paid plan read meanwhile reported Done.
  it.each(["refused", "after accepting"] as const)(
    "ends the wait at once when saving the new login fails (%s), and a paid plan read meanwhile does not count",
    async (mode) => {
      terminal.attended = true;
      terminal.enter = true;
      terminal.checkoutError = await teamRefusal();
      terminal.errorOnce = true;
      terminal.saveFails = mode;
      never.paid = false;
      const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
      const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
      vi.useFakeTimers();
      let settled = false;
      const done = runCommand(billing, { rawArgs: ["subscribe", "--timeout", "60"] })
        .catch(() => undefined)
        .finally(() => {
          settled = true;
        });
      await vi.advanceTimersByTimeAsync(8000);
      expect(settled).toBe(true);
      await done;
      vi.useRealTimers();
      expect(held.releaseRead).toBeDefined();
      expect(log.mock.calls.flat().join("\n")).not.toContain("✓ Done");
      expect(error.mock.calls.flat().join("\n")).toContain("could not be saved");
    },
  );

  // fails without the fix: a failed save ended as a payment timeout, its rerun message held until cleanup finished.
  it.each([
    ["cleanup finishes before the deadline", 60, 1000],
    ["the deadline passes while cleanup runs", 5, 10_000],
  ])("reports a failed save as its own failure when %s", async (_label, timeout, cleanupMs) => {
    terminal.attended = true;
    terminal.enter = true;
    terminal.checkoutError = await teamRefusal();
    terminal.errorOnce = true;
    terminal.saveFails = "refused";
    terminal.cleanupMs = cleanupMs;
    never.paid = false;
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const cleanedWhenTold: boolean[] = [];
    const error = vi.spyOn(console, "error").mockImplementation((line: unknown) => {
      if (String(line).includes("could not be saved")) cleanedWhenTold.push(terminal.cleanedUp);
    });
    vi.useFakeTimers();
    const done = runCommand(billing, { rawArgs: ["subscribe", "--timeout", String(timeout)] });
    const settled = expect(done).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(20_000);
    await settled;
    vi.useRealTimers();
    expect(cleanedWhenTold).toEqual([false]);
    expect(error.mock.calls.flat().join("\n")).not.toContain("Still waiting");
    expect(events.timeout).toEqual([]);
  });

  // fails without the fix: the save the payment cancelled was reported as a failed save, and Done never printed.
  it("stops the sign-in when the open page takes the payment while it waits", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    terminal.checkoutError = await teamRefusal();
    terminal.errorOnce = true;
    terminal.signInWaits = true;
    held.reads = [
      { plan: "none", credits: 0 },
      { plan: "none", credits: 0 },
      { plan: "pro", credits: 500 },
    ];
    const printed = await subscribe();
    expect(terminal.signInStopped).toBe(true);
    expect(terminal.inOwn).toBe(false);
    expect(terminal.checkouts).toBe(0);
    expect(printed).toContain("✓ Done: pro plan, 500 credits.");
    expect(error.mock.calls.flat().join("\n")).not.toContain("could not be saved");
  });

  // fails without the fix: the deadline's cancellation of the save was reported as a failed save.
  it("reports the deadline, not a failed save, when time runs out while the sign-in waits", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    terminal.checkoutError = await teamRefusal();
    terminal.errorOnce = true;
    terminal.signInWaits = true;
    await subscribe();
    expect(terminal.signInStopped).toBe(true);
    const said = error.mock.calls.flat().join("\n");
    expect(said).toContain("Still waiting on the plans page");
    expect(said).not.toContain("could not be saved");
    expect(events.timeout).toEqual([{ action: "subscribe" }]);
  });

  // fails without the fix: the command waited on the open plan read and on revocation before it ended.
  it("settles on a failed save while a plan read ignores the abort and revocation still runs", async () => {
    terminal.attended = true;
    terminal.enter = true;
    terminal.checkoutError = await teamRefusal();
    terminal.errorOnce = true;
    terminal.saveFails = "refused";
    held.keepRead = true;
    let finishCleanup!: () => void;
    held.cleanup = new Promise((resolve) => {
      finishCleanup = resolve;
    });
    never.paid = false;
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.useFakeTimers();
    let settled = false;
    const done = runCommand(billing, { rawArgs: ["subscribe", "--timeout", "60"] })
      .catch(() => undefined)
      .finally(() => {
        settled = true;
      });
    await vi.advanceTimersByTimeAsync(8000);
    expect(settled).toBe(true);
    expect(held.readSignal?.aborted).toBe(true);
    expect(terminal.cleanedUp).toBe(false);
    held.releaseRead?.();
    finishCleanup();
    await vi.advanceTimersByTimeAsync(0);
    await done;
    vi.useRealTimers();
    expect(terminal.cleanedUp).toBe(true);
    expect(log.mock.calls.flat().join("\n")).not.toContain("✓ Done");
    expect(error.mock.calls.flat().join("\n")).toContain("could not be saved. Run this again.");
  });

  it("opens no browser for a checkout link that arrives after the deadline", async () => {
    let answer!: (link: string) => void;
    held.checkout = new Promise((resolve) => {
      answer = resolve;
    });
    terminal.attended = true;
    terminal.enter = true;
    never.paid = false;
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.useFakeTimers();
    const done = runCommand(billing, { rawArgs: ["subscribe", "--timeout", "4"] }).catch(
      () => undefined,
    );
    await vi.advanceTimersByTimeAsync(6000);
    expect(terminal.checkouts).toBe(1);
    answer("https://checkout.stripe.com/c/pay/cs_late");
    await vi.advanceTimersByTimeAsync(0);
    await done;
    vi.useRealTimers();
    expect(opened).not.toContain("https://checkout.stripe.com/c/pay/cs_late");
    expect(events.timeout).toEqual([{ action: "subscribe" }]);
    expect(error.mock.calls.flat().join("\n")).toContain("it may still complete");
    expect(consumeCommandResult().exitCode).toBe(124);
  });

  const deadlineRun = async (rawArgs: string[], whileHeld?: () => void) => {
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.useFakeTimers();
    let settled = false;
    let failed = false;
    const done = runCommand(billing, { rawArgs })
      .catch(() => void (failed = true))
      .finally(() => void (settled = true));
    await vi.advanceTimersByTimeAsync(4500);
    const settledByDeadline = settled;
    whileHeld?.();
    await vi.advanceTimersByTimeAsync(7000);
    await done;
    vi.useRealTimers();
    const said = [...log.mock.calls, ...error.mock.calls].flat().join("\n");
    return { said, settledByDeadline, failed };
  };

  // fails without the fix: the command waited on the page link's lookup and opened the page after its deadline.
  it("settles on the deadline while the page link is still being prepared, and opens no page", async () => {
    let answer!: () => void;
    const lookup = new Promise<void>((resolve) => (answer = resolve));
    vi.stubGlobal("fetch", async () => {
      await lookup;
      return new Response(JSON.stringify({ data: { space_info: { space_id: "sp-1" } } }));
    });
    never.paid = false;
    const run = await deadlineRun(["subscribe", "--timeout", "4"], answer);
    expect(run.settledByDeadline).toBe(true);
    expect(opened).toEqual([]);
    expect(run.said).toContain("Time ran out before the plans page was ready");
    expect(run.said).not.toContain("Still waiting on the plans page");
  });

  // fails without the fix: a checkout still waiting on its sign-in headers was reported as started.
  it("does not report a checkout as started before it is dispatched", async () => {
    never.paid = false;
    held.dispatch = new Promise(() => undefined);
    const run = await deadlineRun(["subscribe", "--timeout", "4"]);
    expect(run.said).not.toContain("a checkout was started");
    expect(run.said).toContain("Still waiting on the plans page");
  });

  // fails without the fix: a request lost after dispatch cleared the record, as if no checkout could complete.
  it("keeps a checkout lost in transit after dispatch reported as possibly completing", async () => {
    never.paid = false;
    const { CheckoutError } = await import("../heygen/plan.js");
    terminal.checkoutError = new CheckoutError(
      "checkout_network",
      "Could not reach HeyGen.",
      false,
    );
    const run = await deadlineRun(["subscribe", "--timeout", "4"]);
    expect(run.said).toContain("it may still complete");
  });

  // fails without the fix: every two-second sleep left a listener on the run's stop signal.
  it("leaves no abort listener behind for each poll", async () => {
    never.paid = false;
    const { getEventListeners } = await import("node:events");
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.useFakeTimers();
    held.reads = [{ plan: "none", credits: 0 }];
    const done = runCommand(billing, { rawArgs: ["subscribe", "--timeout", "60"] }).catch(
      () => undefined,
    );
    await vi.advanceTimersByTimeAsync(5_000);
    const stop = held.lastStop as AbortSignal;
    const early = getEventListeners(stop, "abort").length;
    await vi.advanceTimersByTimeAsync(20_000);
    const later = getEventListeners(stop, "abort").length;
    await vi.advanceTimersByTimeAsync(40_000);
    await done;
    vi.useRealTimers();
    expect(later).toBe(early);
  });

  // fails without the fix: the command waited on the first plan read past its deadline.
  it("settles on the deadline while the first plan read hangs, and opens no page", async () => {
    let answer!: (plan: null) => void;
    held.firstRead = new Promise((resolve) => (answer = resolve));
    const run = await deadlineRun(["subscribe", "--timeout", "4"], () => answer(null));
    expect(run.settledByDeadline).toBe(true);
    expect(opened).toEqual([]);
  });

  // fails without the fix: the Enter read saw the payment, but only the poll could end the wait, so it timed out.
  it("reports Done when the Enter read finds the payment and every later read fails", async () => {
    terminal.attended = true;
    terminal.enter = true;
    held.reads = [{ plan: "none", credits: 0 }, { plan: "pro", credits: 500 }, null];
    const run = await deadlineRun(["subscribe", "--timeout", "60"]);
    expect(run.said).toContain("✓ Done: pro plan, 500 credits.");
    expect(terminal.checkouts).toBe(0);
  });

  // fails without the fix: the poll woke after the deadline and read the plan once more.
  it("starts no plan read once the outcome is settled", async () => {
    never.paid = false;
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.useFakeTimers();
    const done = runCommand(billing, { rawArgs: ["subscribe", "--timeout", "3"] }).catch(
      () => undefined,
    );
    await vi.advanceTimersByTimeAsync(3100);
    const readsAtDeadline = plan.calls;
    await vi.advanceTimersByTimeAsync(10_000);
    await done;
    vi.useRealTimers();
    expect(plan.calls).toBe(readsAtDeadline);
  });

  // fails without the fix: a failed workspace lookup was reported as a sign-in that went to another workspace.
  it("says the workspace is unconfirmed, not elsewhere, when the lookup after the save fails", async () => {
    terminal.attended = true;
    terminal.enter = true;
    terminal.checkoutError = await teamRefusal();
    terminal.errorOnce = true;
    terminal.lands = "unknown";
    never.paid = false;
    const run = await deadlineRun(["subscribe", "--timeout", "4"]);
    expect(run.said).toContain(
      "Your sign-in was saved, but which workspace it uses was not confirmed",
    );
    expect(run.said).not.toContain("went to another workspace");
    expect(terminal.checkouts).toBe(0);
    expect(run.failed).toBe(true);
  });

  // fails without the fix: reads and the checkout after the switch resolved whatever login was saved by then.
  it("reads the plan and opens the checkout with the login the sign-in saved", async () => {
    terminal.checkoutError = await teamRefusal();
    terminal.errorOnce = true;
    await subscribe();
    const own = { loginId: "own-login" };
    expect(held.loginsRead).toContainEqual(own);
    expect(terminal.args.at(-1)?.[3]).toMatchObject({ login: own });
  });

  const ownReads = (...reads: Array<{ plan: string; credits: number } | null>) => {
    held.team = { plan: "pro", credits: 100 };
    let n = 0;
    Object.defineProperty(held, "own", {
      configurable: true,
      get: () => reads[Math.min(n++, reads.length - 1)],
    });
  };
  const resetOwn = () =>
    Object.defineProperty(held, "own", { configurable: true, writable: true, value: undefined });

  // fails without the fix: one failed read after the switch stops every later read, so the payment is missed.
  it("keeps reading the own workspace after its first read fails, and finishes on the payment", async () => {
    ownReads(null, { plan: "pro", credits: 500 });
    try {
      expect(await addCredits("--needed", "400")).toContain("✓ Done: pro plan, 500 credits.");
    } finally {
      resetOwn();
    }
  });

  // fails without the fix: the own-workspace sign-in started for a run whose bound login had been replaced.
  it("starts no own-workspace sign-in once the bound login is no longer saved", async () => {
    held.replaced = true;
    held.team = { plan: "pro", credits: 100 };
    await addCredits("--needed", "400");
    expect(terminal.switches).toBe(0);
  });

  // fails without the fix: a late first read replaced the baseline a poll had set, so a later read looked bought.
  it("keeps the first baseline when the switch's own first read answers after a poll", async () => {
    terminal.attended = true;
    terminal.enter = true;
    terminal.checkoutError = await teamRefusal();
    terminal.errorOnce = true;
    held.team = { plan: "pro", credits: 100 };
    held.own = { plan: "pro", credits: 300 };
    let answer!: (plan: unknown) => void;
    held.firstOwnRead = new Promise((resolve) => (answer = resolve));
    const run = await deadlineRun(["add-credits", "--timeout", "8"], () =>
      answer({ plan: "pro", credits: 200, canBuyAddons: true }),
    );
    expect(run.said).not.toContain("✓ Done");
  });

  // fails without the fix: an unreadable plan in the own workspace is reported as the team's refusal.
  it("says the own workspace's plan could not be read, not that the team refused", async () => {
    ownReads(null);
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      await addCredits("--needed", "400");
    } finally {
      resetOwn();
    }
    expect(error.mock.calls.flat().join("\n")).toContain("Could not read this account's plan");
    expect(events.failed).toEqual([]);
  });

  // fails without the fix: the poll arms one more sleep after the outcome, holding the command open.
  it("leaves no timer armed once the outcome is accepted", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.useFakeTimers();
    const done = runCommand(billing, { rawArgs: ["subscribe", "--timeout", "60"] });
    await vi.advanceTimersByTimeAsync(2100);
    await done;
    const armed = vi.getTimerCount();
    vi.useRealTimers();
    expect(armed).toBe(0);
  });

  // fails without the fix: an unreadable balance at Enter sent a checkout for the old gap.
  it("opens no checkout when the plan cannot be read at Enter", async () => {
    terminal.attended = true;
    terminal.enter = true;
    held.reads = [{ plan: "none", credits: 0 }, null];
    const run = await deadlineRun(["subscribe", "--timeout", "4"]);
    expect(terminal.checkouts).toBe(0);
    expect(run.said).toContain(
      "Could not read this account's plan, so no checkout opens from here",
    );
  });

  // fails without the fix: the Enter read announced the payment itself, even when the deadline had already won.
  it("reports a payment the Enter read finds only through the accepted outcome", async () => {
    terminal.attended = true;
    terminal.enter = true;
    held.reads = [
      { plan: "none", credits: 0 },
      { plan: "pro", credits: 500 },
    ];
    const run = await deadlineRun(["subscribe", "--timeout", "60"]);
    expect(run.said).not.toContain("The page has taken the payment");
    expect(run.said.match(/✓ Done/g)).toHaveLength(1);
  });

  // fails without the fix: an unread starting balance counted as zero, so an unchanged balance read as bought.
  it("counts no purchase from an unchanged balance when the first read failed", async () => {
    held.reads = [null, null, null, { plan: "pro", credits: 300, canBuyAddons: true }];
    const run = await deadlineRun(["add-credits", "--timeout", "8"]);
    expect(run.said).not.toContain("✓ Done");
  });

  describe("when the deadline wins while the own workspace's sign-in is being saved", () => {
    const ownSpaceDeadline = async (commit: Promise<boolean>, whileHeld?: () => void) => {
      terminal.attended = true;
      terminal.enter = true;
      terminal.checkoutError = await teamRefusal();
      terminal.errorOnce = true;
      never.paid = false;
      held.commit = commit;
      return deadlineRun(["subscribe", "--timeout", "4"], whileHeld);
    };

    // fails without the fix: the deadline report said nothing about the saved login.
    it("says the sign-in now uses the own workspace once the pending save commits", async () => {
      let commit!: (ok: boolean) => void;
      const run = await ownSpaceDeadline(new Promise((resolve) => (commit = resolve)), () =>
        commit(true),
      );
      expect(run.said).toContain("Your sign-in now uses your own workspace.");
      expect(run.said).not.toContain("was not confirmed");
      expect(terminal.cleanedUp).toBe(false);
    });

    it("says the save is unconfirmed, and revokes nothing, while it is still pending", async () => {
      const run = await ownSpaceDeadline(new Promise(() => undefined));
      expect(run.said).toContain("Saving your own workspace's sign-in was not confirmed");
      expect(run.said).not.toContain("now uses your own workspace");
      expect(terminal.cleanedUp).toBe(false);
      expect(consumeCommandResult().exitCode).toBe(124);
    });

    // fails without the fix: a save whose workspace check failed was reported as using the own workspace.
    it("says the workspace is unconfirmed when the saved sign-in's workspace check fails", async () => {
      terminal.lands = "unknown";
      let commit!: (ok: boolean) => void;
      const run = await ownSpaceDeadline(new Promise((resolve) => (commit = resolve)), () =>
        commit(true),
      );
      expect(run.said).toContain(
        "Your sign-in was saved, but which workspace it uses was not confirmed",
      );
      expect(run.said).not.toContain("now uses your own workspace");
    });

    it("says the sign-in now uses the own workspace when the save had already committed", async () => {
      const run = await ownSpaceDeadline(Promise.resolve(true));
      expect(run.said).toContain("Your sign-in now uses your own workspace.");
    });

    it("reports a save that fails within the wait as a failed save, not the deadline", async () => {
      let fail!: (error: Error) => void;
      const run = await ownSpaceDeadline(new Promise((_, reject) => (fail = reject)), () =>
        fail(new Error("rename failed")),
      );
      expect(run.said).toContain("could not be saved. Run this again.");
      expect(run.said).not.toContain("Still waiting");
      expect(run.failed).toBe(true);
    });
  });

  it("opens no sign-in when no one is at the terminal", async () => {
    terminal.checkoutError = await teamRefusal();
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.useFakeTimers();
    const done = runCommand(billing, { rawArgs: ["subscribe", "--timeout", "4"] }).catch(
      () => undefined,
    );
    await vi.advanceTimersByTimeAsync(6000);
    await done;
    vi.useRealTimers();
    expect(terminal.switches).toBe(0);
    expect(events.failed).toEqual([{ reason: "checkout_team_role" }]);
  });

  it("opens no sign-in where no browser can open one", async () => {
    terminal.checkoutError = await teamRefusal();
    terminal.headless = true;
    await subscribe();
    expect(terminal.switches).toBe(0);
    expect(events.failed).toEqual([{ reason: "checkout_team_role" }]);
  });
});

describe("billing outcomes", () => {
  it("keeps waiting after a failed checkout, because the open pricing page can still take the payment", async () => {
    const { CheckoutError } = await import("../heygen/plan.js");
    terminal.checkoutError = new CheckoutError("checkout_network", "https://x.test/secret failed");
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.useFakeTimers();
    const done = runCommand(billing, { rawArgs: ["subscribe"] });
    await vi.advanceTimersByTimeAsync(2000);
    await done;
    vi.useRealTimers();
    expect(events.failed).toEqual([{ reason: "checkout_network" }]);
    expect(log.mock.calls.flat().join("\n")).toContain("Done");
  });

  it("fails with the checkout error, not as a timeout, when the checkout failed and nobody paid", async () => {
    const { CheckoutError } = await import("../heygen/plan.js");
    terminal.checkoutError = new CheckoutError("checkout_rejected", "HeyGen would not open it");
    never.paid = false;
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.useFakeTimers();
    const done = runCommand(billing, { rawArgs: ["subscribe", "--timeout", "4"] });
    const settled = expect(done).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(6000);
    await settled;
    vi.useRealTimers();
    expect(events.failed).toEqual([{ reason: "checkout_rejected" }]);
    expect(events.timeout).toEqual([]);
  });

  // fails without the fix: the checkout failure reached the terminal with its control characters live.
  it("prints a checkout failure's control characters as visible escapes", async () => {
    const { CheckoutError } = await import("../heygen/plan.js");
    const esc = String.fromCharCode(27);
    terminal.checkoutError = new CheckoutError("checkout_rejected", `No${esc}[2J checkout`);
    never.paid = false;
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.useFakeTimers();
    const done = runCommand(billing, { rawArgs: ["subscribe", "--timeout", "4"] });
    const settled = expect(done).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(6000);
    await settled;
    vi.useRealTimers();
    const printed = error.mock.calls.map((call) => call.join(" ")).join("\n");
    expect(printed).toContain("No\\x1b[2J checkout");
    expect(printed).not.toContain(`${esc}[2J`);
  });

  it("stops at once when credits are not on sale, since the credits page cannot sell them either", async () => {
    const { CheckoutError } = await import("../heygen/plan.js");
    terminal.checkoutError = new CheckoutError("checkout_unavailable", "Credits are not on sale");
    never.paid = false;
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    await expect(runCommand(billing, { rawArgs: ["subscribe"] })).rejects.toThrow();
    expect(events.failed).toEqual([{ reason: "checkout_unavailable" }]);
  });

  it("ends a wait with no payment as wait_timeout, not a checkout failure or a failed command", async () => {
    never.paid = false;
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.useFakeTimers();
    const done = runCommand(billing, { rawArgs: ["subscribe", "--timeout", "4"] });
    await vi.advanceTimersByTimeAsync(6000);
    await done;
    vi.useRealTimers();
    expect(events.timeout).toEqual([{ action: "subscribe" }]);
    expect(events.failed).toEqual([]);
    expect(error.mock.calls.flat().join("\n")).toContain(
      "Time ran out after a checkout was started; it may still complete.",
    );
    expect(consumeCommandResult().exitCode).toBe(124);
  });

  it("emits no event when the payment lands", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.useFakeTimers();
    const done = runCommand(billing, { rawArgs: ["subscribe"] });
    await vi.advanceTimersByTimeAsync(2000);
    await done;
    vi.useRealTimers();
    expect(events.failed).toEqual([]);
    expect(events.timeout).toEqual([]);
  });
});

function release<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

describe("billing once the wait has ended", () => {
  it("creates no checkout when the purchase lands while the price is still being read", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const offer = release<object>();
    held.offer = offer.promise;
    vi.useFakeTimers();
    const done = runCommand(billing, { rawArgs: ["subscribe"] });
    await vi.advanceTimersByTimeAsync(2000);
    offer.resolve({ pro: { amount: 2900, currency: "usd" } });
    await done;
    vi.useRealTimers();
    expect(terminal.checkouts).toBe(0);
    expect(log.mock.calls.flat().join("\n")).not.toContain("Checkout link");
  });

  it("opens no checkout page when the purchase lands while Enter's checkout is being created", async () => {
    terminal.attended = true;
    terminal.enter = true;
    const free = { plan: "none", credits: 0 };
    held.reads = [free, free, { plan: "pro", credits: 500 }];
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const checkout = release<string>();
    held.checkout = checkout.promise;
    vi.useFakeTimers();
    const done = runCommand(billing, { rawArgs: ["subscribe"] });
    await vi.advanceTimersByTimeAsync(4000);
    checkout.resolve("https://checkout.stripe.com/c/pay/cs_late");
    await done;
    vi.useRealTimers();
    expect(opened.map((u) => new URL(u).hostname)).toEqual(["hyperframes.studio"]);
  });

  it("ends at --timeout while the price read is still unanswered", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    held.realOffer = true;
    never.paid = false;
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) =>
      String(url).includes("/hyperframes/plans")
        ? new Promise((_, reject) =>
            init?.signal?.addEventListener("abort", () => reject(init.signal?.reason)),
          )
        : new Response(JSON.stringify({ data: { space_info: { space_id: "sp-1" } } })),
    );
    vi.useFakeTimers();
    let settled = false;
    const done = runCommand(billing, { rawArgs: ["subscribe", "--timeout", "4"] }).then(
      () => (settled = true),
      () => (settled = true),
    );
    await vi.advanceTimersByTimeAsync(6000);
    vi.useRealTimers();
    expect(settled).toBe(true);
    await done;
    expect(terminal.checkouts).toBe(0);
  });

  it("creates no checkout after --timeout while a plan poll is still unanswered", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    never.paid = false;
    held.stallPoll = true;
    const offer = release<object>();
    held.offer = offer.promise;
    vi.useFakeTimers();
    let settled = false;
    const done = runCommand(billing, { rawArgs: ["subscribe", "--timeout", "4"] }).then(
      () => (settled = true),
      () => (settled = true),
    );
    await vi.advanceTimersByTimeAsync(6000);
    offer.resolve({ pro: { amount: 2900, currency: "usd" } });
    await vi.advanceTimersByTimeAsync(0);
    vi.useRealTimers();
    expect(terminal.checkouts).toBe(0);
    expect(log.mock.calls.flat().join("\n")).not.toContain("Checkout link");
    expect(settled).toBe(true);
    await done;
  });
});
