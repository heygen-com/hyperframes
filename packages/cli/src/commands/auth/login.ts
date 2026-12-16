import { failCommand, failUsage, requestCliExit } from "../../utils/commandResult.js";
import {
  isCI,
  isManagedCloudSandbox,
  isRemoteOrHeadless,
  isUnattended,
} from "../../utils/attendedTerminal.js";
/**
 * `hyperframes auth login` — sign in to HeyGen.
 *
 * Default: OAuth 2.0 + PKCE via a loopback callback. The CLI opens
 * the user's browser, captures the authorization code on an
 * ephemeral 127.0.0.1 port, exchanges it for tokens, and persists
 * them to `~/.hyperframes/credentials`.
 *
 * `--api-key`: opts into the legacy long-lived API-key path.
 *
 * Write semantics:
 *   - Snapshot existing credentials first; merge so a new OAuth session
 *     preserves an existing API key (and vice versa).
 *   - Sanity-check that the input is non-empty and header-safe (no
 *     CR/LF) before touching disk. The backend's `/v3/users/me` is the
 *     source of truth for whether the key is actually valid — we do
 *     NOT shape-check the prefix (real keys come in multiple formats:
 *     `sk_V2_…`, `hg_…`, partner keys, etc.).
 *   - Verify via `GET /v3/users/me`. On 401, roll back to the previous
 *     state. Network/5xx errors keep the new credential in place per
 *     the transient-blip rationale.
 */

import { defineCommand } from "../../utils/defineCommand.js";
import { stdin as input } from "node:process";
import {
  AuthClient,
  assertOAuthConfiguredOrExit,
  clearUserInfo,
  deleteStore,
  hasPreservedUnknownData,
  isAuthError,
  isHeaderSafe,
  isUserInfoEmpty,
  readStore,
  revokeTokens,
  saveUserInfo,
  persistVerifiedOAuthSession,
  startAuthorizationCodeFlow,
  clearPendingDeviceLogin,
  issueDeviceAuthorization,
  pollIssuedDeviceAuthorization,
  readPendingDeviceLogin,
  savePendingDeviceLogin,
  startDeviceAuthorizationFlow,
  toStoredUserInfo,
  userDisplayName,
  writeStore,
  type Credentials,
  type IssuedDeviceAuthorization,
  type UserInfo,
} from "../../auth/index.js";
import type { OAuthTokens } from "../../auth/store.js";
import { telemetryIdentity } from "../../auth/telemetryIdentity.js";
import { c } from "../../ui/colors.js";
import { terminalLines, terminalText } from "@hyperframes/core";

const STDIN_TIMEOUT_MS = 30_000;
// Smallest plausible length for a real API key. We don't validate the
// prefix or character set — the backend's /v3/users/me is the source
// of truth and rolls back on rejection. The only must-check is
// header-safety (CR/LF), which `isHeaderSafe` covers.
const MIN_KEY_LENGTH = 8;

export default defineCommand({
  meta: {
    name: "login",
    description: "Sign in to HeyGen (OAuth by default; --api-key for long-lived keys)",
  },
  args: {
    "api-key": {
      type: "string",
      description: "API key value, or pass `--api-key` with no value to read from stdin / prompt.",
    },
    device: {
      type: "boolean",
      description:
        "Use a device code approved in any browser (for SSH, headless or agent-run terminals; never for CI).",
    },
  },
  // fallow-ignore-next-line complexity
  async run({ args }) {
    const inlineKey = args["api-key"];
    if (inlineKey !== undefined && args.device) {
      console.error(c.error("Choose either --device or --api-key, not both."));
      failUsage();
    }
    if (inlineKey !== undefined) {
      await runApiKeyLogin(inlineKey);
      return;
    }
    // No browser of the person's can reach a loopback callback here, so a device code is the only way in.
    if (args.device || isRemoteOrHeadless()) {
      await runDeviceLogin(Boolean(args.device));
      return;
    }
    await runOAuthLogin();
  },
});

function assertDeviceFlowAllowed(deviceFlag: boolean): void {
  if (isCI()) {
    const what = deviceFlag ? "`--device`" : "Sign-in";
    console.error(
      c.error(
        `${what} needs a person to approve it and is disabled in CI. Use an API key or workload credential for automation.`,
      ),
    );
    failUsage();
  }
}

