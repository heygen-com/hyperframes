import {
  CliRuntimeError,
  failCommand,
  failUsage,
  requestCliExit,
} from "../../utils/commandResult.js";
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
 *   - Sanity-check that the input is non-empty and header-safe (no
 *     CR/LF) before calling the backend. The backend's `/v3/users/me` is
 *     the source of truth for whether the key is actually valid — we do
 *     NOT shape-check the prefix (real keys come in multiple formats:
 *     `sk_V2_…`, `hg_…`, partner keys, etc.).
 *   - Verify via `GET /v3/users/me` before writing; a rejected key never
 *     touches disk, and a verified key commits with its user metadata in
 *     one fenced `updateStore` rename.
 */

import { randomUUID } from "node:crypto";
import { defineCommand } from "../../utils/defineCommand.js";
import { stdin as input } from "node:process";
import {
  AuthClient,
  assertAccountSwitchAllowed,
  assertOAuthConfiguredOrExit,
  assertPendingCommitWindow,
  claimPendingDeviceLogin,
  clearPendingDeviceLogin,
  isAuthError,
  isHeaderSafe,
  issueDeviceAuthorization,
  markPollIdle,
  priorOAuthOf,
  showable,
  ownsPendingClaimUnlocked,
  persistVerifiedOAuthSession,
  pollIssuedDeviceAuthorization,
  releasePendingClaim,
  captureIssuer,
  discardIssuedGrant,
  issuerOf,
  type OAuthIssuer,
  savePendingDeviceLogin,
  startAuthorizationCodeFlow,
  startDeviceAuthorizationFlow,
  storeGeneration,
  toStoredUserInfo,
  unlinkPendingIfClaimedUnlocked,
  updateStore,
  userDisplayName,
  withUserInfo,
  type Credentials,
  type IssuedDeviceAuthorization,
  type PendingDeviceLogin,
  type UserInfo,
} from "../../auth/index.js";
import type { OAuthTokens } from "../../auth/store.js";
import { profileFor } from "../../auth/user.js";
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

function printDeviceSignedIn(stored: Credentials["user"]): void {
  const identity = stored ? userDisplayName(stored) : undefined;
  console.log(c.success(identity ? `✓ Signed in as ${terminalText(identity)}.` : "✓ Signed in."));
}

async function runDeviceLogin(deviceFlag: boolean): Promise<void> {
  assertDeviceFlowAllowed(deviceFlag);
  assertOAuthConfiguredOrExit();
  const { trackAuthLoginStarted, trackAuthLoginCompleted, trackAuthLoginFailed, identifyUser } =
    await import("../../telemetry/index.js");
  const trackStartFailed = (method: "device", reason: "flow_error" | "flow_timeout") => {
    trackAuthLoginStarted(method);
    trackAuthLoginFailed(method, reason);
  };
  const start = await deviceStartOrReport(trackStartFailed);
  // A handoff an earlier run already saved is that run's sign-in, not a new attempt.
  if (start.kind === "consumed") {
    const owner = { type: "oauth" as const, login_id: start.loginId };
    printDeviceSignedIn(profileFor(start.credentials, owner) ?? undefined);
    return;
  }
  trackAuthLoginStarted("device");
  const { pending, started, priorOAuth } = start;
  const issuer = pending ? issuerOf(pending) : captureIssuer();
  let tokens: OAuthTokens | null;
  try {
    tokens = await deviceTokens(pending, started, priorOAuth);
  } catch (err) {
    trackAuthLoginFailed("device", await reportDeviceFailure(err, pending));
    return failCommand();
  }
  if (!tokens) return;

  const user = await verifyAndSaveDeviceSession(
    tokens,
    issuer,
    started,
    priorOAuth,
    pending,
    trackAuthLoginFailed,
  );
  const who = telemetryIdentity(user);
  if (who) identifyUser(who.distinctId, who.traits);
  trackAuthLoginCompleted("device", who?.distinctId);
  printDeviceSignedIn(toStoredUserInfo(user));
}

const CLAIM_ERROR_MESSAGES: Record<"in_progress" | "config_mismatch" | "stale", string> = {
  in_progress: "Another `hyperframes auth login` is already finishing this device code.",
  config_mismatch:
    "This pending device code belongs to a different OAuth client or environment. Run `hyperframes auth login` again to start a new code.",
  stale:
    "Your stored credentials changed since this device code was issued. Run `hyperframes auth login` again to start a new code.",
};

type DeviceStartResult =
  | { kind: "consumed"; credentials: Credentials; loginId: string }
  | { kind: "run"; pending: PendingDeviceLogin | null; started: string; priorOAuth?: OAuthTokens };

