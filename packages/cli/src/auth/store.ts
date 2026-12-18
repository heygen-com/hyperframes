/**
 * The HyperFrames store accepts legacy API-key text and JSON credentials.
 * JSON keeps an optional API key, OAuth grant and display-only user metadata.
 *
 * Atomic rename plus 0600 files/0700 directories protects credential writes.
 * OAuth callers verify the client/environment binding before using stored grants.
 * Unknown JSON fields survive round-trips so older versions preserve newer data;
 * known fields are validated before they can enter an HTTP header.
 */

import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import { hostname } from "node:os";
import { dirname } from "node:path";
import { credentialPath } from "./paths.js";
import { AuthError, ErrInvalidStore, ErrLoginChanged } from "./errors.js";

const FILE_MODE = 0o600;
const DIR_MODE = 0o700;

/**
 * Symbol-keyed slot holding the raw JSON of any keys this CLI version
 * doesn't model, captured at read time and re-emitted verbatim at write
 * time. A symbol (rather than a string key) keeps it off the typed
 * surface so callers can't accidentally read/write it, and `Object.keys`
 * / `JSON.stringify` skip it. See the module header for the rationale.
 */
const UNKNOWN = Symbol("hf.credentials.unknownFields");

/** Keys this CLI version models at the top level of the credentials file. */
const KNOWN_ROOT_KEYS = new Set(["generation", "api_key", "api_key_id", "oauth", "user"]);
/** Keys this CLI version models inside the `oauth` sub-object. */
const KNOWN_OAUTH_KEYS = new Set([
  "access_token",
  "refresh_token",
  "expires_at",
  "scope",
  "token_type",
  "client_id",
  "token_endpoint",
  "revoke_endpoint",
  "login_id",
  "revision",
]);
/** Keys this CLI version models inside the `user` sub-object. */
const KNOWN_USER_KEYS = new Set(["email", "first_name", "last_name", "username", "owner"]);

export interface OAuthTokens {
  access_token: string;
  refresh_token?: string;
  /** ISO-8601 UTC. */
  expires_at?: string;
  scope?: string;
  token_type?: string;
  client_id?: string;
  token_endpoint?: string;
  /** The revoke URL of the issuer this login was verified with. */
  revoke_endpoint?: string;
  /** Set by each new sign-in and kept by refreshes: tells "refreshed" from "signed in again". */
  login_id?: string;
  /** New on every sign-in and refresh this CLI saves, kept by unrelated writes. */
  revision?: string;
  /** Unknown/future keys captured for cross-CLI round-trip. */
  [UNKNOWN]?: Record<string, unknown>;
}

/**
 * Friendly-display metadata captured at login time from `/v3/users/me`.
 * NOT a credential — additive identity info persisted alongside the
 * credential so `auth status` can show "Logged in as ..." without
 * re-hitting the API. All fields optional; a file with no `user` block
 * (a pre-this-change login) is fully backwards-compatible. Mirrors the
 * `user` block heygen-cli writes — see `internal/auth/user_store.go`.
 */
/** The credential whose sign-in wrote a `user` block; a block without one belongs to nobody. */
export type ProfileOwner =
  | { type: "api_key"; api_key_id: string }
  | { type: "oauth"; login_id: string };

export interface ProfileFields {
  email?: string;
  first_name?: string;
  last_name?: string;
  username?: string;
}

/** The owner and the fields its sign-in verified; another writer that edits the fields voids it. */
export type ProfileStamp = ProfileOwner & { verified: ProfileFields };

export interface StoredUserInfo extends ProfileFields {
  owner?: ProfileStamp;
  /** Unknown/future keys captured for cross-CLI round-trip. */
  [UNKNOWN]?: Record<string, unknown>;
}

export interface Credentials {
  api_key?: string;
  api_key_id?: string;
  oauth?: OAuthTokens;
  user?: StoredUserInfo;
  /** Unknown/future top-level keys captured for cross-CLI round-trip. */
  [UNKNOWN]?: Record<string, unknown>;
}

export type StoreSource = "file_json" | "file_legacy" | "absent";

export interface ReadResult {
  credentials: Credentials;
  source: StoreSource;
}

export async function readStore(path = credentialPath()): Promise<ReadResult> {
  const raw = await readRawStoreBytes(path);
  return parseRawStore(raw);
}

