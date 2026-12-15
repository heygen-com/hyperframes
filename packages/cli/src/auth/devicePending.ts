/**
 * A device code issued in one process and redeemed in a later one. Agent sandboxes
 * end the shell with each model turn, so the code is approved after its issuer is gone.
 *
 * All mutations and reads of `device-login.json` serialize under `credentials.lock`
 * (the single store lock) so credential commits and pending-file ownership never split.
 */

import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import { join } from "node:path";
import { oauthIdentity } from "./config.js";
import { configDir } from "./paths.js";
import {
  createLockOwner,
  isLiveLockOwner,
  readStoreSnapshotOrCorrupt,
  sameLogoutEpoch,
  withCredentialStoreLock,
  writeRecordAtomic,
  type OAuthTokens,
} from "./store.js";
import type { IssuedDeviceAuthorization } from "./oauth.js";

function pendingPath(): string {
  return join(configDir(), "device-login.json");
}

export type PendingDeviceLogin = IssuedDeviceAuthorization & {
  started: string;
  priorLoginId?: string;
  loginId: string;
  clientId: string;
  tokenEndpoint: string;
  claimedBy?: string;
};

export type SavePendingResult =
  | { saved: true; pending: PendingDeviceLogin }
  | { saved: false; reason: "store_changed" | "already_pending" };

export type ClaimPendingResult =
  | { status: "claimed"; pending: PendingDeviceLogin }
  | { status: "none"; started: string; priorOAuth?: OAuthTokens }
  | { status: "consumed"; started: string; priorOAuth?: OAuthTokens }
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
] as const;

const OPTIONAL_STRINGS = ["verificationUriComplete", "priorLoginId", "claimedBy"] as const;

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function isPositiveFinite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function hasPendingShape(obj: Record<string, unknown>): boolean {
  if (!REQUIRED_STRINGS.every((k) => isNonEmptyString(obj[k]))) return false;
  if (!OPTIONAL_STRINGS.every((k) => obj[k] === undefined || isNonEmptyString(obj[k]))) {
    return false;
  }
  return isPositiveFinite(obj["interval"]) && isPositiveFinite(obj["expiresAt"]);
}

function parsePending(raw: string): PendingDeviceLogin | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const obj = parsed as Record<string, unknown>;
  return hasPendingShape(obj) ? (obj as unknown as PendingDeviceLogin) : null;
}

function matchesCurrentIdentity(pending: PendingDeviceLogin): boolean {
  const identity = oauthIdentity();
  return (
    pending.clientId === identity.client_id && pending.tokenEndpoint === identity.token_endpoint
  );
}

function isPendingCurrent(
  pending: Pick<PendingDeviceLogin, "started" | "priorLoginId">,
  currentGen: string,
  currentLoginId: string | undefined,
): boolean {
  if (pending.started === currentGen) return true;
  if (!sameLogoutEpoch(currentGen, pending.started)) return false;
  return pending.priorLoginId !== undefined && currentLoginId === pending.priorLoginId;
}

function matchesClaimedRecord(current: PendingDeviceLogin, expected: PendingDeviceLogin): boolean {
  return (
    current.deviceCode === expected.deviceCode &&
    current.started === expected.started &&
    current.loginId === expected.loginId &&
    current.claimedBy !== undefined &&
    current.claimedBy === expected.claimedBy &&
    matchesCurrentIdentity(current)
  );
}

async function readPendingUnlocked(): Promise<PendingDeviceLogin | null> {
  const raw = await fs.readFile(pendingPath(), "utf8").catch(() => null);
  return raw === null ? null : parsePending(raw);
}

async function isExistingLivePending(
  existing: PendingDeviceLogin,
  currentGen: string,
  currentLoginId: string | undefined,
  now: number,
): Promise<boolean> {
  if (existing.claimedBy && (await isLiveLockOwner(existing.claimedBy))) return true;
  return (
    existing.expiresAt > now &&
    matchesCurrentIdentity(existing) &&
    isPendingCurrent(existing, currentGen, currentLoginId)
  );
}

