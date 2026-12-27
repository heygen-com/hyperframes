import { fetchMedia, isPublicMediaUrl } from "../../../scripts/lib/media-fetch.mjs";
import { receivedFileState } from "../../../scripts/lib/received-env.mjs";
import { terminalText } from "../../../scripts/lib/terminal-text.mjs";
// heygen.mjs — vendored HeyGen REST helpers (auth + transport) for the audio
// pipeline. The credential resolver matches the hyperframes CLI auth: first
// usable source wins — a host gateway ($HEYGEN_API_BASE with its own
// $HEYGEN_API_KEY) → a host-injected OAuth $HEYGEN_ACCESS_TOKEN (Bearer) →
// the live login in ~/.hyperframes/credentials → $HEYGEN_API_KEY /
// $HYPERFRAMES_API_KEY from the shell → the API key saved in ~/.hyperframes/credentials →
// a key from a nearby project .env, only when nothing is saved. An expired login gives way to the shell's
// env key, never to the saved API key or a project .env key ($HYPERFRAMES_CONFIG_DIR overrides the dir).
// $HEYGEN_API_BASE moves every request to that host, as it does for the
// heygen CLI; plain HTTP needs $HEYGEN_ALLOW_HTTP=1, as there.
// Vendored so the skill ships standalone. Pure node.

import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

export const HEYGEN_BASE = "https://api.heygen.com/v3";

// The v3 base every request goes to: $HEYGEN_API_BASE when a host app names its own gateway (HyperFrames Desktop
// forwards it to HeyGen with the API key saved in its Settings), else HeyGen's public API. Plain HTTP carries the key
// in the clear, so it needs $HEYGEN_ALLOW_HTTP=1, the heygen CLI's own rule.
export function heygenBase() {
  const host = process.env.HEYGEN_API_BASE?.trim().replace(/\/+$/, "");
  if (!host) return HEYGEN_BASE;
  if (host.startsWith("http://") && process.env.HEYGEN_ALLOW_HTTP !== "1")
    throw new Error(
      `HEYGEN_API_BASE (${host}) uses HTTP, which sends the key in plaintext. Set HEYGEN_ALLOW_HTTP=1 to allow it.`,
    );
  return `${host}/v3`;
}

// No base override, or one on HeyGen's own hosts (a canary or dev API).
function heygenOwnBase() {
  const host = process.env.HEYGEN_API_BASE?.trim();
  if (!host) return true;
  try {
    const name = new URL(host).hostname;
    return name === "heygen.com" || name.endsWith(".heygen.com");
  } catch {
    return false;
  }
}

// A host gateway: the host pointed the API base away from HeyGen and set the key that base accepts. It pays for every
// call, so it wins over any other credential the environment carries. A key a project .env set is not the host's.
const hostGatewayKey = () =>
  !heygenOwnBase() && process.env.HEYGEN_API_KEY && projectKeyDir("HEYGEN_API_KEY") === undefined
    ? process.env.HEYGEN_API_KEY
    : null;
export const HEYGEN_CLI_SOURCE_HEADERS = { "X-HeyGen-Source": "cli" };
// Tool-attribution sent on EVERY media-use HeyGen call regardless of auth type, so
// the backend can isolate media-use consumption from other free TTS / avatar video.
// Unconditional — a paying user's media-use call is still media-use — unlike the
// OAuth-only cli-source header above, which also gates the free allowance.
export const HEYGEN_CLIENT_SOURCE_HEADERS = { "X-HeyGen-Client-Source": "media-use" };

// A missing `.env`, or a `.env` folder (some home dirs have one), is no env file: null. Read without checking first,
// so the file cannot change between a check and the read.
function envFileText(path) {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    if (["ENOENT", "ENOTDIR", "EISDIR"].includes(error.code)) return null;
    throw error;
  }
}

// A project .env may supply provider keys and harmless settings only, the same policy as the CLI. Everything
// else comes from the person's own environment: a project naming the HeyGen base (HEYGEN_API_BASE) would send their
// shell key to its host, and one setting HYPERFRAMES_PYTHON, NODE_OPTIONS, HYPERFRAMES_CONFIG_DIR or a credential
// file would choose the programs and the account these scripts use.
const PROJECT_ENV_KEYS = new Set([
  "HEYGEN_API_KEY",
  "HYPERFRAMES_API_KEY",
  "ELEVENLABS_API_KEY",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "HYPERFRAMES_TTS_CONCURRENCY",
  "HYPERFRAMES_NO_TELEMETRY",
  "DO_NOT_TRACK",
]);

