export const CONSENT_TIME_ZONES: readonly string[];
export const UNREADABLE_TIME_ZONES: readonly string[];
export function isConsentRegion(
  env: Readonly<Record<string, string | undefined>>,
  timeZone?: string,
): boolean;
