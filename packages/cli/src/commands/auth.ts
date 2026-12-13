/**
 * `hyperframes auth` — credential management for HeyGen.
 *
 * Subverbs:
 *   - `login`   sign in via API key (OAuth coming next)
 *   - `status`  show the active credential + identity
 *   - `logout`  remove the stored credential
 *
 * Each subverb lives in `./auth/<name>.ts` and is dynamic-imported on
 * demand. Keeps cold-start fast and lets the auth library load only
 * when the user is doing auth work.
 */

import { defineCommand } from "../utils/defineCommand.js";
import type { Example } from "./_examples.js";
import { c } from "../ui/colors.js";

export const examples: Example[] = [
  ["Sign in via browser (OAuth)", "hyperframes auth login"],
  ["Sign in from SSH/headless terminal", "hyperframes auth login --device"],
  ["Save an API key (interactive)", "hyperframes auth login --api-key"],
  ["Save an API key from stdin", "echo $HEYGEN_API_KEY | hyperframes auth login --api-key"],
  ["Check who you're signed in as", "hyperframes auth status"],
  ["Force-refresh the OAuth access token", "hyperframes auth refresh"],
  ["Sign out", "hyperframes auth logout"],
];

const ENV_VARS: [string, string][] = [
  [
    "HEYGEN_API_KEY",
    "API key; used when no login is active (or it can't refresh), before a saved key. A project's .env key is used only when no login or key is saved and the shell sets none.",
  ],
  ["HYPERFRAMES_API_KEY", "Alias for HEYGEN_API_KEY."],
  ["HEYGEN_ACCESS_TOKEN", "OAuth token from a host app; used first, never refreshed or saved."],
  ["HEYGEN_API_URL", "Override the API base URL (default https://api.heygen.com)."],
  [
    "HEYGEN_API_BASE",
    "A host app's gateway; with HEYGEN_API_KEY set, every HeyGen call goes there with that key.",
  ],
  ["HYPERFRAMES_ENV", "prod (default) or dev; dev keeps credentials in a separate directory."],
  ["HYPERFRAMES_CONFIG_DIR", "Override the credentials directory (default ~/.hyperframes)."],
  ["HYPERFRAMES_OAUTH_CLIENT_ID", "Override the OAuth client_id (for dev/test)."],
  ["HYPERFRAMES_OAUTH_DEVICE_URL", "Override the RFC 8628 device endpoint (for dev/test)."],
];
const ENV_WIDTH = Math.max(...ENV_VARS.map(([name]) => name.length));

const HELP = `
${c.bold("hyperframes auth")} ${c.dim("<subcommand> [args]")}

Manage HyperFrames credentials. Credentials live in
${c.accent("~/.hyperframes/credentials")}, independently of heygen-cli.

${c.bold("SUBCOMMANDS:")}
  ${c.accent("login")}    ${c.dim("Sign in via browser, --device for SSH, or --api-key for a long-lived key.")}
  ${c.accent("status")}   ${c.dim("Show the active credential's source, type, and identity.")}
  ${c.accent("refresh")}  ${c.dim("Force-refresh the OAuth access token.")}
  ${c.accent("logout")}   ${c.dim("Remove the stored credential (--keep-api-key for OAuth-only).")}

${c.bold("ENV VARS:")}
${ENV_VARS.map(([name, what]) => `  ${c.accent(name.padEnd(ENV_WIDTH))} ${what}`).join("\n")}
`;

export default defineCommand({
  meta: { name: "auth", description: "Sign in to HeyGen and manage credentials" },
  subCommands: {
    login: () => import("./auth/login.js").then((m) => m.default),
    status: () => import("./auth/status.js").then((m) => m.default),
    logout: () => import("./auth/logout.js").then((m) => m.default),
    refresh: () => import("./auth/refresh.js").then((m) => m.default),
  },
  async run({ args }) {
    if (!args._?.[0]) console.log(HELP);
  },
});
