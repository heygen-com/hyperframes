/**
 * A device code issued in one process and redeemed in a later one. Agent sandboxes
 * end the shell with each model turn, so the code is approved after its issuer is gone.
 */

import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { configDir } from "./paths.js";
import type { IssuedDeviceAuthorization } from "./oauth.js";

function pendingPath(): string {
  return join(configDir(), "device-login.json");
}

export type PendingDeviceLogin = IssuedDeviceAuthorization & { started: string };

export async function savePendingDeviceLogin(pending: PendingDeviceLogin): Promise<void> {
  const path = pendingPath();
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(tmp, JSON.stringify(pending), { mode: 0o600 });
  await rename(tmp, path);
}

/** The pending code, or null when there is none or it can no longer be approved. */
export async function readPendingDeviceLogin(
  now: number = Date.now(),
): Promise<PendingDeviceLogin | null> {
  let raw: string;
  try {
    raw = await readFile(pendingPath(), "utf8");
  } catch {
    return null;
  }
  let parsed: Partial<PendingDeviceLogin>;
  try {
    parsed = JSON.parse(raw) as Partial<PendingDeviceLogin>;
  } catch {
    await clearPendingIfRawMatches(raw);
    return null;
  }
  const valid =
    typeof parsed.deviceCode === "string" &&
    typeof parsed.userCode === "string" &&
    typeof parsed.verificationUri === "string" &&
    typeof parsed.interval === "number" &&
    typeof parsed.expiresAt === "number" &&
    typeof parsed.started === "string" &&
    parsed.started.length > 0 &&
    parsed.expiresAt > now;
  if (!valid) {
    await clearPendingIfRawMatches(raw);
    return null;
  }
  return parsed as PendingDeviceLogin;
}

async function clearPendingIfRawMatches(expectedRaw: string): Promise<void> {
  const path = pendingPath();
  const current = await readFile(path, "utf8").catch(() => null);
  if (current === expectedRaw) await rm(path, { force: true });
}

export async function clearPendingDeviceLogin(
  expected?: Pick<PendingDeviceLogin, "deviceCode" | "started">,
): Promise<void> {
  const path = pendingPath();
  if (!expected) {
    await rm(path, { force: true });
    return;
  }
  const raw = await readFile(path, "utf8").catch(() => null);
  if (raw === null) return;
  try {
    const current = JSON.parse(raw) as Partial<PendingDeviceLogin>;
    if (current.deviceCode === expected.deviceCode && current.started === expected.started) {
      await rm(path, { force: true });
    }
  } catch {
    // Malformed replacement is not our pending handoff.
  }
}