async function readRawStoreBytes(path: string): Promise<Buffer | null> {
  try {
    return await fs.readFile(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new AuthError(
      "INVALID_STORE",
      `Credential file is unreadable: unable to read ${path}: ${(err as Error).message}`,
      "Check the file permissions and try again.",
    );
  }
}

function isEmptyRecord(c: Credentials): boolean {
  return !c.api_key && !c.oauth && !c.user && !hasPreservedUnknownData(c);
}

function parseRawStore(raw: Buffer | null): ReadResult {
  if (raw === null) return { credentials: {}, source: "absent" };
  const trimmed = raw.toString("utf8").trim();
  if (trimmed.length === 0) return { credentials: {}, source: "absent" };
  if (trimmed.startsWith("{")) {
    const credentials = parseJsonStore(trimmed);
    if (isEmptyRecord(credentials)) return { credentials: {}, source: "absent" };
    return { credentials, source: "file_json" };
  }
  if (looksLikeApiKey(trimmed)) {
    return { credentials: { api_key: trimmed }, source: "file_legacy" };
  }
  throw ErrInvalidStore("file is not JSON and does not look like a plain API key");
}

function serializeStoreRecord(credentials: Credentials | null, generationId: string): string {
  const payload =
    credentials === null
      ? { generation: generationId }
      : { generation: generationId, ...serializeCredentials(credentials) };
  return `${JSON.stringify(payload, null, 2)}\n`;
}

export async function writeRecordAtomic(
  target: string,
  body: string,
  signal?: AbortSignal,
  beforeRename?: () => void,
): Promise<void> {
  await ensureDir(dirname(target));
  const tmp = `${target}.${process.pid}.${randomUUID()}.tmp`;
  const fh = await fs.open(tmp, "w", FILE_MODE);
  let renamed = false;
  try {
    await fh.writeFile(body, "utf8");
    await fh.chmod(FILE_MODE);
    await fh.sync();
    await fh.close();
    if (signal?.aborted) signal.throwIfAborted();
    beforeRename?.();
    await fs.rename(tmp, target);
    renamed = true;
  } finally {
    if (!renamed) {
      await fh.close().catch(() => {});
      await fs.rm(tmp, { force: true }).catch(() => {});
    }
  }
}

const MASK_64 = (1n << 64n) - 1n;

function contentTag(bytes: Buffer | string): string {
  const buf = typeof bytes === "string" ? Buffer.from(bytes, "utf8") : bytes;
  let a = 0xcbf29ce484222325n;
  let b = 0x84222325cbf29ce4n;
  for (let i = 0; i < buf.length; i++) {
    const byte = BigInt(buf[i]!);
    a = ((a ^ byte) * 0x100000001b3n) & MASK_64;
    b = ((b ^ (byte + BigInt(i & 0xff))) * 0x100000001b3n) & MASK_64;
  }
  return `${buf.length.toString(16)}:${a.toString(16).padStart(16, "0")}${b.toString(16).padStart(16, "0")}`;
}

function generationOf(id: string, bytes: Buffer | string): string {
  return `${id.trim()}:${contentTag(bytes)}`;
}

function extractGenerationId(raw: Buffer): string {
  const trimmed = raw.toString("utf8").trim();
  if (!trimmed.startsWith("{")) return "legacy";
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      const gen = (parsed as Record<string, unknown>)["generation"];
      if (typeof gen === "string" && gen.length > 0) return gen;
    }
  } catch {
    return "legacy";
  }
  return "legacy";
}

function generationFromRaw(raw: Buffer | null): string {
  if (raw === null) return "absent";
  return generationOf(extractGenerationId(raw), raw);
}

const INITIAL_EPOCH = "initial";

function taggedEpochOf(generation: string): string | null {
  if (generation === "absent") return INITIAL_EPOCH;
  const id = generation.split(":")[0] ?? "";
  const slash = id.indexOf("/");
  return slash > 0 ? id.slice(0, slash) : null;
}

export function hasLogoutEpochTag(generation: string): boolean {
  return taggedEpochOf(generation) !== null;
}

/** An untagged file's epoch comes from its exact bytes, so restoring identical old-format bytes restores it. */
export function logoutEpochOf(generation: string): string {
  return taggedEpochOf(generation) ?? `legacy-${generation.replace(/[:/]/g, "-")}`;
}

/** One saved grant: its revision, and for a file from before revisions, every field that names it. */
export function grantIdentity(grant: OAuthTokens): string {
  const { revision, login_id, access_token, refresh_token, expires_at, client_id, token_endpoint } =
    grant;
  return JSON.stringify([
    revision,
    login_id,
    access_token,
    refresh_token,
    expires_at,
    client_id,
    token_endpoint,
  ]);
}

export function sameLogoutEpoch(a: string, b: string): boolean {
  const ea = logoutEpochOf(a);
  const eb = logoutEpochOf(b);
  return ea !== null && eb !== null && ea === eb;
}

function nextGenerationId(currentGen: string, freshEpoch: boolean): string {
  return `${freshEpoch ? randomUUID() : logoutEpochOf(currentGen)}/${randomUUID()}`;
}

async function isUntaggedCorrupt(currentGen: string, path: string): Promise<boolean> {
  if (taggedEpochOf(currentGen) !== null) return false;
  return (await readStoreSnapshotOrCorrupt(path)).store === null;
}

export async function storeGeneration(path = credentialPath()): Promise<string> {
  return generationFromRaw(await readRawStoreBytes(path));
}

export async function readStoreSnapshot(
  path = credentialPath(),
): Promise<{ generation: string; store: ReadResult }> {
  const raw = await readRawStoreBytes(path);
  return { generation: generationFromRaw(raw), store: parseRawStore(raw) };
}