async function runDeviceLogin(deviceFlag: boolean): Promise<void> {
  assertDeviceFlowAllowed(deviceFlag);
  assertOAuthConfiguredOrExit();
  const { trackAuthLoginStarted, trackAuthLoginCompleted, trackAuthLoginFailed, identifyUser } =
    await import("../../telemetry/index.js");
  trackAuthLoginStarted("device");

  let tokens: OAuthTokens | null;
  try {
    tokens = await deviceTokens();
  } catch (err) {
    trackAuthLoginFailed("device", await reportDeviceFailure(err));
    return failCommand();
  }
  if (!tokens) return;
  await clearPendingDeviceLogin();

  let user: UserInfo;
  try {
    user = await new AuthClient().getCurrentUser(issuedCredential(tokens));
  } catch (err) {
    await revokeDeviceTokens(tokens);
    trackAuthLoginFailed("device", "rejected");
    console.error(
      c.error(
        `HeyGen could not verify the approved device session; no credential was saved. ${terminalLines((err as Error).message)}`,
      ),
    );
    failCommand();
  }

  try {
    await persistVerifiedOAuthSession(tokens, toStoredUserInfo(user));
  } catch (err) {
    await revokeDeviceTokens(tokens);
    trackAuthLoginFailed("device", "flow_error");
    console.error(
      c.error(
        `Could not save the verified device session; it was revoked. ${terminalLines((err as Error).message)}`,
      ),
    );
    failCommand();
  }

  const who = telemetryIdentity(user);
  if (who) identifyUser(who.distinctId, who.traits);
  trackAuthLoginCompleted("device", who?.distinctId);
  const identity = userDisplayName(toStoredUserInfo(user)) ?? "(unknown user)";
  console.log(c.success(`✓ Signed in as ${terminalText(identity)}.`));
}

/** Keeps a saved code that may still be approved; drops one that expired or was denied. */
async function reportDeviceFailure(err: unknown): Promise<"flow_timeout" | "flow_error"> {
  const message = (err as Error).message || "Device authorization failed.";
  if (/expired|denied/i.test(message)) await clearPendingDeviceLogin();
  console.error(c.error(terminalLines(message)));
  if (isAuthError(err) && err.hint) console.error(terminalLines(err.hint));
  return /expired/i.test(message) ? "flow_timeout" : "flow_error";
}

/** Null when the code was handed off: a managed sandbox kills this process when the model's turn ends, so the next `auth login` redeems it. */
async function deviceTokens(): Promise<OAuthTokens | null> {
  const pending = await readPendingDeviceLogin();
  if (pending) {
    const link = terminalText(pending.verificationUriComplete ?? pending.verificationUri);
    console.log(
      `Finishing sign-in with code ${c.bold(terminalText(pending.userCode))} (${c.accent(link)}). Waiting for approval…`,
    );
    return pollIssuedDeviceAuthorization(pending);
  }
  if (isManagedCloudSandbox()) {
    const issued = await issueDeviceAuthorization();
    await savePendingDeviceLogin(issued);
    printDeviceChallenge(issued);
    return null;
  }
  return startDeviceAuthorizationFlow({
    onChallenge: ({ verificationUri, verificationUriComplete, userCode }) => {
      console.log(
        `Open ${c.accent(terminalText(verificationUriComplete ?? verificationUri))} in a browser.`,
      );
      if (!verificationUriComplete) console.log(`Enter code ${c.bold(terminalText(userCode))}.`);
      console.log(c.dim("Waiting for approval…"));
    },
  });
}

function printDeviceChallenge(issued: IssuedDeviceAuthorization): void {
  const link = terminalText(issued.verificationUriComplete ?? issued.verificationUri);
  console.log(`Open ${c.accent(link)} in a browser.`);
  console.log(`Code: ${c.bold(terminalText(issued.userCode))}`);
  const minutes = Math.max(1, Math.round((issued.expiresAt - Date.now()) / 60_000));
  console.log(
    [
      "",
      "Sign-in is not finished yet. Agent: send the person the link and the code above in your reply now.",
      "The HeyGen account signed in on the browser they open it in is the one that gets connected.",
      `When they say they approved, run \`npx hyperframes auth login\` again to finish (the code is valid for about ${minutes} minutes).`,
    ].join("\n"),
  );
}

// The tokens this login just issued, never a resolved credential: an env credential can outrank them.
function issuedCredential(tokens: { access_token: string; refresh_token?: string }) {
  return {
    type: "oauth" as const,
    access_token: tokens.access_token,
    ...(tokens.refresh_token ? { refresh_token: tokens.refresh_token } : {}),
    source: "file_json" as const,
    refreshable: false,
  };
}

async function revokeDeviceTokens(tokens: {
  access_token: string;
  refresh_token?: string;
}): Promise<void> {
  await revokeTokens(tokens.access_token, { token_type_hint: "access_token" });
  if (tokens.refresh_token) {
    await revokeTokens(tokens.refresh_token, {
      token_type_hint: "refresh_token",
    });
  }
}

