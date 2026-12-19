import { reviewClient } from "@hyperframes/share";
import { apiBaseUrl } from "../auth/client.js";
import { tokenEndpoint } from "../auth/config.js";
import { AuthError } from "../auth/errors.js";
import { CliUsageError } from "../utils/commandResult.js";
import { shareSessionKey } from "./shareSessions.js";

const WHY = {
  environment:
    "Sharing still uses another workspace: a token or gateway set for this Studio comes before a sign-in here.",
  other: "That sign-in was for another workspace, so nothing changed.",
  moved:
    "Another sign-in changed the workspace during the switch. Check the workspace and try again.",
};

export const switchRefused = (why: keyof typeof WHY) =>
  new CliUsageError(WHY[why], { code: "workspace_not_switched" });

export type Switched = {
  /** The sharing identity of the saved login, known without another read. */
  owner: string;
  /** True while the saved login, refreshed or not, is still the one in effect. */
  current: () => Promise<boolean>;
};

/** Signs in to `space` and saves the login only if it is bound there and no other sign-in or sign-out came first. */
export async function signInToWorkspace(space: string, timeoutMs = 300_000): Promise<Switched> {
  const { outranksSignIn, resolveCredential } = await import("../auth/resolver.js");
  const used = await resolveCredential().catch(() => null);
  if (used && outranksSignIn(used)) throw switchRefused("environment");
  const { readStoreSnapshotOrCorrupt } = await import("../auth/store.js");
  const oauth = await import("../auth/oauth.js");
  const { generation: started, store } = await readStoreSnapshotOrCorrupt();
  const priorOAuth = store?.credentials.oauth;
  const issuer = oauth.captureIssuer();
  const { tokens, user } = await oauth.startAuthorizationCodeFlow({
    timeoutMs,
    workspaceHint: space,
    persist: false,
    issuer,
  });
  const access = {
    token: tokens.access_token,
    heygen: new URL(tokenEndpoint()).origin,
    heygenApi: apiBaseUrl(),
    owner: user.username ?? "",
  };
  let loginId: string;
  try {
    const bound = (await reviewClient({ access: async () => access }).spaces()).find(
      (item) => item.bound,
    )?.space_id;
    if (bound !== space) throw switchRefused("other");
    loginId = await oauth.persistVerifiedOAuthSession(
      tokens,
      oauth.toStoredUserInfo(user),
      started,
      {
        issuer,
        ...(priorOAuth ? { priorOAuth } : {}),
      },
    );
  } catch (error) {
    const moved = error instanceof AuthError && error.code === "LOGIN_CHANGED";
    throw oauth.withDiscarded(
      moved ? switchRefused("moved") : error,
      await oauth.discardIssuedGrant(tokens, issuer),
    );
  }
  return {
    owner: shareSessionKey(access),
    current: async () => {
      const now = await resolveCredential().catch(() => null);
      return now?.type === "oauth" && now.loginId === loginId;
    },
  };
}
