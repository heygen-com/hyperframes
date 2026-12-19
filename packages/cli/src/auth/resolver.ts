/**
 * Chain resolver for HyperFrames credentials. First usable source wins:
 *   1. `HEYGEN_ACCESS_TOKEN` env (an OAuth token a host app injects)
 *   2. The stored login: fresh, or expired with a refresh token
 *   3. `HEYGEN_API_KEY` env, then `HYPERFRAMES_API_KEY`, when the shell set it
 *   4. The API key saved in `~/.hyperframes/credentials`
 *   5. A key a project `.env` set, only when nothing is saved
 *
 * Only the shell's env key goes first for a host app's gateway (`heygenApiBase()`), and once HeyGen refused to refresh the login.
 * A broken store gives way to a shell key, else surfaces `ErrInvalidStore`.
 * Neither a saved API key nor a project `.env` key replaces an expired login (60s skew).
 */

import { terminalText } from "@hyperframes/core/terminal-text";
import {
  isHeaderSafe,
  readStore,
  readStoreSnapshot,
  grantIdentity,
  sameLogoutEpoch,
  type OAuthTokens,
} from "./store.js";
import {
  ErrGatewayNeedsKey,
  ErrInvalidStore,
  ErrLoginExpired,
  ErrNotConfigured,
  isAuthError,
} from "./errors.js";
import { assertOAuthIdentity } from "./config.js";
import { heygenApiBase } from "./client.js";
import { join } from "node:path";
import { projectEnvDir } from "../utils/dotEnv.js";

type EnvSource = "env" | "env_alias" | "env_oauth";
type CredentialSource = EnvSource | "file_json" | "file_legacy";

export const ENV_CREDENTIAL_VAR: Record<EnvSource, string> = {
  env: "HEYGEN_API_KEY",
  env_alias: "HYPERFRAMES_API_KEY",
  env_oauth: "HEYGEN_ACCESS_TOKEN",
};

export const envCredentialVar = (source: CredentialSource): string | undefined =>
  source in ENV_CREDENTIAL_VAR ? ENV_CREDENTIAL_VAR[source as EnvSource] : undefined;

export interface ApiKeyCredential {
  type: "api_key";
  key: string;
  source: CredentialSource;
}

interface OAuthCredential {
  type: "oauth";
  access_token: string;
  refresh_token?: string;
  expires_at?: Date;
  scope?: string;
  source: CredentialSource;
  /** True when the access_token is expired but a refresh_token exists. */
  refreshable: boolean;
  storeGeneration?: string;
  loginId?: string;
  /** `grantIdentity` of the saved grant this credential came from. */
  grant?: string;
}

export type ResolvedCredential = ApiKeyCredential | OAuthCredential;

const EXPIRY_SKEW_MS = 60 * 1000;

export interface ResolveOptions {
  now?: () => Date;
}

export async function resolveCredential(opts: ResolveOptions = {}): Promise<ResolvedCredential> {
  return noteProjectKey(await resolveFromSources(opts));
}

async function resolveFromSources(opts: ResolveOptions): Promise<ResolvedCredential> {
  const now = (opts.now ?? (() => new Date()))();

  const shellKey = envApiKey(false);
  const projectKey = envApiKey(true);
  const gateway = heygenApiBase().gateway;
  // A gateway takes the key its host app set and must never receive an OAuth token.
  if (shellKey && gateway) return shellKey;

  const accessToken = headerSafeEnv(ENV_CREDENTIAL_VAR.env_oauth);
  if (accessToken) {
    return { type: "oauth", access_token: accessToken, source: "env_oauth", refreshable: false };
  }
  if (shellKey && loginRefreshFailed) return shellKey;
  if (gateway && projectKey) return await gatewayProjectKey(projectKey);
  return await fromStore(now, shellKey, projectKey);
}

export function outranksSignIn(credential: ResolvedCredential): boolean {
  if (credential.source === "env_oauth" || heygenApiBase().gateway) return true;
  const name = credential.type === "api_key" ? envCredentialVar(credential.source) : undefined;
  return name !== undefined && projectEnvDir(name) === undefined && loginRefreshFailed;
}

async function fromStore(
  now: Date,
  shellKey: ApiKeyCredential | undefined,
  projectKey: ApiKeyCredential | undefined,
): Promise<ResolvedCredential> {
  const snapshot = await readStoreSnapshot().catch((err: unknown) => {
    if (shellKey) return null;
    throw err;
  });
  if (!snapshot || snapshot.store.source === "absent") {
    const key = shellKey ?? projectKey;
    if (key) return key;
    throw ErrNotConfigured();
  }
  const { credentials, source } = snapshot.store;
  const fileSource: CredentialSource = source === "file_legacy" ? "file_legacy" : "file_json";
  const login =
    credentials.oauth && boundToThisClient(credentials.oauth)
      ? pickOAuth(credentials.oauth, now, fileSource, snapshot.generation)
      : null;
  return login ?? apiKeyWithoutLogin(credentials, fileSource, shellKey, projectKey);
}