// fallow-ignore-next-line complexity
async function runOAuthLogin(): Promise<void> {
  assertOAuthConfiguredOrExit();

  const { trackAuthLoginStarted, trackAuthLoginCompleted, trackAuthLoginFailed, identifyUser } =
    await import("../../telemetry/index.js");
  trackAuthLoginStarted("oauth");

  const recordCancel = (): void => {
    trackAuthLoginFailed("oauth", "aborted");
    requestCliExit(130);
  };
  process.once("SIGINT", recordCancel);

  let user: UserInfo;
  try {
    ({ user } = await startAuthorizationCodeFlow({
      confirmAccountSwitch: isUnattended() ? undefined : confirmAccountSwitch,
    }));
  } catch (err) {
    const message = (err as Error).message ?? "";
    // The loopback server rejects with "OAuth callback timed out after …" when
    // the user never completes the browser step (closed the tab / walked away).
    // That is the dominant non-error dropout, so split it from real failures
    // (IdP misconfig, network) instead of lumping everything as flow_error.
    const timedOut = /timed out/i.test(message);
    trackAuthLoginFailed("oauth", timedOut ? "flow_timeout" : "flow_error");
    console.error(c.error(`Sign-in failed: ${terminalLines(message)}`));
    if (timedOut) {
      console.error("Run `hyperframes auth login` again.");
    }
    failCommand();
  } finally {
    process.off("SIGINT", recordCancel);
  }

  // The flow stored the login together with this account, so there is no second read to fail.
  // Attribute this install to the signed-in account (and stitch its prior
  // anonymous usage) before recording completion, so the completed event
  // carries the identity. Both no-op under the telemetry opt-out.
  const who = telemetryIdentity(user);
  if (who) identifyUser(who.distinctId, who.traits);
  trackAuthLoginCompleted("oauth", who?.distinctId);
  const identity = userDisplayName(toStoredUserInfo(user)) ?? "(unknown user)";
  console.log(c.success(`✓ Signed in as ${terminalText(identity)}.`));
}

async function confirmAccountSwitch(
  from: string,
  to: string,
  io: { input: NodeJS.ReadableStream; output: NodeJS.WritableStream } = {
    input: process.stdin,
    output: process.stdout,
  },
): Promise<boolean> {
  const { createInterface } = await import("node:readline");
  const rl = createInterface(io);
  const question = `You are signed in as ${terminalText(from)}. Switch to ${terminalText(to)}? [y/N] `;
  try {
    // Input that ends never answers the question, so its end counts as "no".
    const answer = await new Promise<string>((resolve) => {
      rl.once("close", () => resolve(""));
      rl.question(question, resolve);
    });
    return /^y(es)?$/i.test(answer.trim());
  } finally {
    rl.close();
  }
}

/**
 * Persist the friendly-display block (best-effort). A non-empty block is
 * saved; an empty one (the API returned no identity fields) clears any
 * stale block so a wrong account can't surface in `auth status`. A
 * persist/clear failure is warned, never fatal — the credential is valid
 * on disk and that's what matters.
 */
async function persistUserInfo(user: UserInfo): Promise<void> {
  const stored = toStoredUserInfo(user);
  try {
    if (isUserInfoEmpty(stored)) {
      await clearUserInfo();
    } else {
      await saveUserInfo(stored);
    }
  } catch (err) {
    console.error(
      c.dim(`(warning: could not persist user info: ${terminalLines((err as Error).message)})`),
    );
  }
}

// fallow-ignore-next-line complexity
async function runApiKeyLogin(inlineKey: string): Promise<void> {
  const { trackAuthLoginStarted, trackAuthLoginCompleted, trackAuthLoginFailed, identifyUser } =
    await import("../../telemetry/index.js");
  trackAuthLoginStarted("api_key");

  // collectApiKey throws when the user cancels the interactive prompt (Ctrl-C)
  // or when no key arrives on stdin before the timeout — both are "user walked
  // away", the abandonment signal we most want. Record it before the error
  // propagates so `started` still reconciles to `completed + failed`.
  let key: string;
  try {
    key = await collectApiKey(inlineKey);
  } catch (err) {
    trackAuthLoginFailed("api_key", "aborted");
    console.error(c.error(terminalLines((err as Error).message || "Sign-in aborted.")));
    failCommand();
  }
  if (!key) {
    trackAuthLoginFailed("api_key", "invalid_input");
    console.error(c.error("No API key provided."));
    failCommand();
  }
  if (!isHeaderSafe(key)) {
    // CR/LF in the value would smuggle headers when the key is sent
    // via `x-api-key`. The backend handles "wrong key" itself, but
    // header-injection has to be caught here.
    trackAuthLoginFailed("api_key", "invalid_input");
    console.error(c.error("API key must not contain newline or control characters."));
    failCommand();
  }
  if (key.length < MIN_KEY_LENGTH) {
    trackAuthLoginFailed("api_key", "invalid_input");
    console.error(c.error(`API key looks too short (got ${key.length} chars).`));
    failCommand();
  }

  const previous = await snapshotStore();
  const next: Credentials = { ...previous, api_key: key };
  await writeStore(next);

  const user = await verifyAndReport(key);
  if (!user) {
    trackAuthLoginFailed("api_key", "rejected");
    await rollback(previous);
    failCommand();
  }
  const who = telemetryIdentity(user);
  if (who) identifyUser(who.distinctId, who.traits);
  trackAuthLoginCompleted("api_key", who?.distinctId);
}

