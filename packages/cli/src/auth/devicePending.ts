/**
 * A device code issued in one process and redeemed in a later one. Agent sandboxes
 * end the shell with each model turn, so the code is approved after its issuer is gone.
 */

import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { configDir } from "./paths.js";
import type { IssuedDeviceAuthorization } from "./oauth.js";

function pendingPath(): string {
  return join(configDir(), "device-login.json");
}

export async function savePendingDeviceLogin(issued: IssuedDeviceAuthorization): Promise<void> {
  const path = pendingPath();
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await writeFile(path, JSON.stringify(issued), { mode: 0o600 });
}

/** The pending code, or null when there is none or it can no longer be approved. */
export async function readPendingDeviceLogin(
  now: number = Date.now(),
): Promise<IssuedDeviceAuthorization | null> {
  let parsed: Partial<IssuedDeviceAuthorization>;
  try {
    parsed = JSON.parse(
      await readFile(pendingPath(), "utf8"),
    ) as Partial<IssuedDeviceAuthorization>;
  } catch {
    return null;
  }
  const valid =
    typeof parsed.deviceCode === "string" &&
    typeof parsed.userCode === "string" &&
    typeof parsed.verificationUri === "string" &&
    typeof parsed.interval === "number" &&
    typeof parsed.expiresAt === "number" &&
    parsed.expiresAt > now;
  if (!valid) {
    await clearPendingDeviceLogin();
    return null;
  }
  return parsed as IssuedDeviceAuthorization;
}

export async function clearPendingDeviceLogin(): Promise<void> {
  await rm(pendingPath(), { force: true });
}
