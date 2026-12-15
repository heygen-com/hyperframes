import { stripVTControlCharacters } from "node:util";
import { terminalLines, terminalText } from "@hyperframes/core";
import { failCommand, setCommandExitCode } from "../../utils/commandResult.js";
/**
 * `hyperframes auth status` — print the active credential's source,
 * type, and identity (verified against `GET /v3/users/me`).
 *
 * Exits non-zero when nothing is configured or the API rejects the
 * credential, so scripts can check "am I logged in?" with `$?`.
 *
 * When nothing is configured the output is onboarding-first: an
 * interactive session (a TTY, or a coding agent driving the CLI) gets
 * registration guidance led by `hyperframes auth login` — sign-in and
 * sign-up are the same OAuth step — while CI / non-interactive runs get
 * a terse note and continue on local fallbacks. This is the shared
 * preflight every TTS/BGM workflow relays, so the wording lives in one
 * place instead of each workflow improvising its own.
 */

import { defineCommand } from "../../utils/defineCommand.js";
import {
  ENV_CREDENTIAL_VAR,
  credentialPath,
  AuthClient,
  isAuthError,
  readStoreSnapshot,
  refreshTokens,
  sameLogoutEpoch,
  tryResolveCredential,
  userDisplayName,
  type Credentials,
  type ResolvedCredential,
  type StoredUserInfo,
  type UserInfo,
} from "../../auth/index.js";
import { refreshIfNeeded } from "../../cloud/auth.js";
import { isManagedCloudSandbox, isRemoteOrHeadless } from "../../utils/attendedTerminal.js";
import { getSystemMeta } from "../../telemetry/system.js";
import { c } from "../../ui/colors.js";
import { MANAGE_LABEL, pageUrl, readPlan, type Plan } from "../../heygen/plan.js";
import { resolveMusic, resolveVoice } from "../../audio/providers.js";
import {
  buildUnconfiguredJson,
  buildUnconfiguredLines,
  type OfflineEngineLine,
  type UnconfiguredContext,
} from "./status-guidance.js";
import { jsonFailure } from "../../utils/jsonError.js";
import { NetworkFailure } from "../../utils/networkFailure.js";
import { defaultClientId, resolveClientId } from "../../auth/config.js";

type BillingProduct = "hyperframes" | "heygen" | "unknown";

function billingProduct(credential: ResolvedCredential): BillingProduct {
  if (credential.type === "api_key") return "heygen";
  if (isFileSource(credential.source) && resolveClientId() === defaultClientId())
    return "hyperframes";
  return "unknown";
}

interface VerifiedStatus {
  credential: ResolvedCredential;
  user: UserInfo | null;
  /**
   * The friendly-display block persisted at login time, when the active
   * credential is file-sourced and a block is on disk. `null` for
   * env-sourced credentials (the on-disk block could belong to a
   * different key) and for pre-this-change credentials files.
   */
  persistedUser: StoredUserInfo | null;
  apiError: string | null;
  /** The HyperFrames plan and credits, when the server answers. */
  plan?: Plan | null;
  planUrl?: string;
}

/** True for credentials resolved from the HyperFrames store (not env). */
function isFileSource(source: ResolvedCredential["source"]): boolean {
  return source === "file_json" || source === "file_legacy";
}

export default defineCommand({
  meta: { name: "status", description: "Show the active HeyGen credential" },
  args: {
    json: {
      type: "boolean",
      description: "Emit machine-readable JSON",
      default: false,
    },
  },
  // fallow-ignore-next-line complexity
  async run({ args }) {
    const asJson = Boolean(args.json);
    let credential;
    try {
      credential = await tryResolveCredential();
    } catch (err) {
      handleResolveError(err, asJson);
      return;
    }
    if (!credential) {
      handleUnconfigured(asJson);
      return;
    }

    const status = await verifyRefreshed(credential);
    if (asJson) printJsonStatus(status);
    else await printHumanStatus(status);
    setCommandExitCode(status.apiError ? 1 : 0);
  },
});

/**
 * Decide whether to show full onboarding guidance or a terse note.
 * CI is never "interactive" even on a TTY; an agent runtime counts as
 * interactive because a human is watching its relayed output.
 */
function detectUnconfiguredContext(): UnconfiguredContext {
  const sys = getSystemMeta();
  return {
    interactive: !sys.is_ci && (sys.is_tty || sys.agent_runtime !== null),
    agent: !sys.is_ci && (sys.agent_runtime !== null || isManagedCloudSandbox()),
    remote: isRemoteOrHeadless(),
  };
}

/**
 * Probe the local voice/music engines a workflow would fall back to.
 * `hasHeygen` is false here by construction — we only reach this when no
 * credential resolved — so this reports the offline engines and whether
 * their Python deps are installed.
 */
