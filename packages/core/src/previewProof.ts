import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { closeSync, constants, fstatSync, mkdirSync, openSync, readSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const TOKEN_SHAPE = /^[0-9a-f]{64}$/;
const NONCE_SHAPE = /^[0-9a-f]{32}$/;

/** The address and port a preview accepted a connection on, or that the CLI dialed. */
export interface PreviewEndpoint {
  address: string;
  port: number;
}

/** The token's folder: always in the user's own home, never a cache folder another user may share. */
export function previewTokenDir(): string {
  if (process.platform === "win32")
    return join(
      process.env["LOCALAPPDATA"]?.trim() || join(homedir(), "AppData", "Local"),
      "hyperframes",
    );
  return join(homedir(), ".local", "state", "hyperframes", "auth");
}

export const previewTokenPath = (dir = previewTokenDir()) => join(dir, "preview-token");

// ponytail: Windows relies on the user-only ACL of LOCALAPPDATA; check the ACL itself if that folder can be shared.
function isPrivateFile(fd: number): boolean {
  const stat = fstatSync(fd);
  if (!stat.isFile() || stat.nlink !== 1) return false;
  if (process.platform === "win32") return true;
  return stat.uid === process.getuid?.() && (stat.mode & 0o077) === 0;
}

function readToken(path: string): string | null {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  } catch {
    return null;
  }
  try {
    if (!isPrivateFile(fd)) return null;
    const bytes = Buffer.alloc(65);
    const token = bytes.subarray(0, readSync(fd, bytes, 0, bytes.length, 0)).toString("utf-8");
    return TOKEN_SHAPE.test(token) ? token : null;
  } finally {
    closeSync(fd);
  }
}

/** This user's preview token, made on first use; null when the file is missing, unsafe or unreadable. */
export function previewToken(dir = previewTokenDir()): string | null {
  const path = previewTokenPath(dir);
  const existing = readToken(path);
  if (existing) return existing;
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const flags =
      constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0);
    const fd = openSync(path, flags, 0o600);
    const token = randomBytes(32).toString("hex");
    try {
      writeSync(fd, token);
    } finally {
      closeSync(fd);
    }
    return token;
  } catch {
    // expected: the file exists (made by another process, or unsafe); only a safe one is used
    return readToken(path);
  }
}

export const newPreviewNonce = () => randomBytes(16).toString("hex");

/** Carries the CLI's challenge; a custom header also makes a browser preflight any cross-site probe. */
export const PREVIEW_NONCE_HEADER = "x-hyperframes-nonce";

const endpointKey = ({ address, port }: PreviewEndpoint) =>
  `${address.replace(/^\[(.*)\]$/, "$1").replace(/^::ffff:/i, "")}:${port}`;

/** The answer to `nonce` from the preview at `endpoint` serving `config`. It binds all three, so an answer
 * relayed from another preview, or with its config altered, does not check out. */
export function previewProof(
  nonce: unknown,
  endpoint: PreviewEndpoint,
  config: Record<string, unknown>,
  token = previewToken(),
): string | null {
  if (!token || typeof nonce !== "string" || !NONCE_SHAPE.test(nonce)) return null;
  const { proof: _proof, ...signed } = config;
  const fields = JSON.stringify(signed, Object.keys(signed).sort());
  return createHmac("sha256", token)
    .update(`${nonce}\n${endpointKey(endpoint)}\n${fields}`)
    .digest("hex");
}

/** Whether `config`, read from `endpoint` in answer to `nonce`, carries this user's proof. */
export function provesPreviewOwner(
  nonce: string,
  endpoint: PreviewEndpoint,
  config: Record<string, unknown>,
  token = previewToken(),
): boolean {
  return sameDigest(previewProof(nonce, endpoint, config, token), config["proof"]);
}

export function sameDigest(expected: string | null, given: unknown): boolean {
  if (!expected || typeof given !== "string") return false;
  const [a, b] = [Buffer.from(expected), Buffer.from(given)];
  return a.length === b.length && timingSafeEqual(a, b);
}