async function deviceStartOrReport(
  trackFailure: (method: "device", reason: "flow_error" | "flow_timeout") => void,
): Promise<DeviceStartResult> {
  try {
    return await resolveDeviceStart(trackFailure);
  } catch (err) {
    if (err instanceof CliRuntimeError) throw err;
    trackFailure("device", await reportDeviceFailure(err, null));
    return failCommand();
  }
}

async function resolveDeviceStart(
  trackFailure: (method: "device", reason: "flow_error") => void,
): Promise<DeviceStartResult> {
  const claimed = await claimPendingDeviceLogin();
  if (claimed.status === "consumed") {
    return { kind: "consumed", credentials: claimed.credentials, loginId: claimed.pending.loginId };
  }
  if (claimed.status === "claimed") {
    const priorOAuth = priorOAuthOf(claimed.pending);
    return { kind: "run", pending: claimed.pending, started: claimed.pending.started, priorOAuth };
  }
  if (claimed.status === "none") {
    return { kind: "run", pending: null, started: claimed.started, priorOAuth: claimed.priorOAuth };
  }
  trackFailure("device", "flow_error");
  console.error(c.error(terminalText(CLAIM_ERROR_MESSAGES[claimed.status])));
  failCommand();
}

async function verifyAndSaveDeviceSession(
  tokens: OAuthTokens,
  issuer: OAuthIssuer,
  started: string,
  priorOAuth: OAuthTokens | undefined,
  pending: PendingDeviceLogin | null,
  trackFailure: (method: "device", reason: "rejected" | "flow_error") => void,
): Promise<UserInfo> {
  let user: UserInfo;
  try {
    user = await new AuthClient().getCurrentUser(issuedCredential(tokens));
  } catch (err) {
    if (pending) await clearPendingDeviceLogin(pending).catch(() => {});
    trackFailure("device", "rejected");
    return failUnsavedDeviceLogin(tokens, issuer, err, false);
  }

  let checkedGeneration: string | undefined;
  try {
    checkedGeneration = await keepOrSwitchAccount(user);
  } catch (err) {
    if (pending) await clearPendingDeviceLogin(pending).catch(() => {});
    trackFailure("device", "flow_error");
    return failUnsavedDeviceLogin(tokens, issuer, err, true);
  }

  try {
    const persistOpts = {
      issuer,
      checkedGeneration,
      ...(priorOAuth ? { priorOAuth } : {}),
      ...handoffCommit(pending),
    };
    await persistVerifiedOAuthSession(tokens, toStoredUserInfo(user), started, persistOpts);
  } catch (err) {
    if (pending) await clearPendingDeviceLogin(pending).catch(() => {});
    trackFailure("device", "flow_error");
    return failUnsavedDeviceLogin(tokens, issuer, err, true);
  }
  return user;
}

// A cloud sandbox has nobody to ask; the person approved this account in their own browser.
async function keepOrSwitchAccount(user: UserInfo): Promise<string | undefined> {
  if (isManagedCloudSandbox()) return;
  return assertAccountSwitchAllowed(user, isUnattended() ? undefined : confirmAccountSwitch);
}

function handoffCommit(pending: PendingDeviceLogin | null) {
  if (!pending) return {};
  return {
    loginId: pending.loginId,
    verifyOwnership: () => ownsPendingClaimUnlocked(pending),
    beforeRename: () => assertPendingCommitWindow(pending),
    afterCommit: () => unlinkPendingIfClaimedUnlocked(pending),
  };
}

function providerAllowsRetry(err: unknown): boolean {
  return isAuthError(err) && err.pollOutcome === "transient";
}

/** Releases the claim only when the provider cannot have redeemed the code; anything else retires it. */
async function reportDeviceFailure(
  err: unknown,
  pending: PendingDeviceLogin | null,
): Promise<"flow_timeout" | "flow_error"> {
  const message = (err as Error).message || "Device authorization failed.";
  if (pending) {
    if (providerAllowsRetry(err)) {
      await releasePendingClaim(pending).catch(() => {});
    } else {
      await clearPendingDeviceLogin(pending).catch(() => {});
    }
  }
  console.error(c.error(terminalLines(message)));
  if (isAuthError(err) && err.hint) console.error(terminalLines(err.hint));
  return /expired/i.test(message) ? "flow_timeout" : "flow_error";
}