export async function readStoreSnapshotOrCorrupt(
  path = credentialPath(),
): Promise<{ generation: string; store: ReadResult | null }> {
  const raw = await readRawStoreBytes(path);
  const generation = generationFromRaw(raw);
  try {
    return { generation, store: parseRawStore(raw) };
  } catch (err) {
    if (!(err instanceof AuthError) || err.code !== "INVALID_STORE") throw err;
    return { generation, store: null };
  }
}

export type StoreFence =
  | string
  | {
      expected: string;
      allowIf?: (read: () => Promise<ReadResult>, currentGen: string) => Promise<boolean>;
    };

type StoreChange = (
  read: () => Promise<ReadResult>,
  currentGen: string,
) => Promise<Credentials | null | undefined>;

async function verifyFence(
  fence: StoreFence,
  currentGen: string,
  read: () => Promise<ReadResult>,
): Promise<void> {
  const expected = typeof fence === "string" ? fence : fence.expected;
  if (currentGen === expected) return;
  const allowed =
    typeof fence !== "string" && fence.allowIf ? await fence.allowIf(read, currentGen) : false;
  if (!allowed) throw ErrLoginChanged();
}

export async function updateStore(
  fence: StoreFence,
  change: StoreChange,
  path = credentialPath(),
  opts: {
    signal?: AbortSignal;
    bumpLogoutEpoch?: boolean;
    beforeRename?: () => void;
    afterCommit?: () => Promise<void>;
  } = {},
): Promise<string> {
  return withStoreLock(
    path,
    async () => {
      opts.signal?.throwIfAborted();
      const raw = await readRawStoreBytes(path);
      const currentGen = generationFromRaw(raw);
      const read = async () => parseRawStore(raw);
      await verifyFence(fence, currentGen, read);
      const next = await change(read, currentGen);
      if (next === undefined) return currentGen;
      const freshEpoch =
        opts.bumpLogoutEpoch === true ||
        next === null ||
        (await isUntaggedCorrupt(currentGen, path));
      const newId = nextGenerationId(currentGen, freshEpoch);
      const body = serializeStoreRecord(next, newId);
      const committedGen = generationOf(newId, body);
      await writeRecordAtomic(path, body, opts.signal, opts.beforeRename);
      if (opts.afterCommit) {
        try {
          await opts.afterCommit();
        } catch {
          // Commit point already landed at fs.rename; never fail on best-effort post-commit cleanup.
        }
      }
      return committedGen;
    },
    opts.signal,
  );
}