function collectOfflineEngines(): OfflineEngineLine[] {
  const voice = resolveVoice(false);
  const music = resolveMusic(false);
  return [
    { capability: "voice", label: voice.label, ready: voice.ready, ...hint(voice.setupHint) },
    { capability: "music", label: music.label, ready: music.ready, ...hint(music.setupHint) },
  ];
}

function hint(setupHint: string | undefined): { setupHint?: string } {
  return setupHint ? { setupHint } : {};
}

function handleUnconfigured(asJson: boolean): never {
  const ctx = detectUnconfiguredContext();
  // Probe engines for JSON (skills parse it) and interactive guidance; skip
  // the Python probes for terse non-interactive/CI output to stay fast.
  const engines = asJson || ctx.interactive ? collectOfflineEngines() : undefined;
  const output = asJson
    ? JSON.stringify(buildUnconfiguredJson(ctx, engines))
    : buildUnconfiguredLines(ctx, engines).join("\n");
  console.log(output);
  // Exit 1 is the answer skills read; the cause keeps "not signed in" apart from a failure in cli_error.
  failCommand(1, new AuthStatusUnavailable("not_signed_in"));
}

class AuthStatusUnavailable extends Error {
  constructor(code: string) {
    super(code);
    this.name = "AuthStatusUnavailable";
  }
}

// fallow-ignore-next-line complexity
function handleResolveError(err: unknown, asJson: boolean): never {
  if (!isAuthError(err)) throw err;
  if (asJson) {
    console.log(
      JSON.stringify({ configured: false, ...jsonFailure("auth_error", err.message, err.hint) }),
    );
  } else {
    console.error(c.error(terminalLines(err.message)));
    if (err.hint) console.error(c.dim(terminalLines(err.hint)));
  }
  failCommand(1, new AuthStatusUnavailable(err.code));
}

/** An offline refresh says so at once rather than waiting out a second request with the stale token. */
async function verifyRefreshed(credential: ResolvedCredential): Promise<VerifiedStatus> {
  let current = credential;
  try {
    current = await refreshIfNeeded(credential);
  } catch (error) {
    if (error instanceof NetworkFailure)
      return unreachable(credential, error, await loadPersistedUser(credential));
  }
  return await verify(current);
}

function hasAnyUserField(user: StoredUserInfo | undefined): user is StoredUserInfo {
  return Boolean(user && (user.email || user.username || user.first_name || user.last_name));
}

function matchesCredentialSnapshot(
  credential: ResolvedCredential,
  generation: string,
  credentials: Credentials,
): boolean {
  if (credential.type === "api_key") {
    return credentials.api_key === credential.key;
  }
  const oauth = credentials.oauth;
  if (!oauth) return false;
  if (!credential.storeGeneration) return oauth.access_token === credential.access_token;
  if (generation === credential.storeGeneration) return true;
  return (
    sameLogoutEpoch(generation, credential.storeGeneration) &&
    credential.loginId !== undefined &&
    oauth.login_id === credential.loginId
  );
}

async function refreshVerifiedCredential(
  active: ResolvedCredential,
  rt: string,
): Promise<{ credential: ResolvedCredential; tokens: Awaited<ReturnType<typeof refreshTokens>> }> {
  if (active.type !== "oauth") {
    return { credential: active, tokens: await refreshTokens(rt) };
  }
  let nextGen = active.storeGeneration;
  const tokens = active.storeGeneration
    ? await refreshTokens(rt, {
        expectedGeneration: active.storeGeneration,
        expectedAccessToken: active.access_token,
        expectedLoginId: active.loginId,
        onPersisted: (gen) => {
          nextGen = gen;
        },
      })
    : await refreshTokens(rt);
  return {
    tokens,
    credential: {
      ...active,
      access_token: tokens.access_token,
      refresh_token: tokens.refresh_token ?? active.refresh_token,
      loginId: tokens.login_id ?? active.loginId,
      expires_at: tokens.expires_at ? new Date(tokens.expires_at) : undefined,
      scope: tokens.scope ?? active.scope,
      storeGeneration: nextGen,
      refreshable: false,
    },
  };
}

async function verify(credential: ResolvedCredential): Promise<VerifiedStatus> {
  let activeCredential = credential;
  const client = new AuthClient({
    // Return the full new token set so the retry's credential carries
    // a rotated refresh_token forward (defends against IdPs that
    // invalidate the old RT on every refresh).
    onUnauthenticatedRefresh: async (rt) => {
      const refreshed = await refreshVerifiedCredential(activeCredential, rt);
      activeCredential = refreshed.credential;
      return refreshed.tokens;
    },
  });
  const persistedUser = await loadPersistedUser(activeCredential);
  try {
    const user = await client.getCurrentUser(activeCredential);
    const plan = await readPlan(undefined, activeCredential);
    return { credential: activeCredential, user, persistedUser, apiError: null, plan };
  } catch (err) {
    if (err instanceof NetworkFailure) return unreachable(activeCredential, err, persistedUser);
    if (!isAuthError(err)) throw err;
    return {
      credential: activeCredential,
      user: null,
      persistedUser,
      apiError: err instanceof Error ? err.message : String(err),
    };
  }
}

