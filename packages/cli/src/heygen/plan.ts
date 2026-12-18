// The HyperFrames plan and credits the signed-in account holds, and the web pages that change them.
import { randomUUID } from "node:crypto";
import { AuthClient, bearerHeaders, buildAuthHeaders } from "../auth/client.js";
import {
  persistVerifiedOAuthSession,
  captureIssuer,
  discardIssuedGrant,
  withDiscarded,
  startAuthorizationCodeFlow,
  toStoredUserInfo,
} from "../auth/oauth.js";
import { envCredentialVar, resolveCredential, type ResolvedCredential } from "../auth/resolver.js";
import { pinOAuthLoginId, readStore, readStoreSnapshot } from "../auth/store.js";
import { refreshIfNeeded, resolveCloudAuthHeaders, resolveCloudBaseUrl } from "../cloud/auth.js";
import { trackBillingCheckoutReturnRefused } from "../telemetry/events.js";
import { normalizeSkillSlug } from "../telemetry/skill.js";
import { markCliCheckoutLink } from "../utils/checkoutLink.js";
import { readProjectConfig } from "../utils/projectConfig.js";

export interface Plan {
  plan: string;
  credits: number;
  canBuyAddons: boolean;
}

const UNPAID = new Set(["incomplete", "incomplete_expired"]);

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

// Payment routes live on api2, beside the OAuth ones; the v3 generation routes stay on api.
export const billingBaseUrl = () => resolveCloudBaseUrl().replace("://api.", "://api2.");

const timeoutOrStop = (ms: number, stop?: AbortSignal) =>
  stop ? AbortSignal.any([stop, AbortSignal.timeout(ms)]) : AbortSignal.timeout(ms);

// A login is its id: a refresh of the same login keeps it; a new save or another login does not.
export type AcceptedLogin = { loginId: string };

export type WorkspaceFact = { state: "confirmed" | "elsewhere" | "unknown"; login: AcceptedLogin };

// What billing reads as: the saved login it bound (checked on every use), or a credential no sign-in replaces.
export type ReadAs = AcceptedLogin | ResolvedCredential;

const isCredential = (as: ReadAs): as is ResolvedCredential => "type" in as;

// A login that is never the saved one: a run that could not bind reads nothing.
const NO_LOGIN: AcceptedLogin = { loginId: "" };

export async function bindBillingLogin(): Promise<ReadAs> {
  try {
    const credential = await refreshIfNeeded(await resolveCredential());
    if (credential.type !== "oauth" || envCredentialVar(credential.source)) return credential;
    const pinned = await pinOAuthLoginId();
    const saved = pinned.kind === "readable" ? pinned.store.credentials.oauth : undefined;
    if (!saved?.login_id) return NO_LOGIN;
    const same = credential.loginId
      ? saved.login_id === credential.loginId
      : saved.access_token === credential.access_token &&
        saved.refresh_token === credential.refresh_token;
    return same ? { loginId: saved.login_id } : NO_LOGIN;
  } catch {
    return NO_LOGIN;
  }
}

async function savedToken(login: AcceptedLogin): Promise<string> {
  const saved = (await readStore()).credentials.oauth;
  if (!saved?.login_id || saved.login_id !== login.loginId) {
    throw new Error("the saved sign-in changed since it was accepted");
  }
  return saved.access_token;
}

async function assertCurrent(login: ReadAs | undefined): Promise<void> {
  if (login && !isCredential(login)) await savedToken(login);
}

async function headersFor(login: AcceptedLogin): Promise<Record<string, string>> {
  await refreshIfNeeded(await resolveCredential()).catch(() => undefined);
  return bearerHeaders(await savedToken(login));
}

const resolveHeaders = (as?: ReadAs) => {
  if (!as) return resolveCloudAuthHeaders();
  return isCredential(as) ? Promise.resolve(buildAuthHeaders(as)) : headersFor(as);
};