const LOCK_WAIT_MS = 15_000;
const LOCK_WAIT_NS = BigInt(LOCK_WAIT_MS) * 1_000_000n;
const LOCK_OWNER_RE =
  /^(\d+):(\d+):([^:\s]+):([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;
const UNSUPPORTED_LOCK_CODES = new Set([
  "ENOSYS",
  "EOPNOTSUPP",
  "ENOTSUP",
  "EROFS",
  "EACCES",
  "EPERM",
]);

// Automatic dead-lock reclaim assumes a local credential directory. On Linux
// both kernel boot_id and PID namespace are required; when locality cannot be
// established, reclaim is disabled ("unverified") and callers fail closed.
async function computeLockScope(): Promise<string> {
  if (process.platform === "linux") {
    const [boot, ns] = await Promise.all([
      fs
        .readFile("/proc/sys/kernel/random/boot_id", "utf8")
        .then((raw) => raw.trim().replace(/[^a-zA-Z0-9._-]/g, "_"))
        .catch(() => ""),
      fs
        .readlink("/proc/self/ns/pid")
        .then((raw) => raw.replace(/[^a-zA-Z0-9._-]/g, "_"))
        .catch(() => ""),
    ]);
    return boot && ns ? `${boot}-${ns}` : "unverified";
  }
  const host = hostname().replace(/[^a-zA-Z0-9._-]/g, "_");
  return host || "unverified";
}

const PERMISSION_ERR_CODES = new Set(["EACCES", "EPERM"]);
const DEAD_LINUX_PROC_STATES = new Set(["Z", "X", "x"]);

async function readLinuxProcState(pid: number): Promise<{ state: string; startId: string } | null> {
  if (process.platform !== "linux") return null;
  try {
    const stat = await fs.readFile(`/proc/${pid}/stat`, "utf8");
    const close = stat.lastIndexOf(")");
    if (close === -1) return null;
    const fields = stat
      .slice(close + 1)
      .trim()
      .split(/\s+/);
    const state = fields[0] ?? "";
    const start = fields[19];
    return { state, startId: start && /^\d+$/.test(start) ? start : "0" };
  } catch {
    return null;
  }
}

async function processStartId(pid: number): Promise<string> {
  return (await readLinuxProcState(pid))?.startId ?? "0";
}

async function releaseOwnedLock(lockPath: string, mine: string): Promise<void> {
  try {
    if ((await fs.readFile(lockPath, "utf8").catch(() => "")) === mine) {
      await fs.rm(lockPath, { force: true });
    }
  } catch {
    // Commit already landed (or caller error is already propagating); never reject on lock cleanup.
  }
}

export type LockOwnerState = "live" | "dead" | "unverifiable";

export async function createLockOwner(): Promise<string> {
  const scope = await computeLockScope();
  return `${process.pid}:${await processStartId(process.pid)}:${scope}:${randomUUID()}`;
}

export async function classifyLockOwner(owner: string): Promise<LockOwnerState> {
  return await classifyOwnerWithScope(owner, await computeLockScope());
}

export async function withCredentialStoreLock<T>(
  task: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  return await withStoreLock(credentialPath(), task, signal);
}

export async function withStoreLock<T>(
  path: string,
  task: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  signal?.throwIfAborted();
  await ensureDir(dirname(path));
  const lock = `${path}.lock`;
  const scope = await computeLockScope();
  const mine = `${process.pid}:${await processStartId(process.pid)}:${scope}:${randomUUID()}`;
  const startNs = process.hrtime.bigint();
  let blockedBy = lock;
  for (;;) {
    const attempt = await take(lock, mine, scope);
    if (attempt.acquired) break;
    blockedBy = attempt.blockedBy;
    signal?.throwIfAborted();
    if (process.hrtime.bigint() - startNs >= LOCK_WAIT_NS) throw storeBusy(blockedBy);
    await new Promise((wait) => setTimeout(wait, 20));
  }
  try {
    return await task();
  } finally {
    await releaseOwnedLock(lock, mine);
  }
}

async function ensureReadableLockMode(fh: fs.FileHandle, target: string): Promise<void> {
  await fh.chmod(FILE_MODE);
  if (process.platform === "win32") return;
  const stat = await fh.stat();
  if ((stat.mode & 0o600) !== 0o600) throw storeLockUnsupported(target, "EACCES");
}

async function createLockFile(target: string, owner: string): Promise<boolean> {
  let fh: fs.FileHandle;
  try {
    fh = await fs.open(target, "wx", FILE_MODE);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "EEXIST") return false;
    if (code && UNSUPPORTED_LOCK_CODES.has(code)) throw storeLockUnsupported(target, code);
    throw err;
  }
  try {
    await ensureReadableLockMode(fh, target);
    await fh.writeFile(owner, "utf8");
    await fh.close();
    return true;
  } catch (err) {
    await fh.close().catch(() => {});
    await fs.rm(target, { force: true }).catch(() => {});
    throw err;
  }
}

type TakeResult = { acquired: true } | { acquired: false; blockedBy: string };

async function take(lock: string, mine: string, scope: string): Promise<TakeResult> {
  if (await createLockFile(lock, mine)) return { acquired: true };
  if (!(await hasDeadOwner(lock, scope))) return { acquired: false, blockedBy: lock };
  return reclaimDeadLock(lock, mine, scope);
}

async function hasDeadOwner(lockPath: string, scope: string): Promise<boolean> {
  const owner = await fs.readFile(lockPath, "utf8").catch(() => null);
  return owner !== null && (await isDeadOwner(owner, scope));
}

async function reclaimDeadLock(lock: string, mine: string, scope: string): Promise<TakeResult> {
  const reclaim = `${lock}.reclaim`;
  if (!(await createLockFile(reclaim, mine))) {
    if (await hasDeadOwner(reclaim, scope)) throw storeBusy(reclaim);
    return { acquired: false, blockedBy: reclaim };
  }
  try {
    if (await hasDeadOwner(lock, scope)) await fs.rm(lock, { force: true });
    return (await createLockFile(lock, mine))
      ? { acquired: true }
      : { acquired: false, blockedBy: lock };
  } finally {
    await releaseOwnedLock(reclaim, mine);
  }
}

async function isDeadLinuxProcess(pid: number, recordedStart: string): Promise<boolean> {
  const proc = await readLinuxProcState(pid);
  if (!proc) return false;
  if (DEAD_LINUX_PROC_STATES.has(proc.state)) return true;
  if (recordedStart === "0") return false;
  return proc.startId !== "0" && proc.startId !== recordedStart;
}

function parseScopedOwner(owner: string, scope: string): { pid: number; startId: string } | null {
  if (scope === "unverified") return null;
  const match = LOCK_OWNER_RE.exec(owner.trim());
  if (!match || match[3] !== scope) return null;
  const pid = Number(match[1]);
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  return { pid, startId: match[2]! };
}

async function classifyOwnerWithScope(owner: string, scope: string): Promise<LockOwnerState> {
  const parsed = parseScopedOwner(owner, scope);
  if (!parsed) return "unverifiable";
  try {
    process.kill(parsed.pid, 0);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ESRCH") return "dead";
    return code === "EPERM" ? "live" : "unverifiable";
  }
  if (process.platform !== "linux") return "live";
  return (await isDeadLinuxProcess(parsed.pid, parsed.startId)) ? "dead" : "live";
}

async function isDeadOwner(owner: string, scope: string): Promise<boolean> {
  return (await classifyOwnerWithScope(owner, scope)) === "dead";
}

const storeBusy = (lock: string) => {
  const hint = `Run the command again in a moment; only delete ${lock} if you are sure no other HyperFrames command is running.`;
  return new AuthError(
    "STORE_BUSY",
    `Another HyperFrames command is changing your sign-in (${lock}). ${hint}`,
    hint,
  );
};

const storeLockUnsupported = (lock: string, code: string) => {
  const hint =
    "Point HYPERFRAMES_CONFIG_DIR at a local writable directory that supports exclusive file creation.";
  return new AuthError(
    "STORE_LOCK_UNSUPPORTED",
    `Credential directory cannot create exclusive lock ${lock} (${code}). ${hint}`,
    hint,
  );
};

export async function deleteStore(path = credentialPath()): Promise<void> {
  await withStoreLock(path, async () => {
    const body = serializeStoreRecord(null, `${randomUUID()}/${randomUUID()}`);
    await writeRecordAtomic(path, body);
  });
}

export async function clearUnreadableStore(path = credentialPath()): Promise<void> {
  await withStoreLock(path, async () => {
    try {
      await fs.readFile(path);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT") throw ErrLoginChanged();
      if (!code || !PERMISSION_ERR_CODES.has(code)) throw err;
      const body = serializeStoreRecord(null, `${randomUUID()}/${randomUUID()}`);
      await writeRecordAtomic(path, body);
      return;
    }
    throw ErrLoginChanged();
  });
}

export type LogoutSnapshot =
  | {
      kind: "readable";
      generation: string;
      store: ReadResult;
      baselineApiKey?: string;
      baselineApiKeyId?: string;
      baselineKeyGen: string;
    }
  | { kind: "corrupt"; generation: string }
  | { kind: "unreadable" };

async function readLogoutRaw(path: string): Promise<LogoutSnapshot> {
  let raw: Buffer | null;
  try {
    raw = await fs.readFile(path);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      return {
        kind: "readable",
        generation: "absent",
        store: { credentials: {}, source: "absent" },
        baselineKeyGen: "absent",
      };
    }
    if (code && PERMISSION_ERR_CODES.has(code)) return { kind: "unreadable" };
    throw err;
  }
  const generation = generationFromRaw(raw);
  try {
    const store = parseRawStore(raw);
    return {
      kind: "readable",
      generation,
      store,
      baselineApiKey: store.credentials.api_key,
      baselineApiKeyId: store.credentials.api_key_id,
      baselineKeyGen: generation,
    };
  } catch (err) {
    if (!(err instanceof AuthError) || err.code !== "INVALID_STORE") throw err;
    return { kind: "corrupt", generation };
  }
}

