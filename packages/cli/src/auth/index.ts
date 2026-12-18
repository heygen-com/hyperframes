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
  sameLogoutEpoch,
  sameOAuthSession,
  storeGeneration,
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

export { userDisplayName, withUserInfo } from "./user.js";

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
  assertAccountSwitchAllowed,
  captureIssuer,
  type OAuthIssuer,
  startAuthorizationCodeFlow,
  startDeviceAuthorizationFlow,
  toStoredUserInfo,
} from "./oauth.js";
export type { IssuedDeviceAuthorization } from "./oauth.js";
export {
  assertPendingCommitWindow,
  claimPendingDeviceLogin,
  clearPendingDeviceLogin,
  markPollIdle,
  showable,
  issuerOf,
  priorOAuthOf,
  ownsPendingClaimUnlocked,
  releasePendingClaim,
  savePendingDeviceLogin,
  unlinkPendingIfClaimedUnlocked,
  type PendingDeviceLogin,
} from "./devicePending.js";
