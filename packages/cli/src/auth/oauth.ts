import { randomUUID } from "node:crypto";
import { failCommand } from "../utils/commandResult.js";
import { terminalLines, terminalText } from "@hyperframes/core/terminal-text";
/**
 * OAuth 2.0 + PKCE driver for the HeyGen public OAuth flow.
 *
 * Entry points:
 *   - `startAuthorizationCodeFlow()` — full interactive login (browser
 *     opens, loopback waits, code → tokens, persist).
 *   - `refreshTokens()` — POST <token-endpoint> with grant_type=refresh_token.
 *   - `revokeTokens()` — best-effort POST <revoke-endpoint>.
 *
 * Endpoints split across two hosts (verified live):
 *   - **Authorize** — GET https://app.heygen.com/oauth/authorize
 *     Renders the consent screen, has to live on the same origin as the
 *     user's web session (cookies). The Next.js SPA shell serves this.
 *   - **Token** — POST https://api2.heygen.com/v1/oauth/token
 *     Server-to-server JSON API. `app.heygen.com/oauth/token` returns
 *     the SPA HTML for direct POSTs — confirmed by curl; only the api2
 *     route returns JSON OAuth responses.
 *   - **Revoke** — POST https://api2.heygen.com/v1/oauth/revoke
 *     Same host/prefix as token.
 *
 * `app.heygen.com/oauth/token` returns the SPA shell on a direct fetch, so we
 * use the api2 endpoint here.
 *
 * Overrides:
 *   - `HYPERFRAMES_OAUTH_AUTHORIZE_URL`
 *   - `HYPERFRAMES_OAUTH_TOKEN_URL`
 *   - `HYPERFRAMES_OAUTH_REVOKE_URL`
 *   - `HYPERFRAMES_OAUTH_CLIENT_ID`
 *
 * Public client — no `client_secret`.
 */

import {
  ErrApi,
  ErrDeviceAuthFailed,
  ErrLoginChanged,
  ErrRefreshFailed,
  isAuthError,
} from "./errors.js";
import { generatePkcePair, generateState } from "./pkce.js";
import { startLoopback } from "./loopback.js";
import { openBrowser } from "./browser.js";
import { scrubCredentials } from "./scrub.js";
import { ACCOUNT_REQUEST_TIMEOUT_MS, AuthClient, type UserInfo } from "./client.js";
import { profileFor, userDisplayName, withUserInfo } from "./user.js";
import { needsNewLogin } from "./resolver.js";
import { credentialPath } from "./paths.js";
import { explainNetworkFailure, provedNotSent } from "../utils/networkFailure.js";
import {
  isHeaderSafe,
  grantIdentity,
  logoutEpochOf,
  readStore,
  readStoreSnapshot,
  readStoreSnapshotOrCorrupt,
  sameLogoutEpoch,
  storeGeneration,
  updateStore,
  withCredentialStoreLock,
  type Credentials,
  type OAuthTokens,
  type StoreFence,
  type StoredUserInfo,
} from "./store.js";
import { c } from "../ui/colors.js";
import {
  assertOAuthIdentity,
  authorizeEndpoint,
  DEFAULT_REVOKE_ENDPOINT,
  deviceAuthorizationEndpoint,
  oauthIdentity,
  resolveClientId,
  revokeEndpoint,
  tokenEndpoint,
} from "./config.js";

export { resolveClientId } from "./config.js";

const REVOKE_TIMEOUT_MS = 5_000;
const MIN_EXPIRES_IN_SECONDS = 30;

const DEFAULT_SCOPES = "openid profile email";

const DEVICE_CODE_GRANT_TYPE = "urn:ietf:params:oauth:grant-type:device_code";
export const MAX_DEVICE_FLOW_SECONDS = 30 * 60;
export const MIN_DEVICE_POLL_SECONDS = 5;
const MAX_DEVICE_RESPONSE_BYTES = 64 * 1024;
const DEVICE_REQUEST_TIMEOUT_MS = 15_000;

export interface AuthorizeFlowOptions {
  /** Override scopes (default `openid profile email`). */
  scope?: string;
  /** The issuer the caller captured, so issuance and cleanup share one capture. */
  issuer?: OAuthIssuer;
  /** Inject a custom fetch (used by tests). */
  fetchImpl?: typeof fetch;
  /** Override timeout in ms (default 60 minutes). */
  timeoutMs?: number;
  workspaceHint?: string;
  /** Ends the wait for the browser; once it fires nothing is stored. */
  signal?: AbortSignal;
  /** false: return the tokens unstored, for a caller that stores them with `persistVerifiedOAuthSession`. */
  persist?: boolean;
  /** Asks the person before this sign-in replaces a different stored account. Absent: that sign-in is refused. */
  confirmAccountSwitch?: (from: string, to: string) => Promise<boolean>;
  /** A renewal of this verified username: any other account, or none, is refused whatever the saved profile says. */
  sameAccountAs?: string;
}

export interface AuthorizeFlowResult {
  tokens: OAuthTokens;
  /** The account these tokens belong to, read before anything was stored. */
  user: UserInfo;
}

export interface RefreshOptions {
  fetchImpl?: typeof fetch;
  expectedGeneration?: string;
  /** The caller's grant (`grantIdentity`): a changed file is refreshed only while it still holds this grant. */
  expectedGrant?: string;
  onPersisted?: (generation: string) => void;
}

export interface DeviceAuthorizationChallenge {
  userCode: string;
  verificationUri: string;
  verificationUriComplete?: string;
}

export interface DeviceAuthorizationFlowOptions {
  /** Override scopes (default `openid profile email`). */
  scope?: string;
  /** Inject a custom fetch (used by tests). */
  fetchImpl?: typeof fetch;
  /** Inject polling sleep (used by tests). */
  sleepImpl?: (ms: number) => Promise<void>;
  /** Inject a monotonic-enough clock in epoch milliseconds (used by tests). */
  now?: () => number;
  /** Bound each authorization-server request, including its response body (default 15s). */
  requestTimeoutMs?: number;
  /** Present the user code and verification URI without exposing device_code. */
  onChallenge?: (challenge: DeviceAuthorizationChallenge) => void | Promise<void>;
  beforePoll?: () => Promise<void>;
  afterUnredeemedPoll?: (intervalSeconds: number) => Promise<void>;
}