function selectPinnedApiKeyId(
  locked: Extract<LogoutSnapshot, { kind: "readable" }>,
  unchangedBeforePin: boolean,
): string | undefined {
  if (!unchangedBeforePin || !locked.store.credentials.api_key) {
    return locked.store.credentials.api_key_id;
  }
  return locked.store.credentials.api_key_id ?? randomUUID();
}

async function pinOAuthUnderLock(
  path: string,
  initial: Extract<LogoutSnapshot, { kind: "readable" }>,
  initialOAuth: OAuthTokens,
): Promise<LogoutSnapshot> {
  const locked = await readLogoutRaw(path);
  if (locked.kind !== "readable") throw ErrLoginChanged();
  const currentOAuth = locked.store.credentials.oauth;
  if (!currentOAuth || !sameOAuthSession(currentOAuth, initialOAuth)) throw ErrLoginChanged();
  const unchangedBeforePin = locked.generation === initial.generation;
  if (currentOAuth.login_id) {
    return {
      ...locked,
      baselineApiKey: initial.baselineApiKey,
      baselineApiKeyId: initial.baselineApiKeyId,
      baselineKeyGen: initial.generation,
    };
  }
  const pinnedApiKeyId = selectPinnedApiKeyId(locked, unchangedBeforePin);
  const pinned: Credentials = {
    ...locked.store.credentials,
    ...(pinnedApiKeyId ? { api_key_id: pinnedApiKeyId } : {}),
    oauth: { ...currentOAuth, login_id: randomUUID() },
  };
  const newId = nextGenerationId(locked.generation, false);
  const body = serializeStoreRecord(pinned, newId);
  const committedGen = generationOf(newId, body);
  await writeRecordAtomic(path, body);
  return {
    kind: "readable",
    generation: committedGen,
    store: { credentials: pinned, source: "file_json" },
    baselineApiKey: initial.baselineApiKey,
    baselineApiKeyId: unchangedBeforePin ? pinnedApiKeyId : initial.baselineApiKeyId,
    baselineKeyGen: unchangedBeforePin ? committedGen : initial.generation,
  };
}

export async function pinOAuthLoginId(path = credentialPath()): Promise<LogoutSnapshot> {
  const initial = await readLogoutRaw(path);
  const initialOAuth = initial.kind === "readable" ? initial.store.credentials.oauth : undefined;
  if (!initialOAuth || initialOAuth.login_id || initial.kind !== "readable") {
    return initial;
  }
  return withStoreLock(path, () => pinOAuthUnderLock(path, initial, initialOAuth));
}

