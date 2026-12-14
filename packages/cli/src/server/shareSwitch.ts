import { reviewClient } from "@hyperframes/share";
import { apiBaseUrl } from "../auth/client.js";
import { tokenEndpoint } from "../auth/config.js";
import { CliUsageError } from "../utils/commandResult.js";

const WHY = {
  environment:
    "Sharing still uses another workspace: a key or token set for this Studio comes before a sign-in here.",
  other: "That sign-in was for another workspace, so nothing changed.",
  moved:
    "Another sign-in changed the workspace during the switch. Check the workspace and try again.",
};

export const switchRefused = (why: keyof typeof WHY) =>
  new CliUsageError(WHY[why], { code: "workspace_not_switched" });

/**
 * Signs in to `space`, saving the new login only once its token is bound to that workspace.
 * Resolves to a check that the saved login is still the one in effect.
 */
export async function signInToWorkspace(
  space: string,
  timeoutMs = 300_000,
): Promise<() => Promise<boolean>> {
  const { resolveCredential } = await import("../auth/resolver.js");
  const used = await resolveCredential().catch(() => null);
  if (used && !used.source.startsWith("file")) throw switchRefused("environment");
  const oauth = await import("../auth/oauth.js");
  const { tokens, user } = await oauth.startAuthorizationCodeFlow({
    timeoutMs,
    workspaceHint: space,
    persist: false,
  });
  try {
    const client = reviewClient({
      access: async () => ({
        token: tokens.access_token,
        heygen: new URL(tokenEndpoint()).origin,
        heygenApi: apiBaseUrl(),
        owner: user.username ?? "",
      }),
    });
    const bound = (await client.spaces()).find((item) => item.bound)?.space_id;
    if (bound !== space) throw switchRefused("other");
    await oauth.persistVerifiedOAuthSession(tokens, oauth.toStoredUserInfo(user));
    return async () => {
      const used = await resolveCredential().catch(() => null);
      return used?.type === "oauth" && used.access_token === tokens.access_token;
    };
  } catch (error) {
    await oauth.revokeTokens(tokens.access_token, { token_type_hint: "access_token" });
    if (tokens.refresh_token)
      await oauth.revokeTokens(tokens.refresh_token, { token_type_hint: "refresh_token" });
    throw error;
  }
}
