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
  // Speech providers that compete with a HeyGen key (SPEECH_PROVIDER_KEYS in utils/dotEnv.ts): a developer's own
  // key would otherwise change which credential a test sees as "your own".
  "ELEVENLABS_API_KEY",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "GCS_CREDS",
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