// A token refresh can't take the stop signal: overlapping callers share the one in-flight refresh.
async function authHeadersUnlessStopped(
  stop?: AbortSignal,
  login?: ReadAs,
): Promise<Record<string, string>> {
  if (!stop) return resolveHeaders(login);
  stop.throwIfAborted();
  let onAbort = () => {};
  const stopped = new Promise<never>((_, reject) => {
    onAbort = () => reject(stop.reason);
    stop.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([resolveHeaders(login), stopped]);
  } finally {
    stop.removeEventListener("abort", onAbort);
  }
}

async function getBilling(route: string, stop?: AbortSignal, login?: ReadAs) {
  const res = await fetch(`${billingBaseUrl()}/v1/payment/hyperframes/${route}`, {
    headers: { ...(await authHeadersUnlessStopped(stop, login)), accept: "application/json" },
    signal: timeoutOrStop(15_000, stop),
  });
  const body: unknown = await res.json().catch(() => null);
  await assertCurrent(login);
  return { res, data: isRecord(body) && isRecord(body.data) ? body.data : body };
}

export async function readPlan(stop?: AbortSignal, login?: ReadAs): Promise<Plan | null> {
  try {
    const { res, data } = await getBilling("subscription", stop, login);
    if (!res.ok || !isPlanAnswer(data)) return null;
    const { usage } = data;
    // studio-contracts' BillingSubscription: `subscription` is null on Free; an unpaid placeholder still names a plan.
    const sub = isRecord(data.subscription) ? data.subscription : null;
    const paid = !!sub && !UNPAID.has(String(sub.status));
    return {
      plan: paid ? String(sub.plan_name ?? "paid") : "none",
      credits: usage.remaining_units,
      canBuyAddons: data.can_buy_addons === true,
    };
  } catch {
    return null;
  }
}

function isPlanAnswer(
  data: unknown,
): data is Record<string, unknown> & { usage: { remaining_units: number } } {
  if (!isRecord(data) || !("subscription" in data) || !isRecord(data.usage)) return false;
  return Number.isFinite(data.usage.remaining_units);
}

const webBase = () => "https://hyperframes.studio";
const plansUrl = () => process.env["HYPERFRAMES_PLANS_URL"] || `${webBase()}/pricing`;
const creditsUrl = () => process.env["HYPERFRAMES_CREDITS_URL"] || `${webBase()}/pricing`;
const manageUrl = () => process.env["HYPERFRAMES_BILLING_URL"] || `${webBase()}/billing`;
const PAGES = { plans: plansUrl, credits: creditsUrl, manage: manageUrl };

export const MANAGE_LABEL = "Manage or cancel your plan:";

async function signedInSpace(stop?: AbortSignal, login?: ReadAs): Promise<string | undefined> {
  try {
    const bound = AbortSignal.timeout(5_000);
    const res = await fetch(`${billingBaseUrl()}/v1/pacific/account.get`, {
      headers: { ...(await resolveHeaders(login)), accept: "application/json" },
      signal: stop ? AbortSignal.any([stop, bound]) : bound,
    });
    const id = res.ok ? spaceIdOf(await res.json().catch(() => null)) : undefined;
    await assertCurrent(login);
    return id;
  } catch {
    return undefined;
  }
}

function spaceIdOf(body: unknown): string | undefined {
  const data = isRecord(body) && isRecord(body.data) ? body.data : null;
  const id = data && isRecord(data.space_info) ? data.space_info.space_id : undefined;
  return typeof id === "string" && /^[a-zA-Z0-9-]{1,64}$/.test(id) ? id : undefined;
}

async function ownWorkspaceFact(
  login: AcceptedLogin,
  username: string,
  stop?: AbortSignal,
): Promise<WorkspaceFact> {
  const space = await signedInSpace(stop, login);
  const state = space === undefined ? "unknown" : space === username ? "confirmed" : "elsewhere";
  return { state, login };
}

/** Own-space sign-in: `switching` runs once the store accepts the login, `saveFailed` as soon as saving it fails. */
export async function signInToOwnSpace(
  bound: ReadAs,
  timeoutMs: number,
  stop: AbortSignal,
  switching: () => void,
  saveFailed?: () => void,
): Promise<WorkspaceFact | null> {
  const credential = await refreshIfNeeded(await resolveCredential());
  if (credential.type !== "oauth" || envCredentialVar(credential.source)) return null;
  const snapshot = await readStoreSnapshot();
  const started = credential.storeGeneration ?? snapshot.generation;
  if (isCredential(bound) || !(await isLoginCurrent(bound))) return null;
  const priorOAuth = snapshot.generation === started ? snapshot.store.credentials.oauth : undefined;
  const { username } = await new AuthClient().getCurrentUser(credential);
  if (!username) return null;
  const issuer = captureIssuer();
  const { tokens, user } = await startAuthorizationCodeFlow({
    issuer,
    workspaceHint: username,
    sameAccountAs: username,
    timeoutMs,
    signal: stop,
    persist: false,
  });
  let loginId: string;
  try {
    stop.throwIfAborted();
    loginId = await persistVerifiedOAuthSession(tokens, toStoredUserInfo(user), started, {
      issuer,
      signal: stop,
      onAccepted: switching,
      ...(priorOAuth ? { priorOAuth } : {}),
    });
  } catch (err) {
    saveFailed?.();
    throw withDiscarded(err, await discardIssuedGrant(tokens, issuer));
  }
  return ownWorkspaceFact({ loginId }, username, stop);
}

export function checkoutSkill(named?: unknown, projectDir = process.cwd()): string | undefined {
  return normalizeSkillSlug(named) ?? readProjectConfig(projectDir)?.authoringSkill;
}

export function cliCheckoutLink(link: string, skill = checkoutSkill()): string {
  return markCliCheckoutLink(link, skill);
}

/** A plans, credits or plan-management page link with what the web side reads, incl. the signed-in `workspace_hint`. */
export async function pageUrl(
  kind: keyof typeof PAGES,
  fields: {
    needed?: number;
    tool?: string;
    feature?: string;
    rs?: string;
    skill?: string;
    base?: string;
    credential?: ReadAs;
  } = {},
  stop?: AbortSignal,
): Promise<string> {
  const url = new URL(fields.base ?? PAGES[kind]());
  url.searchParams.set("from", "cli");
  url.searchParams.set("utm_source", "cli");
  const skill = checkoutSkill(fields.skill);
  if (skill) url.searchParams.set("skill", skill);
  if (fields.needed) url.searchParams.set("needed_credits", String(fields.needed));
  if (fields.tool) url.searchParams.set("tool", fields.tool);
  if (fields.feature) url.searchParams.set("feature", fields.feature);
  if (fields.rs) url.searchParams.set("rs", fields.rs);
  if (kind === "credits" && !fields.base) url.hash = "packs";
  const space = await signedInSpace(stop, fields.credential);
  if (space) url.searchParams.set("workspace_hint", space);
  return url.toString();
}

/** What checkout sells, as the plans route lists it: Pro's monthly price and the credit block offer (cents). */
export interface Offer {
  pro?: { amount: number; currency: string };
  addon?: {
    unitsPerBlock: number;
    unitAmount: number;
    currency: string;
    min: number;
    max: number;
    recommended: number;
  };
}

const int = (v: unknown) =>
  Number.isSafeInteger(v) && (v as number) > 0 ? (v as number) : undefined;

export async function readOffer(stop?: AbortSignal, login?: ReadAs): Promise<Offer> {
  try {
    const { res, data } = await getBilling("plans", stop, login);
    if (!res.ok || !isRecord(data)) return {};
    const plans = Array.isArray(data.plans) ? data.plans.filter(isRecord) : [];
    const pro = plans.find((p) => p.plan_name === "pro" && p.period === "month");
    const a = isRecord(data.addon) && data.addons_enabled === true ? data.addon : null;
    const offer: Offer = {};
    if (pro && int(pro.amount) && typeof pro.currency === "string")
      offer.pro = { amount: int(pro.amount)!, currency: pro.currency };
    const [unitsPerBlock, unitAmount, min, max] = [
      "units_per_block",
      "unit_amount",
      "min_quantity",
      "max_quantity",
    ].map((k) => int(a?.[k]));
    if (a && unitsPerBlock && unitAmount && min && max && typeof a.currency === "string")
      offer.addon = {
        unitsPerBlock,
        unitAmount,
        currency: a.currency,
        min,
        max,
        recommended: int(a.recommended) ?? min,
      };
    return offer;
  } catch {
    return {};
  }
}

/** Blocks to buy so the balance reaches `target` (or the recommended amount), held to the offer's limits. */
export function addonBlocks(offer: NonNullable<Offer["addon"]>, missing?: number): number {
  const blocks =
    missing && missing > 0 ? Math.ceil(missing / offer.unitsPerBlock) : offer.recommended;
  return Math.min(offer.max, Math.max(offer.min, blocks));
}

export const money = (cents: number, currency: string) =>
  new Intl.NumberFormat("en-US", { style: "currency", currency: currency.toUpperCase() }).format(
    cents / 100,
  );

/** Only Stripe's own checkout page is ever opened from what the server returns. */
export function stripeCheckoutUrl(value: unknown): string | undefined {
  if (typeof value !== "string" || !URL.canParse(value)) return undefined;
  const url = new URL(value);
  return url.protocol === "https:" && url.hostname === "checkout.stripe.com"
    ? url.toString()
    : undefined;
}

export type CheckoutFailure =
  | "checkout_unavailable"
  | "checkout_network"
  | "checkout_rejected"
  | "checkout_team_role";

const ROLE_BELOW_ADMIN = 400573;
const TEAM_ROLE =
  "Only this team's admin can buy its plan. Run `hyperframes auth login`, pick your own workspace, and try again.";

/** A checkout that could not be opened, tagged with a closed reason for telemetry. */
export class CheckoutError extends Error {
  constructor(
    readonly reason: CheckoutFailure,
    message: string,
    readonly answered = true,
  ) {
    super(message);
    this.name = "CheckoutError";
  }
}

// `from=cli` on the return page is how a purchase made from the terminal is told apart from one made on the site.
function cliCheckoutReturn(skill?: string, baseline?: number): string {
  const url = new URL(plansUrl());
  url.searchParams.set("from", "cli");
  if (skill) url.searchParams.set("skill", skill);
  url.searchParams.set("checkout", "pro");
  url.searchParams.set("from_credits", String(Math.max(0, Math.trunc(baseline ?? 0))));
  return url.toString();
}

const RETURN_REFUSED = /return address is not allowed/i;

/** Creates the checkout with the CLI's own token and returns Stripe's page; throws when HeyGen refuses. */
export async function createCheckout(
  kind: "plans" | "credits",
  offer: Offer,
  missing?: number,
  source: CheckoutSending & { skill?: string; baseline?: number } = {},
): Promise<string> {
  const addon = kind === "credits" ? offer.addon : undefined;
  if (kind === "credits" && !addon)
    throw new CheckoutError(
      "checkout_unavailable",
      "Credits are not on sale for this account right now.",
    );
  if (addon)
    return postCheckout(
      "addon.checkout",
      {
        quantity: addonBlocks(addon, missing),
        currency: addon.currency,
        unit_amount: addon.unitAmount,
      },
      source,
    );
  const pro = () => ({ plan_name: "pro", period: "month", request_id: randomUUID() });
  const returnUrl = cliCheckoutReturn(checkoutSkill(source.skill), source.baseline);
  try {
    return await postCheckout("checkout", { ...pro(), return_url: returnUrl }, source);
  } catch (error) {
    // A server whose allow-list lacks the plans page still sells Pro; X-HeyGen-Source still names the CLI.
    const refused = error instanceof CheckoutError && error.reason === "checkout_rejected";
    if (!refused || !RETURN_REFUSED.test(error.message)) throw error;
    source.onDispatch?.(false);
    trackBillingCheckoutReturnRefused();
    return postCheckout("checkout", pro(), source);
  }
}

type CheckoutSending = {
  stop?: AbortSignal;
  login?: ReadAs;
  onDispatch?: (sent: boolean) => void;
};

async function postCheckout(
  route: string,
  body: Record<string, unknown>,
  source: CheckoutSending,
): Promise<string> {
  const { stop } = source;
  const auth = await authHeadersUnlessStopped(stop, source.login);
  stop?.throwIfAborted();
  source.onDispatch?.(true);
  const res = await fetch(`${billingBaseUrl()}/v1/payment/hyperframes/${route}`, {
    method: "POST",
    headers: { ...auth, accept: "application/json", "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: timeoutOrStop(20_000, stop),
  }).catch((error: unknown) => {
    throw new CheckoutError(
      "checkout_network",
      `Could not reach HeyGen to open a checkout: ${error instanceof Error ? error.message : String(error)}`,
      false,
    );
  });
  const reply: unknown = await res.json().catch(() => null);
  const data = isRecord(reply) && isRecord(reply.data) ? reply.data : reply;
  const url = res.ok && isRecord(data) ? stripeCheckoutUrl(data.url) : undefined;
  if (url) await assertLinkLogin(source.login);
  if (url) return url;
  throw checkoutRefusal(res.status, reply);
}

/** Every hand-off of a checkout link checks its login here; the checkout itself may already exist. */
export async function assertLinkLogin(login?: ReadAs): Promise<void> {
  if (await isLoginCurrent(login)) return;
  throw new CheckoutError(
    "checkout_network",
    "Your saved sign-in changed while the checkout was being created, so its link is not opened; it may still exist.",
    false,
  );
}

export const isLoginCurrent = (login?: ReadAs) =>
  assertCurrent(login).then(
    () => true,
    () => false,
  );

// Only a client error with a readable body is HeyGen saying no; anything else leaves the checkout unknown.
function checkoutRefusal(status: number, reply: unknown): CheckoutError {
  const reasoned =
    isRecord(reply) && (typeof reply.message === "string" || typeof reply.code === "number");
  if (status < 400 || status >= 500 || !reasoned) {
    return new CheckoutError(
      "checkout_network",
      `HeyGen's answer to the checkout was unclear (HTTP ${status}); it may still have been created.`,
      false,
    );
  }
  const body = reply as Record<string, unknown>;
  if (status === 403 && body.code === ROLE_BELOW_ADMIN)
    return new CheckoutError("checkout_team_role", TEAM_ROLE);
  const why = typeof body.message === "string" ? body.message.slice(0, 200) : `HTTP ${status}`;
  return new CheckoutError("checkout_rejected", `HeyGen would not open a checkout: ${why}`);
}