/**
 * For command-entry points: throw the standard `ErrOAuthNotConfigured`
 * via `resolveClientId()`; on a real misconfig, print a friendly hint
 * and exit with status 1 rather than dumping a stack. Throws non-auth
 * errors so callers can surface programmer bugs.
 */
export function assertOAuthConfiguredOrExit(): void {
  try {
    resolveClientId();
  } catch (err) {
    if (isAuthError(err) && err.code === "OAUTH_NOT_CONFIGURED") {
      console.error(`Error: ${terminalText(err.message)}`);
      if (err.hint) console.error(terminalLines(err.hint));
      failCommand();
    }
    throw err;
  }
}

export async function startAuthorizationCodeFlow(
  opts: AuthorizeFlowOptions = {},
): Promise<AuthorizeFlowResult> {
  const initialSnapshot = readStoreSnapshotOrCorrupt();
  void initialSnapshot.catch(() => {});
  const issuer = opts.issuer ?? captureIssuer();
  const clientId = issuer.client_id;
  const scope = opts.scope ?? DEFAULT_SCOPES;
  const pkce = generatePkcePair();
  const state = generateState();

  opts.signal?.throwIfAborted();
  const loopback = await startLoopback({ state, timeoutMs: opts.timeoutMs });
  let codeResult;
  try {
    opts.signal?.throwIfAborted();
    const authorizeUrl = buildAuthorizeUrl({
      clientId,
      redirectUri: loopback.redirectUri,
      scope,
      state,
      challenge: pkce.challenge,
      workspaceHint: opts.workspaceHint,
    });

    // Print the host+path only (no state / code_challenge) so live
    // values can't leak into scrollback / CI logs during the wait.
    console.log(`Opening browser to ${c.dim(authorizeHost(authorizeUrl))} ...`);
    const { opened } = await openBrowser(loopback.startUrl(authorizeUrl), opts.signal);
    opts.signal?.throwIfAborted();
    if (!opened) {
      // openBrowser already printed the manual URL; surface it as the
      // last on-screen instruction so it isn't buried above "Waiting…".
      console.log(c.dim("(open the URL above to continue)"));
    }
    console.log(
      `Waiting for callback on ${c.accent(loopback.redirectUri)} (up to ${loopback.timeoutLabel}, Ctrl+C to cancel) ...`,
    );

    codeResult = await untilStopped(loopback.result, opts.signal);
  } finally {
    await loopback.close().catch(() => {});
  }
  const initial = await initialSnapshot;
  const started = initial.generation;
  const priorOAuth = initial.store?.credentials.oauth;

  const tokens = await exchangeCodeForTokens({
    clientId,
    code: codeResult.code,
    redirectUri: codeResult.redirectUri,
    verifier: pkce.verifier,
    fetchImpl: opts.fetchImpl,
  });

  try {
    opts.signal?.throwIfAborted();
    const { user, checkedGeneration } = await accountToStore(tokens, opts);
    opts.signal?.throwIfAborted();
    // Fresh login → clean OAuth block (no inherited refresh_token).
    if (opts.persist !== false)
      await persistVerifiedOAuthSession(tokens, toStoredUserInfo(user), started, {
        issuer,
        checkedGeneration,
        signal: opts.signal,
        priorOAuth,
      });
    return { tokens, user };
  } catch (err) {
    // A login that was issued but not stored or returned is handed back.
    throw withDiscarded(err, await discardIssuedGrant(tokens, issuer, opts.fetchImpl));
  }
}

/**
 * Reads whose login the browser returned, before it is stored. A login for a
 * different account than the stored one needs the person's yes. Without it,
 * or when the account cannot be read, this throws and the caller revokes the new login.
 */
async function accountToStore(
  tokens: OAuthTokens,
  opts: AuthorizeFlowOptions,
): Promise<{ user: UserInfo; checkedGeneration?: string }> {
  let user: UserInfo;
  try {
    user = await new AuthClient({ fetchImpl: opts.fetchImpl }).getCurrentUser({
      type: "oauth",
      access_token: tokens.access_token,
      source: "file_json",
      refreshable: false,
    });
  } catch (err) {
    throw new Error(
      `HeyGen could not confirm the account for this sign-in, so nothing was saved. ${(err as Error).message}`,
    );
  }
  if (opts.sameAccountAs !== undefined) return { user: renewalOf(opts.sameAccountAs, user) };
  const checkedGeneration = await assertAccountSwitchAllowed(user, opts.confirmAccountSwitch);
  return { user, checkedGeneration };
}

/** A login for another account than the stored one is kept only with the person's yes; else this throws. */
export async function assertAccountSwitchAllowed(
  user: UserInfo,
  confirm?: (from: string, to: string) => Promise<boolean>,
): Promise<string | undefined> {
  const { store, generation } = await readStoreSnapshotOrCorrupt();
  const stored = store && storedAccount(store.credentials);
  const checkedGeneration = store?.credentials.oauth ? undefined : generation;
  if (!stored || sameAccount(stored, user)) return checkedGeneration;
  const from = userDisplayName(stored) ?? "(unknown user)";
  const to = userDisplayName(toStoredUserInfo(user)) ?? "(unknown user)";
  if (await confirm?.(from, to)) return checkedGeneration;
  const kept =
    store?.credentials.api_key && !store.credentials.oauth
      ? "Your saved API key was kept."
      : `Your saved login for ${from} was kept.`;
  throw new Error(
    `This sign-in is for ${to}. ${kept} To switch accounts, run \`hyperframes auth login\` in your own terminal and confirm the switch.`,
  );
}

function renewalOf(username: string, user: UserInfo): UserInfo {
  if (user.username === username) return user;
  const to = userDisplayName(toStoredUserInfo(user)) ?? "an account HeyGen did not name";
  throw new Error(
    `This sign-in is for ${to}, not ${username}, the account it was renewing, so nothing was saved and that login was kept.`,
  );
}

function storedAccount(credentials: Credentials): StoredUserInfo | undefined {
  return credentials.user?.owner ? accountForSwitch(credentials) : legacyAccount(credentials);
}

function legacyAccount({ user, oauth, api_key }: Credentials): StoredUserInfo | undefined {
  if (api_key) return {};
  if (user?.username || user?.email) return user;
  return oauth ? {} : undefined;
}

