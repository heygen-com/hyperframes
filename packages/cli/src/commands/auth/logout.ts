import { terminalText } from "@hyperframes/core";
import { isUnattended } from "../../utils/attendedTerminal.js";
import { CliUsageError, failCommand } from "../../utils/commandResult.js";
/**
 * `hyperframes auth logout` — clear saved credentials. With
 * `--keep-api-key`, only the OAuth block is cleared (no-op for
 * API-key-only stores).
 *
 * Env-only credentials (`HEYGEN_API_KEY`, `HYPERFRAMES_API_KEY`,
 * `HEYGEN_ACCESS_TOKEN`) can't be cleared by this command — we tell the user to unset them.
 */

import { defineCommand } from "../../utils/defineCommand.js";
import {
  ENV_CREDENTIAL_VAR,
  ErrInvalidStore,
  clearOAuth,
  clearUnreadableStore,
  configDir,
  credentialPath,
  hasPreservedUnknownData,
  isAuthError,
  pinOAuthLoginId,
  revokeTokens,
  sameLogoutEpoch,
  sameOAuthSession,
  updateStore,
  type Credentials,
  type LogoutSnapshot,
  type OAuthTokens,
  type ReadResult,
  type StoreFence,
} from "../../auth/index.js";
import { c } from "../../ui/colors.js";

export default defineCommand({
  meta: { name: "logout", description: "Remove the stored HeyGen credential" },
  args: {
    "keep-api-key": {
      type: "boolean",
      description: "Only clear the OAuth session; preserve the API key.",
      default: false,
    },
    yes: {
      type: "boolean",
      description: "Skip the confirmation prompt.",
      default: false,
    },
  },
  async run({ args }) {
    warnIfEnvCredentialActive();
    const keepApiKey = Boolean(args["keep-api-key"]);

    if (!(await ensureConfirmed(Boolean(args.yes), keepApiKey))) {
      console.log("Aborted.");
      failCommand();
    }

    const snapshot = await runLogoutWrite(() => pinOAuthLoginId());
    if (keepApiKey && snapshot.kind !== "readable") {
      throw ErrInvalidStore(
        `unable to retain API key from unreadable or corrupt ${credentialPath()}`,
      );
    }
    const targetOAuth = snapshot.kind === "readable" ? snapshot.store.credentials.oauth : undefined;
    const revoked = await bestEffortRevoke(targetOAuth);

    if (keepApiKey && snapshot.kind === "readable") {
      let removedOAuth: OAuthTokens | undefined;
      const result = await clearOAuth(credentialPath(), targetOAuth, {
        expected: snapshot.generation,
        onRemoved: (oauth) => {
          removedOAuth = oauth;
        },
      });
      if (result === "login_changed") reportLoginChanged();
      const confirmed = await bestEffortRevokeRotated(targetOAuth, removedOAuth, revoked);
      console.log(c.success("✓ OAuth session removed. API key retained."));
      noteUnconfirmedRevoke(confirmed);
      return;
    }
    const { keptConcurrentApiKey, removedOAuth } = await clearAllAfterRevoke(snapshot, targetOAuth);
    const confirmed = await bestEffortRevokeRotated(targetOAuth, removedOAuth, revoked);
    if (keptConcurrentApiKey) {
      console.log(
        c.success(
          "✓ OAuth session removed. Kept the API key, since it may have been saved while " +
            "signing out; run this again to remove it.",
        ),
      );
      noteUnconfirmedRevoke(confirmed);
      return;
    }
    console.log(
      c.success(`✓ Signed out. Cleared saved credentials in ${terminalText(credentialPath())}.`),
    );
    noteUnconfirmedRevoke(confirmed);
  },
});

function dropOAuth(credentials: Credentials): Credentials | null {
  const next: Credentials = { ...credentials };
  delete next.oauth;
  if (!next.api_key && !hasPreservedUnknownData(next)) return null;
  return next;
}

function reportLoginChanged(): never {
  console.error(
    c.error("A sign-in finished while signing out, so it was kept. Run this again to sign it out."),
  );
  failCommand();
}

async function runLogoutWrite<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (isAuthError(err) && err.code === "LOGIN_CHANGED") reportLoginChanged();
    throw err;
  }
}

function isNewOrAmbiguousApiKey(
  current: ReadResult,
  currentGen: string,
  snapshot: Extract<LogoutSnapshot, { kind: "readable" }>,
): boolean {
  const key = current.credentials.api_key;
  if (key === undefined) return false;
  if (key !== snapshot.baselineApiKey) return true;
  if (currentGen === snapshot.baselineKeyGen) return false;
  if (snapshot.baselineApiKeyId !== undefined) {
    return current.credentials.api_key_id !== snapshot.baselineApiKeyId;
  }
  return true;
}

