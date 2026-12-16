import { createInterface } from "node:readline/promises";
import { terminalLines, terminalText } from "@hyperframes/core";
import { openBrowser } from "../auth/browser.js";
import {
  addonBlocks,
  checkoutSkill,
  createCheckout,
  MANAGE_LABEL,
  money,
  pageUrl,
  readOffer,
  readPlan,
  signInToOwnSpace,
  assertLinkLogin,
  bindBillingLogin,
  isLoginCurrent,
  type ReadAs,
  CheckoutError,
  type AcceptedLogin,
  type Offer,
  type Plan,
  type WorkspaceFact,
} from "../heygen/plan.js";
import { c } from "../ui/colors.js";
import { trackBillingCheckoutFailed, trackBillingWaitTimeout } from "../telemetry/events.js";
import { failCommand, setCommandExitCode } from "../utils/commandResult.js";
import { recordFailure } from "../utils/jsonError.js";
import { isAuthError } from "../auth/errors.js";
import { resolveCloudAuthHeaders } from "../cloud/auth.js";
import { isRemoteOrHeadless, isUnattended } from "../utils/attendedTerminal.js";
import { parsePositiveIntegerArg } from "../utils/integerArg.js";
import { defineCommand } from "../utils/defineCommand.js";
import type { Example } from "./_examples.js";

export const examples: Example[] = [
  ["Show your plan and where to manage or cancel it", "hyperframes billing"],
  ["Open the page to manage or cancel your plan", "hyperframes billing --manage"],
  ["Open the plans page and wait until a plan is active", "hyperframes billing subscribe"],
  [
    "Buy add-on credits and wait until the balance covers 400",
    'hyperframes billing add-credits --needed 400 --tool "media-use generate"',
  ],
];

const describe = (p: Plan | null) =>
  p && p.plan !== "none" ? `${p.plan} plan, ${p.credits.toLocaleString("en-US")} credits` : "Free";

function priceLine(
  kind: "plans" | "credits",
  offer: Offer,
  missing?: number,
  needed?: number,
): string | undefined {
  if (kind === "plans")
    return offer.pro
      ? `HyperFrames Pro: ${money(offer.pro.amount, offer.pro.currency)} a month`
      : undefined;
  const a = offer.addon;
  if (!a) return undefined;
  const blocks = addonBlocks(a, missing);
  const credits = (blocks * a.unitsPerBlock).toLocaleString("en-US");
  const price = money(blocks * a.unitAmount, a.currency);
  return `${needed ? `This run needs ${needed.toLocaleString("en-US")} credits. ` : ""}${credits} add-on credits: ${price}`;
}

const WAIT_TIMEOUT_EXIT = 124;
const SAVE_CONFIRM_MS = 5_000;

type Wait = {
  action: "subscribe" | "add-credits";
  needed?: number;
  skill?: string;
  deadline: number;
  args: { tool?: unknown; feature?: unknown; session?: unknown };
};

type SaveResult = "verified" | "elsewhere" | "unverified" | "failed";

type RunState = {
  checkoutSent: boolean;
  checkoutFailure: CheckoutError | null;
  pageShown: boolean;
  saveStarted: boolean;
  saved?: Promise<SaveResult>;
};

const pause = (ms: number, stop: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (stop.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      stop.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    stop.addEventListener("abort", done, { once: true });
  });

async function settledWithin<T>(saved: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), ms);
  });
  try {
    return await Promise.race([saved, late]);
  } finally {
    clearTimeout(timer);
  }
}

function refuseUnreadCheckout(): null {
  console.error(
    c.error(
      "Could not read this account's plan, so no checkout opens from here. Finish on the page.",
    ),
  );
  return null;
}

type CheckoutSource = { skill?: string; baseline?: number; login?: ReadAs };

// `baseline` stays unset until a read succeeds, so an unread balance never counts as zero.
type Measured = { baseline?: number } | null;

type ReadCovered = () => Promise<{ now: Plan | null; covered: boolean }>;

type Outcome =
  | { kind: "paid" | "covered"; plan: Plan }
  | { kind: "save_failed" | "elsewhere" | "unconfirmed" | "checkout_unavailable" | "deadline" }
  | { kind: "error"; error: unknown };

type AtEnter = () => Promise<
  { covered: true } | { covered: false; unread: true } | { covered: false; missing?: number }
>;