function accountForSwitch(credentials: Credentials): StoredUserInfo | undefined {
  const { oauth, api_key, api_key_id } = credentials;
  if (oauth) {
    const login_id = oauth.login_id;
    return profileFor(credentials, login_id ? { type: "oauth", login_id } : null) ?? {};
  }
  if (!api_key) return undefined;
  return profileFor(credentials, api_key_id ? { type: "api_key", api_key_id } : null) ?? {};
}

function sameAccount(stored: StoredUserInfo, fresh: UserInfo): boolean {
  if (stored.username && fresh.username) return stored.username === fresh.username;
  if (stored.email && fresh.email) return stored.email.toLowerCase() === fresh.email.toLowerCase();
  return false;
}

/** Project the API `/v3/users/me` view onto the on-disk identity block. */
export function toStoredUserInfo(user: UserInfo): StoredUserInfo {
  const out: StoredUserInfo = {};
  if (user.email) out.email = user.email;
  if (user.first_name) out.first_name = user.first_name;
  if (user.last_name) out.last_name = user.last_name;
  if (user.username) out.username = user.username;
  return out;
}

function untilStopped<T>(result: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return result;
  if (signal.aborted) return Promise.reject(signal.reason);
  const stopped = new Promise<never>((_, reject) =>
    signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
  );
  return Promise.race([result, stopped]);
}

/**
 * RFC 8628 attended device flow. This function deliberately returns an
 * unpersisted token set: the command must verify `/v3/users/me` first and only
 * then call `persistVerifiedOAuthSession`. That ordering prevents a token for the wrong
 * account/resource from ever becoming the active HyperFrames credential.
 */
export async function startDeviceAuthorizationFlow(
  opts: DeviceAuthorizationFlowOptions = {},
): Promise<OAuthTokens> {
  const runtime = deviceFlowRuntime(opts);
  const issuance = await requestDeviceAuthorization(runtime, opts.scope ?? DEFAULT_SCOPES);
  await opts.onChallenge?.({
    userCode: issuance.userCode,
    verificationUri: issuance.verificationUri,
    ...(issuance.verificationUriComplete
      ? { verificationUriComplete: issuance.verificationUriComplete }
      : {}),
  });
  return await pollDeviceToken(runtime, issuance);
}

/** A device code issued but not yet redeemed; it outlives the process that asked for it. */
export interface IssuedDeviceAuthorization extends DeviceAuthorizationChallenge {
  deviceCode: string;
  interval: number;
  /** Epoch milliseconds after which the code can no longer be approved. */
  expiresAt: number;
}

/** Ask for a device code without waiting for its approval. */
export async function issueDeviceAuthorization(
  opts: DeviceAuthorizationFlowOptions = {},
): Promise<IssuedDeviceAuthorization> {
  const runtime = deviceFlowRuntime(opts);
  const issuance = await requestDeviceAuthorization(runtime, opts.scope ?? DEFAULT_SCOPES);
  return {
    deviceCode: issuance.deviceCode,
    userCode: issuance.userCode,
    verificationUri: issuance.verificationUri,
    ...(issuance.verificationUriComplete
      ? { verificationUriComplete: issuance.verificationUriComplete }
      : {}),
    interval: issuance.interval,
    expiresAt: runtime.now() + Math.min(issuance.expiresIn, MAX_DEVICE_FLOW_SECONDS) * 1000,
  };
}

/** Wait until an issued device code is approved or expires. */
export async function pollIssuedDeviceAuthorization(
  issued: IssuedDeviceAuthorization,
  opts: DeviceAuthorizationFlowOptions = {},
): Promise<OAuthTokens> {
  const runtime = deviceFlowRuntime(opts);
  return await pollDeviceToken(
    runtime,
    {
      deviceCode: issued.deviceCode,
      userCode: issued.userCode,
      verificationUri: issued.verificationUri,
      expiresIn: Math.max(0, Math.ceil((issued.expiresAt - runtime.now()) / 1000)),
      interval: issued.interval,
    },
    issued.expiresAt,
  );
}

function deviceFlowRuntime(opts: DeviceAuthorizationFlowOptions): DeviceFlowRuntime {
  return {
    clientId: resolveClientId(),
    fetchImpl: opts.fetchImpl ?? fetch,
    sleepImpl:
      opts.sleepImpl ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms))),
    now: opts.now ?? Date.now,
    requestTimeoutMs: opts.requestTimeoutMs ?? DEVICE_REQUEST_TIMEOUT_MS,
    beforePoll: opts.beforePoll,
    afterUnredeemedPoll: opts.afterUnredeemedPoll,
  };
}

interface DeviceFlowRuntime {
  beforePoll?: () => Promise<void>;
  afterUnredeemedPoll?: (intervalSeconds: number) => Promise<void>;
  clientId: string;
  fetchImpl: typeof fetch;
  sleepImpl: (ms: number) => Promise<void>;
  now: () => number;
  requestTimeoutMs: number;
}

async function requestDeviceAuthorization(
  runtime: DeviceFlowRuntime,
  scope: string,
): Promise<ParsedDeviceAuthorization> {
  return await withDeviceRequestTimeout(
    runtime,
    "could not reach the authorization server",
    async (signal) => {
      const response = await runtime.fetchImpl(deviceAuthorizationEndpoint(), {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          accept: "application/json",
        },
        body: new URLSearchParams({ client_id: runtime.clientId, scope }).toString(),
        signal,
      });
      if (!response.ok) {
        throw ErrDeviceAuthFailed(`authorization server returned HTTP ${response.status}`);
      }
      return parseDeviceAuthorizationResponse(await readJsonOrDeviceError(response));
    },
  );
}

async function pollDeviceToken(
  runtime: DeviceFlowRuntime,
  issuance: ParsedDeviceAuthorization,
  explicitDeadline?: number,
): Promise<OAuthTokens> {
  const deadline = Math.min(
    explicitDeadline ?? Infinity,
    runtime.now() + Math.min(issuance.expiresIn, MAX_DEVICE_FLOW_SECONDS) * 1000,
  );
  let intervalSeconds = issuance.interval;
  while (runtime.now() < deadline) {
    const remainingMs = deadline - runtime.now();
    if (remainingMs <= 0) break;
    await runtime.sleepImpl(Math.min(intervalSeconds * 1000, remainingMs));
    if (runtime.now() >= deadline) break;

    const result = await recordedPoll(runtime, issuance.deviceCode, deadline);
    if (result.tokens) return result.tokens;
    if (result.slowDown) {
      const asked = Math.max(intervalSeconds + 5, result.retryAfterSeconds ?? 0);
      intervalSeconds = Math.min(asked, Math.max(Math.ceil((deadline - runtime.now()) / 1000), 1));
    }
    await runtime.afterUnredeemedPoll?.(intervalSeconds);
  }
  throw ErrDeviceAuthFailed("the code expired", { pollOutcome: "expired" });
}

