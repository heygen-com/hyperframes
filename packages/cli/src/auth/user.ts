/**
 * Display helpers for the friendly-display `user` block in the HyperFrames
 * `~/.hyperframes/credentials` file: additive metadata from `GET /v3/users/me`,
 * not a credential. The Go `heygen` CLI writes the same block
 * (`heygen-cli/internal/auth/user_store.go`).
 */

import type { Credentials, ProfileFields, ProfileOwner, StoredUserInfo } from "./store.js";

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

/** The user block after `owner` signs in as `info`; a sign-in with no identity leaves an unowned, empty block. */
export function withUserInfo(
  credentials: Credentials,
  info: StoredUserInfo,
  owner: ProfileOwner,
): Credentials {
  const next: Credentials = { ...credentials };
  const empty = isUserInfoEmpty(info);
  if (empty && !credentials.user) return next;
  next.user = {
    ...credentials.user,
    email: empty ? undefined : info.email,
    first_name: empty ? undefined : info.first_name,
    last_name: empty ? undefined : info.last_name,
    username: empty ? undefined : info.username,
    owner: empty ? undefined : { ...owner, verified: fieldsOf(info) },
  };
  return next;
}

const FIELDS = ["email", "first_name", "last_name", "username"] as const;

function fieldsOf(u: ProfileFields): ProfileFields {
  const out: ProfileFields = {};
  for (const key of FIELDS) if (u[key]) out[key] = u[key];
  return out;
}

function sameFields(a: ProfileFields, b: ProfileFields): boolean {
  return FIELDS.every((key) => (a[key] || undefined) === (b[key] || undefined));
}

function sameOwner(a: ProfileOwner, b: ProfileOwner): boolean {
  if (a.type === "api_key") return b.type === "api_key" && a.api_key_id === b.api_key_id;
  return b.type === "oauth" && a.login_id === b.login_id;
}

/** The cached profile, only when `owner` is the credential whose sign-in wrote it. */
export function profileFor(
  credentials: Credentials,
  owner: ProfileOwner | null,
): StoredUserInfo | null {
  const user = credentials.user;
  if (!owner || !user?.owner || isUserInfoEmpty(user)) return null;
  return sameOwner(user.owner, owner) && sameFields(user, user.owner.verified) ? user : null;
}

/** The owner a credential in this file would need: its OAuth grant when there is one, else its API key. */
export function currentFileOwner(credentials: Credentials): ProfileOwner | null {
  if (credentials.oauth) {
    const loginId = credentials.oauth.login_id;
    return loginId ? { type: "oauth", login_id: loginId } : null;
  }
  const keyId = credentials.api_key ? credentials.api_key_id : undefined;
  return keyId ? { type: "api_key", api_key_id: keyId } : null;
}