/**
 * True when `credentials` carries any unrecognized/foreign data captured
 * on a hidden passthrough slot — either a top-level unknown key, or an
 * unknown key inside the `oauth` / `user` sub-objects.
 *
 * The cleanup path (`clearOAuth`) uses this to decide between deleting the
 * file and writing a credential-less remnant. When no known credential
 * survives BUT foreign data does, that data may be a future credential or
 * metadata key another CLI owns — deleting the file would clobber exactly
 * what the cross-CLI forward-compatibility contract promises to preserve.
 * So those paths write the remaining record (carrying the unknown bag)
 * instead of deleting. Only when nothing worth preserving remains do they
 * delete.
 */
export function hasPreservedUnknownData(credentials: Credentials): boolean {
  if (hasUnknownBag(credentials[UNKNOWN])) return true;
  if (hasUnknownBag(credentials.oauth?.[UNKNOWN])) return true;
  if (hasUnknownBag(credentials.user?.[UNKNOWN])) return true;
  return false;
}

function hasUnknownBag(bag: Record<string, unknown> | undefined): boolean {
  return bag !== undefined && Object.keys(bag).length > 0;
}

export function sameOAuthSession(a: OAuthTokens, b: OAuthTokens): boolean {
  if (a.login_id && b.login_id) return a.login_id === b.login_id;
  return (
    a.access_token === b.access_token &&
    a.refresh_token === b.refresh_token &&
    a.client_id === b.client_id &&
    a.token_endpoint === b.token_endpoint
  );
}

export type ClearOAuthResult = "cleared" | "noop" | "login_changed";

/** Remove only the matching `oauth` block. Used by `auth logout --keep-api-key`. */
export async function clearOAuth(
  path = credentialPath(),
  targetOAuth?: OAuthTokens,
  opts: { expected?: string; onRemoved?: (oauth: OAuthTokens) => void } = {},
): Promise<ClearOAuthResult> {
  const snapshot = opts.expected !== undefined ? undefined : await readStoreSnapshot(path);
  const expected = opts.expected ?? snapshot!.generation;
  const matchTarget = targetOAuth ?? snapshot?.store.credentials.oauth;
  let outcome: ClearOAuthResult = "noop";
  try {
    await updateStore(
      {
        expected,
        allowIf: async (read, currentGen) => {
          if (!sameLogoutEpoch(currentGen, expected)) return false;
          const { credentials, source } = await read();
          if (source === "absent" || !credentials.oauth) return false;
          return matchTarget !== undefined && sameOAuthSession(credentials.oauth, matchTarget);
        },
      },
      async (read) => {
        const { credentials, source } = await read();
        if (source === "absent" || !credentials.oauth) {
          outcome = "noop";
          return source === "absent" ? null : credentials;
        }
        if (!matchTarget || !sameOAuthSession(credentials.oauth, matchTarget)) {
          outcome = "login_changed";
          return undefined;
        }
        outcome = "cleared";
        opts.onRemoved?.(credentials.oauth);
        return withoutOAuth(credentials);
      },
      path,
      { bumpLogoutEpoch: true },
    );
  } catch (err) {
    if (err instanceof AuthError && err.code === "LOGIN_CHANGED") return "login_changed";
    throw err;
  }
  return outcome;
}

function withoutOAuth(credentials: Credentials): Credentials | null {
  // Drop oauth, keep everything else (api_key, the friendly-display
  // user block, and any unknown/foreign keys) so a logout that only
  // clears the OAuth session doesn't silently wipe co-located data.
  const next: Credentials = { ...credentials };
  delete next.oauth;
  if (!next.api_key && !hasPreservedUnknownData(next)) {
    // Nothing worth preserving survives. The leftover user block had no
    // friendly fields and there's no foreign/unknown data to round-trip,
    // so this is orphaned metadata with no credential to attach to — drop
    // the file. (A surviving top-level / user-block unknown key, by
    // contrast, may be a future credential another CLI owns, so we keep
    // the file in that case.)
    return null;
  }
  return next;
}