async function recordedPoll(runtime: DeviceFlowRuntime, deviceCode: string, deadline: number) {
  await runtime.beforePoll?.();
  if (runtime.now() >= deadline)
    throw ErrDeviceAuthFailed("the code expired", { pollOutcome: "expired" });
  return await requestDeviceToken(runtime, deviceCode);
}

async function requestDeviceToken(
  runtime: DeviceFlowRuntime,
  deviceCode: string,
): Promise<DevicePollResult> {
  return await withDeviceRequestTimeout(
    runtime,
    "lost contact with the authorization server",
    async (signal) => {
      const response = await runtime.fetchImpl(tokenEndpoint(), {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          accept: "application/json",
        },
        body: new URLSearchParams({
          grant_type: DEVICE_CODE_GRANT_TYPE,
          device_code: deviceCode,
          client_id: runtime.clientId,
        }).toString(),
        redirect: "manual",
        signal,
      });
      const result = await evaluateDevicePollResponse(response, runtime.now());
      if (!result.tokens) signal.throwIfAborted();
      return result;
    },
  );
}

interface DevicePollResult {
  tokens?: OAuthTokens;
  slowDown?: boolean;
  retryAfterSeconds?: number;
}

async function evaluateDevicePollResponse(
  response: Response,
  nowMs: number,
): Promise<DevicePollResult> {
  if (response.type === "opaqueredirect" || (response.status >= 300 && response.status < 400)) {
    throw ErrDeviceAuthFailed("authorization server redirected the request", {
      pollOutcome: "unknown",
    });
  }
  if (response.ok) return { tokens: await readPollTokens(response) };
  return answerWithoutTokens(await readDeviceOAuthError(response), response, nowMs);
}

async function readPollTokens(response: Response): Promise<OAuthTokens> {
  try {
    return parseTokenResponse(await readJsonOrDeviceError(response));
  } catch {
    throw ErrDeviceAuthFailed("the authorization server's reply could not be read", {
      pollOutcome: "unknown",
    });
  }
}

function answerWithoutTokens(
  error: string | undefined,
  response: Response,
  nowMs: number,
): DevicePollResult {
  if (error === "access_denied") {
    throw ErrDeviceAuthFailed("access was denied", { pollOutcome: "denied" });
  }
  if (error === "expired_token") {
    throw ErrDeviceAuthFailed("the code expired", { pollOutcome: "expired" });
  }
  // RFC 8628 sends these as HTTP 400; a 429 counts only when its body says slow_down.
  if (error === "authorization_pending" && response.status === 400) return {};
  if (error === "slow_down" && (response.status === 400 || response.status === 429)) {
    return { slowDown: true, retryAfterSeconds: retryAfterSeconds(response, nowMs) };
  }
  throw ErrDeviceAuthFailed(`authorization server returned HTTP ${response.status}`, {
    pollOutcome: "unknown",
  });
}

async function withDeviceRequestTimeout<T>(
  runtime: DeviceFlowRuntime,
  networkError: string,
  operation: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), runtime.requestTimeoutMs);
  try {
    return await operation(controller.signal);
  } catch (err) {
    if (controller.signal.aborted) {
      throw ErrDeviceAuthFailed("authorization server request timed out", {
        pollOutcome: "timeout_unknown",
      });
    }
    if (isAuthError(err)) throw err;
    if (err instanceof Error && err.name === "AbortError") {
      throw ErrDeviceAuthFailed("sign-in was cancelled", { pollOutcome: "aborted" });
    }
    throw ErrDeviceAuthFailed(networkError, {
      pollOutcome: provedNotSent(err) ? "transient" : "unknown",
    });
  } finally {
    clearTimeout(timer);
  }
}

function retryAfterSeconds(response: Response, nowMs: number): number | undefined {
  const value = response.headers.get("retry-after")?.trim();
  if (!value) return undefined;
  if (/^\d+$/.test(value)) return Number(value);
  const retryAt = Date.parse(value);
  if (!Number.isFinite(retryAt)) return undefined;
  return Math.max(Math.ceil((retryAt - nowMs) / 1000), 0);
}

type RefreshResult = { tokens: OAuthTokens; storeGeneration: string };

const refreshing = new Map<string, Promise<RefreshResult>>();
const lastCommitted = new Map<string, { key: string; result: RefreshResult; seq: number }>();
let commits = 0;

function refreshKey(target: RefreshTarget): string {
  return `${credentialPath()}\0${logoutEpochOf(target.started)}\0${grantIdentity(target.grant)}`;
}

/** Refresh the stored login. Calls that overlap in this process share one request, since the server rotates the token. */
export async function refreshTokens(
  refresh_token: string,
  opts: RefreshOptions = {},
): Promise<OAuthTokens> {
  const readFrom = commits;
  const target = await readRefreshTarget(refresh_token, opts);
  const key = refreshKey(target);
  const shared = refreshing.get(key) ?? (await chooseRefresh(key, target, readFrom, opts)).result;
  const { tokens, storeGeneration } = await shared;
  opts.onPersisted?.(storeGeneration);
  return tokens;
}

/** Both callers skip the lock-free check, as two that read before either registered would. */
export async function _chooseRefreshForTests(refresh_token: string, opts: RefreshOptions) {
  const readFrom = commits;
  const target = await readRefreshTarget(refresh_token, opts);
  return await chooseRefresh(refreshKey(target), target, readFrom, opts);
}

/**
 * Under the store lock: join the running exchange, adopt one that committed after this caller began reading,
 * or register one to start once unlocked.
 */