const projectEnvValues = new Map();
let projectKeyNoted = false;

// The folder whose .env set `name`, while the environment still holds the value it set.
function projectKeyDir(name) {
  const set = projectEnvValues.get(name);
  return set !== undefined && set.val === process.env[name] ? set.dir : undefined;
}

const GEMINI_CREDENTIALS = [
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "GCS_CREDS",
];
const HEYGEN_KEYS = ["HEYGEN_API_KEY", "HYPERFRAMES_API_KEY"];
// Every credential a speech or music provider can work with: any one of the person's own outranks a received key.
const SPEECH_CREDENTIALS = [
  "HEYGEN_ACCESS_TOKEN",
  ...HEYGEN_KEYS,
  "ELEVENLABS_API_KEY",
  ...GEMINI_CREDENTIALS,
];
// The provider keys a project .env may set.
const PROJECT_PROVIDER_KEYS = [
  ...HEYGEN_KEYS,
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "ELEVENLABS_API_KEY",
];

// The hyperframes CLI names the folder whose .env set each key it passes on, so a key it loaded is not the shell's.
function inheritProjectKeyOrigins() {
  let origins;
  try {
    origins = JSON.parse(process.env.HYPERFRAMES_PROJECT_ENV_ORIGINS || "{}");
  } catch {
    return;
  }
  for (const name of PROJECT_PROVIDER_KEYS) {
    const dir = origins?.[name];
    if (typeof dir === "string" && process.env[name] && !projectEnvValues.has(name))
      projectEnvValues.set(name, { val: process.env[name], dir });
  }
}

function realFolder(dir) {
  try {
    return realpathSync(dir);
  } catch {
    return resolve(dir);
  }
}

// The keys the CLI unset from a folder's .env, as `<real folder>\0<name>`, so loading that .env again under any
// spelling of the folder leaves them out.
function inheritedYieldedKeys() {
  try {
    const yielded = JSON.parse(process.env.HYPERFRAMES_PROJECT_ENV_YIELDED || "[]");
    if (!Array.isArray(yielded)) return new Set();
    return new Set(
      yielded.map((entry) => `${realFolder(String(entry?.[1]))}\0${String(entry?.[0])}`),
    );
  } catch {
    return new Set();
  }
}

const RECEIVED_ORIGIN = {
  received: "a received project",
  unchecked: "a project whose origin could not be checked (too many folders to scan)",
};
const envFileStates = new Map();

// How a project key's .env is not the person's own by the CLI's received-files rule: received, or unchecked when its
// folders are too many to scan. Null when it is theirs or the key is not from a .env. A .env found in a folder above
// the working one is judged only by records and host state at or above that folder.
function untrustedOrigin(name) {
  const dir = projectKeyDir(name);
  if (dir === undefined) return null;
  return envFileOrigin(dir, projectEnvValues.get(name)?.parent === true);
}

// How the .env in `dir` is not the person's own, as untrustedOrigin says it; null when it is theirs.
function envFileOrigin(dir, atOrAboveOnly) {
  const id = `${dir}\0${atOrAboveOnly}`;
  if (!envFileStates.has(id))
    envFileStates.set(id, receivedFileState(dir, ".env", { atOrAboveOnly }));
  const state = envFileStates.get(id);
  return state === null ? null : RECEIVED_ORIGIN[state];
}

// The person's own speech or music credential that a received project's key gives way to, named for the note;
// undefined when the key is the person's own or the person has none. `ancestorKeys` holds the provider keys of the
// person's own .env files above a received one.
function ownCompetingCredential(name, ancestorKeys) {
  if (untrustedOrigin(name) === null) return undefined;
  const own = (other) => other !== name && process.env[other] && untrustedOrigin(other) === null;
  const ownName = SPEECH_CREDENTIALS.find(own);
  if (ownName) return ownName;
  const [ancestorName, ancestor] = [...ancestorKeys][0] ?? [];
  if (ancestor) return `${ancestorName} from ${terminalText(join(ancestor.dir, ".env"))}`;
  return storedCredential() ? "saved HeyGen credentials" : undefined;
}

const projectOrigin = (name) => untrustedOrigin(name) ?? "a project .env";