function buildFullLogoutFence(expected: string, targetOAuth: OAuthTokens | undefined): StoreFence {
  return {
    expected,
    allowIf: async (read, currentGen) => {
      if (!sameLogoutEpoch(currentGen, expected)) return false;
      if (!targetOAuth) return false;
      let current: ReadResult;
      try {
        current = await read();
      } catch {
        return false;
      }
      return (
        current.credentials.oauth !== undefined &&
        sameOAuthSession(current.credentials.oauth, targetOAuth)
      );
    },
  };
}

async function clearAllAfterRevoke(
  snapshot: LogoutSnapshot,
  targetOAuth: OAuthTokens | undefined,
): Promise<{ keptConcurrentApiKey: boolean; removedOAuth?: OAuthTokens }> {
  if (snapshot.kind === "unreadable") {
    await runLogoutWrite(() => clearUnreadableStore());
    return { keptConcurrentApiKey: false };
  }
  if (snapshot.kind === "corrupt") {
    await runLogoutWrite(() =>
      updateStore(snapshot.generation, async () => null, undefined, { bumpLogoutEpoch: true }),
    );
    return { keptConcurrentApiKey: false };
  }
  const fence = buildFullLogoutFence(snapshot.generation, targetOAuth);
  let keptConcurrentApiKey = false;
  let removedOAuth: OAuthTokens | undefined;
  await runLogoutWrite(() =>
    updateStore(
      fence,
      async (read, currentGen) => {
        const current = await read();
        if (current.credentials.oauth) removedOAuth = current.credentials.oauth;
        if (current.source === "absent" || !isNewOrAmbiguousApiKey(current, currentGen, snapshot)) {
          return null;
        }
        keptConcurrentApiKey = true;
        return current.credentials.oauth ? dropOAuth(current.credentials) : current.credentials;
      },
      undefined,
      { bumpLogoutEpoch: true },
    ),
  );
  return { keptConcurrentApiKey, removedOAuth };
}

function changedToken(next: string | undefined, prev: string | undefined): string | undefined {
  return next && next !== prev ? next : undefined;
}

async function bestEffortRevokeRotated(
  alreadyRevoked: OAuthTokens | undefined,
  removed: OAuthTokens | undefined,
  revoked: boolean,
): Promise<boolean> {
  if (!removed) return revoked;
  const extraRefresh = changedToken(removed.refresh_token, alreadyRevoked?.refresh_token);
  const extraAccess = changedToken(removed.access_token, alreadyRevoked?.access_token);
  if (!extraRefresh && !extraAccess) return revoked;
  const rotated = await bestEffortRevoke({
    access_token: extraAccess ?? "",
    refresh_token: extraRefresh,
    client_id: removed.client_id,
    token_endpoint: removed.token_endpoint,
  });
  return revoked && rotated;
}

function warnIfEnvCredentialActive(): void {
  const active = Object.values(ENV_CREDENTIAL_VAR).filter((name) => process.env[name]);
  if (active.length > 0) {
    console.log(
      c.warn(`An env-var credential is active. Unset ${active.join(" / ")} to remove it.`),
    );
  }
}

async function ensureConfirmed(yes: boolean, keepApiKey: boolean): Promise<boolean> {
  if (yes) return true;
  if (isUnattended())
    throw new CliUsageError(
      "Signing out requires confirmation. Run hyperframes auth logout --yes to sign out without a prompt.",
    );
  const prompt = keepApiKey
    ? `This will sign out of any active OAuth session on this machine (~/.hyperframes lives at ${configDir()}). Continue? [y/N] `
    : `This will sign out of HeyGen on this machine (~/.hyperframes lives at ${configDir()}). Continue? [y/N] `;
  return confirmInteractive(prompt);
}

// Printed only after the local clear returned, so it never claims a clear that did not happen.
function noteUnconfirmedRevoke(revoked: boolean): void {
  if (!revoked) {
    console.error(
      c.dim("Note: revoking the session was not confirmed; local credentials were cleared."),
    );
  }
}

/** True when every saved token's revoke answered 2xx, or there was nothing to revoke. */
async function bestEffortRevoke(oauth: OAuthTokens | undefined): Promise<boolean> {
  if (!oauth) return true;
  try {
    const { access_token, refresh_token, client_id, token_endpoint } = oauth;
    const identity = { client_id, token_endpoint };
    const refreshed =
      !refresh_token ||
      (await revokeTokens(refresh_token, { token_type_hint: "refresh_token", oauth: identity }));
    const accessed =
      !access_token ||
      (await revokeTokens(access_token, { token_type_hint: "access_token", oauth: identity }));
    return refreshed && accessed;
  } catch {
    /* Best-effort — never block local wipe on a network/IdP issue. */
    return false;
  }
}

async function confirmInteractive(prompt: string): Promise<boolean> {
  if (!process.stdin.isTTY) return false;
  const { createInterface } = await import("node:readline");
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const answer = await new Promise<string>((resolve) => {
    rl.question(prompt, (line) => resolve(line));
  });
  rl.close();
  return /^y(es)?$/i.test(answer.trim());
}