async function chooseRefresh(
  key: string,
  target: RefreshTarget,
  readFrom: number,
  opts: RefreshOptions,
): Promise<{ result: Promise<RefreshResult> }> {
  let start: (() => void) | undefined;
  try {
    return await withCredentialStoreLock(async () => {
      const running = refreshing.get(key);
      if (running) return { result: running };
      const { generation, store } = await readStoreSnapshot();
      const saved = store.credentials.oauth;
      const last = lastCommitted.get(credentialPath());
      const superseded = last?.key === key && readFrom < last.seq ? last.result : undefined;
      const expected = superseded ?? { tokens: target.grant, storeGeneration: target.started };
      if (
        !sameOAuthGrant(saved, expected.tokens) ||
        !sameLogoutEpoch(generation, expected.storeGeneration)
      ) {
        throw ErrLoginChanged();
      }
      if (superseded)
        return { result: Promise.resolve({ ...superseded, storeGeneration: generation }) };
      const gate = new Promise<void>((resolve) => (start = resolve));
      const result = gate
        .then(() => refreshOnce(target, opts))
        .then((committed) => {
          lastCommitted.set(credentialPath(), { key, result: committed, seq: ++commits });
          return committed;
        })
        .finally(() => refreshing.delete(key));
      refreshing.set(key, result);
      return { result };
    });
  } finally {
    start?.();
  }
}

async function postToTokenEndpoint(fetchImpl: typeof fetch, body: URLSearchParams) {
  return await fetchImpl(tokenEndpoint(), {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      accept: "application/json",
    },
    body: body.toString(),
    signal: AbortSignal.timeout(ACCOUNT_REQUEST_TIMEOUT_MS),
  }).catch((error: unknown) => {
    throw explainNetworkFailure(error, tokenEndpoint());
  });
}

function sameOAuthGrant(current: OAuthTokens | undefined, expected: OAuthTokens): boolean {
  return current !== undefined && grantIdentity(current) === grantIdentity(expected);
}

function sameOAuthSession(current: OAuthTokens | undefined, prior: OAuthTokens): boolean {
  if (!current) return false;
  return prior.login_id ? current.login_id === prior.login_id : sameOAuthGrant(current, prior);
}

/**
 * The one fence: the stored login is still the one an operation began with. A write that saves
 * only an API key is compatible with an operation that began with no OAuth login.
 */
export function stillTheLoginSince(
  priorOAuth: OAuthTokens | undefined,
  started: string,
  credentials: Credentials,
  currentGen: string,
): boolean {
  if (currentGen === started) return true;
  if (!sameLogoutEpoch(currentGen, started)) return false;
  if (!priorOAuth) return credentials.oauth === undefined && credentials.api_key !== undefined;
  return sameOAuthSession(credentials.oauth, priorOAuth);
}

function oauthSignInFence(expected: string, priorOAuth: OAuthTokens | undefined): StoreFence {
  return {
    expected,
    allowIf: async (read, currentGen) => {
      try {
        return stillTheLoginSince(priorOAuth, expected, (await read()).credentials, currentGen);
      } catch {
        return false;
      }
    },
  };
}

interface RefreshTarget {
  started: string;
  grant: OAuthTokens;
  clientId: string;
  issuer: OAuthIssuer | null;
}

function matchesRefreshTarget(
  grant: OAuthTokens | undefined,
  generation: string,
  started: string,
  refresh_token: string,
  opts: RefreshOptions,
): grant is OAuthTokens {
  if (!grant || grant.refresh_token !== refresh_token) return false;
  if (opts.expectedGrant !== undefined && grantIdentity(grant) !== opts.expectedGrant) return false;
  if (generation === started) return true;
  return opts.expectedGrant !== undefined && sameLogoutEpoch(generation, started);
}

async function readRefreshTarget(
  refresh_token: string,
  opts: RefreshOptions,
): Promise<RefreshTarget> {
  const { generation, store } = await readStoreSnapshot();
  const started = opts.expectedGeneration ?? generation;
  const grant = store.credentials.oauth;
  if (!matchesRefreshTarget(grant, generation, started, refresh_token, opts)) {
    throw ErrLoginChanged();
  }
  assertOAuthIdentity(grant);
  const clientId = grant.client_id ?? resolveClientId();
  return { started: generation, grant, clientId, issuer: savedIssuer(grant) };
}

async function refreshOnce(target: RefreshTarget, opts: RefreshOptions): Promise<RefreshResult> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const body = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: target.grant.refresh_token ?? "",
    client_id: target.clientId,
  });

  const res = await postToTokenEndpoint(fetchImpl, body);

  if (res.status === 400 || res.status === 401) {
    throw ErrRefreshFailed(await safeText(res), { refused: true });
  }
  if (!res.ok) {
    throw ErrApi(res.status, (await safeText(res)) || res.statusText);
  }

  const payload = await readJsonOrThrow(res);
  const tokens = parseTokenResponse(payload);
  try {
    // Refresh grant → preserve a refresh_token the server didn't rotate.
    const committed = await persistOAuth(tokens, target.started, { refreshed: target.grant });
    return { tokens: committed.oauth, storeGeneration: committed.storeGeneration };
  } catch (err) {
    throw withDiscarded(err, await discardUnsavedRefresh(tokens, target, fetchImpl));
  }
}

async function discardUnsavedRefresh(
  tokens: OAuthTokens,
  target: RefreshTarget,
  fetchImpl: typeof fetch,
): Promise<Discarded> {
  const unsaved = await tokensNotSaved(tokens, target.grant);
  if (!unsaved || !target.issuer) return "unconfirmed";
  return discardIssuedGrant(unsaved, target.issuer, fetchImpl);
}

// Only what this exchange newly issued and nothing saved holds: an echoed refresh token or a pair
// another process already saved stays live. Unreadable, nothing is revoked: these were never saved.
async function tokensNotSaved(tokens: OAuthTokens, sent: OAuthTokens): Promise<OAuthTokens | null> {
  let saved: OAuthTokens | undefined;
  try {
    saved = (await readStore()).credentials.oauth;
  } catch {
    return null;
  }
  const unsaved = (token?: string) =>
    token !== undefined && token !== saved?.access_token && token !== saved?.refresh_token;
  return {
    access_token: unsaved(tokens.access_token) ? tokens.access_token : "",
    ...(tokens.refresh_token !== sent.refresh_token && unsaved(tokens.refresh_token)
      ? { refresh_token: tokens.refresh_token }
      : {}),
  };
}

