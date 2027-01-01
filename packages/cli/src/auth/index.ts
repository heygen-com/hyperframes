/**
 * Public surface of the auth library — only the symbols the auth
 * commands consume today. Internal types stay in their source files.
 */

export { ErrLoginChanged, isAuthError } from "./errors.js";

export { removeLogin, updateStore, isHeaderSafe, readBeforeSignIn, readStore } from "./store.js";
export type { OAuthTokens, StoredUserInfo } from "./store.js";

export { loadUserInfo, userDisplayName, withUserInfo } from "./user.js";

export { configDir, credentialPath } from "./paths.js";

export { ENV_CREDENTIAL_VAR, tryResolveCredential } from "./resolver.js";
export type { ResolvedCredential } from "./resolver.js";

export { AuthClient } from "./client.js";
export type { UserInfo } from "./client.js";

export {
  assertOAuthConfiguredOrExit,
  issueDeviceAuthorization,
  persistVerifiedOAuthSession,
  pollIssuedDeviceAuthorization,
  refreshTokens,
  revokeTokens,
  startAuthorizationCodeFlow,
  startDeviceAuthorizationFlow,
  toStoredUserInfo,
} from "./oauth.js";
export type { IssuedDeviceAuthorization } from "./oauth.js";
export {
  clearPendingDeviceLogin,
  readPendingDeviceLogin,
  savePendingDeviceLogin,
} from "./devicePending.js";
