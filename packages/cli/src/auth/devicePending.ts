/**
 * A device code issued in one process and redeemed in a later one. Agent sandboxes
 * end the shell with each model turn, so the code is approved after its issuer is gone.
 */

import { promises as fs } from "node:fs";
import { join } from "node:path";
import { configDir } from "./paths.js";
import { withStoreLock, writeRecordAtomic } from "./store.js";
import type { IssuedDeviceAuthorization } from "./oauth.js";

function pendingPath(): string {
  return join(configDir(), "device-login.json");
}

export type PendingDeviceLogin = IssuedDeviceAuthorization & {
  started: string;
  priorLoginId?: string;
};

const REQUIRED_STRINGS = ["deviceCode", "userCode", "verificationUri", "started"] as const;

function hasPendingShape(obj: Record<string, unknown>, now: number): boolean {
  if (!REQUIRED_STRINGS.every((k) => typeof obj[k] === "string" && (obj[k] as string).length > 0)) {
    return false;
  }
  if (typeof obj["interval"] !== "number" || typeof obj["expiresAt"] !== "number") return false;
  if (obj["priorLoginId"] !== undefined && typeof obj["priorLoginId"] !== "string") return false;
  return obj["expiresAt"] > now;
}

function parsePending(raw: string, now: number): PendingDeviceLogin | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const obj = parsed as Record<string, unknown>;
  return hasPendingShape(obj, now) ? (obj as unknown as PendingDeviceLogin) : null;
}

export async function savePendingDeviceLogin(
  pending: PendingDeviceLogin,
  opts: { ifAbsent?: boolean } = {},
): Promise<boolean> {
  const path = pendingPath();
  return withStoreLock(path, async () => {
    if (opts.ifAbsent) {
      const existing = await fs.readFile(path, "utf8").catch(() => null);
      if (existing !== null && parsePending(existing, Date.now()) !== null) return false;
    }
    await writeRecordAtomic(path, JSON.stringify(pending));
    return true;
  });
}

/** The pending code, or null when there is none or it can no longer be approved. */
export async function readPendingDeviceLogin(
  now: number = Date.now(),
): Promise<PendingDeviceLogin | null> {
  const path = pendingPath();
  return withStoreLock(path, async () => {
    const raw = await fs.readFile(path, "utf8").catch(() => null);
    if (raw === null) return null;
    const parsed = parsePending(raw, now);
    if (!parsed) {
      await fs.rm(path, { force: true });
      return null;
    }
    return parsed;
  });
}

function matchesPendingOwner(
  raw: string,
  expected: Pick<PendingDeviceLogin, "deviceCode" | "started">,
): boolean {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return false;
    const current = parsed as Partial<PendingDeviceLogin>;
    return current.deviceCode === expected.deviceCode && current.started === expected.started;
  } catch {
    return false;
  }
}

export async function ownsPendingDeviceLogin(
  expected: Pick<PendingDeviceLogin, "deviceCode" | "started">,
): Promise<boolean> {
  const path = pendingPath();
  return withStoreLock(path, async () => {
    const raw = await fs.readFile(path, "utf8").catch(() => null);
    return raw !== null && matchesPendingOwner(raw, expected);
  });
}

export async function clearPendingDeviceLogin(
  expected?: Pick<PendingDeviceLogin, "deviceCode" | "started">,
): Promise<void> {
  const path = pendingPath();
  await withStoreLock(path, async () => {
    if (!expected) {
      await fs.rm(path, { force: true });
      return;
    }
    const raw = await fs.readFile(path, "utf8").catch(() => null);
    if (raw !== null && matchesPendingOwner(raw, expected)) {
      await fs.rm(path, { force: true });
    }
  });
}
