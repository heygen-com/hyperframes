import { terminalText } from "@hyperframes/core";
import { isUnattended } from "../../utils/attendedTerminal.js";
import { CliUsageError, failCommand } from "../../utils/commandResult.js";
/**
 * Keeping the API key still signs out the session and clears its display profile.
 * Env-only credentials (`HEYGEN_API_KEY`, `HYPERFRAMES_API_KEY`,
 * `HEYGEN_ACCESS_TOKEN`) can't be cleared by this command — we tell the user to unset them.
 */

import { defineCommand } from "../../utils/defineCommand.js";
import {
  ENV_CREDENTIAL_VAR,
  removeLogin,
  type OAuthTokens,
  configDir,
  credentialPath,
  revokeTokens,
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

    const removed = await removeLogin(keepApiKey);
    if (removed) await bestEffortRevoke(removed);

    if (keepApiKey) {
      console.log(c.success("✓ OAuth session removed. API key retained."));
      return;
    }
    console.log(c.success(`✓ Signed out. Removed ${terminalText(credentialPath())}.`));
  },
});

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

async function bestEffortRevoke(removed: OAuthTokens): Promise<void> {
  if (removed.refresh_token) {
    await revokeTokens(removed.refresh_token, { token_type_hint: "refresh_token", grant: removed });
  }
  await revokeTokens(removed.access_token, { token_type_hint: "access_token", grant: removed });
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
