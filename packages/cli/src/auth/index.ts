/**
 * Public surface of the auth library — only the symbols the auth
 * commands consume today. Internal types stay in their source files.
 */

export { ErrInvalidStore, isAuthError } from "./errors.js";

export {
  clearOAuth,
  clearUnreadableStore,
  hasPreservedUnknownData,
  isHeaderSafe,
  pinOAuthLoginId,
  grantIdentity,
  readStoreSnapshot,
  readStoreSnapshotOrCorrupt,
  sameLogoutEpoch,
  sameOAuthSession,
  updateStore,
} from "./store.js";
export type {
  Credentials,
  LogoutSnapshot,
  OAuthTokens,
  ReadResult,
  StoreFence,
  StoredUserInfo,
} from "./store.js";

export { userDisplayName } from "./user.js";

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
  discardIssuedGrant,
  captureIssuer,
  type OAuthIssuer,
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
