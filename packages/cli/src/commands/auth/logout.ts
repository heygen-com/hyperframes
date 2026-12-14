import { terminalText } from "@hyperframes/core";
import { isUnattended } from "../../utils/attendedTerminal.js";
import { CliUsageError, failCommand } from "../../utils/commandResult.js";
/**
 * `hyperframes auth logout` — remove the credential file. With
 * `--keep-api-key`, only the OAuth block is cleared (no-op for
 * API-key-only stores).
 *
 * Env-only credentials (`HEYGEN_API_KEY`, `HYPERFRAMES_API_KEY`,
 * `HEYGEN_ACCESS_TOKEN`) can't be cleared by this command — we tell the user to unset them.
 */

import { defineCommand } from "../../utils/defineCommand.js";
import {
  ENV_CREDENTIAL_VAR,
  clearOAuth,
  configDir,
  credentialPath,
  isAuthError,
  readStoreSnapshotOrCorrupt,
  revokeTokens,
  updateStore,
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
    await wipeStoredCredentials(started, signedIn, keepApiKey);
    if (keepApiKey) {
      console.log(c.success("✓ OAuth session removed. API key retained."));
      return;
    }
    console.log(c.success(`✓ Signed out. Removed ${terminalText(credentialPath())}.`));
  },
});

async function snapshotLogoutTarget(): Promise<{ started: string; signedIn: ReadResult | null }> {
  const { generation, store } = await readStoreSnapshotOrCorrupt();
  return { started: generation, signedIn: store };
}

function logoutFence(
  started: string,
  signedIn: ReadResult | null,
  keepApiKey: boolean,
): StoreFence {
  const revokedLoginId = signedIn?.credentials.oauth?.login_id;
  if (!revokedLoginId) return started;
  const priorApiKey = signedIn?.credentials.api_key;
  return {
    expected: started,
    allowIf: async (read) => {
      try {
        const { credentials } = await read();
        if (credentials.oauth?.login_id !== revokedLoginId) return false;
        return keepApiKey || credentials.api_key === priorApiKey;
      } catch {
        return false;
      }
    },
  };
}

async function wipeStoredCredentials(
  started: string,
  signedIn: ReadResult | null,
  keepApiKey: boolean,
): Promise<void> {
  const fence = logoutFence(started, signedIn, keepApiKey);
  try {
    if (keepApiKey) await clearOAuth(fence);
    else await updateStore(fence, async () => null);
  } catch (err) {
    if (!isAuthError(err) || err.code !== "LOGIN_CHANGED") throw err;
    console.error(
      c.error(
        "A sign-in finished while signing out, so it was kept. Run this again to sign it out.",
      ),
    );
    failCommand();
  }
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

// fallow-ignore-next-line complexity
async function bestEffortRevoke(signedIn: ReadResult | null): Promise<void> {
  try {
    const oauth = signedIn?.credentials.oauth;
    if (!oauth) return;
    const { access_token, refresh_token } = oauth;
    // Revoke the refresh_token first (per RFC 7009, that typically
    // invalidates all derived access tokens), but also revoke the
    // access_token explicitly to cover servers that don't cascade.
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