async function ensureDir(dir: string, tightenExisting = true): Promise<void> {
  let created = false;
  try {
    const stat = await fs.stat(dir);
    if (!stat.isDirectory()) {
      throw ErrInvalidStore(`${dir} exists and is not a directory`);
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    const parent = dirname(dir);
    if (parent !== dir) await ensureDir(parent, false);
    await createMissingDir(dir);
    created = true;
  }
  if (created || tightenExisting) {
    await fs.chmod(dir, DIR_MODE).catch(() => {});
  }
}

async function createMissingDir(dir: string): Promise<void> {
  try {
    await fs.mkdir(dir, { mode: DIR_MODE });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    const stat = await fs.stat(dir);
    if (!stat.isDirectory()) {
      throw ErrInvalidStore(`${dir} exists and is not a directory`);
    }
  }
}

function parseJsonStore(text: string): Credentials {
  const obj = parseJsonObject(text, "credential file root");
  const out: Credentials = {};
  const apiKey = pickRequiredStringOrAbsent(obj, "api_key", "api_key");
  if (apiKey !== undefined) {
    if (!isHeaderSafe(apiKey)) {
      throw ErrInvalidStore("api_key must not contain control characters");
    }
    out.api_key = apiKey;
    const apiKeyId = pickNonEmptyString(obj, "api_key_id");
    if (apiKeyId) out.api_key_id = apiKeyId;
  }
  if (obj["oauth"] !== undefined && obj["oauth"] !== null) {
    out.oauth = parseOAuth(obj["oauth"]);
  }
  if (obj["user"] !== undefined && obj["user"] !== null) {
    out.user = parseUser(obj["user"]);
  }
  // Capture any top-level keys this CLI version doesn't model so the
  // next write round-trips them instead of dropping another CLI's data.
  const unknownRoot = collectUnknown(obj, KNOWN_ROOT_KEYS);
  if (unknownRoot) out[UNKNOWN] = unknownRoot;
  return out;
}

/** Optional-field picker variants used by the data-driven parsers. */
type FieldPicker = "header_safe" | "non_empty";

const PICKERS: Record<
  FieldPicker,
  (obj: Record<string, unknown>, key: string) => string | undefined
> = {
  header_safe: pickHeaderSafeString,
  non_empty: pickNonEmptyString,
};

/**
 * Copy each `[field, picker]` from `obj` onto `out` when the picker
 * yields a value. Data-driven so the optional-field handling stays a
 * single loop instead of a long if-chain per parser. `out` is written
 * through an index cast — the `spec` field names are the contract that
 * keeps the assignments type-correct at the call site.
 */
function assignOptionalStrings(
  out: object,
  obj: Record<string, unknown>,
  spec: readonly [string, FieldPicker][],
): void {
  const target = out as Record<string, unknown>;
  for (const [field, picker] of spec) {
    const v = PICKERS[picker](obj, field);
    if (v) target[field] = v;
  }
}

const OAUTH_OPTIONAL: readonly [string, FieldPicker][] = [
  ["client_id", "header_safe"],
  ["token_endpoint", "non_empty"],
  ["revoke_endpoint", "non_empty"],
  ["login_id", "non_empty"],
  ["revision", "non_empty"],
  ["refresh_token", "header_safe"],
  ["expires_at", "non_empty"],
  ["scope", "non_empty"],
  ["token_type", "non_empty"],
];

function parseOAuth(raw: unknown): OAuthTokens {
  const obj = asJsonObject(raw, "oauth");
  const accessToken = pickHeaderSafeString(obj, "access_token");
  if (!accessToken) {
    throw ErrInvalidStore("oauth.access_token must be a non-empty string with no control chars");
  }
  const out: OAuthTokens = { access_token: accessToken };
  assignOptionalStrings(out, obj, OAUTH_OPTIONAL);
  const unknownOAuth = collectUnknown(obj, KNOWN_OAUTH_KEYS);
  if (unknownOAuth) out[UNKNOWN] = unknownOAuth;
  return out;
}

const USER_OPTIONAL: readonly [string, FieldPicker][] = [
  ["email", "non_empty"],
  ["first_name", "non_empty"],
  ["last_name", "non_empty"],
  ["username", "non_empty"],
];

/**
 * Parse the friendly-display `user` block. Every field is optional and
 * lenient — a wrong-typed or empty value is simply skipped rather than
 * rejected, because this is additive METADATA, not a credential, and a
 * malformed sub-field must never block resolving a perfectly good
 * api_key / oauth token. (Contrast with `parseOAuth`, where a missing
 * access_token is a hard error.) Unknown keys round-trip.
 */
function parseUser(raw: unknown): StoredUserInfo {
  const obj = asJsonObject(raw, "user");
  const out: StoredUserInfo = {};
  assignOptionalStrings(out, obj, USER_OPTIONAL);
  const owner = parseProfileOwner(obj["owner"]);
  if (owner) out.owner = owner;
  const unknownUser = collectUnknown(obj, KNOWN_USER_KEYS);
  if (unknownUser) out[UNKNOWN] = unknownUser;
  return out;
}

function parseProfileOwner(raw: unknown): ProfileStamp | undefined {
  const { type, api_key_id, login_id, verified } = (raw ?? {}) as Record<string, unknown>;
  const id = type === "api_key" ? api_key_id : login_id;
  if (typeof id !== "string" || id === "" || !verified || typeof verified !== "object") {
    return undefined;
  }
  const fields: ProfileFields = {};
  assignOptionalStrings(fields, verified as Record<string, unknown>, USER_OPTIONAL);
  if (type === "api_key") return { type, api_key_id: id, verified: fields };
  return type === "oauth" ? { type, login_id: id, verified: fields } : undefined;
}

/** Narrow `raw` to a plain JSON object or throw a labelled error. */
function asJsonObject(raw: unknown, label: string): Record<string, unknown> {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw ErrInvalidStore(`${label} must be a JSON object`);
  }
  return raw as Record<string, unknown>;
}