export interface RevokeOptions extends RefreshOptions {
  /** Hint to the server about which token we're sending (RFC 7009). */
  token_type_hint?: "access_token" | "refresh_token";
  /** Abort the revoke after this many ms (default 5s). */
  timeoutMs?: number;
  /** The saved grant's issuer fields, captured before a local clear. */
  oauth: Pick<OAuthTokens, "client_id" | "token_endpoint" | "revoke_endpoint">;
}

/** Who issued a grant this process holds: captured before its flow starts, used through cleanup. */
export type OAuthIssuer = { client_id: string; token_endpoint: string; revoke_endpoint: string };

export function captureIssuer(): OAuthIssuer {
  return { ...oauthIdentity(), revoke_endpoint: revokeEndpoint() };
}

/**
 * The issuer a saved login was verified with, while the configuration still names all of it; else null.
 * A login saved before revoke URLs were kept was made for the built-in one.
 */
function savedIssuer(
  oauth: Pick<OAuthTokens, "client_id" | "token_endpoint" | "revoke_endpoint">,
): OAuthIssuer | null {
  let current: OAuthIssuer;
  try {
    current = captureIssuer();
  } catch {
    return null;
  }
  const same =
    oauth.client_id === current.client_id &&
    oauth.token_endpoint === current.token_endpoint &&
    (oauth.revoke_endpoint ?? DEFAULT_REVOKE_ENDPOINT) === current.revoke_endpoint;
  return same ? current : null;
}

const issuerFields = (issuer: OAuthIssuer) => ({
  client_id: issuer.client_id,
  token_endpoint: issuer.token_endpoint,
  revoke_endpoint: issuer.revoke_endpoint,
});

type Discarded = "revoked" | "unconfirmed";

/** The cleanup outcome travels with the error that ended the flow. */
export function withDiscarded(err: unknown, discarded: Discarded): unknown {
  if (err instanceof Error) Object.assign(err, { discarded });
  return err;
}

/** Revokes a grant this process was issued at its issuer's own revoke URL; never re-resolves it. */
export async function discardIssuedGrant(
  tokens: OAuthTokens,
  issuer: OAuthIssuer,
  fetchImpl?: typeof fetch,
): Promise<Discarded> {
  const send = (token: string, hint: "access_token" | "refresh_token") =>
    postRevoke(token, hint, issuer.client_id, issuer.revoke_endpoint, { fetchImpl });
  const access = tokens.access_token === "" || (await send(tokens.access_token, "access_token"));
  const refresh = !tokens.refresh_token || (await send(tokens.refresh_token, "refresh_token"));
  return access && refresh ? "revoked" : "unconfirmed";
}

/**
 * RFC 7009 revoke of a saved grant at the issuer it was saved with, only while the configuration still
 * names that issuer. Best-effort: never throws, so a hung IdP never blocks local logout. True only on 2xx.
 */
export async function revokeTokens(token: string, opts: RevokeOptions): Promise<boolean> {
  const issuer = savedIssuer(opts.oauth);
  if (!issuer) return false;
  return postRevoke(token, opts.token_type_hint, issuer.client_id, issuer.revoke_endpoint, opts);
}

async function postRevoke(
  token: string,
  hint: RevokeOptions["token_type_hint"],
  clientId: string,
  endpoint: string,
  opts: Pick<RevokeOptions, "fetchImpl" | "timeoutMs">,
): Promise<boolean> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const params: Record<string, string> = { token, client_id: clientId };
  if (hint) params["token_type_hint"] = hint;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? REVOKE_TIMEOUT_MS);
  try {
    const res = await fetchImpl(endpoint, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(params).toString(),
      redirect: "manual",
      signal: controller.signal,
    });
    return res.ok;
  } catch {
    /* timeout or network error — silent, this is best-effort */
    return false;
  } finally {
    clearTimeout(timer);
  }
}

function authorizeHost(fullUrl: string): string {
  try {
    const u = new URL(fullUrl);
    return `${u.origin}${u.pathname}`;
  } catch {
    return fullUrl.split("?")[0] ?? fullUrl;
  }
}

function buildAuthorizeUrl(args: {
  clientId: string;
  redirectUri: string;
  scope: string;
  state: string;
  challenge: string;
  workspaceHint?: string;
}): string {
  const params = new URLSearchParams({
    response_type: "code",
    client_id: args.clientId,
    redirect_uri: args.redirectUri,
    scope: args.scope,
    state: args.state,
    code_challenge: args.challenge,
    code_challenge_method: "S256",
    ...(args.workspaceHint && { workspace_hint: args.workspaceHint }),
  });
  const urlWithEndpointQuery = new URL(authorizeEndpoint());
  for (const [key, value] of params) urlWithEndpointQuery.searchParams.set(key, value);
  return urlWithEndpointQuery.toString();
}

async function exchangeCodeForTokens(args: {
  clientId: string;
  code: string;
  redirectUri: string;
  verifier: string;
  fetchImpl?: typeof fetch;
}): Promise<OAuthTokens> {
  const fetchImpl = args.fetchImpl ?? fetch;
  const body = new URLSearchParams({
    grant_type: "authorization_code",
    code: args.code,
    redirect_uri: args.redirectUri,
    client_id: args.clientId,
    code_verifier: args.verifier,
  });
  const res = await postToTokenEndpoint(fetchImpl, body);
  if (res.status === 400 || res.status === 401) {
    // The authorization code is single-use and short-lived. A 400/401
    // here almost always means it expired during the loopback wait or
    // was already redeemed — surface an actionable message instead of
    // a bare "HeyGen API error (400)".
    const detail = (await safeText(res)) || res.statusText;
    throw ErrRefreshFailed(
      `authorization code rejected (${detail}); please run \`auth login\` again`,
    );
  }
  if (!res.ok) {
    throw ErrApi(res.status, (await safeText(res)) || res.statusText);
  }
  return parseTokenResponse(await readJsonOrThrow(res));
}

/**
 * Parse the RFC 6749 token response. Backend may also include
 * `id_token` (OIDC) but we ignore that today.
 *
 * Throws `ErrInvalidTokenResponse` (an AuthError carrying
 * REFRESH_FAILED code, so callers using `tryRefresh` consistently
 * route the user to "log in again" instead of a generic API error)
 * on shape failures.
 */