/** Null when the code was handed off: a managed sandbox kills this process when the model's turn ends, so the next `auth login` redeems it. */
async function deviceTokens(
  pending: PendingDeviceLogin | null,
  started: string,
  priorOAuth?: OAuthTokens,
): Promise<OAuthTokens | null> {
  if (pending) {
    if (!showable(pending, Date.now())) {
      await clearPendingDeviceLogin(pending).catch(() => {});
      throw new Error(DEVICE_SAVE_REFUSED.expired);
    }
    const link = terminalText(pending.verificationUriComplete ?? pending.verificationUri);
    console.log(
      `Finishing sign-in with code ${c.bold(terminalText(pending.userCode))} (${c.accent(link)}). Waiting for approval…`,
    );
    return pollIssuedDeviceAuthorization(pending, {
      beforePoll: () => markPollIdle(pending, false),
      afterUnredeemedPoll: (interval) => markPollIdle(pending, true, interval),
    });
  }
  if (isManagedCloudSandbox()) {
    const issued = await issueDeviceAuthorization();
    const res = await savePendingDeviceLogin(issued, started, priorOAuth);
    if (!res.saved) throw new Error(DEVICE_SAVE_REFUSED[res.reason]);
    if (issued.expiresAt <= Date.now()) throw new Error(DEVICE_SAVE_REFUSED.expired);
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

const DEVICE_SAVE_REFUSED = {
  store_changed:
    "Your stored credentials changed while starting device sign-in. Run `hyperframes auth login` again.",
  already_pending:
    "Another device sign-in already started. Run `hyperframes auth login` again to finish it.",
  expired: "The sign-in code expired before it could be shown. Run `hyperframes auth login` again.",
};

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

async function failUnsavedDeviceLogin(
  tokens: OAuthTokens,
  issuer: OAuthIssuer,
  err: unknown,
  verified: boolean,
): Promise<never> {
  const discarded = await discardIssuedGrant(tokens, issuer);
  const outcome = discarded === "revoked" ? "it was revoked" : "revoking it was not confirmed";
  console.error(
    c.error(
      verified
        ? `Could not save the verified device session; ${outcome}. ${terminalLines((err as Error).message)}`
        : `HeyGen could not verify the approved device session, so no credential was saved; ${outcome}. ${terminalLines((err as Error).message)}`,
    ),
  );
  return failCommand();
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

// fallow-ignore-next-line complexity
async function runApiKeyLogin(inlineKey: string): Promise<void> {
  const started = await storeGeneration();
  const { trackAuthLoginStarted, trackAuthLoginCompleted, trackAuthLoginFailed, identifyUser } =
    await import("../../telemetry/index.js");
  trackAuthLoginStarted("api_key");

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
    trackAuthLoginFailed("api_key", "invalid_input");
    console.error(c.error("API key must not contain newline or control characters."));
    failCommand();
  }
  if (key.length < MIN_KEY_LENGTH) {
    trackAuthLoginFailed("api_key", "invalid_input");
    console.error(c.error(`API key looks too short (got ${key.length} chars).`));
    failCommand();
  }

  const user = await fetchVerifiedUser(key);
  if (!user) {
    trackAuthLoginFailed("api_key", "rejected");
    failCommand();
  }
  try {
    await persistVerifiedApiKey(key, user, started);
  } catch (err) {
    if (!isAuthError(err) || err.code !== "LOGIN_CHANGED") throw err;
    trackAuthLoginFailed("api_key", "flow_error");
    console.error(
      c.error(
        "Another sign-in changed the stored credentials while verifying this API key, so it was not saved.",
      ),
    );
    failCommand();
  }
  const identity = userDisplayName(toStoredUserInfo(user)) ?? "(unknown user)";
  console.log(c.success(`✓ API key saved. Authenticated as ${terminalText(identity)}.`));
  const who = telemetryIdentity(user);
  if (who) identifyUser(who.distinctId, who.traits);
  trackAuthLoginCompleted("api_key", who?.distinctId);
}

async function snapshot(read: () => Promise<{ credentials: Credentials }>): Promise<Credentials> {
  try {
    const { credentials } = await read();
    return { ...credentials };
  } catch {
    return {};
  }
}

async function persistVerifiedApiKey(key: string, user: UserInfo, started: string): Promise<void> {
  const stored = toStoredUserInfo(user);
  await updateStore(started, async (read) => {
    const apiKeyId = randomUUID();
    return withUserInfo({ ...(await snapshot(read)), api_key: key, api_key_id: apiKeyId }, stored, {
      type: "api_key",
      api_key_id: apiKeyId,
    });
  });
}

async function fetchVerifiedUser(key: string): Promise<UserInfo | null> {
  const client = new AuthClient();
  try {
    return await client.getCurrentUser({
      type: "api_key",
      key,
      source: "file_json",
    });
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