/**
 * Return a shallow copy of every entry in `obj` whose key is not in
 * `known`, or `undefined` when there are none. Used to capture
 * unrecognized JSON for verbatim re-emission on the next write.
 */
function collectUnknown(
  obj: Record<string, unknown>,
  known: Set<string>,
): Record<string, unknown> | undefined {
  let bag: Record<string, unknown> | undefined;
  for (const key of Object.keys(obj)) {
    if (known.has(key)) continue;
    (bag ??= {})[key] = obj[key];
  }
  return bag;
}

function parseJsonObject(text: string, label: string): Record<string, unknown> {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    throw ErrInvalidStore(`invalid JSON: ${(err as Error).message}`);
  }
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw ErrInvalidStore(`${label} must be a JSON object`);
  }
  return raw as Record<string, unknown>;
}

function pickNonEmptyString(obj: Record<string, unknown>, key: string): string | undefined {
  const v = obj[key];
  return typeof v === "string" && v.length > 0 ? v : undefined;
}

/** Like `pickNonEmptyString` but rejects values containing control chars. */
function pickHeaderSafeString(obj: Record<string, unknown>, key: string): string | undefined {
  const v = pickNonEmptyString(obj, key);
  return v !== undefined && isHeaderSafe(v) ? v : undefined;
}

/**
 * Header-safety check for credential strings: reject any string with
 * CR, LF, NUL, or other C0 control characters. Without this, a
 * malicious credentials.json could smuggle extra request headers via
 * `Authorization` / `x-api-key` (RFC 7230 header injection).
 */
export function isHeaderSafe(s: string): boolean {
  // Reject U+0000-U+001F (C0 controls) and U+007F (DEL) — bytes that
  // aren't allowed in HTTP header values. Using charCodeAt avoids
  // embedding control characters in regex source (lint requirement).
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x20 || c === 0x7f) return false;
  }
  return true;
}

/**
 * Strict variant: returns the string when present and non-empty,
 * `undefined` when the key is absent or null, and throws when the
 * field is present-but-invalid (wrong type or empty string).
 */
function pickRequiredStringOrAbsent(
  obj: Record<string, unknown>,
  key: string,
  errorLabel: string,
): string | undefined {
  const v = obj[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "string" || v.length === 0) {
    throw ErrInvalidStore(`${errorLabel} must be a non-empty string`);
  }
  return v;
}

function serializeCredentials(c: Credentials): Record<string, unknown> {
  // Re-emit unrecognized top-level keys first so the known fields below
  // are authoritative (collectUnknown already excludes known keys, so
  // there's no real collision — this is belt-and-suspenders).
  const out: Record<string, unknown> = { ...(c[UNKNOWN] ?? {}) };
  if (c.api_key) {
    out["api_key"] = c.api_key;
    if (c.api_key_id) out["api_key_id"] = c.api_key_id;
  }
  if (c.oauth) out["oauth"] = serializeOAuth(c.oauth);
  if (c.user) {
    const user = serializeUser(c.user);
    // Omit an all-empty user block entirely (no empty `"user": {}` litter).
    if (Object.keys(user).length > 0) out["user"] = user;
  }
  return out;
}

const SERIALIZED_OAUTH_KEYS = [
  "refresh_token",
  "expires_at",
  "scope",
  "token_type",
  "client_id",
  "token_endpoint",
  "revoke_endpoint",
  "login_id",
  "revision",
] as const;

function serializeOAuth(o: OAuthTokens): Record<string, unknown> {
  const oauth: Record<string, unknown> = { ...(o[UNKNOWN] ?? {}) };
  oauth["access_token"] = o.access_token;
  for (const key of SERIALIZED_OAUTH_KEYS) if (o[key]) oauth[key] = o[key];
  return oauth;
}

function serializeUser(u: StoredUserInfo): Record<string, unknown> {
  const user: Record<string, unknown> = { ...(u[UNKNOWN] ?? {}) };
  if (u.email) user["email"] = u.email;
  if (u.first_name) user["first_name"] = u.first_name;
  if (u.last_name) user["last_name"] = u.last_name;
  if (u.username) user["username"] = u.username;
  if (u.owner) user["owner"] = { ...u.owner, verified: { ...u.owner.verified } };
  return user;
}

/**
 * Legacy-plaintext heuristic. HeyGen API keys come in multiple formats
 * (`sk_V2_…`, historic `hg_…`, partner keys, etc.) and the CLI should
 * NOT shape-check them — the backend's `/v3/users/me` is the source of
 * truth and the existing `auth login` rollback handles bad keys cleanly.
 * We only require: a single line, printable, of reasonable length, and
 * header-safe (no CR/LF). JSON files are detected separately by the
 * leading `{`, so this path can't swallow a JSON fragment.
 */
function looksLikeApiKey(s: string): boolean {
  if (s.length < 8) return false;
  if (!isHeaderSafe(s)) return false;
  // Single line of printable ASCII (excluding space, since real keys
  // don't contain spaces — a space-bearing blob is almost certainly
  // not a credential).
  return /^[!-~]+$/.test(s);
}