const serviceRefused = (error: unknown) => error instanceof CheckoutError && error.answered;

async function sendCheckout<T>(
  mark: ((sent: boolean) => void) | undefined,
  stop: AbortSignal,
  send: (onDispatch: (sent: boolean) => void) => Promise<T>,
): Promise<T | null> {
  if (stop.aborted) return null;
  try {
    return await send((sent) => mark?.(sent));
  } catch (error) {
    if (!stop.aborted && serviceRefused(error)) mark?.(false);
    throw error;
  }
}

async function waitForEnter(signal: AbortSignal): Promise<void> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    await rl.question("Press Enter to pay here (not if you already paid on the page) ", { signal });
  } finally {
    rl.close();
  }
}

function showChangedPrice(
  kind: "plans" | "credits",
  offer: Offer,
  was: number | undefined,
  now: number | undefined,
  needed?: number,
): void {
  const line = priceLine(kind, offer, now, needed);
  if (line && line !== priceLine(kind, offer, was, needed)) console.log(terminalText(line));
}

async function openCheckout(
  kind: "plans" | "credits",
  offer: Offer,
  missing: number | undefined,
  signal: AbortSignal,
  source: CheckoutSource & {
    atEnter: AtEnter;
    needed?: number;
    onCheckoutSent?: (sent: boolean) => void;
  },
): Promise<void> {
  const { atEnter, needed, onCheckoutSent, ...from } = source;
  const send = (gap: number | undefined) =>
    sendCheckout(onCheckoutSent, signal, (onDispatch) =>
      createCheckout(kind, offer, gap, { ...from, stop: signal, onDispatch }),
    );
  if (!isUnattended()) {
    const priced = (gap: number | undefined) => showChangedPrice(kind, offer, missing, gap, needed);
    await checkoutAtTerminal(signal, atEnter, priced, send, from.login);
    return;
  }
  const link = await send(missing);
  if (!link || signal.aborted) return;
  await assertLinkLogin(from.login);
  console.log(`Checkout link: ${c.accent(terminalText(link))}`);
}

async function checkoutAtTerminal(
  signal: AbortSignal,
  atEnter: AtEnter,
  priced: (missing: number | undefined) => void,
  send: (missing: number | undefined) => Promise<string | null>,
  login?: ReadAs,
): Promise<void> {
  await waitForEnter(signal);
  const fresh = signal.aborted ? null : await atEnter();
  if (!fresh || fresh.covered || signal.aborted) return;
  if ("unread" in fresh) {
    refuseUnreadCheckout();
    return;
  }
  priced(fresh.missing);
  const link = await send(fresh.missing);
  if (!link || signal.aborted) return;
  await assertLinkLogin(login);
  await openBrowser(link, signal, () => isLoginCurrent(login));
}

type PlanInOwnSpaceOrNull = () => Promise<{ plan: Plan | null; login: AcceptedLogin } | null>;

const signInHere = (error: unknown, deadline: number) =>
  error instanceof CheckoutError &&
  error.reason === "checkout_team_role" &&
  !isUnattended() &&
  !isRemoteOrHeadless() &&
  deadline > Date.now();

async function offerCheckout(
  kind: "plans" | "credits",
  before: Plan,
  signal: AbortSignal,
  needed: number | undefined,
  source: CheckoutSource & { deadline: number; onCheckoutSent?: (sent: boolean) => void },
  readCovered: ReadCovered,
  ownSpace?: PlanInOwnSpaceOrNull,
): Promise<CheckoutError | null> {
  if (kind === "credits" && !before.canBuyAddons) return null;
  const { deadline, ...from } = source;
  const offer = await readOffer(signal, from.login);
  if (signal.aborted) return null;
  const shortBy = (p: Plan) => (needed ? needed - p.credits : undefined);
  const missing = shortBy(before);
  const line = priceLine(kind, offer, missing, needed);
  if (line) console.log(terminalText(line));
  const atEnter: AtEnter = async () => {
    const { now, covered } = await readCovered();
    if (covered) return { covered: true };
    if (!now) return { covered: false, unread: true };
    return { covered: false, missing: shortBy(now) };
  };
  try {
    await openCheckout(kind, offer, missing, signal, { ...from, atEnter, needed });
    return null;
  } catch (error) {
    if (signal.aborted) return null;
    if (!ownSpace || !signInHere(error, deadline)) return reportCheckoutFailure(error);
    return buyInOwnSpace(error, ownSpace, signal, (there, login) =>
      offerCheckout(
        kind,
        there,
        signal,
        needed,
        { ...source, baseline: there.credits, login },
        readCovered,
      ),
    );
  }
}

