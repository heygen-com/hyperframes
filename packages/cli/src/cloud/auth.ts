/**
 * Bridge between the existing credential resolution chain (auth/) and the
 * generated cloud client (`_gen/client.ts`). Hands the client a
 * `getAuthHeaders()` callback that resolves credentials fresh on every
 * request — so OAuth refreshes that happen between calls (e.g. during a
 * long poll loop) are picked up automatically the next time the callback
 * fires.
 *
 * Why this lives in `cloud/` instead of extending `auth/client.ts`: the
 * auth client is scoped to `/v3/users/me` (the credential-verification
 * endpoint) and we want the cloud client to be a standalone surface. The
 * shared primitives (`buildAuthHeaders`, `resolveCredential`) are pulled
 * in here without coupling the two clients.
 */

import { apiBaseUrl, buildAuthHeaders } from "../auth/client.js";
import { ErrLoginExpired } from "../auth/errors.js";
import { refreshTokens } from "../auth/oauth.js";
import {
  afterRefreshFailure,
  resolveCredential,
  type RefreshRecoveryPrior,
  type ResolvedCredential,
} from "../auth/resolver.js";
import type { OAuthTokens } from "../auth/store.js";

export interface RefreshIfNeededOptions {
  /** Explicit opt-in: allow falling back to a shell env API key on same-grant refusal. Defaults to false. */
  envFallback?: boolean;
}

/** Resolve and refresh the cloud credential in one snapshot (explicitly opting into env-key fallback by default). */
export async function resolveCloudCredential(
  opts: RefreshIfNeededOptions = { envFallback: true },
): Promise<ResolvedCredential> {
  const credential = await resolveCredential();
  return await refreshIfNeeded(credential, opts);
}

/**
 * Build the cloud client's `getAuthHeaders` callback. Each invocation
 * re-resolves credentials so refreshes that happened since the last call
 * are picked up. When the OAuth access token is past expiry AND a
 * refresh_token is present, the token endpoint is hit before headers
 * are returned.
 */
export async function resolveCloudAuthHeaders(
  opts: RefreshIfNeededOptions = { envFallback: true },
): Promise<Record<string, string>> {
  return buildAuthHeaders(await resolveCloudCredential(opts));
}

/**
 * Return the base URL the cloud client (and the v3 media routes) should hit: `auth/client.ts:heygenApiBase`, the
 * same answer the credential resolver reads, so a host app's key only goes to its gateway (`HEYGEN_API_BASE`).
 */
export function resolveCloudBaseUrl(): string {
  return apiBaseUrl();
}

function priorOf(credential: Extract<ResolvedCredential, { type: "oauth" }>): RefreshRecoveryPrior {
  return {
    accessToken: credential.access_token,
    refreshToken: credential.refresh_token,
    loginId: credential.loginId,
    storeGeneration: credential.storeGeneration,
  };
}

function applyRefreshedOAuth(
  credential: Extract<ResolvedCredential, { type: "oauth" }>,
  fresh: OAuthTokens,
  nextGeneration: string | undefined,
): ResolvedCredential {
  return {
    ...credential,
    access_token: fresh.access_token,
    expires_at: parseDateOrUndef(fresh.expires_at),
    refreshable: false,
    ...(fresh.refresh_token ? { refresh_token: fresh.refresh_token } : {}),
    ...(fresh.login_id ? { loginId: fresh.login_id } : {}),
    ...(nextGeneration ? { storeGeneration: nextGeneration } : {}),
  };
}

async function refreshOAuthCredential(
  credential: Extract<ResolvedCredential, { type: "oauth" }>,
  opts: RefreshIfNeededOptions,
): Promise<ResolvedCredential> {
  let nextGeneration = credential.storeGeneration;
  try {
    if (!credential.refresh_token) throw ErrLoginExpired();
    const fresh = credential.storeGeneration
      ? await refreshTokens(credential.refresh_token, {
          expectedGeneration: credential.storeGeneration,
          expectedAccessToken: credential.access_token,
          expectedLoginId: credential.loginId,
          onPersisted: (gen) => {
            nextGeneration = gen;
          },
        })
      : await refreshTokens(credential.refresh_token);
    return applyRefreshedOAuth(credential, fresh, nextGeneration);
  } catch (err) {
    return await afterRefreshFailure(err, priorOf(credential), {
      envFallback: opts.envFallback === true,
    });
  }
}

export async function refreshIfNeeded(
  credential: ResolvedCredential,
  opts: RefreshIfNeededOptions = {},
): Promise<ResolvedCredential> {
  if (credential.type !== "oauth") return credential;
  if (!credential.refreshable || !credential.refresh_token) return credential;
  return await refreshOAuthCredential(credential, opts);
}

function parseDateOrUndef(value: string | undefined): Date | undefined {
  if (!value) return undefined;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? undefined : d;
}

/**
 * Force-refresh `prior` (or the current stored OAuth login) regardless of locally-known expiry.
 * Returns the refreshed credential for the same login (or env API key only when `opts.envFallback === true`),
 * or `null` when the credential is not a refreshable stored OAuth login.
 */
export async function forceRefreshCredentials(
  prior?: ResolvedCredential,
  opts: RefreshIfNeededOptions = {},
): Promise<ResolvedCredential | null> {
  const credential = prior ?? (await resolveCredential());
  if (credential.type !== "oauth" || credential.source === "env_oauth") return null;
  return await refreshOAuthCredential(credential, opts);
}