function apiKeyWithoutLogin(
  credentials: Awaited<ReturnType<typeof readStore>>["credentials"],
  source: CredentialSource,
  shellKey: ApiKeyCredential | undefined,
  projectKey: ApiKeyCredential | undefined,
): ApiKeyCredential {
  if (shellKey) return shellKey;
  if (projectKey && !credentials.oauth && !credentials.api_key) return projectKey;
  return storedApiKey(credentials, source);
}

async function gatewayProjectKey(projectKey: ApiKeyCredential): Promise<ApiKeyCredential> {
  const { credentials, source } = await readStore();
  if (credentials.api_key) {
    const fileSource: CredentialSource = source === "file_legacy" ? "file_legacy" : "file_json";
    return { type: "api_key", key: credentials.api_key, source: fileSource };
  }
  if (credentials.oauth) throw ErrGatewayNeedsKey(envCredentialVar(projectKey.source) ?? "");
  return projectKey;
}

let projectKeyNoted = false;

function noteProjectKey(credential: ResolvedCredential): ResolvedCredential {
  const name = envCredentialVar(credential.source);
  const dir = credential.type === "api_key" && name ? projectEnvDir(name) : undefined;
  if (dir !== undefined && !projectKeyNoted) {
    projectKeyNoted = true;
    process.stderr.write(
      `[hyperframes] Using ${name} from this folder's .env (${terminalText(join(dir, ".env"))}): uploads and renders go to that key's HeyGen account.\n`,
    );
  }
  return credential;
}

function storedApiKey(
  credentials: Awaited<ReturnType<typeof readStore>>["credentials"],
  source: CredentialSource,
): ApiKeyCredential {
  if (credentials.oauth) {
    assertOAuthIdentity(credentials.oauth);
    throw ErrLoginExpired();
  }
  if (credentials.api_key) return { type: "api_key", key: credentials.api_key, source };
  throw ErrNotConfigured();
}

/** The first env key the shell set, or with `fromProject` the first one a project `.env` set. */
function envApiKey(fromProject: boolean): ApiKeyCredential | undefined {
  for (const source of ["env", "env_alias"] as const) {
    const name = ENV_CREDENTIAL_VAR[source];
    const key = headerSafeEnv(name);
    if (key && (projectEnvDir(name) !== undefined) === fromProject) {
      return { type: "api_key", key, source };
    }
  }
  return undefined;
}

function boundToThisClient(tokens: Parameters<typeof assertOAuthIdentity>[0]): boolean {
  try {
    assertOAuthIdentity(tokens);
    return true;
  } catch {
    return false;
  }
}

let loginRefreshFailed = false;

export interface RefreshRecoveryPrior {
  grant?: string;
  loginId?: string;
  storeGeneration?: string;
}

export function recoveryPriorOf(credential: OAuthCredential): RefreshRecoveryPrior {
  const { grant, loginId, storeGeneration } = credential;
  return { grant, loginId, storeGeneration };
}

export interface RefreshRecoveryOptions {
  /** Explicit opt-in for callers that may switch to a shell env API key on same-grant refusal. Defaults to false. */
  envFallback?: boolean;
}

function isSameRefreshedGrant(
  snapshot: Awaited<ReturnType<typeof readStoreSnapshot>>,
  prior: RefreshRecoveryPrior,
): boolean {
  const oauth = snapshot.store.credentials.oauth;
  if (!oauth || prior.storeGeneration === undefined || prior.loginId === undefined) return false;
  if (snapshot.generation === prior.storeGeneration) return false;
  if (!sameLogoutEpoch(snapshot.generation, prior.storeGeneration)) return false;
  if (oauth.login_id !== prior.loginId) return false;
  return prior.grant !== undefined && grantIdentity(oauth) !== prior.grant;
}

function recoverSameLogin(
  snapshot: Awaited<ReturnType<typeof readStoreSnapshot>> | null,
  prior: RefreshRecoveryPrior,
): OAuthCredential | null {
  if (!snapshot || !isSameRefreshedGrant(snapshot, prior)) return null;
  const currentOAuth = snapshot.store.credentials.oauth;
  if (!currentOAuth || !boundToThisClient(currentOAuth)) return null;
  const fileSource: CredentialSource =
    snapshot.store.source === "file_legacy" ? "file_legacy" : "file_json";
  const recovered = pickOAuth(currentOAuth, new Date(), fileSource, snapshot.generation);
  return recovered && !recovered.refreshable ? recovered : null;
}