async function buyInOwnSpace(
  refusal: unknown,
  ownSpace: PlanInOwnSpaceOrNull,
  signal: AbortSignal,
  offerThere: (there: Plan, login: AcceptedLogin) => Promise<CheckoutError | null>,
): Promise<CheckoutError | null> {
  console.log(
    "Only this team's admin can buy its plan. Sign in to your own workspace to buy it there.",
  );
  const there = await ownSpace().catch(() => null);
  if (signal.aborted) return null;
  if (!there) return reportCheckoutFailure(refusal);
  if (!there.plan) return refuseUnreadCheckout();
  console.log(`Signed in to your own workspace: ${terminalText(describe(there.plan))}.`);
  return offerThere(there.plan, there.login);
}

type Run = {
  w: Wait;
  stop: AbortSignal;
  accept: (outcome: Outcome) => boolean;
  state: RunState;
  measured: Measured;
  login: ReadAs;
  unproven?: "elsewhere" | "unconfirmed";
};

function covers(run: Run, p: Plan | null, m: Measured = run.measured): boolean {
  if (!m || !p || p.plan === "none") return false;
  if (run.w.action === "subscribe") return true;
  if (run.w.needed !== undefined) return p.credits >= run.w.needed;
  return m.baseline !== undefined && p.credits > m.baseline;
}

async function readCovered(run: Run): Promise<{ now: Plan | null; covered: boolean }> {
  const m = run.measured;
  const now = m && (await readPlan(run.stop, run.login));
  if (!now || m !== run.measured) return { now, covered: false };
  if (m.baseline === undefined) m.baseline = now.credits;
  if (!covers(run, now, m)) return { now, covered: false };
  return { now, covered: run.accept({ kind: "paid", plan: now }) };
}

const SAVED_AS: Record<WorkspaceFact["state"], SaveResult> = {
  confirmed: "verified",
  elsewhere: "elsewhere",
  unknown: "unverified",
};

function ownSpaceOf(run: Run): PlanInOwnSpaceOrNull {
  const { state, stop } = run;
  return async () => {
    if (!(await isLoginCurrent(run.login))) return null;
    const signIn = signInToOwnSpace(
      run.w.deadline - Date.now(),
      stop,
      () => {
        state.saveStarted = true;
        run.measured = null;
      },
      () => run.accept({ kind: "save_failed" }),
    );
    state.saved = signIn.then(
      (fact) => (fact ? SAVED_AS[fact.state] : "unverified"),
      () => "failed",
    );
    const fact = await signIn;
    if (!state.saveStarted || !fact) return null;
    return await enterOwnSpace(run, fact);
  };
}

async function enterOwnSpace(run: Run, fact: WorkspaceFact) {
  if (fact.state !== "confirmed") {
    run.unproven = fact.state === "elsewhere" ? "elsewhere" : "unconfirmed";
    return null;
  }
  run.login = fact.login;
  const measured: Measured = {};
  run.measured = measured;
  const there = await readPlan(run.stop, fact.login);
  if (there && run.measured === measured && measured.baseline === undefined) {
    measured.baseline = there.credits;
  }
  if (there && covers(run, there)) run.accept({ kind: "covered", plan: there });
  return { plan: there, login: fact.login };
}

async function openPlansPage(run: Run): Promise<boolean> {
  const { w, stop } = run;
  const fields = {
    needed: w.needed,
    skill: w.skill,
    ...pageFields(w.args),
    credential: run.login,
  };
  const url = await pageUrl(w.action === "subscribe" ? "plans" : "credits", fields, stop);
  if (stop.aborted) return false;
  console.log(
    `${w.action === "subscribe" ? "Plans" : "Credits"} page: ${c.accent(terminalText(url))}`,
  );
  run.state.pageShown = true;
  await openBrowser(url, stop);
  return true;
}

function pollCovered(run: Run): void {
  void (async () => {
    for (;;) {
      await pause(2000, run.stop);
      if (run.stop.aborted) return;
      await readCovered(run);
    }
  })();
}

