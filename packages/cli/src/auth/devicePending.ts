/**
 * A device code issued in one process and redeemed in a later one. Agent sandboxes
 * end the shell with each model turn, so the code is approved after its issuer is gone.
 *
 * All mutations and reads of the pending handoff file serialize under the store lock
 * so credential commits and pending-file ownership never split.
 */

import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import { join } from "node:path";
import { ErrDeviceLoginFile, ErrLoginChanged } from "./errors.js";
import {
  captureIssuer,
  MAX_DEVICE_FLOW_SECONDS,
  MIN_DEVICE_POLL_SECONDS,
  normalizeSafeVerificationUri,
  stillTheLoginSince,
  type OAuthIssuer,
  type IssuedDeviceAuthorization,
} from "./oauth.js";
import { needsNewLogin } from "./resolver.js";
import { configDir } from "./paths.js";
import {
  classifyLockOwner,
  createLockOwner,
  hasLogoutEpochTag,
  readStoreSnapshotOrCorrupt,
  sameLogoutEpoch,
  withCredentialStoreLock,
  writeRecordAtomic,
  type Credentials,
  type OAuthTokens,
} from "./store.js";

/** Verifier grace after `expiresAt` before a claimed handoff retires. */
const CLAIM_VERIFY_GRACE_MS = 60_000;

function pendingPath(): string {
  return join(configDir(), "device-login-v2.json");
}

export type PendingDeviceLogin = IssuedDeviceAuthorization & {
  started: string;
  priorLoginId?: string;
  /** Whether an OAuth login was saved when the attempt began; never a token. */
  priorHadOAuth?: boolean;
  loginId: string;
  clientId: string;
  tokenEndpoint: string;
  revokeEndpoint: string;
  claimedBy?: string;
  commitDeadline?: number;
  /** True only while no token poll for this code can be in flight; absent means unproven. */
  pollIdle?: boolean;
};

export type SavePendingResult =
  | { saved: true; pending: PendingDeviceLogin }
  | { saved: false; reason: "store_changed" | "already_pending" | "expired" };

export type ClaimPendingResult =
  | { status: "claimed"; pending: PendingDeviceLogin }
  | { status: "none"; started: string; priorOAuth?: OAuthTokens }
  | { status: "consumed"; pending: PendingDeviceLogin; credentials: Credentials }
  | { status: "in_progress"; pending: PendingDeviceLogin }
  | { status: "stale"; pending: PendingDeviceLogin }
  | { status: "config_mismatch"; pending: PendingDeviceLogin };

const REQUIRED_STRINGS = [
  "deviceCode",
  "userCode",
  "verificationUri",
  "started",
  "loginId",
  "clientId",
  "tokenEndpoint",
  "revokeEndpoint",
] as const;

const OPTIONAL_STRINGS = ["verificationUriComplete", "priorLoginId", "claimedBy"] as const;

const OPTIONAL_BOOLEANS = ["pollIdle", "priorHadOAuth"] as const;

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function isPositiveFinite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function deadlineOf(pending: Pick<PendingDeviceLogin, "expiresAt" | "commitDeadline">): number {
  const limit = pending.expiresAt + CLAIM_VERIFY_GRACE_MS;
  return Math.min(pending.commitDeadline ?? limit, limit);
}

function hasPendingShape(obj: Record<string, unknown>): boolean {
  if (!REQUIRED_STRINGS.every((k) => isNonEmptyString(obj[k]))) return false;
  if (!OPTIONAL_STRINGS.every((k) => obj[k] === undefined || isNonEmptyString(obj[k]))) {
    return false;
  }
  if (obj["commitDeadline"] !== undefined && !isPositiveFinite(obj["commitDeadline"])) {
    return false;
  }
  if (!OPTIONAL_BOOLEANS.every((k) => obj[k] === undefined || typeof obj[k] === "boolean")) {
    return false;
  }
  return isPositiveFinite(obj["interval"]) && isPositiveFinite(obj["expiresAt"]);
}

function withSafeVerificationUris(record: PendingDeviceLogin): PendingDeviceLogin | null {
  const safeUri = normalizeSafeVerificationUri(record.verificationUri);
  if (!safeUri) return null;
  if (record.verificationUriComplete === undefined) {
    return { ...record, verificationUri: safeUri };
  }
  const safeComplete = normalizeSafeVerificationUri(record.verificationUriComplete);
  if (!safeComplete) return null;
  return { ...record, verificationUri: safeUri, verificationUriComplete: safeComplete };
}

