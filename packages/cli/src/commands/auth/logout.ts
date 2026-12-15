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
  configDir,
  credentialPath,
  deleteStore,
  hasPreservedUnknownData,
  isAuthError,
  readStoreSnapshotOrCorrupt,
  revokeTokens,
  updateStore,
  type Credentials,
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
    const { started, signedIn } = await snapshotLogoutTarget();
    const keepApiKey = Boolean(args["keep-api-key"]);

    if (!(await ensureConfirmed(Boolean(args.yes), keepApiKey))) {
      console.log("Aborted.");
      failCommand();
    }

    // Best-effort revoke before we wipe local state. RFC 7009 says
    // success is empty 200 — we ignore failure either way.
    await bestEffortRevoke(signedIn);
    const { keptConcurrentApiKey } = await wipeStoredCredentials(started, signedIn, keepApiKey);
    if (keepApiKey) {
      console.log(c.success("✓ OAuth session removed. API key retained."));
      return;
    }
    if (keptConcurrentApiKey) {
      console.log(c.success("✓ OAuth session removed. A newly saved API key was kept."));
      return;
    }
    console.log(
      c.success(`✓ Signed out. Cleared saved credentials in ${terminalText(credentialPath())}.`),
    );
  },
});

async function snapshotLogoutTarget(): Promise<{
  started: string | null;
  signedIn: ReadResult | null;
}> {
  try {
    const { generation, store } = await readStoreSnapshotOrCorrupt();
    return { started: generation, signedIn: store };
  } catch (err) {
    if (isAuthError(err) && err.code === "INVALID_STORE") return { started: null, signedIn: null };
    throw err;
  }
}

function sameRevokedOAuth(
  current: OAuthTokens | undefined,
  prior: OAuthTokens | undefined,
): boolean {
  if (!current || !prior) return false;
  if (prior.login_id && current.login_id) return current.login_id === prior.login_id;
  return (
    current.access_token === prior.access_token &&
    current.refresh_token === prior.refresh_token &&
    current.client_id === prior.client_id &&
    current.token_endpoint === prior.token_endpoint
  );
}

function logoutFence(started: string, signedIn: ReadResult | null): StoreFence {
  const priorOAuth = signedIn?.credentials.oauth;
  if (!priorOAuth) return started;
  return {
    expected: started,
    allowIf: async (read) => {
      try {
        return sameRevokedOAuth((await read()).credentials.oauth, priorOAuth);
      } catch {
        return false;
      }
    },
  };
}

function dropOAuth(credentials: Credentials): Credentials | null {
  const next: Credentials = { ...credentials };
  delete next.oauth;
  if (!next.api_key && !hasPreservedUnknownData(next)) return null;
  return next;
}

function hasConcurrentApiKey(
  credentials: Credentials,
  signedIn: ReadResult | null,
  keepApiKey: boolean,
): boolean {
  return (
    !keepApiKey &&
    credentials.api_key !== undefined &&
    credentials.api_key !== signedIn?.credentials.api_key
  );
}

function nextCredentialsAfterLogout(
  current: ReadResult,
  signedIn: ReadResult | null,
  keepApiKey: boolean,
): { next: Credentials | null | undefined; keptConcurrentApiKey: boolean } {
  if (current.source === "absent") {
    return { next: keepApiKey ? undefined : null, keptConcurrentApiKey: false };
  }
  const concurrentApiKey = hasConcurrentApiKey(current.credentials, signedIn, keepApiKey);
  if (!keepApiKey && !concurrentApiKey) return { next: null, keptConcurrentApiKey: false };
  const next = current.credentials.oauth ? dropOAuth(current.credentials) : undefined;
  return { next, keptConcurrentApiKey: concurrentApiKey };
}

async function wipeStoredCredentials(
  started: string | null,
  signedIn: ReadResult | null,
  keepApiKey: boolean,
): Promise<{ keptConcurrentApiKey: boolean }> {
  if (started === null) {
    if (!keepApiKey) await deleteStore();
    return { keptConcurrentApiKey: false };
  }
  const fence = logoutFence(started, signedIn);
  let keptConcurrentApiKey = false;
  try {
    await updateStore(fence, async (read) => {
      if (!keepApiKey && !signedIn) return null;
      const decision = nextCredentialsAfterLogout(await read(), signedIn, keepApiKey);
      keptConcurrentApiKey = decision.keptConcurrentApiKey;
      return decision.next;
    });
  } catch (err) {
    if (!isAuthError(err) || err.code !== "LOGIN_CHANGED") throw err;
    console.error(
      c.error(
        "A sign-in finished while signing out, so it was kept. Run this again to sign it out.",
      ),
    );
    failCommand();
  }
  return { keptConcurrentApiKey };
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

async function bestEffortRevoke(signedIn: ReadResult | null): Promise<void> {
  const oauth = signedIn?.credentials.oauth;
  if (!oauth) return;
  try {
    const { access_token, refresh_token } = oauth;
    if (refresh_token) {
      await revokeTokens(refresh_token, { token_type_hint: "refresh_token" });
    }
    if (access_token) {
      await revokeTokens(access_token, { token_type_hint: "access_token" });
    }
  } catch {
    /* Best-effort — never block local wipe on a network/IdP issue. */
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