function acceptCheckoutResult(run: Run): void {
  if (run.unproven) run.accept({ kind: run.unproven });
  else if (run.state.checkoutFailure?.reason === "checkout_unavailable")
    run.accept({ kind: "checkout_unavailable" });
  else if (!run.stop.aborted) console.log("Waiting for the person to finish ...");
}

function alreadyCovered(run: Run, before: Plan): boolean {
  return covers(run, before) && (run.w.action === "subscribe" || run.w.needed !== undefined);
}

async function checkoutFrom(run: Run, before: Plan): Promise<CheckoutError | null> {
  const { w, stop, state } = run;
  const source = {
    skill: w.skill,
    baseline: before.credits,
    deadline: w.deadline,
    login: run.login,
    onCheckoutSent: (sent: boolean) => (state.checkoutSent = sent),
  };
  const kind = w.action === "subscribe" ? "plans" : "credits";
  const covered = () => readCovered(run);
  return await offerCheckout(kind, before, stop, w.needed, source, covered, ownSpaceOf(run));
}

async function runBilling(
  w: Wait,
  stop: AbortSignal,
  accept: (outcome: Outcome) => boolean,
  state: RunState,
): Promise<void> {
  const login = await bindBillingLogin();
  const before = stop.aborted ? null : await readPlanBefore(stop, login);
  if (stop.aborted) return;
  const run: Run = { w, stop, accept, state, measured: { baseline: before?.credits }, login };
  if (before && alreadyCovered(run, before)) {
    accept({ kind: "covered", plan: before });
    return;
  }
  if (!(await openPlansPage(run))) return;
  pollCovered(run);
  state.checkoutFailure = before ? await checkoutFrom(run, before) : refuseUnreadCheckout();
  acceptCheckoutResult(run);
}

function pageFields(args: Wait["args"]): { tool?: string; feature?: string; rs?: string } {
  const text = (v: unknown) => (typeof v === "string" ? v : undefined);
  return { tool: text(args.tool), feature: text(args.feature), rs: text(args.session) };
}

function sayCouldNotSave(): void {
  console.error(c.error("Your own workspace's sign-in could not be saved. Run this again."));
}

async function reportOutcome(result: Outcome, state: RunState, action: Wait["action"]) {
  if (result.kind === "paid") {
    console.log(c.success(`✓ Done: ${terminalText(describe(result.plan))}. Carry on.`));
    return;
  }
  if (result.kind === "covered") {
    console.log(c.success(`✓ Already covered: ${terminalText(describe(result.plan))}.`));
    return;
  }
  if (result.kind === "error") throw result.error;
  if (result.kind === "save_failed") sayCouldNotSave();
  if (result.kind === "elsewhere") reportSave("elsewhere");
  if (result.kind === "unconfirmed") reportSave("unverified");
  if (result.kind !== "deadline") failCommand();
  await reportDeadline(state, action);
}

function sayDeadline(state: RunState, action: Wait["action"]): void {
  const page = action === "subscribe" ? "plans" : "credits";
  if (state.checkoutSent) {
    console.error(
      c.error(
        "Time ran out after a checkout was started; it may still complete. Run this again to check.",
      ),
    );
  } else if (state.pageShown) {
    console.error(c.error(`Still waiting on the ${page} page; run this again once it is done.`));
  } else {
    console.error(c.error(`Time ran out before the ${page} page was ready; run this again.`));
  }
}

function reportSave(saved: SaveResult | undefined): void {
  if (saved === "verified") console.error("Your sign-in now uses your own workspace.");
  if (saved === "elsewhere") {
    console.error(c.error("That sign-in went to another workspace, not your own."));
  }
  if (saved === "unverified") {
    console.error(
      c.error(
        "Your sign-in was saved, but which workspace it uses was not confirmed; run `hyperframes auth status` to check.",
      ),
    );
  }
  if (saved === undefined) {
    console.error(
      c.error(
        "Saving your own workspace's sign-in was not confirmed; run `hyperframes auth status` to check.",
      ),
    );
  }
}

async function reportDeadline(state: RunState, action: Wait["action"]): Promise<void> {
  const saved =
    state.saveStarted && state.saved ? await settledWithin(state.saved, SAVE_CONFIRM_MS) : null;
  if (saved === "failed") {
    sayCouldNotSave();
    failCommand();
  }
  sayDeadline(state, action);
  if (saved !== null) reportSave(saved);
  if (state.checkoutFailure) failCommand();
  trackBillingWaitTimeout({ action });
  setCommandExitCode(WAIT_TIMEOUT_EXIT);
}

