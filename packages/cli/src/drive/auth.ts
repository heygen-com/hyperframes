import { AuthError } from "../auth/errors.js";
import { heygenApiBase } from "../auth/client.js";
import { resolveCredential } from "../auth/resolver.js";
import { readStore } from "../auth/store.js";
import { DriveSyncError } from "./sync/errors.js";

export interface DriveIdentity {
  backend: string;
  account: string;
}

const NOT_SIGNED_IN = "Not signed in with HeyGen OAuth. Run `hyperframes auth login`.";

export async function requireDriveAuth(): Promise<DriveIdentity> {
  const base = heygenApiBase();
  if (base.gateway) {
    throw new DriveSyncError("Drive sync only works against HeyGen's own API.", "gateway_refused");
  }
  let type: string;
  try {
    type = (await resolveCredential()).type;
  } catch (error) {
    if (error instanceof AuthError) throw new DriveSyncError(NOT_SIGNED_IN, "not_signed_in");
    throw error;
  }
  if (type !== "oauth") throw new DriveSyncError(NOT_SIGNED_IN, "not_signed_in");
  const user = (await readStore().catch(() => null))?.credentials.user;
  return { backend: base.url, account: user?.email || user?.username || "oauth" };
}