function unreachable(
  credential: ResolvedCredential,
  failure: NetworkFailure,
  persistedUser: StoredUserInfo | null,
): VerifiedStatus {
  return { credential, user: null, persistedUser, apiError: `${failure.message} ${failure.hint}` };
}

/**
 * Load the persisted friendly-display block only when the credential file still
 * matches the bound credential snapshot, never mixing another login's metadata.
 */
async function loadPersistedUser(credential: ResolvedCredential): Promise<StoredUserInfo | null> {
  if (!isFileSource(credential.source)) return null;
  try {
    const { generation, store } = await readStoreSnapshot();
    if (!matchesCredentialSnapshot(credential, generation, store.credentials)) return null;
    // One user block and no record of which sign-in wrote it: with both saved, nobody owns it.
    if (store.credentials.api_key && store.credentials.oauth) return null;
    return hasAnyUserField(store.credentials.user) ? store.credentials.user : null;
  } catch {
    return null;
  }
}

function printJsonStatus(s: VerifiedStatus): void {
  const product = billingProduct(s.credential);
  const payload: Record<string, unknown> = {
    configured: true,
    source: s.credential.source,
    type: s.credential.type,
    billing_product: product,
    user: s.user,
    // The friendly-display block persisted at login (file-sourced creds
    // only). Strictly additive — the live `user` field above is
    // unchanged. Lets callers read identity offline / on an API blip.
    persisted_user: persistedUserJson(s.persistedUser),
    api_error: s.apiError,
    hyperframes: s.plan ? { plan: s.plan.plan, credits: s.plan.credits } : null,
  };
  if (s.credential.type === "oauth") {
    payload["hyperframes_balance"] = s.plan?.credits ?? null;
    if (product !== "hyperframes")
      payload["billing_notice"] =
        "OAuth billing product is not verified here; user billing fields describe the HeyGen account.";
    else if (!s.plan)
      payload["billing_notice"] =
        "HyperFrames balance is unavailable here; user billing fields describe the HeyGen account.";
    else
      payload["billing_notice"] =
        "`hyperframes` is the HyperFrames plan and credits. user.subscription is the HeyGen app's plan and does not unlock HyperFrames features.";
    payload["expires_at"] = s.credential.expires_at?.toISOString() ?? null;
    payload["refreshable"] = s.credential.refresh_token !== undefined;
    payload["scope"] = s.credential.scope ?? null;
  }
  console.log(JSON.stringify(payload, null, 2));
}

/**
 * Shape the persisted block for JSON: the four optional fields plus the
 * resolved `display_name` (email > "first last" > username). Returns
 * `null` when nothing is persisted so the field is an explicit null
 * rather than an empty object.
 */
function persistedUserJson(u: StoredUserInfo | null): Record<string, unknown> | null {
  if (!u) return null;
  const display = userDisplayName(u);
  return {
    email: u.email ?? null,
    first_name: u.first_name ?? null,
    last_name: u.last_name ?? null,
    username: u.username ?? null,
    display_name: display ?? null,
  };
}

async function printHumanStatus(s: VerifiedStatus): Promise<void> {
  const page = s.plan?.plan === "none" ? "plans" : "manage";
  const planUrl = s.plan ? await pageUrl(page, { credential: s.credential }) : undefined;
  const rows = collectStatusRows({ ...s, ...(planUrl ? { planUrl } : {}) });
  const labels = rows.map(([label]) => label.trimEnd());
  const width = Math.max(...labels.map((label) => stripVTControlCharacters(label).length));
  rows.forEach(([, value], i) => {
    const label = labels[i]!;
    const pad = " ".repeat(width - stripVTControlCharacters(label).length);
    console.log(`${c.bold(label)}${pad} ${value}`);
  });
}

