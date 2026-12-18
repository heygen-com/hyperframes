/**
 * Typed errors for the auth layer. Callers branch on `code` so commands
 * can map specific failures to friendly UX without parsing messages.
 */

export type AuthErrorCode =
  | "NOT_CONFIGURED"
  | "INVALID_STORE"
  | "API_ERROR"
  | "UNAUTHENTICATED"
  | "OAUTH_NOT_CONFIGURED"
  | "DEVICE_AUTH_FAILED"
  | "REFRESH_FAILED"
  | "LOGIN_EXPIRED"
  | "LOGIN_CHANGED"
  | "STORE_BUSY"
  | "STORE_LOCK_UNSUPPORTED"
  | "GATEWAY_NEEDS_KEY";

export type DevicePollOutcome =
  | "expired"
  | "denied"
  | "aborted"
  | "timeout_unknown"
  | "unknown"
  | "transient";

export class AuthError extends Error {
  readonly code: AuthErrorCode;
  readonly hint?: string;
  /** HeyGen refused a token refresh (400/401), so the grant is gone; a reply the CLI couldn't read is not this. */
  readonly refused: boolean;
  readonly pollOutcome?: DevicePollOutcome;

  constructor(
    code: AuthErrorCode,
    message: string,
    hint?: string,
    opts: { refused?: boolean; pollOutcome?: DevicePollOutcome } = {},
  ) {
    super(message);
    this.name = "AuthError";
    this.code = code;
    this.hint = hint;
    this.refused = opts.refused ?? false;
    this.pollOutcome = opts.pollOutcome;
  }
}

export const ErrNotConfigured = () =>
  new AuthError(
    "NOT_CONFIGURED",
    "No HeyGen credentials found.",
    "Run `hyperframes auth login` to sign in.",
  );

export const ErrInvalidStore = (detail: string) =>
  new AuthError(
    "INVALID_STORE",
    `Credential file is unreadable: ${detail}`,
    "Delete ~/.hyperframes/credentials and run `hyperframes auth login` to re-create it.",
  );

export const ErrDeviceLoginFile = (path: string, detail: string, action = "read") =>
  new AuthError(
    "DEVICE_AUTH_FAILED",
    `Could not ${action} ${path}: ${detail}`,
    "Fix or remove that file, then run `hyperframes auth login` again.",
  );

export const ErrUnauthenticated = (detail?: string) =>
  new AuthError(
    "UNAUTHENTICATED",
    detail ? `HeyGen rejected the credential: ${detail}` : "HeyGen rejected the credential",
    "Run `hyperframes auth login` to re-authenticate.",
  );

export const ErrApi = (status: number, detail: string) =>
  new AuthError("API_ERROR", `HeyGen API error (${status}): ${detail}`);

export const ErrOAuthNotConfigured = () =>
  new AuthError(
    "OAUTH_NOT_CONFIGURED",
    "OAuth client is not configured",
    "Set HYPERFRAMES_OAUTH_CLIENT_ID, or run `hyperframes auth login --api-key`.",
  );

export const ErrRefreshFailed = (detail?: string, opts: { refused?: boolean } = {}) =>
  new AuthError(
    "REFRESH_FAILED",
    detail ? `Failed to refresh OAuth tokens: ${detail}` : "Failed to refresh OAuth tokens",
    "Run `hyperframes auth login` to re-authenticate.",
    opts,
  );

export const ErrLoginExpired = () =>
  new AuthError(
    "LOGIN_EXPIRED",
    "Your HeyGen login expired",
    "Run `hyperframes auth login` to sign in again.",
  );

export const ErrLoginChanged = () =>
  new AuthError(
    "LOGIN_CHANGED",
    "Your HeyGen login changed while this command ran",
    "Run the command again.",
  );

export const ErrGatewayNeedsKey = (envName: string) =>
  new AuthError(
    "GATEWAY_NEEDS_KEY",
    `Your saved HeyGen login is not sent to a custom API host, and ${envName} from this folder's .env is not used while you have a saved login.`,
    `Set ${envName} in your shell for this API host, or unset HEYGEN_API_URL and HEYGEN_API_BASE to use your login.`,
  );

export const ErrDeviceAuthFailed = (
  detail: string,
  opts: { pollOutcome?: DevicePollOutcome } = {},
) =>
  new AuthError(
    "DEVICE_AUTH_FAILED",
    `Device authorization failed: ${detail}`,
    "Run `hyperframes auth login --device` to start a new code.",
    opts,
  );

export function isAuthError(err: unknown): err is AuthError {
  return err instanceof AuthError;
}