function parsePending(raw: string, clock: () => number): PendingDeviceLogin | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const obj = parsed as Record<string, unknown>;
  if (!hasPendingShape(obj)) return null;
  const pending = obj as unknown as PendingDeviceLogin;
  if (pending.expiresAt > clock() + MAX_DEVICE_FLOW_SECONDS * 1000) return null;
  if (pending.interval < MIN_DEVICE_POLL_SECONDS) return null;
  return withSafeVerificationUris(pending);
}

function matchesCurrentIssuer(pending: PendingDeviceLogin): boolean {
  const issuer = captureIssuer();
  return (
    pending.clientId === issuer.client_id &&
    pending.tokenEndpoint === issuer.token_endpoint &&
    pending.revokeEndpoint === issuer.revoke_endpoint
  );
}

/** The issuer that issued this device code, as saved with it. */
export function issuerOf(pending: PendingDeviceLogin): OAuthIssuer {
  return {
    client_id: pending.clientId,
    token_endpoint: pending.tokenEndpoint,
    revoke_endpoint: pending.revokeEndpoint,
  };
}

/** The login the attempt began with, as the shared fence reads it. Unknown means OAuth was saved. */
export function priorOAuthOf(
  pending: Pick<PendingDeviceLogin, "priorLoginId" | "priorHadOAuth">,
): OAuthTokens | undefined {
  if (pending.priorLoginId) return { access_token: "", login_id: pending.priorLoginId };
  return pending.priorHadOAuth === false ? undefined : { access_token: "" };
}

function isPendingCurrent(
  pending: Pick<PendingDeviceLogin, "started" | "priorLoginId" | "priorHadOAuth">,
  currentGen: string,
  credentials: Credentials | undefined,
): boolean {
  return stillTheLoginSince(priorOAuthOf(pending), pending.started, credentials ?? {}, currentGen);
}

function matchesStoredOAuthIdentity(oauth: OAuthTokens, pending: PendingDeviceLogin): boolean {
  return (
    oauth.client_id === pending.clientId &&
    oauth.token_endpoint === pending.tokenEndpoint &&
    oauth.revoke_endpoint === pending.revokeEndpoint
  );
}

function matchesConsumedEpoch(currentGen: string, started: string): boolean {
  if (sameLogoutEpoch(currentGen, started)) return true;
  return !hasLogoutEpochTag(started) && hasLogoutEpochTag(currentGen);
}

function isConsumedForCurrentSession(
  pending: PendingDeviceLogin,
  currentGen: string,
  priorOAuth: OAuthTokens | undefined,
): boolean {
  if (!priorOAuth || priorOAuth.login_id !== pending.loginId) return false;
  if (!matchesCurrentIssuer(pending)) return false;
  if (!matchesStoredOAuthIdentity(priorOAuth, pending)) return false;
  return matchesConsumedEpoch(currentGen, pending.started);
}

function matchesClaimedRecord(current: PendingDeviceLogin, expected: PendingDeviceLogin): boolean {
  return (
    current.deviceCode === expected.deviceCode &&
    current.started === expected.started &&
    current.loginId === expected.loginId &&
    current.claimedBy !== undefined &&
    current.claimedBy === expected.claimedBy &&
    deadlineOf(current) === deadlineOf(expected) &&
    matchesCurrentIssuer(current)
  );
}

