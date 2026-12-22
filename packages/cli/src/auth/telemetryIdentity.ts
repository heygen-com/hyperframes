import { createHash } from "node:crypto";
import type { UserInfo } from "./client.js";

export interface TelemetryIdentity {
  distinctId: string;
  /** PostHog person properties. `heygen_username` joins one person across HeyGen's projects. */
  traits: Record<string, string>;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The id the HyperFrames web app and Desktop key their users on: a UUID as is, else its sha256-derived UUID. */
export function heygenUserId(username: string): string {
  if (UUID_PATTERN.test(username)) return username;
  const hash = createHash("sha256").update(username).digest();
  hash[6] = (hash[6]! & 0x0f) | 0x50;
  hash[8] = (hash[8]! & 0x3f) | 0x80;
  const hex = hash.toString("hex");
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20, 32),
  ].join("-");
}

/** A username that is safe to send: non-empty and not an email address. */
export function usableUsername(value: unknown): string | undefined {
  if (typeof value !== "string" || !value.trim() || value.includes("@")) return undefined;
  return value;
}

/** Keyed on the username's user id. An account without a usable username is not identified; the email is never sent. */
export function telemetryIdentity(user: UserInfo): TelemetryIdentity | undefined {
  const username = usableUsername(user.username);
  if (!username) return undefined;
  return { distinctId: heygenUserId(username), traits: { heygen_username: username } };
}