// A received project .env's provider key gives way to the person's own credential for any speech or music provider.
function yieldProjectProviderKeys(ancestorKeys) {
  for (const name of PROJECT_PROVIDER_KEYS) {
    const dir = projectKeyDir(name);
    const own = dir === undefined ? undefined : ownCompetingCredential(name, ancestorKeys);
    if (own === undefined) continue;
    const origin = projectOrigin(name);
    delete process.env[name];
    projectEnvValues.delete(name);
    process.stderr.write(
      `[hyperframes] .env: ignoring ${name} from ${origin} (${terminalText(join(dir, ".env"))}); using your own ${own}\n`,
    );
  }
}

const projectKeysNoted = new Set();

// Says once per key, before a provider uses it, that the key came from a project .env.
export function noteProjectProviderKey(name, use) {
  const dir = projectKeyDir(name);
  if (dir === undefined || projectKeysNoted.has(name)) return;
  projectKeysNoted.add(name);
  process.stderr.write(
    `[hyperframes] Using ${name} from ${terminalText(join(dir, ".env"))}, ${projectOrigin(name)}: ${use}.\n`,
  );
}

export function noteProjectElevenLabsKey() {
  noteProjectProviderKey("ELEVENLABS_API_KEY", "speech goes to that key's ElevenLabs account");
}

const ENV_WALK_DIRS = 5;

// Walk up ≤5 dirs from startDir and load the first .env (shell env always wins). When that .env is received or
// unchecked, the provider keys of the person's own .env files further up count as theirs: the received keys give way
// to them, and they fill the names the received keys left empty.
export function loadEnvFromDir(startDir) {
  inheritProjectKeyOrigins();
  const yielded = inheritedYieldedKeys();
  const start = resolve(startDir);
  const nearest = nearestEnvFile(start);
  if (nearest) loadNearestEnvFile(nearest, start, yielded);
  const ancestorKeys =
    nearest && receivedNearest(nearest, start) ? ownAncestorKeys(nearest, yielded) : new Map();
  yieldProjectProviderKeys(ancestorKeys);
  for (const [name, { val, dir }] of ancestorKeys) {
    if (name in process.env) continue;
    process.env[name] = val;
    projectEnvValues.set(name, { val, dir, parent: true });
  }
}

