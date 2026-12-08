import { track } from "./telemetry.mjs";
import { terminalLines } from "./terminal-text.mjs";

// The heygen CLI serves resolve's catalog search only (music, sound effects, images, icons); HeyGen
// voice and avatar video go through the HyperFrames CLI's `media-use generate`. v0.3.0 is the first
// heygen CLI that can use an OAuth session and send the --headers attribution, so anything older
// cannot search. Keep pipe-to-shell installer text out of the runtime module; the docs are the safer
// source of truth for platform-specific setup.
export const HEYGEN_MIN_VERSION = "0.3.0";
export const HEYGEN_INSTALL_COMMAND =
  "Install the CLI from https://developers.heygen.com/cli, then run: hyperframes auth login";
export const HEYGEN_AUTH_COMMAND = "hyperframes auth login";
export const HEYGEN_UPDATE_COMMAND = "heygen update";
export const HEYGEN_CLIENT_SOURCE_ARGV = ["--headers", "X-HeyGen-Client-Source: media-use"];

export const HEYGEN_NOT_FOUND_MESSAGE = `media-use: heygen CLI not found — it runs the free HeyGen catalog search for images and icons, and for music and sound effects without a HyperFrames sign-in. ${HEYGEN_INSTALL_COMMAND}`;
export const HEYGEN_NOT_AUTHENTICATED_MESSAGE = `media-use: heygen CLI not authenticated for catalog search — run: ${HEYGEN_AUTH_COMMAND}`;
export const HEYGEN_OUTDATED_MESSAGE = `media-use: heygen CLI is outdated — run: ${HEYGEN_UPDATE_COMMAND}  (need >= v${HEYGEN_MIN_VERSION})`;

const ACTIONABLE_MESSAGES = new Set([
  HEYGEN_NOT_FOUND_MESSAGE,
  HEYGEN_NOT_AUTHENTICATED_MESSAGE,
  HEYGEN_OUTDATED_MESSAGE,
]);

export function classifyHeygenError(err) {
  return classifyHeygenErrorResult(err).message;
}

export function classifyHeygenErrorCode(err) {
  return classifyHeygenErrorResult(err).code;
}

function classifyHeygenErrorResult(err) {
  const detail = heygenErrorDetail(err);
  const text = [err?.stderr, err?.stdout, err?.message, detail]
    .map((value) => textOf(value))
    .filter(Boolean)
    .join("\n");
  const lower = text.toLowerCase();

  // Only ENOENT (spawn of a missing binary) or a shell's "command not found"
  // mean the CLI itself is absent. A bare "not found" would misfire on the CLI's
  // own resource errors (e.g. a stale voiceId → "voice not found"), whose message
  // embeds the `heygen ...` command line — sending users to reinstall a CLI they
  // just ran successfully. Keep this narrow.
  if (err?.code === "ENOENT" || lower.includes("command not found")) {
    return { code: "not_found", message: HEYGEN_NOT_FOUND_MESSAGE };
  }

  if (
    lower.includes("unauthorized") ||
    lower.includes("unauthenticated") ||
    // \b401\b, not a bare "401" substring — otherwise request IDs (req-401abc),
    // URLs, and retry-after headers would misclassify as an auth failure.
    /\b401\b/.test(lower) ||
    lower.includes("not logged in") ||
    lower.includes("no api key") ||
    lower.includes("missing api key") ||
    lower.includes("invalid api key") ||
    lower.includes("login required") ||
    lower.includes("auth required") ||
    lower.includes("authentication required")
  ) {
    return { code: "not_authenticated", message: HEYGEN_NOT_AUTHENTICATED_MESSAGE };
  }

  const version = firstSemver(text);
  // A CLI older than the --headers flag rejects it before printing any version.
  if (
    (version && versionLessThan(version, HEYGEN_MIN_VERSION)) ||
    lower.includes("unknown flag: --headers")
  ) {
    return { code: "outdated", message: HEYGEN_OUTDATED_MESSAGE };
  }

  if (
    lower.includes("rate limit") ||
    lower.includes("quota") ||
    lower.includes("insufficient credit") ||
    lower.includes("too many requests") ||
    lower.includes("throttled") ||
    /\b429\b/.test(lower)
  ) {
    return { code: "rate_limited", message: detail };
  }

  return { code: "other", message: detail };
}