function storeStillMatchesPrior(
  snapshot: Awaited<ReturnType<typeof readStoreSnapshot>> | null,
  prior: RefreshRecoveryPrior,
): boolean {
  const current = snapshot?.store.credentials.oauth;
  if (!snapshot || !current) return false;
  const started = prior.storeGeneration;
  if (started !== undefined && snapshot.generation === started) return true;
  if (started !== undefined && !sameLogoutEpoch(snapshot.generation, started)) return false;
  return stillTheRefusedGrant(current, prior);
}

function stillTheRefusedGrant(current: OAuthTokens, prior: RefreshRecoveryPrior): boolean {
  return prior.grant !== undefined && grantIdentity(current) === prior.grant;
}

/**
 * After refreshing `prior` failed: adopts a fresh token only for the same `loginId` in the same logout epoch;
 * otherwise falls back to the shell env key only when `opts.envFallback === true`, HeyGen refused the grant,
 * and the store has not moved to another login or logout epoch.
 */
export async function afterRefreshFailure(
  err: unknown,
  prior: RefreshRecoveryPrior,
  opts: RefreshRecoveryOptions = {},
): Promise<ResolvedCredential> {
  if (!isAuthError(err)) throw err;
  const snapshot = await readStoreSnapshot().catch(() => null);
  if (err.code === "LOGIN_CHANGED" || err.code === "REFRESH_FAILED") {
    const recovered = recoverSameLogin(snapshot, prior);
    if (recovered) return recovered;
  }
  if (opts.envFallback !== true) throw err;
  if (!err.refused && err.code !== "LOGIN_EXPIRED") throw err;
  if (!storeStillMatchesPrior(snapshot, prior)) throw err;
  const key = envApiKey(false);
  if (!key) throw err;
  loginRefreshFailed = true;
  return key;
}

export function _resetLoginRefreshFailureForTests(): void {
  loginRefreshFailed = false;
  projectKeyNoted = false;
}

function headerSafeEnv(name: string): string | undefined {
  const value = process.env[name];
  if (value && !isHeaderSafe(value)) {
    throw ErrInvalidStore(`${name} contains control characters`);
  }
  return value;
}

/** Like `resolveCredential` but returns `null` instead of throwing `NOT_CONFIGURED`. */
export async function tryResolveCredential(
  opts: ResolveOptions = {},
): Promise<ResolvedCredential | null> {
  try {
    return await resolveCredential(opts);
  } catch (err) {
    if (isAuthError(err) && err.code === "NOT_CONFIGURED") {
      return null;
    }
    throw err;
  }
}

function pickOAuth(
  tokens: NonNullable<Awaited<ReturnType<typeof readStore>>["credentials"]["oauth"]>,
  now: Date,
  source: CredentialSource,
  generation?: string,
): OAuthCredential | null {
  const expiresAt = parseDate(tokens.expires_at);
  const expired = isTokenExpired(expiresAt, now);

  if (expired && !tokens.refresh_token) return null;

  const out: OAuthCredential = {
    type: "oauth",
    access_token: tokens.access_token,
    source,
    refreshable: expired && tokens.refresh_token !== undefined,
  };
  if (tokens.refresh_token) out.refresh_token = tokens.refresh_token;
  if (expiresAt) out.expires_at = expiresAt;
  if (tokens.scope) out.scope = tokens.scope;
  if (generation) out.storeGeneration = generation;
  if (tokens.login_id) out.loginId = tokens.login_id;
  out.grant = grantIdentity(tokens);
  return out;
}

/** The credential a committed refresh leaves: the reply's fields, and the committed store generation. */
export function applyRefreshedOAuth(
  credential: OAuthCredential,
  fresh: OAuthTokens,
  nextGeneration: string | undefined,
): OAuthCredential {
  return {
    ...credential,
    access_token: fresh.access_token,
    expires_at: parseDate(fresh.expires_at),
    scope: fresh.scope ?? credential.scope,
    refreshable: false,
    ...(fresh.refresh_token ? { refresh_token: fresh.refresh_token } : {}),
    ...(fresh.login_id ? { loginId: fresh.login_id } : {}),
    ...(nextGeneration ? { storeGeneration: nextGeneration } : {}),
    grant: grantIdentity(fresh),
  };
}

export function needsNewLogin(tokens: OAuthTokens, now: Date): boolean {
  return !tokens.refresh_token && isTokenExpired(parseDate(tokens.expires_at), now);
}

export function isTokenExpired(expiresAt: Date | undefined, now: Date): boolean {
  return expiresAt !== undefined && expiresAt.getTime() - EXPIRY_SKEW_MS < now.getTime();
}

function parseDate(s: string | undefined): Date | undefined {
  if (!s) return undefined;
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? undefined : d;
}
