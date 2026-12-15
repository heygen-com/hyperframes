/**
 * Persistence + display helpers for the friendly-display `user` block in
 * the HyperFrames `~/.hyperframes/credentials` file.
 *
 * The `user` block is additive METADATA captured at login time from
 * `GET /v3/users/me` — NOT a credential. It lets `auth status` (and the
 * post-login "Logged in as ..." line) show a recognizable identity
 * without re-hitting the API on every invocation, and keeps working when
 * the API is unreachable.
 *
 * This file is SHARED with the Go `heygen` CLI, which writes the same
 * `user` block (see `heygen-cli/internal/auth/user_store.go`). Persisting
 * here goes through `updateStore`, which locks and round-trips every
 * unrecognized key — so saving our user block never clobbers a key the
 * other CLI wrote.
 */

import { credentialPath } from "./paths.js";
import {
  readStore,
  readStoreSnapshot,
  updateStore,
  hasPreservedUnknownData,
  type Credentials,
  type StoreFence,
  type StoredUserInfo,
} from "./store.js";

export type { StoredUserInfo } from "./store.js";

/** True when `u` carries no friendly fields worth surfacing. */
export function isUserInfoEmpty(u: StoredUserInfo): boolean {
  return !u.email && !u.first_name && !u.last_name && !u.username;
}

/**
 * Most friendly name available, in priority order:
 *   email > "first last" > first-only > last-only > username > undefined.
 * The "first-only" / "last-only" intermediates come from `combineName`,
 * which returns `first || last || ""` when only one of the two is present
 * (so a user with just a first name still resolves to that first name,
 * not straight to username). The caller falls back to its own marker
 * (e.g. "(unknown user)") on `undefined`. Mirrors `UserInfo.DisplayName()`
 * in heygen-cli.
 */
export function userDisplayName(u: StoredUserInfo): string | undefined {
  if (u.email) return u.email;
  const name = combineName(u.first_name, u.last_name);
  if (name) return name;
  return u.username || undefined;
}

/**
 * `"first last"` when both are present; otherwise `first || last || ""`
 * (one-sided fall-through), and `""` when neither is set. The empty-string
 * return is treated as falsy by `userDisplayName`, so it falls through to
 * `username`.
 */
function combineName(first?: string, last?: string): string {
  if (first && last) return `${first} ${last}`;
  return first || last || "";
}

export function withUserInfo(credentials: Credentials, info: StoredUserInfo): Credentials {
  const next: Credentials = { ...credentials };
  if (isUserInfoEmpty(info)) {
    if (credentials.user) {
      next.user = {
        ...credentials.user,
        email: undefined,
        first_name: undefined,
        last_name: undefined,
        username: undefined,
      };
    }
  } else {
    next.user = {
      ...credentials.user,
      email: info.email,
      first_name: info.first_name,
      last_name: info.last_name,
      username: info.username,
    };
  }
  return next;
}

/** Persist the display user block while preserving co-located credentials and unknown keys. */
export async function saveUserInfo(
  info: StoredUserInfo,
  path = credentialPath(),
  fence?: StoreFence,
): Promise<void> {
  if (isUserInfoEmpty(info)) return;
  let targetFence = fence;
  if (!targetFence) {
    const { generation, store } = await readStoreSnapshot(path);
    if (store.source === "absent") return;
    targetFence = generation;
  }
  await updateStore(
    targetFence,
    async (read) => {
      const { credentials, source } = await read();
      if (fence === undefined && source === "absent") return undefined;
      return { ...credentials, user: { ...info } };
    },
    path,
  );
}

/**
 * Read the friendly-display block. Returns `null` when the file is absent
 * or carries no `user` block (a pre-this-change login). Genuine parse
 * errors propagate so the caller can warn rather than silently pretend
 * the file is clean.
 */
export async function loadUserInfo(path = credentialPath()): Promise<StoredUserInfo | null> {
  const { credentials, source } = await readStore(path);
  if (source === "absent") return null;
  if (!credentials.user || isUserInfoEmpty(credentials.user)) return null;
  return credentials.user;
}

/**
 * Remove the friendly-display block, leaving any co-located credential
 * (and unknown/foreign keys) intact. When neither a known credential nor
 * preserved unknown data survives, the record is cleared to a tombstone.
 */
export async function clearUserInfo(path = credentialPath(), fence?: StoreFence): Promise<void> {
  let targetFence = fence;
  if (!targetFence) {
    const { generation, store } = await readStoreSnapshot(path);
    if (store.source === "absent" || !store.credentials.user) return;
    targetFence = generation;
  }
  await updateStore(
    targetFence,
    async (read) => {
      const { credentials, source } = await read();
      if (source === "absent" || !credentials.user) return undefined;
      const next: Credentials = { ...credentials };
      delete next.user;
      if (!next.api_key && !next.oauth && !hasPreservedUnknownData(next)) {
        return null;
      }
      return next;
    },
    path,
  );
}