export async function savePendingDeviceLogin(
  issued: IssuedDeviceAuthorization,
  started: string,
  priorLoginId?: string,
): Promise<SavePendingResult> {
  const identity = oauthIdentity();
  const candidate: PendingDeviceLogin = {
    ...issued,
    started,
    ...(priorLoginId ? { priorLoginId } : {}),
    loginId: randomUUID(),
    clientId: identity.client_id,
    tokenEndpoint: identity.token_endpoint,
  };
  return withCredentialStoreLock(async () => {
    const { generation: currentGen, store } = await readStoreSnapshotOrCorrupt();
    const currentLoginId = store?.credentials.oauth?.login_id;
    if (!isPendingCurrent(candidate, currentGen, currentLoginId)) {
      return { saved: false, reason: "store_changed" };
    }
    const existing = await readPendingUnlocked();
    if (existing) {
      if (currentLoginId !== undefined && existing.loginId === currentLoginId) {
        await fs.rm(pendingPath(), { force: true }).catch(() => {});
      } else if (await isExistingLivePending(existing, currentGen, currentLoginId, Date.now())) {
        return { saved: false, reason: "already_pending" };
      }
    }
    await writeRecordAtomic(pendingPath(), JSON.stringify(candidate));
    return { saved: true, pending: candidate };
  });
}

async function evaluateUnclaimedPending(
  parsed: PendingDeviceLogin,
  currentGen: string,
  priorOAuth: OAuthTokens | undefined,
  now: number,
): Promise<ClaimPendingResult> {
  if (parsed.expiresAt <= now) {
    await fs.rm(pendingPath(), { force: true }).catch(() => {});
    return { status: "none", started: currentGen, priorOAuth };
  }
  if (!matchesCurrentIdentity(parsed)) {
    await fs.rm(pendingPath(), { force: true }).catch(() => {});
    return { status: "config_mismatch", pending: parsed };
  }
  if (!isPendingCurrent(parsed, currentGen, priorOAuth?.login_id)) {
    await fs.rm(pendingPath(), { force: true }).catch(() => {});
    return { status: "stale", pending: parsed };
  }
  const claimed: PendingDeviceLogin = { ...parsed, claimedBy: await createLockOwner() };
  await writeRecordAtomic(pendingPath(), JSON.stringify(claimed));
  return { status: "claimed", pending: claimed };
}

/** Claim `device-login.json` under `credentials.lock`; live claimers stay untouched even past `expiresAt`. */
export async function claimPendingDeviceLogin(
  now: number = Date.now(),
): Promise<ClaimPendingResult> {
  return withCredentialStoreLock(async () => {
    const { generation: currentGen, store } = await readStoreSnapshotOrCorrupt();
    const priorOAuth = store?.credentials.oauth;
    const raw = await fs.readFile(pendingPath(), "utf8").catch(() => null);
    if (raw === null) return { status: "none", started: currentGen, priorOAuth };
    const parsed = parsePending(raw);
    if (!parsed) {
      await fs.rm(pendingPath(), { force: true }).catch(() => {});
      return { status: "none", started: currentGen, priorOAuth };
    }
    if (priorOAuth?.login_id !== undefined && priorOAuth.login_id === parsed.loginId) {
      await fs.rm(pendingPath(), { force: true }).catch(() => {});
      return { status: "consumed", started: currentGen, priorOAuth };
    }
    if (parsed.claimedBy && (await isLiveLockOwner(parsed.claimedBy))) {
      return { status: "in_progress", pending: parsed };
    }
    return await evaluateUnclaimedPending(parsed, currentGen, priorOAuth, now);
  });
}

/** Called ONLY inside `updateStore`'s `credentials.lock` before credential commit. */
export async function ownsPendingClaimUnlocked(expected: PendingDeviceLogin): Promise<boolean> {
  const current = await readPendingUnlocked();
  return current !== null && matchesClaimedRecord(current, expected);
}

/** Called ONLY inside `updateStore`'s `credentials.lock` after `fs.rename` commits credentials. */
export async function unlinkPendingIfClaimedUnlocked(expected: PendingDeviceLogin): Promise<void> {
  const current = await readPendingUnlocked();
  if (current !== null && matchesClaimedRecord(current, expected)) {
    await fs.rm(pendingPath(), { force: true });
  }
}

/** Release only the `claimedBy` lease on transient poll error so a later invocation can resume. */
export async function releasePendingClaim(expected: PendingDeviceLogin): Promise<void> {
  await withCredentialStoreLock(async () => {
    const current = await readPendingUnlocked();
    if (current === null || !matchesClaimedRecord(current, expected)) return;
    const { claimedBy: _dropped, ...released } = current;
    await writeRecordAtomic(pendingPath(), JSON.stringify(released));
  });
}

/** Remove `device-login.json` under `credentials.lock` only if still held by `expected.claimedBy`. */
export async function clearPendingDeviceLogin(expected: PendingDeviceLogin): Promise<void> {
  await withCredentialStoreLock(async () => {
    await unlinkPendingIfClaimedUnlocked(expected);
  });
}