// fallow-ignore-next-line complexity
export function parseTokenResponse(payload: unknown): OAuthTokens {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw ErrRefreshFailed("token endpoint returned a non-object payload");
  }
  const obj = payload as Record<string, unknown>;
  const accessToken = stringField(obj, "access_token");
  if (!accessToken) {
    throw ErrRefreshFailed("token endpoint did not return an access_token");
  }
  if (!isHeaderSafe(accessToken)) {
    throw ErrRefreshFailed("access_token contains control characters");
  }

  const out: OAuthTokens = { access_token: accessToken };
  const refreshToken = stringField(obj, "refresh_token");
  if (refreshToken) {
    if (!isHeaderSafe(refreshToken)) {
      throw ErrRefreshFailed("refresh_token contains control characters");
    }
    out.refresh_token = refreshToken;
  }
  const tokenType = stringField(obj, "token_type");
  if (tokenType) out.token_type = tokenType;
  const scope = stringField(obj, "scope");
  if (scope) out.scope = scope;

  const expiresIn = numericField(obj, "expires_in");
  if (expiresIn !== undefined) {
    // Clamp to a sensible minimum so a misbehaving / clock-skewed
    // server returning 0 or a negative value doesn't put expires_at in
    // the past and cause the 401-refresh path to loop.
    const clamped = Math.max(expiresIn, MIN_EXPIRES_IN_SECONDS);
    out.expires_at = new Date(Date.now() + clamped * 1000).toISOString();
  }
  return out;
}

function stringField(obj: Record<string, unknown>, key: string): string | undefined {
  const v = obj[key];
  return typeof v === "string" && v.length > 0 ? v : undefined;
}

function numericField(obj: Record<string, unknown>, key: string): number | undefined {
  const v = obj[key];
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string") {
    const n = Number.parseFloat(v);
    return Number.isFinite(n) ? n : undefined;
  }
  return undefined;
}

/**
 * Persist a new OAuth token set, always preserving a co-located `api_key`.
 *
 * `refreshed` (the refresh_token that was exchanged) controls how the new
 * tokens combine with whatever OAuth block is already on disk:
 *   - absent (fresh authorization-code login): overwrite the OAuth
 *     block entirely. A new interactive login is a clean session — it
 *     must NOT inherit the previous session's refresh_token, or a
 *     response that omits one would pair a new access token with a
 *     stale refresh token and break/misroute the next refresh.
 *   - set (refresh grant): keep the prior refresh_token / scope /
 *     token_type when the response omits them. RFC 6749 §6 lets the
 *     token endpoint skip refresh_token on a no-rotation refresh, and
 *     dropping it would brick future refreshes. Throws `LOGIN_CHANGED`
 *     without writing if the stored login is no longer the refreshed one.
 */
async function persistOAuth(
  tokens: OAuthTokens,
  expected: string,
  opts: {
    refreshed?: OAuthTokens;
    priorOAuth?: OAuthTokens;
    signal?: AbortSignal;
    onAccepted?: (loginId: string) => void;
    issuer?: OAuthIssuer;
  } = {},
): Promise<{ storeGeneration: string; oauth: OAuthTokens }> {
  const refreshed = opts.refreshed;
  const fence: StoreFence = refreshed
    ? {
        expected,
        allowIf: async (read, currentGen) => {
          if (!sameLogoutEpoch(currentGen, expected)) return false;
          try {
            return sameOAuthGrant((await read()).credentials.oauth, refreshed);
          } catch {
            return false;
          }
        },
      }
    : oauthSignInFence(expected, opts.priorOAuth);
  let committedOAuth: OAuthTokens = tokens;
  const committedGen = await updateStore(
    fence,
    async (read) => {
      let existing: Credentials = {};
      try {
        ({ credentials: existing } = await read());
      } catch (err) {
        if (refreshed !== undefined) throw err;
      }

      if (refreshed !== undefined && !sameOAuthGrant(existing.oauth, refreshed)) {
        throw ErrLoginChanged();
      }
      const oauth = nextOAuthRecord(
        existing.oauth,
        tokens,
        opts.issuer ?? captureIssuer(),
        refreshed,
      );
      committedOAuth = oauth;
      opts.onAccepted?.(oauth.login_id as string);
      return { ...existing, oauth };
    },
    undefined,
    { signal: opts.signal },
  );
  return { storeGeneration: committedGen, oauth: committedOAuth };
}

function nextOAuthRecord(
  existing: OAuthTokens | undefined,
  tokens: OAuthTokens,
  issuer: OAuthIssuer,
  refreshed: OAuthTokens | undefined,
): OAuthTokens {
  const revision = randomUUID();
  if (!refreshed) return { ...tokens, ...issuerFields(issuer), login_id: randomUUID(), revision };
  return {
    ...existing,
    ...tokens,
    expires_at: tokens.expires_at,
    ...oauthIdentity(),
    login_id: existing?.login_id ?? randomUUID(),
    revision,
  };
}

/** Persist a verified fresh OAuth login; `onAccepted` runs under the lock once the fence accepts, before the rename. */
export async function persistFreshOAuth(
  tokens: OAuthTokens,
  expected: string,
  opts: {
    signal?: AbortSignal;
    priorOAuth?: OAuthTokens;
    onAccepted?: (loginId: string) => void;
    issuer?: OAuthIssuer;
  } = {},
): Promise<void> {
  await persistOAuth(tokens, expected, opts);
}

/**
 * Atomically install a verified OAuth session and its identity metadata.
 */
export async function persistVerifiedOAuthSession(
  tokens: OAuthTokens,
  user: StoredUserInfo,
  expected?: string,
  opts: {
    /** Who issued `tokens`; a flow passes the issuer it captured, else the configured one. */
    issuer?: OAuthIssuer;
    signal?: AbortSignal;
    priorOAuth?: OAuthTokens;
    /** Without OAuth, a key saved during confirmation can change the account being replaced. */
    checkedGeneration?: string;
    loginId?: string;
    verifyOwnership?: () => Promise<boolean>;
    beforeRename?: () => void;
    afterCommit?: () => Promise<void>;
    onAccepted?: (loginId: string) => void;
  } = {},
): Promise<string> {
  const loginId = opts.loginId ?? randomUUID();
  const fence = oauthSignInFence(expected ?? (await storeGeneration()), opts.priorOAuth);
  await updateStore(
    fence,
    async (read, currentGen) => {
      if (opts.checkedGeneration !== undefined && opts.checkedGeneration !== currentGen) {
        throw ErrLoginChanged();
      }
      if (opts.verifyOwnership && !(await opts.verifyOwnership())) {
        throw ErrLoginChanged();
      }
      const next = await verifiedSession(
        tokens,
        loginId,
        user,
        read,
        opts.issuer ?? captureIssuer(),
      );
      opts.onAccepted?.(loginId);
      return next;
    },
    undefined,
    {
      signal: opts.signal,
      beforeRename: () => {
        opts.beforeRename?.();
        if (needsNewLogin(tokens, new Date(Date.now()))) {
          throw new Error(
            "This sign-in expired before it could be saved. Run `hyperframes auth login` again.",
          );
        }
      },
      afterCommit: opts.afterCommit,
    },
  );
  return loginId;
}