export interface HistoryReleaseRequest {
  historyId: string;
  holderPid: number;
  challenge: string;
}

/** A key of its own per purpose, so a proof made for one request never serves as another's. */
function historyProof(
  purpose: "release" | "undo",
  endpoint: PreviewEndpoint,
  signed: readonly (string | number)[],
  token: string | null,
): string | null {
  if (!token) return null;
  const key = createHmac("sha256", token).update(`hyperframes history-${purpose} v1`).digest();
  return createHmac("sha256", key)
    .update([purpose, endpointKey(endpoint), ...signed].join("\n"))
    .digest("hex");
}

export function historyReleaseProof(
  { historyId, holderPid, challenge }: HistoryReleaseRequest,
  endpoint: PreviewEndpoint,
  token = previewToken(),
): string | null {
  return historyProof("release", endpoint, [holderPid, historyId, challenge], token);
}

export interface HistoryUndoRequest extends HistoryReleaseRequest {
  entryId: string;
}

export function historyUndoProof(
  { historyId, holderPid, entryId, challenge }: HistoryUndoRequest,
  endpoint: PreviewEndpoint,
  token = previewToken(),
): string | null {
  return historyProof("undo", endpoint, [holderPid, historyId, entryId, challenge], token);
}

/** Carries this user's Studio key on requests the CLI and Studio make to a preview. */
export const STUDIO_KEY_HEADER = "x-hyperframes-studio-key";

export function studioClientKey(token = previewToken()): string | null {
  if (!token) return null;
  return createHmac("sha256", token).update("hyperframes studio client").digest("hex");
}

export function studioKeyHeaders(key = studioClientKey()): Record<string, string> {
  return key ? { [STUDIO_KEY_HEADER]: key } : {};
}

const STUDIO_REQUEST_LIFETIME_MS = 30_000;

export function studioRequestHeaders(
  key = studioClientKey(),
  now = Date.now(),
): Record<string, string> {
  return studioKeyHeaders(key && studioCode(key, now + STUDIO_REQUEST_LIFETIME_MS));
}

export const STUDIO_KEY_PARAM = "hf_key";

export const STUDIO_TICKET_PARAM = "hf_open";
export const STUDIO_TICKET_PATH = "/__hyperframes_launch";

export function withStudioKey(url: string, key: string | null): string {
  if (!key) return url;
  const at = url.indexOf("#");
  const [base, hash] = at < 0 ? [url, ""] : [url.slice(0, at), url.slice(at)];
  return `${base}${base.includes("?") ? "&" : "?"}${STUDIO_KEY_PARAM}=${key}${hash}`;
}

export const STUDIO_LINK_LIFETIME_MS = 60 * 60 * 1000;
const LINK_CODE_SHAPE = /^(\d{10,13})\.([0-9a-f]{32})$/;

const linkMac = (key: string, expires: string) =>
  createHmac("sha256", key)
    .update(`hyperframes studio link\n${expires}`)
    .digest("hex")
    .slice(0, 32);

/** A code for the printed Studio link that any of this user's CLI processes can mint, valid for an hour. */
export function studioLinkCode(key: string, now = Date.now()): string {
  return studioCode(key, now + STUDIO_LINK_LIFETIME_MS);
}

function studioCode(key: string, expiresAt: number): string {
  const expires = String(Math.floor(expiresAt / 1000));
  return `${expires}.${linkMac(key, expires)}`;
}

export function studioLinkCodeState(
  code: string | null | undefined,
  key: string,
  now = Date.now(),
): "valid" | "expired" | "invalid" {
  const parts = LINK_CODE_SHAPE.exec(code ?? "");
  if (!parts) return "invalid";
  const [, expires = "", mac = ""] = parts;
  const expected = Buffer.from(linkMac(key, expires));
  if (!timingSafeEqual(Buffer.from(mac), expected)) return "invalid";
  return Number(expires) * 1000 > now ? "valid" : "expired";
}