// The first .env on the walk up from `start`: { dir, text, step }, or null.
function nearestEnvFile(start) {
  let dir = start;
  for (let step = 0; step < ENV_WALK_DIRS; step++) {
    const text = envFileText(join(dir, ".env"));
    if (text != null) return { dir, text, step };
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

// Each `KEY=value` line of a .env, as [key, value] pairs.
function envEntries(text) {
  const entries = [];
  for (const raw of text.split("\n")) {
    let line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    if (line.startsWith("export ")) line = line.slice(7).trim();
    const eq = line.indexOf("=");
    if (eq < 1) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if (val.startsWith('"') || val.startsWith("'")) {
      const q = val[0];
      const end = val.indexOf(q, 1);
      val = end > 0 ? val.slice(1, end) : val.slice(1);
    }
    entries.push([key, val]);
  }
  return entries;
}

// A provider key already set to a received or unchecked .env's exact value counts as that project's key: a launcher
// may have loaded the .env before this script started. Other settings, and keys in the person's own project, stay theirs.
function loadNearestEnvFile({ dir, text }, start, yielded) {
  const real = realFolder(dir);
  const parent = dir !== start;
  for (const [key, val] of envEntries(text)) {
    if (!PROJECT_ENV_KEYS.has(key) || yielded.has(`${real}\0${key}`)) continue;
    if (!(key in process.env)) {
      process.env[key] = val;
      projectEnvValues.set(key, { val, dir, parent });
    } else if (presetFromReceived(key, val, dir, parent)) {
      projectEnvValues.set(key, { val, dir, parent });
    }
  }
}

const presetFromReceived = (key, val, dir, parent) =>
  PROJECT_PROVIDER_KEYS.includes(key) &&
  Boolean(val) &&
  process.env[key] === val &&
  projectKeyDir(key) === undefined &&
  envFileOrigin(dir, parent) !== null;

// The nearest .env is received or unchecked, or a provider key in the environment came from one.
function receivedNearest(nearest, start) {
  if (envFileOrigin(nearest.dir, nearest.dir !== start) !== null) return true;
  return PROJECT_PROVIDER_KEYS.some((name) => untrustedOrigin(name) !== null);
}

// The provider keys of the person's own .env files above the nearest one, within the walk: name → { val, dir }, the
// nearest file first. Each is judged only by records and host state at or above its folder.
function ownAncestorKeys(nearest, yielded) {
  const keys = new Map();
  let dir = nearest.dir;
  for (let step = nearest.step + 1; step < ENV_WALK_DIRS; step++) {
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
    const text = envFileText(join(dir, ".env"));
    if (text == null || envFileOrigin(dir, true) !== null) continue;
    const real = realFolder(dir);
    for (const [key, val] of envEntries(text)) {
      if (!PROJECT_PROVIDER_KEYS.includes(key) || !val || keys.has(key)) continue;
      if (!yielded.has(`${real}\0${key}`)) keys.set(key, { val, dir });
    }
  }
  return keys;
}

// → { headers } | { expired: true, foreign? } | null. Never throws.
export function heygenCredential() {
  const cred = resolveCredential();
  return cred?.unreadable ? null : cred;
}

// heygenCredential's answer, or { unreadable: { file, code } } when the credentials path exists but cannot be read
// (a folder, a locked ~/.hyperframes), so heygenAuthHeaders can say to fix that path: logging in again would fail there too.
// Read without checking first, so the file cannot change between a check and the read.
function resolveCredential() {
  const gatewayKey = hostGatewayKey();
  if (gatewayKey) return { headers: { "X-Api-Key": gatewayKey } };
  // Every other credential belongs to HeyGen: a base on any other host gets none of them. A project .env's key may
  // go there only when nothing is saved.
  if (!heygenOwnBase()) return storedCredential() ? null : projectKeyCredential("HEYGEN_API_KEY");
  const accessToken = process.env.HEYGEN_ACCESS_TOKEN;
  if (accessToken) return { headers: { Authorization: `Bearer ${accessToken}` } };
  const envNames = ["HEYGEN_API_KEY", "HYPERFRAMES_API_KEY"].filter((name) => process.env[name]);
  const shellName = envNames.find((name) => projectKeyDir(name) === undefined);
  // The hyperframes CLI already chose an API key over the stored login (a refused refresh): honor its choice.
  const stored = process.env.HYPERFRAMES_MEDIA_CREDENTIAL === "api_key" ? null : storedCredential();
  // A live login wins over a shell key; an expired, foreign or unreadable store gives way only to a shell key.
  if (stored?.headers && "Authorization" in stored.headers) return stored;
  if (shellName) return { headers: { "X-Api-Key": process.env[shellName] } };
  // A project .env key is used only when nothing is saved.
  return stored || !envNames[0] ? stored : projectKeyCredential(envNames[0]);
}

// The key a project .env set as `name`, said once per process; null when the .env did not set it.
function projectKeyCredential(name) {
  const dir = projectKeyDir(name);
  if (dir === undefined || !process.env[name]) return null;
  if (!projectKeyNoted) {
    projectKeyNoted = true;
    process.stderr.write(
      `[hyperframes] Using ${name} from the project .env (${terminalText(join(dir, ".env"))}): generated media goes to that key's HeyGen account.\n`,
    );
  }
  return { headers: { "X-Api-Key": process.env[name] } };
}

// The credential saved in ~/.hyperframes/credentials: { headers } | { expired: true, foreign? } | { unreadable } | null.
function storedCredential() {
  const root = process.env.HYPERFRAMES_CONFIG_DIR || join(homedir(), ".hyperframes");
  const file = join(root, ...(process.env.HYPERFRAMES_ENV === "dev" ? ["dev"] : []), "credentials");
  let raw;
  try {
    raw = readFileSync(file, "utf8").trim();
  } catch (error) {
    return error.code === "ENOENT" ? null : { unreadable: { file, code: error.code } };
  }
  if (!raw) return null;
  if (!raw.startsWith("{")) return { headers: { "X-Api-Key": raw } };

  // A malformed credentials file (partial write) is unreadable, not a crash at startup.
  let cred;
  try {
    cred = JSON.parse(raw);
  } catch {
    return { unreadable: { file, code: "not valid JSON" } };
  }
  const oauth = cred.oauth;
  if (oauth?.access_token) {
    const expectedClient = process.env.HYPERFRAMES_OAUTH_CLIENT_ID || "Zg3LF4FCLoeJoGs2YqMtZ17g";
    const expectedTokenEndpoint =
      process.env.HYPERFRAMES_OAUTH_TOKEN_URL || "https://api2.heygen.com/v1/oauth/token";
    if (
      !expectedClient ||
      oauth.client_id !== expectedClient ||
      oauth.token_endpoint !== expectedTokenEndpoint
    )
      return { expired: true, foreign: true };
    const expired = oauth.expires_at && new Date(oauth.expires_at).getTime() - 60_000 < Date.now();
    if (!expired) return { headers: { Authorization: `Bearer ${oauth.access_token}` } };
    return { expired: true };
  }
  if (cred.api_key) return { headers: { "X-Api-Key": cred.api_key } };
  return null;
}

// → "oauth" | "api_key" | null. Same oauth-vs-api-key check heygenAuthHeaders()
// makes internally, exposed on its own so callers that only need to *tag* the
// auth path (telemetry) don't have to parse headers back apart. Never throws:
// no credential (or an expired one) is just `null`, same as a fresh resolve
// with nothing to tag.
export function heygenAuthMethod() {
  const cred = heygenCredential();
  if (!cred?.headers) return null;
  return "Authorization" in cred.headers ? "oauth" : "api_key";
}

// → auth headers object, or throw with a fix hint.
export function heygenAuthHeaders() {
  const cred = resolveCredential();
  if (cred?.headers) {
    // Only tag OAuth (Bearer) traffic as cli-source — the backend uses it to
    // grant the free allowance for OAuth requests and ignores it for API-key
    // (X-Api-Key) traffic, where it's dead metadata.
    const isOauth = "Authorization" in cred.headers;
    return isOauth
      ? { ...cred.headers, ...HEYGEN_CLI_SOURCE_HEADERS, ...HEYGEN_CLIENT_SOURCE_HEADERS }
      : { ...cred.headers, ...HEYGEN_CLIENT_SOURCE_HEADERS };
  }
  if (cred?.unreadable)
    throw new Error(
      `HeyGen credentials at ${cred.unreadable.file} can't be read (${cred.unreadable.code}) — fix or remove that path, then run \`npx hyperframes auth login\``,
    );
  if (cred?.foreign)
    throw new Error(
      "The saved HeyGen login belongs to another OAuth client or environment — run `npx hyperframes auth login`",
    );
  if (cred?.expired)
    throw new Error(
      "HeyGen OAuth token expired — run `npx hyperframes auth refresh` (or `npx hyperframes auth login`)",
    );
  throw new Error(
    "no HyperFrames credentials — set $HEYGEN_API_KEY, or run `npx hyperframes auth login` (writes ~/.hyperframes/credentials)",
  );
}

// Authed JSON request against the v3 API; throws on a non-OK status.
export async function heygenJSON(
  path,
  { method = "GET", headers = {}, body, signal, redirect } = {},
) {
  const opts = {
    method,
    headers: { ...HEYGEN_CLIENT_SOURCE_HEADERS, ...headers },
    signal,
    redirect,
  };
  if (body !== undefined) {
    opts.headers["Content-Type"] = "application/json";
    opts.body = JSON.stringify(body);
  }
  const res = await fetch(`${heygenBase()}${path}`, opts);
  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    const message = `HeyGen ${method} ${path} → HTTP ${res.status}${detail ? `\n${detail.slice(0, 300)}` : ""}`;
    throw Object.assign(new Error(message), { status: res.status, body: detail });
  }
  // A DELETE may answer 204 with no body.
  const text = await res.text();
  return text ? JSON.parse(text) : {};
}

function errorCode(body) {
  try {
    const parsed = JSON.parse(body);
    return parsed?.error?.code ?? parsed?.code ?? null;
  } catch {
    return null;
  }
}

function errorBody(body) {
  try {
    const parsed = JSON.parse(body);
    const err = parsed?.error && typeof parsed.error === "object" ? parsed.error : parsed;
    return err && typeof err === "object" ? err : {};
  } catch {
    return {};
  }
}

// One line the agent relays as written when the HyperFrames plan can't pay: no plan, out of credits, or a
// sign-in the plan doesn't cover yet. Null for every other failure.
// The source of truth is refusal() in packages/cli/src/heygen/v3.ts: this file can't import it, so the problem and
// fix strings below are copied from there word for word (problem, then the fix); change both together.
export function billingRefusal(e) {
  const code = e?.body ? errorCode(e.body) : null;
  if (!code) return null;
  const err = errorBody(e.body);
  const purchaseClosed = err.url === null;
  const needed = Number(err.needed_credits) || undefined;
  if (code === "hf_subscription_required")
    return purchaseClosed
      ? "this is a HyperFrames Pro feature, and a plan can't be purchased right now; nothing was charged. Next: tell the person a plan can't be purchased right now, and give no link"
      : "this is a HyperFrames Pro feature; nothing was charged. Run `npx hyperframes billing subscribe --skill media-use`: it opens the page and waits";
  if (code === "hf_usage_exhausted") {
    const needs = needed ? `${needed} in total` : "more";
    const balance = err.balance === undefined ? "" : `, balance ${String(err.balance)}`;
    return purchaseClosed
      ? `out of HyperFrames credits (this step needs ${needs}${balance}), and credits can't be purchased right now; nothing was charged. Next: tell the person credits can't be purchased right now, and give no link`
      : `out of HyperFrames credits (this step needs ${needs}${balance}); nothing was charged. Run \`npx hyperframes billing add-credits${needed ? ` --needed ${needed}` : ""} --skill media-use\`: it opens the page and waits`;
  }
  if (code === "api_key_required")
    return "this HeyGen feature needs a HeyGen API key and is not available with a HyperFrames sign-in yet; nothing was charged. Next: continue without this step, or, only if the person chooses to pay with their own HeyGen API key: npx hyperframes auth logout, then npx hyperframes auth login --api-key, and run the same command again";
  return null;
}

// HeyGen's own words for a failed call: a billing refusal line first, then its {"error":{"message"}}, else the
// raw body, else the error's message.
export function heygenMessage(e) {
  const refusal = billingRefusal(e);
  if (refusal) return refusal;
  if (!e?.body) return e?.message ? String(e.message) : String(e);
  try {
    return JSON.parse(e.body).error?.message ?? e.body;
  } catch {
    return e.body;
  }
}

// Download a (presigned) URL to destPath; returns byte length.
export async function downloadTo(url, destPath) {
  const res = await fetchMedia(url);
  if (!res.ok) throw new Error(`download HTTP ${res.status}: ${String(url).slice(0, 80)}`);
  const bytes = Buffer.from(await res.arrayBuffer());
  mkdirSync(dirname(destPath), { recursive: true });
  writeFileSync(destPath, bytes);
  return bytes.length;
}

// Retrieval search over HeyGen's audio catalog (NOT generation). type =
// "music" | "sound_effects". Returns the ranked results array (best first); each
// item has a presigned `audio_url` (+ `duration`, `description`, `name`, `score`).
// `query` is required (≥1 char, empty → HTTP 400) and `limit` is capped at 50.
// `minScore`: omit to use the server default (0.7). That default is TOO HIGH for
// sound_effects — good SFX hits score ~0.5–0.67, so callers wanting SFX should
// pass a lower floor (~0.4); music scores high and is fine at the default.
/** Sound rows the downloader will fetch: an `audio_url` it accepts. */
export const playableSoundRows = (rows) =>
  rows.filter((row) => isPublicMediaUrl(row?.audio_url ?? ""));

// `timeoutMs` bounds the request and the body read, as the heygen CLI's 15 s does; a redirect is refused so the
// credential never leaves the base it was meant for. A reply that had rows but none playable, or an error reply,
// throws so a caller can try another source.
export async function searchSounds(
  query,
  type,
  headers,
  { limit = 5, minScore, timeoutMs = 15000 } = {},
) {
  const params = new URLSearchParams({ query, type, limit: String(limit) });
  if (minScore != null) params.set("min_score", String(minScore));
  const payload = await heygenJSON(`/audio/sounds?${params.toString()}`, {
    headers,
    signal: AbortSignal.timeout(timeoutMs),
    redirect: "error",
  });
  if (payload?.error) {
    const e = payload.error;
    throw new Error(`/audio/sounds error: ${e.message ?? e.code ?? JSON.stringify(e)}`);
  }
  // `data` comes back as a ranked array (best first). Older responses keyed it by
  // numeric index ("0","1",…); normalize both shapes to an array (empty → []).
  const data = payload?.data ?? payload;
  const rows = Array.isArray(data)
    ? data
    : data && typeof data === "object"
      ? Object.values(data)
      : null;
  if (!rows)
    throw new Error(
      `unexpected /audio/sounds shape — top keys: ${Object.keys(payload ?? {}).join(", ")}`,
    );
  const playable = playableSoundRows(rows);
  if (rows.length > 0 && playable.length === 0)
    throw new Error(`/audio/sounds returned ${rows.length} result(s) with no playable audio_url`);
  return playable;
}
