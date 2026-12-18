/**
 * Shared fixtures for auth-module tests. Centralises the env-snapshot
 * + tmp-config-dir pattern so resolver.test.ts and oauth.test.ts don't
 * each maintain a copy of the same beforeEach/afterEach plumbing.
 *
 * Only loaded by `*.test.ts` — runtime code doesn't depend on it.
 */

import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { _resetLoginRefreshFailureForTests } from "./resolver.js";
import {
  updateStore,
  type Credentials,
  type ProfileFields,
  type ProfileOwner,
  type StoredUserInfo,
} from "./store.js";

export async function writeStore(credentials: Credentials, path?: string): Promise<void> {
  await updateStore({ expected: "", allowIf: async () => true }, async () => credentials, path);
}

const ENV_KEYS = [
  "HEYGEN_API_KEY",
  "HEYGEN_ACCESS_TOKEN",
  "HYPERFRAMES_API_KEY",
  "HYPERFRAMES_CONFIG_DIR",
  "HEYGEN_CONFIG_DIR",
  "HEYGEN_API_BASE",
  "HEYGEN_API_URL",
  "HYPERFRAMES_OAUTH_CLIENT_ID",
  "HYPERFRAMES_ENV",
  "HYPERFRAMES_OAUTH_TOKEN_URL",
  "HYPERFRAMES_OAUTH_AUTHORIZE_URL",
  "HYPERFRAMES_OAUTH_REVOKE_URL",
  "HYPERFRAMES_OAUTH_DEVICE_URL",
] as const;

type EnvKey = (typeof ENV_KEYS)[number];

export interface EnvFixture {
  /** Tmp config dir; deleted on `restore()`. */
  dir: string;
  /** Restore env + delete tmp dir. Idempotent. */
  restore: () => Promise<void>;
}

/**
 * Take a snapshot of the auth-related env, clear them, make a tmp
 * `HYPERFRAMES_CONFIG_DIR`, and return a `restore()` that undoes all of
 * the above.
 */
export async function setupTempAuthEnv(prefix = "hf-auth-test-"): Promise<EnvFixture> {
  const dir = await fs.mkdtemp(join(tmpdir(), prefix));
  const saved: Partial<Record<EnvKey, string | undefined>> = {};
  for (const k of ENV_KEYS) {
    saved[k] = process.env[k];
    delete process.env[k];
  }
  process.env["HYPERFRAMES_CONFIG_DIR"] = dir;
  _resetLoginRefreshFailureForTests();

  const restore = async (): Promise<void> => {
    _resetLoginRefreshFailureForTests();
    for (const k of ENV_KEYS) {
      const v = saved[k];
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await fs.rm(dir, { recursive: true, force: true });
  };

  return { dir, restore };
}

/** A `user` block as the sign-in of `owner` writes it. */
export function ownedProfile(fields: ProfileFields, owner: ProfileOwner): StoredUserInfo {
  return { ...fields, owner: { ...owner, verified: { ...fields } } };
}
