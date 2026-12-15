import { apiBaseUrl, AuthClient } from "../auth/client.js";
import { tokenEndpoint, oauthEnvironment } from "../auth/config.js";
import { AuthError, ErrLoginChanged } from "../auth/errors.js";
import { refreshTokens } from "../auth/oauth.js";
import {
  applyRefreshedOAuth,
  resolveCredential,
  type ResolvedCredential,
} from "../auth/resolver.js";

type ShareOAuth = Extract<ResolvedCredential, { type: "oauth" }>;

export function shareSite(): string {
  return oauthEnvironment() === "dev" ? "https://dev.hyperframes.dev" : "https://hyperframes.dev";
}

export function createShareAccess(pinIdentity = true) {
  let bound: string | undefined;
  let identity: { token: string; owner: string; email: string | null } | undefined;
  const userClient = new AuthClient();
  const access = async (refused?: string, verifyIdentity = false) => {
    const credential = await shareCredential(refused);
    let account = identity;
    if (verifyIdentity || account?.token !== credential.access_token) {
      const user = await userClient.getCurrentUser(credential);
      if (!user.username) throw loginRequired();
      account = {
        token: credential.access_token,
        owner: user.username,
        email: user.email ?? null,
      };
    }
    const key = JSON.stringify([account.owner, new URL(tokenEndpoint()).origin, apiBaseUrl()]);
    if (pinIdentity && bound !== undefined && bound !== key) throw ErrLoginChanged();
    bound = key;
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
  return applyRefreshedOAuth(credential, fresh, nextGen);
}

async function shareCredential(refused?: string): Promise<ShareOAuth> {
  let credential = await resolveCredential();
  if (credential.type !== "oauth") throw loginRequired();
  if (credential.refreshable || credential.access_token === refused) {
    credential = await refreshShareOAuth(credential);
  }
  if (credential.access_token === refused) throw loginRequired();
  return credential;
}
