import { apiBaseUrl, AuthClient } from "../auth/client.js";
import { tokenEndpoint, oauthEnvironment } from "../auth/config.js";
import { AuthError, ErrLoginChanged } from "../auth/errors.js";
import { refreshTokens } from "../auth/oauth.js";
import {
  applyRefreshedOAuth,
  resolveCredential,
  type ResolvedCredential,
} from "../auth/resolver.js";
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

interface CommittedBackfill {
  from: string;
  to: string;
}

function sessionAccepted(
  boundSession: string | undefined,
  session: string,
  backfill: CommittedBackfill | undefined,
): boolean {
  if (boundSession === undefined || boundSession === session) return true;
  return backfill !== undefined && boundSession === backfill.from && session === backfill.to;
}

export function createShareAccess(pinIdentity = true) {
  let bound: string | undefined;
  let boundSession: string | undefined;
  let backfill: CommittedBackfill | undefined;
  let identity: VerifiedAccount | undefined;
  const userClient = new AuthClient();
  const accepts = (session: string) =>
    !pinIdentity || sessionAccepted(boundSession, session, backfill);
  const recordBackfill = (committed: CommittedBackfill) => {
    if (pinIdentity && boundSession === committed.from) backfill = committed;
  };
  const bindOnce = async (refused?: string, verifyIdentity = false) => {
    const credential = await shareCredential(refused, accepts, recordBackfill);
    const account = await resolveAccount(userClient, credential, identity, verifyIdentity);
    const session = storeSessionKey(credential);
    const ownerKey = JSON.stringify([account.owner, new URL(tokenEndpoint()).origin, apiBaseUrl()]);
    if (pinIdentity && bound !== undefined && (bound !== ownerKey || !accepts(session))) {
      throw ErrLoginChanged();
    }
    if (pinIdentity && !(await stillSaved(session))) throw ErrLoginChanged();
    bound = ownerKey;
    boundSession = session;
    backfill = undefined;
    identity = account;
    return {
      token: credential.access_token,
      heygen: new URL(tokenEndpoint()).origin,
      heygenApi: apiBaseUrl(),
      owner: account.owner,
    };
  };
  let queue: Promise<unknown> = Promise.resolve();
  const access = (refused?: string, verifyIdentity = false) => {
    const run = queue.then(() => bindOnce(refused, verifyIdentity));
    queue = run.catch(() => undefined);
    return run;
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
  return applyRefreshedOAuth(credential, fresh, nextGen);
}

async function shareCredential(
  refused: string | undefined,
  accepts: (session: string) => boolean,
  onBackfill: (committed: CommittedBackfill) => void,
): Promise<ShareOAuth> {
  const initial = await resolveCredential();
  if (initial.type !== "oauth") throw loginRequired();
  const initialSession = storeSessionKey(initial);
  if (!accepts(initialSession)) throw ErrLoginChanged();
  let credential = initial;
  if (credential.refreshable || credential.access_token === refused) {
    const noIdGrant = isFencedNoIdGrant(credential);
    credential = await refreshShareOAuth(credential);
    if (noIdGrant) onBackfill({ from: initialSession, to: storeSessionKey(credential) });
  }
  if (credential.access_token === refused) throw loginRequired();
  return credential;
}

async function stillSaved(session: string): Promise<boolean> {
  const now = await resolveCredential();
  return now.type === "oauth" && storeSessionKey(now) === session;
}