// fallow-ignore-next-line complexity
function collectStatusRows(s: VerifiedStatus): [string, string][] {
  const rows: [string, string][] = [
    ["Source:", describeSource(s.credential.source)],
    ["Type:  ", s.credential.type === "oauth" ? "oauth" : "api_key"],
  ];
  if (s.credential.type === "oauth") rows.push(...oauthRows(s.credential));
  if (s.apiError) {
    rows.push([c.error("API check failed:"), terminalLines(s.apiError)]);
    // Fall back to the persisted identity so the user still sees who
    // they're logged in as when the live probe is unreachable.
    const cached = s.persistedUser && userDisplayName(s.persistedUser);
    if (cached) rows.push(["Account:", `${terminalText(cached)} ${c.dim("(cached)")}`]);
    return rows;
  }
  if (s.user) rows.push(...identityRows(s.user, billingProduct(s.credential), !!s.plan));
  const plan = s.plan;
  if (plan) {
    rows.push([
      "HyperFrames:",
      plan.plan === "none"
        ? `Free · Upgrade to Pro: ${terminalText(String(s.planUrl))}`
        : `${terminalText(plan.plan)} plan, ${plan.credits.toLocaleString("en-US")} credits`,
    ]);
    if (plan.plan !== "none" && s.planUrl) rows.push([MANAGE_LABEL, terminalText(s.planUrl)]);
  }
  return rows;
}

// fallow-ignore-next-line complexity
function oauthRows(credential: Extract<ResolvedCredential, { type: "oauth" }>): [string, string][] {
  const rows: [string, string][] = [];
  if (credential.expires_at) {
    const fresh = credential.expires_at.getTime() > Date.now();
    const tag = fresh ? c.success("(valid)") : c.warn("(expired)");
    const refresh = credential.refresh_token !== undefined ? c.dim(" · refreshable") : "";
    rows.push(["Expires:", `${credential.expires_at.toISOString()} ${tag}${refresh}`]);
  }
  if (credential.scope) rows.push(["Scope: ", terminalText(credential.scope)]);
  return rows;
}

/** `hasPlan`: the HyperFrames line below shows the plan and credits, so no "unavailable" balance above it. */
function identityRows(
  user: UserInfo,
  product: BillingProduct,
  hasPlan = false,
): [string, string][] {
  const identity = user.email ?? user.username ?? "(unknown user)";
  const rows: [string, string][] = [["Account:", terminalText(identity)]];
  if (product === "hyperframes")
    return [
      ...rows,
      ["Billing:", "HyperFrames"],
      ...(hasPlan
        ? []
        : [["Balance:", "HyperFrames balance unavailable here."] as [string, string]]),
    ];
  if (product === "unknown")
    return [
      ...rows,
      [
        "Billing:",
        "OAuth product not verified; HeyGen account balances are not the active-payer balance.",
      ],
    ];
  return [...rows, ...billingRows(user)];
}

const SOURCE_LABELS = {
  env: `env (${ENV_CREDENTIAL_VAR.env})`,
  env_alias: `env (${ENV_CREDENTIAL_VAR.env_alias})`,
  env_oauth: `env (${ENV_CREDENTIAL_VAR.env_oauth})`,
};

function describeSource(source: ResolvedCredential["source"]): string {
  if (source === "file_legacy")
    return `file (${terminalText(credentialPath())} — legacy plaintext)`;
  if (source === "file_json") return `file (${terminalText(credentialPath())})`;
  return SOURCE_LABELS[source];
}

function billingRows(user: UserInfo): [string, string][] {
  const rows: [string, string][] = [];
  if (user.billing_type) rows.push(["Billing:", terminalText(user.billing_type)]);
  pushWalletRow(rows, user);
  pushSubscriptionRows(rows, user);
  pushUsageRow(rows, user);
  return rows;
}

// fallow-ignore-next-line complexity
function pushWalletRow(rows: [string, string][], user: UserInfo): void {
  const balance = user.wallet?.remaining_balance;
  if (balance === undefined) return;
  const currency = user.wallet?.currency ? ` ${user.wallet.currency}` : "";
  rows.push(["Wallet: ", terminalText(`${balance}${currency}`)]);
}

// fallow-ignore-next-line complexity
function pushSubscriptionRows(rows: [string, string][], user: UserInfo): void {
  if (user.subscription?.plan) rows.push(["Plan:   ", terminalText(user.subscription.plan)]);
  pushCreditRow(rows, "Premium credits:", user.subscription?.credits?.premium_credits);
  pushCreditRow(rows, "Add-on credits: ", user.subscription?.credits?.add_on_credits);
}

// fallow-ignore-next-line complexity
function pushCreditRow(
  rows: [string, string][],
  label: string,
  credit: { remaining?: number; resets_at?: string } | undefined,
): void {
  if (!credit || credit.remaining === undefined) return;
  const resets = credit.resets_at ? ` (resets ${credit.resets_at.slice(0, 10)})` : "";
  rows.push([label, terminalText(`${credit.remaining}${resets}`)]);
}

// fallow-ignore-next-line complexity
function pushUsageRow(rows: [string, string][], user: UserInfo): void {
  const current = user.usage_based?.spending_current_usd;
  if (current === undefined) return;
  const cap = user.usage_based?.spending_cap_usd;
  const capPart = cap !== undefined ? ` / $${cap}` : "";
  rows.push(["Usage:  ", terminalText(`$${current}${capPart}`)]);
}
