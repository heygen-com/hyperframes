import { apiBaseUrl, AuthClient } from "../auth/client.js";
import { tokenEndpoint, oauthEnvironment } from "../auth/config.js";
import { AuthError, ErrLoginChanged } from "../auth/errors.js";
import { refreshTokens } from "../auth/oauth.js";
import { resolveCredential, type ResolvedCredential } from "../auth/resolver.js";
import { logoutEpochOf } from "../auth/store.js";

type ShareOAuth = Extract<ResolvedCredential, { type: "oauth" }>;

export function shareSite(): string {
  return oauthEnvironment() === "dev" ? "https://dev.hyperframes.dev" : "https://hyperframes.dev";
}

function storeSessionKey(credential: ShareOAuth): string {
  const epoch = credential.storeGeneration
    ? (logoutEpochOf(credential.storeGeneration) ?? credential.storeGeneration)
    : "";
  return JSON.stringify([credential.loginId ?? "", epoch]);
}

// A fenced refresh of a grant saved before login IDs existed backfills its ID: same login, new session key.
function isFencedNoIdGrant(credential: ShareOAuth): boolean {
  return credential.loginId === undefined && credential.storeGeneration !== undefined;
}

interface VerifiedAccount {
  token: string;
  owner: string;
  email: string | null;
}

async function resolveAccount(
  userClient: AuthClient,
  credential: ShareOAuth,
  cached: VerifiedAccount | undefined,
  verifyIdentity: boolean,
): Promise<VerifiedAccount> {
  if (cached && !verifyIdentity && cached.token === credential.access_token) return cached;
  const user = await userClient.getCurrentUser(credential);
  if (!user.username) throw loginRequired();
  return {
    token: credential.access_token,
    owner: user.username,
    email: user.email ?? null,
  };
}

function assertPinnedIdentity(
  pinIdentity: boolean,
  bound: string | undefined,
  boundSession: string | undefined,
  ownerKey: string,
  session: string,
  preRefreshSession: string | undefined,
): void {
  if (!pinIdentity || bound === undefined) return;
  const sessionAllowed =
    boundSession === session ||
    (preRefreshSession !== undefined && boundSession === preRefreshSession);
  if (bound !== ownerKey || !sessionAllowed) {
    throw ErrLoginChanged();
  }
}

export function createShareAccess(pinIdentity = true) {
  let bound: string | undefined;
  let boundSession: string | undefined;
  let identity: VerifiedAccount | undefined;
  const userClient = new AuthClient();
  const access = async (refused?: string, verifyIdentity = false) => {
    const { credential, preRefreshSession } = await shareCredential(
      refused,
      pinIdentity ? boundSession : undefined,
    );
    const account = await resolveAccount(userClient, credential, identity, verifyIdentity);
    const session = storeSessionKey(credential);
    const ownerKey = JSON.stringify([account.owner, new URL(tokenEndpoint()).origin, apiBaseUrl()]);
    assertPinnedIdentity(pinIdentity, bound, boundSession, ownerKey, session, preRefreshSession);
    bound = ownerKey;
    boundSession = session;
    identity = account;
    return {
      token: credential.access_token,
      heygen: new URL(tokenEndpoint()).origin,
      heygenApi: apiBaseUrl(),
      owner: account.owner,
    };
  };
  return {
    access,
    signedInEmail: async () => {
      await access();
      return identity?.email ?? null;
    },
  };
}

function loginRequired(): AuthError {
  return new AuthError(
    "UNAUTHENTICATED",
    "Sharing requires a signed-in HeyGen account.",
    "Run hyperframes auth login. API keys cannot own shared projects.",
  );
}

async function refreshShareOAuth(credential: ShareOAuth): Promise<ShareOAuth> {
  if (!credential.refresh_token) throw loginRequired();
  let nextGen = credential.storeGeneration;
  const fresh = credential.storeGeneration
    ? await refreshTokens(credential.refresh_token, {
        expectedGeneration: credential.storeGeneration,
        expectedAccessToken: credential.access_token,
        expectedLoginId: credential.loginId,
        onPersisted: (gen) => {
          nextGen = gen;
        },
      })
    : await refreshTokens(credential.refresh_token);
  if (!fresh?.access_token) throw loginRequired();
  return {
    ...credential,
    access_token: fresh.access_token,
    refresh_token: fresh.refresh_token ?? credential.refresh_token,
    expires_at: fresh.expires_at ? new Date(fresh.expires_at) : undefined,
    loginId: fresh.login_id ?? credential.loginId,
    storeGeneration: nextGen,
    refreshable: false,
  };
}

async function shareCredential(
  refused?: string,
  expectedSession?: string,
): Promise<{ credential: ShareOAuth; preRefreshSession?: string }> {
  const initial = await resolveCredential();
  if (initial.type !== "oauth") throw loginRequired();
  const initialSession = storeSessionKey(initial);
  if (expectedSession !== undefined && initialSession !== expectedSession) {
    throw ErrLoginChanged();
  }
  let credential = initial;
  let preRefreshSession: string | undefined;
  if (credential.refreshable || credential.access_token === refused) {
    const noIdGrant = isFencedNoIdGrant(credential);
    credential = await refreshShareOAuth(credential);
    if (noIdGrant) preRefreshSession = initialSession;
  }
  if (credential.access_token === refused) throw loginRequired();
  return { credential, preRefreshSession };
}