async function snapshotStore(): Promise<Credentials> {
  try {
    const { credentials } = await readStore();
    return { ...credentials };
  } catch {
    return {};
  }
}

async function rollback(previous: Credentials): Promise<void> {
  try {
    if (previous.api_key || previous.oauth || hasPreservedUnknownData(previous)) {
      // Restore the prior state. This branch also covers the case where
      // the only prior content was an unknown/foreign top-level key (a
      // future credential another CLI owns): writing `previous` back
      // re-emits that key, so the rollback doesn't clobber cross-CLI data
      // the file had before this login attempt.
      await writeStore(previous);
      console.error(c.dim("Rolled back to the previous credential."));
    } else {
      // No prior credential and nothing worth preserving — restore true
      // absence. Leaving the rejected key on disk would make the next
      // `auth status` / command silently resolve a known-bad key.
      await deleteStore();
      console.error(c.dim("Removed the rejected credential."));
    }
  } catch (err) {
    console.error(c.error(`Failed to roll back: ${terminalLines((err as Error).message)}`));
  }
}

// Returns the verified user on success (so the caller can attribute the
// completed sign-in to that identity), or null when the backend rejects the
// key. Other errors propagate.
// fallow-ignore-next-line complexity
async function verifyAndReport(key: string): Promise<UserInfo | null> {
  const client = new AuthClient();
  try {
    const user = await client.getCurrentUser({
      type: "api_key",
      key,
      source: "file_json",
    });
    // Persist the friendly-display block next to the now-verified api_key
    // so `auth status` can show a recognizable identity. Best-effort.
    await persistUserInfo(user);
    const identity = userDisplayName(toStoredUserInfo(user)) ?? "(unknown user)";
    console.log(c.success(`✓ API key saved. Authenticated as ${terminalText(identity)}.`));
    return user;
  } catch (err) {
    if (isAuthError(err) && err.code === "UNAUTHENTICATED") {
      console.error(
        `${c.warn("HeyGen rejected the API key.")}\n` +
          `  ${c.dim(terminalLines(err.message))}\n` +
          `Run ${c.accent("hyperframes auth login --api-key")} again with a valid key.`,
      );
      return null;
    }
    throw err;
  }
}

async function collectApiKey(inline: string): Promise<string> {
  if (inline.length > 0) return inline.trim();
  if (!input.isTTY) {
    return (await readAllWithTimeout(input, STDIN_TIMEOUT_MS)).trim();
  }
  return await promptForKey();
}

async function readAllWithTimeout(
  stream: NodeJS.ReadableStream,
  timeoutMs: number,
): Promise<string> {
  return await new Promise<string>((resolve, reject) => {
    const chunks: Buffer[] = [];
    const timer = setTimeout(() => {
      reject(new Error(`Timed out waiting for stdin (${timeoutMs}ms). Pipe the key explicitly.`));
    }, timeoutMs);
    stream.on("data", (chunk: Buffer | string) => {
      chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
    });
    stream.on("end", () => {
      clearTimeout(timer);
      resolve(Buffer.concat(chunks).toString("utf8"));
    });
    stream.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

async function promptForKey(): Promise<string> {
  const clack = await import("../../ui/prompts.js");
  const value = await clack.password({
    message: "Enter HeyGen API key",
    validate: (v) => {
      if (!v || v.length < MIN_KEY_LENGTH) return "API key looks too short";
      if (!isHeaderSafe(v)) return "API key must not contain newline or control characters";
      return undefined;
    },
  });
  if (clack.isCancel(value)) {
    // Throw rather than exit here so the single catch in runApiKeyLogin records
    // the abandonment (auth_login_failed: aborted) and then exits.
    throw new Error("Aborted.");
  }
  return value.trim();
}