async function readPlanBefore(stop: AbortSignal, login: ReadAs): Promise<Plan | null> {
  for (let attempt = 1; ; attempt++) {
    const plan = await readPlan(stop, login);
    if (plan || attempt === 3 || stop.aborted) return plan;
    await new Promise((r) => setTimeout(r, 1000));
  }
}

function reportCheckoutFailure(error: unknown): CheckoutError | null {
  console.error(c.error(terminalLines(error instanceof Error ? error.message : String(error))));
  if (!(error instanceof CheckoutError)) return null;
  trackBillingCheckoutFailed({ reason: error.reason });
  return error;
}

async function signedOut(): Promise<string | null> {
  try {
    await resolveCloudAuthHeaders();
    return null;
  } catch (error) {
    if (!isAuthError(error)) return null;
    return error.code === "NOT_CONFIGURED" ? "Not signed in to HyperFrames." : error.message;
  }
}

async function showPlan(open: boolean): Promise<void> {
  const why = await signedOut();
  if (why) {
    const hint = "Run `hyperframes auth login`, then `hyperframes billing` again.";
    console.error(c.error(terminalLines(why)));
    console.error(hint);
    recordFailure(why, hint);
    failCommand(1, undefined, "not_signed_in");
  }
  const plan = await readPlan();
  console.log(`HyperFrames: ${plan ? terminalText(describe(plan)) : "plan unavailable"}`);
  if (plan?.plan === "none" && !open) return;
  const url = await pageUrl("manage");
  console.log(`${MANAGE_LABEL} ${c.accent(terminalText(url))}`);
  if (open && !isUnattended()) await openBrowser(url);
}

/** Opens the plans or credits page, then waits until the account shows the change, so the run continues on its own. */
export default defineCommand({
  meta: {
    name: "billing",
    description:
      "Show your HyperFrames plan and where to manage or cancel it (--manage opens that page), open the plans page (subscribe) or buy add-on credits, used separately from your plan's monthly credits (add-credits), and wait until the person is done",
  },
  args: {
    action: { type: "positional", description: "subscribe | add-credits", required: false },
    manage: {
      type: "boolean",
      description:
        "Open the page to manage or cancel your plan (prints the link when no one is at the terminal)",
    },
    needed: {
      type: "string",
      description: "Credits the waiting step needs (add-credits waits until the balance covers it)",
    },
    tool: { type: "string", description: "The step that is waiting, shown on the page" },
    feature: {
      type: "string",
      description: "The feature that sent the person here, so a purchase is credited to it",
    },
    session: { type: "string", description: "The run to credit the purchase to (with --feature)" },
    skill: {
      type: "string",
      description:
        "The skill that sent the person here, sent with the pricing link (default: the project's own skill)",
    },
    timeout: { type: "string", description: "Seconds to wait (default 600)" },
  },
  // fallow-ignore-next-line complexity
  async run({ args }) {
    if (args.action === undefined) return showPlan(args.manage === true);
    const action = String(args.action);
    if (action !== "subscribe" && action !== "add-credits") {
      console.error(c.error("Use `billing subscribe` or `billing add-credits`."));
      failCommand();
    }
    const needed = parsePositiveIntegerArg(args.needed, "--needed");
    const timeoutSeconds =
      parsePositiveIntegerArg(args.timeout, "--timeout", { unit: "seconds" }) ?? 600;
    const skill = checkoutSkill(args.skill);
    const deadline = Date.now() + timeoutSeconds * 1000;
    const wait: Wait = { action, needed, skill, deadline, args };
    const stop = new AbortController();
    let accept!: (outcome: Outcome) => boolean;
    const outcome = new Promise<Outcome>((resolve) => {
      accept = (o) => {
        if (stop.signal.aborted) return false;
        stop.abort();
        resolve(o);
        return true;
      };
    });
    const atDeadline = setTimeout(() => accept({ kind: "deadline" }), deadline - Date.now());
    atDeadline.unref?.();
    const state: RunState = {
      checkoutSent: false,
      checkoutFailure: null,
      pageShown: false,
      saveStarted: false,
    };
    void runBilling(wait, stop.signal, accept, state).catch((error: unknown) =>
      accept({ kind: "error", error }),
    );
    const result = await outcome;
    clearTimeout(atDeadline);
    await reportOutcome(result, state, action);
  },
});