/** Reads the pending handoff file; only `ENOENT` maps to absent, all other I/O errors fail closed. */
async function readPendingRawUnlocked(): Promise<string | null> {
  try {
    return await fs.readFile(pendingPath(), "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw ErrDeviceLoginFile(pendingPath(), err instanceof Error ? err.message : String(err));
  }
}

async function readPendingUnlocked(
  clock: () => number = Date.now,
): Promise<PendingDeviceLogin | null> {
  const raw = await readPendingRawUnlocked();
  return raw === null ? null : parsePending(raw, clock);
}

class PendingExpired extends Error {}

// The one pending write: it never lowers the interval the provider asked for, and with a clock it
// refuses, right before the rename, a code that expired while the record was staged.
async function writePendingUnlocked(
  next: PendingDeviceLogin,
  saved: PendingDeviceLogin | null,
  clock?: () => number,
): Promise<boolean> {
  const record = { ...next, interval: Math.max(next.interval, saved?.interval ?? 0) };
  try {
    await writeRecordAtomic(pendingPath(), JSON.stringify(record), undefined, () => {
      if (clock && !showable(record, clock())) throw new PendingExpired();
    });
    return true;
  } catch (err) {
    if (err instanceof PendingExpired) return false;
    throw err;
  }
}

/** A code is shown or published only before it expires. */
export function showable(pending: Pick<PendingDeviceLogin, "expiresAt">, now: number): boolean {
  return pending.expiresAt > now;
}

async function unlinkPendingBestEffort(): Promise<void> {
  await fs.rm(pendingPath(), { force: true }).catch(() => {});
}

// A refused handoff that stays on disk would refuse every retry the same way, so its removal must work.
async function retireRefusedPending(): Promise<void> {
  await fs.rm(pendingPath(), { force: true }).catch((err: unknown) => {
    throw ErrDeviceLoginFile(
      pendingPath(),
      err instanceof Error ? err.message : String(err),
      "remove",
    );
  });
}

function readClock(now?: number | (() => number)): () => number {
  if (typeof now === "function") return now;
  return now === undefined ? Date.now : () => now;
}

async function pendingState(
  existing: PendingDeviceLogin,
  currentGen: string,
  credentials: Credentials | undefined,
  clock: () => number,
): Promise<"claimed" | "available" | "retired"> {
  if (isConsumedForCurrentSession(existing, currentGen, credentials?.oauth)) return "retired";
  if (!isPendingCurrent(existing, currentGen, credentials)) return "retired";
  if (existing.claimedBy) {
    const state = await classifyLockOwner(existing.claimedBy);
    if (state !== "dead") return clock() < deadlineOf(existing) ? "claimed" : "retired";
  }
  return existing.expiresAt > clock() ? "available" : "retired";
}

export async function savePendingDeviceLogin(
  issued: IssuedDeviceAuthorization,
  started: string,
  priorOAuth?: OAuthTokens,
  now?: number | (() => number),
): Promise<SavePendingResult> {
  const clock = readClock(now);
  const issuer = captureIssuer();
  const candidate: PendingDeviceLogin = {
    ...issued,
    started,
    ...(priorOAuth?.login_id ? { priorLoginId: priorOAuth.login_id } : {}),
    priorHadOAuth: priorOAuth !== undefined,
    loginId: randomUUID(),
    clientId: issuer.client_id,
    tokenEndpoint: issuer.token_endpoint,
    revokeEndpoint: issuer.revoke_endpoint,
    pollIdle: true,
  };
  return withCredentialStoreLock(async () => {
    if (candidate.expiresAt <= clock()) return { saved: false, reason: "expired" };
    const { generation: currentGen, store } = await readStoreSnapshotOrCorrupt();
    if (!isPendingCurrent(candidate, currentGen, store?.credentials)) {
      return { saved: false, reason: "store_changed" };
    }
    const existing = await readPendingUnlocked(clock);
    if (
      existing &&
      (await pendingState(existing, currentGen, store?.credentials, clock)) !== "retired"
    ) {
      return { saved: false, reason: "already_pending" };
    }
    if (!(await writePendingUnlocked(candidate, null, clock))) {
      return { saved: false, reason: "expired" };
    }
    return { saved: true, pending: candidate };
  });
}

async function evaluateClaimedOrUnclaimed(
  parsed: PendingDeviceLogin,
  currentGen: string,
  priorOAuth: OAuthTokens | undefined,
  clock: () => number,
): Promise<ClaimPendingResult> {
  if (parsed.claimedBy) {
    const state = await classifyLockOwner(parsed.claimedBy);
    if (state !== "dead") {
      if (clock() < deadlineOf(parsed)) return { status: "in_progress", pending: parsed };
      await unlinkPendingBestEffort();
      return { status: "none", started: currentGen, priorOAuth };
    }
  }
  if (parsed.expiresAt <= clock() || parsed.pollIdle !== true) {
    await unlinkPendingBestEffort();
    return { status: "none", started: currentGen, priorOAuth };
  }
  const claimed: PendingDeviceLogin = {
    ...parsed,
    claimedBy: await createLockOwner(),
    commitDeadline: parsed.expiresAt + CLAIM_VERIFY_GRACE_MS,
  };
  if (!(await writePendingUnlocked(claimed, parsed, clock))) {
    await unlinkPendingBestEffort();
    return { status: "none", started: currentGen, priorOAuth };
  }
  return { status: "claimed", pending: claimed };
}

async function handleOtherIssuer(
  pending: PendingDeviceLogin,
  currentGen: string,
  credentials: Credentials | undefined,
  clock: () => number,
): Promise<ClaimPendingResult> {
  if ((await pendingState(pending, currentGen, credentials, clock)) === "claimed") {
    return { status: "in_progress", pending };
  }
  await retireRefusedPending();
  return { status: "config_mismatch", pending };
}

async function recoverCommittedLogin(
  pending: PendingDeviceLogin,
  started: string,
  credentials: Credentials,
  now: number,
): Promise<ClaimPendingResult> {
  const priorOAuth = credentials.oauth;
  if (now >= deadlineOf(pending) || !priorOAuth || needsNewLogin(priorOAuth, new Date(now))) {
    await retireRefusedPending();
    return { status: "none", started, priorOAuth };
  }
  await unlinkPendingBestEffort();
  return { status: "consumed", pending, credentials };
}

/** Claim the pending handoff under the store lock; enforces one `commitDeadline` and 3-state owner liveness. */
export async function claimPendingDeviceLogin(
  now?: number | (() => number),
): Promise<ClaimPendingResult> {
  const clock = readClock(now);
  return withCredentialStoreLock(async () => {
    const { generation: currentGen, store } = await readStoreSnapshotOrCorrupt();
    await fs.unlink(join(configDir(), "device-login.json")).catch(() => {});
    const priorOAuth = store?.credentials.oauth;
    const raw = await readPendingRawUnlocked();
    if (raw === null) return { status: "none", started: currentGen, priorOAuth };
    const parsed = parsePending(raw, clock);
    if (!parsed) {
      await unlinkPendingBestEffort();
      return { status: "none", started: currentGen, priorOAuth };
    }
    if (store && isConsumedForCurrentSession(parsed, currentGen, priorOAuth)) {
      return recoverCommittedLogin(parsed, currentGen, store.credentials, clock());
    }
    if (!matchesCurrentIssuer(parsed)) {
      return handleOtherIssuer(parsed, currentGen, store?.credentials, clock);
    }
    if (!isPendingCurrent(parsed, currentGen, store?.credentials)) {
      await retireRefusedPending();
      return { status: "stale", pending: parsed };
    }
    return await evaluateClaimedOrUnclaimed(parsed, currentGen, priorOAuth, clock);
  });
}

/** Synchronous deadline recheck invoked immediately before `fs.rename` commits credentials. */
export function assertPendingCommitWindow(
  expected: PendingDeviceLogin,
  now?: number | (() => number),
): void {
  if (readClock(now)() >= deadlineOf(expected)) throw ErrLoginChanged();
}

/** Called ONLY inside `updateStore`'s `credentials.lock` before credential commit. */
export async function ownsPendingClaimUnlocked(
  expected: PendingDeviceLogin,
  now?: number | (() => number),
): Promise<boolean> {
  const clock = readClock(now);
  const current = await readPendingUnlocked();
  if (current === null || !matchesClaimedRecord(current, expected)) return false;
  return clock() < deadlineOf(expected);
}

/** Called ONLY inside `updateStore`'s `credentials.lock` after `fs.rename` commits credentials. */
export async function unlinkPendingIfClaimedUnlocked(expected: PendingDeviceLogin): Promise<void> {
  const current = await readPendingUnlocked();
  if (current !== null && matchesClaimedRecord(current, expected)) {
    await fs.rm(pendingPath(), { force: true });
  }
}

/** Release claim lease only strictly before `expiresAt` and `commitDeadline`; retire at or after either. */
export async function releasePendingClaim(
  expected: PendingDeviceLogin,
  now?: number | (() => number),
): Promise<void> {
  const clock = readClock(now);
  await withCredentialStoreLock(async () => {
    const current = await readPendingUnlocked();
    if (current === null || !matchesClaimedRecord(current, expected)) return;
    const currentNow = clock();
    if (currentNow >= expected.expiresAt || currentNow >= deadlineOf(expected)) {
      await fs.rm(pendingPath(), { force: true });
      return;
    }
    const { claimedBy: _droppedOwner, commitDeadline: _droppedDeadline, ...released } = current;
    await writePendingUnlocked({ ...released, pollIdle: true }, current);
  });
}

/** Records whether a poll can be in flight; before one is sent, the sign-in it would replace must still be saved. */
export async function markPollIdle(
  expected: PendingDeviceLogin,
  idle: boolean,
  interval = 0,
): Promise<void> {
  await withCredentialStoreLock(async () => {
    const current = await readPendingUnlocked();
    if (current === null || !matchesClaimedRecord(current, expected)) throw ErrLoginChanged();
    if (!idle) {
      const { generation, store } = await readStoreSnapshotOrCorrupt();
      if (!isPendingCurrent(current, generation, store?.credentials)) {
        throw ErrLoginChanged();
      }
    }
    await writePendingUnlocked({ ...current, pollIdle: idle, interval }, current);
  });
}

/** Remove the pending handoff file under the store lock only if still held by `expected.claimedBy`. */
export async function clearPendingDeviceLogin(expected: PendingDeviceLogin): Promise<void> {
  await withCredentialStoreLock(async () => {
    await unlinkPendingIfClaimedUnlocked(expected);
  });
}