async function verifiedSession(
  tokens: OAuthTokens,
  loginId: string,
  user: StoredUserInfo,
  read: () => Promise<{ credentials: Credentials }>,
  issuer: OAuthIssuer,
): Promise<Credentials> {
  let credentials: Credentials = {};
  try {
    ({ credentials } = await read());
  } catch {
    credentials = {};
  }
  return withUserInfo(
    {
      ...credentials,
      oauth: { ...tokens, login_id: loginId, ...issuerFields(issuer), revision: randomUUID() },
    },
    user,
    { type: "oauth", login_id: loginId },
  );
}

interface ParsedDeviceAuthorization {
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  verificationUriComplete?: string;
  expiresIn: number;
  interval: number;
}

function parseDeviceAuthorizationResponse(payload: unknown): ParsedDeviceAuthorization {
  const data = requireDeviceAuthorizationRecord(payload);
  const deviceCode = stringField(data, "device_code");
  const userCode = stringField(data, "user_code");
  const verificationUri = requiredSafeVerificationUri(data, "verification_uri");
  const verificationUriComplete = optionalSafeVerificationUri(data, "verification_uri_complete");
  const expiresIn = strictNumericField(data, "expires_in");
  const interval = strictNumericField(data, "interval");
  requireSafeDeviceCode(deviceCode);
  requireSafeDeviceCode(userCode);
  const timing = normalizeDeviceAuthorizationTiming(data, expiresIn, interval);
  return {
    deviceCode,
    userCode,
    verificationUri,
    ...(verificationUriComplete ? { verificationUriComplete } : {}),
    ...timing,
  };
}

function requireSafeDeviceCode(value: string | undefined): asserts value is string {
  if (!value || !isHeaderSafe(value)) {
    throw ErrDeviceAuthFailed("authorization server returned an invalid response");
  }
}

function normalizeDeviceAuthorizationTiming(
  data: Record<string, unknown>,
  expiresIn: number | undefined,
  interval: number | undefined,
): Pick<ParsedDeviceAuthorization, "expiresIn" | "interval"> {
  if (
    !isPositiveNumber(expiresIn) ||
    (data["interval"] !== undefined && !isPositiveNumber(interval))
  ) {
    throw ErrDeviceAuthFailed("authorization server returned invalid timing values");
  }
  return {
    expiresIn,
    interval: Math.max(Math.ceil(interval ?? MIN_DEVICE_POLL_SECONDS), MIN_DEVICE_POLL_SECONDS),
  };
}

function requiredSafeVerificationUri(data: Record<string, unknown>, key: string): string {
  const value = normalizeSafeVerificationUri(stringField(data, key));
  if (!value) throw ErrDeviceAuthFailed("authorization server returned an unsafe verification URL");
  return value;
}

function optionalSafeVerificationUri(
  data: Record<string, unknown>,
  key: string,
): string | undefined {
  if (data[key] === undefined) return undefined;
  return requiredSafeVerificationUri(data, key);
}

function requireDeviceAuthorizationRecord(payload: unknown): Record<string, unknown> {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw ErrDeviceAuthFailed("authorization server returned an invalid response");
  }
  return payload as Record<string, unknown>;
}

function isPositiveNumber(value: number | undefined): value is number {
  return value !== undefined && value > 0;
}

export function normalizeSafeVerificationUri(value: string | undefined): string | undefined {
  if (!value || !isHeaderSafe(value)) return undefined;
  try {
    const url = new URL(value);
    if (url.username || url.password) return undefined;
    const allowed =
      url.protocol === "https:" ||
      (url.protocol === "http:" && ["127.0.0.1", "localhost"].includes(url.hostname));
    return allowed ? url.href : undefined;
  } catch {
    return undefined;
  }
}

async function readJsonOrDeviceError(res: Response): Promise<unknown> {
  return await readBoundedDeviceJson(res);
}

async function readDeviceOAuthError(res: Response): Promise<string | undefined> {
  try {
    const payload = await readBoundedDeviceJson(res);
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) return undefined;
    const error = (payload as Record<string, unknown>)["error"];
    return typeof error === "string" ? error : undefined;
  } catch {
    return undefined;
  }
}

function strictNumericField(obj: Record<string, unknown>, key: string): number | undefined {
  const value = obj[key];
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
  if (typeof value !== "string" || value.trim() === "") return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

async function readBoundedDeviceJson(res: Response): Promise<unknown> {
  if (!res.body) throw ErrDeviceAuthFailed("authorization server returned no data");
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > MAX_DEVICE_RESPONSE_BYTES) {
        await reader.cancel();
        throw ErrDeviceAuthFailed("authorization server response was too large");
      }
      chunks.push(value);
    }
    const body = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      body.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return JSON.parse(new TextDecoder().decode(body));
  } catch (err) {
    if (isAuthError(err)) throw err;
    throw ErrDeviceAuthFailed("authorization server returned non-JSON data");
  } finally {
    reader.releaseLock();
  }
}

async function readJsonOrThrow(res: Response): Promise<unknown> {
  try {
    return await res.json();
  } catch (err) {
    throw ErrApi(res.status, `non-JSON body: ${(err as Error).message}`);
  }
}

async function safeText(res: Response): Promise<string> {
  try {
    // Token/revoke requests carry refresh_token, authorization code, and
    // code_verifier in the form body; a server/proxy error page can echo
    // request data back. Scrub before the text reaches any error message.
    return scrubCredentials((await res.text()).slice(0, 500));
  } catch {
    return "";
  }
}