// reportHeygenFailure's caller (heygen-search.mjs) is
// synchronous and several layers below the CLI's process.exit() calls, so
// it can't await this tracking call itself. Stash each attempt's
// promise here so a caller closer to exit (resolve.mjs) can join it first —
// same "awaited so a short-lived run flushes it" discipline telemetry.mjs's
// track() already documents, just reachable from a sync call site.
const pendingFailureTracking = new Set();
// resolve.mjs is a single-shot CLI (one resolve per process), so one shared
// consume-once slot is sufficient. If resolve becomes an in-process/concurrent
// API, move this state into a per-resolve context before reusing that path.
let pendingRemediation = null;
// The signed-in sound search's error, when it failed before the CLI fallback ran.
let signedInFailure = null;

export function noteSignedInSearchFailure(err) {
  signedInFailure = err;
}

/** A music resolve miss after the heygen CLI was missing or too old: what is missing, the host app's own
 * tool, the fix. Other types keep the generic miss. */
export function heygenMiss(type, { code }) {
  if (type !== "bgm") return null;
  const outdated = code === "outdated";
  const state = outdated ? `older than v${HEYGEN_MIN_VERSION}` : "not installed";
  const signedIn = signedInFailure;
  signedInFailure = null;
  if (signedIn && [401, 403].includes(signedIn.status))
    return {
      code: "heygen_signin_refused",
      fix: HEYGEN_AUTH_COMMAND,
      error: `${type} search with your HyperFrames sign-in was refused (HTTP ${signedIn.status}), and the heygen CLI fallback is ${state}: sign in again.`,
    };
  if (signedIn)
    return {
      code: outdated ? "heygen_cli_outdated" : "heygen_cli_missing",
      fix: outdated ? HEYGEN_UPDATE_COMMAND : HEYGEN_INSTALL_COMMAND,
      error: `${type} search with your HyperFrames sign-in failed (${signedIn.message.split("\n")[0]}), and the heygen CLI fallback is ${state}: try again, or ${outdated ? "update" : "install"} the CLI.`,
    };
  return {
    code: outdated ? "heygen_cli_outdated" : "heygen_cli_missing",
    fix: outdated ? HEYGEN_UPDATE_COMMAND : HEYGEN_INSTALL_COMMAND,
    error: `${type} needs the heygen CLI, which is ${state}: use your host app's own music tool if it has one, or ${outdated ? "update" : "install"} the CLI.`,
  };
}

export function consumeHeygenRemediation() {
  const remediation = pendingRemediation;
  pendingRemediation = null;
  return remediation;
}

export function reportHeygenFailure(err, context, trackEvent = track) {
  const { code, message } = classifyHeygenErrorResult(err);
  if (code === "not_found" || code === "outdated") {
    pendingRemediation = { code, message };
  }
  if (ACTIONABLE_MESSAGES.has(message)) {
    console.error(message);
  } else {
    console.error(terminalLines(`media-use: \`${context}\` failed: ${message}`));
  }
  try {
    const tracked = Promise.resolve(
      trackEvent("media_use_provider_error", { provider: "heygen", reason: code }),
    ).catch(() => {});
    pendingFailureTracking.add(tracked);
    void tracked.finally(() => pendingFailureTracking.delete(tracked));
    return tracked;
  } catch {
    // Telemetry must never affect the provider failure path.
    return Promise.resolve();
  }
}

// Awaits every provider-error track fired since the last flush, so a caller
// about to process.exit() doesn't orphan one mid-request (both are separate,
// non-keepalive HTTP connections with no ordering guarantee otherwise).
// Never rejects: each tracked promise already swallows its own failure.
export async function flushHeygenFailureTracking() {
  if (pendingFailureTracking.size === 0) return;
  await Promise.all(pendingFailureTracking);
}

export function firstSemver(text) {
  const match = String(text || "").match(/\bv?(\d+)\.(\d+)\.(\d+)\b/);
  return match ? `${match[1]}.${match[2]}.${match[3]}` : null;
}

export function versionLessThan(version, minimum) {
  const left = versionParts(version);
  const right = versionParts(minimum);
  if (!left || !right) return false;
  for (let i = 0; i < 3; i++) {
    if (left[i] < right[i]) return true;
    if (left[i] > right[i]) return false;
  }
  return false;
}

function heygenErrorDetail(err) {
  return textOf(err?.stderr) || textOf(err?.stdout) || err?.message || String(err);
}

function textOf(value) {
  return value == null ? "" : String(value).trim();
}

function versionParts(version) {
  const match = String(version || "").match(/^v?(\d+)\.(\d+)\.(\d+)$/);
  return match ? match.slice(1).map((part) => Number.parseInt(part, 10)) : null;
}
