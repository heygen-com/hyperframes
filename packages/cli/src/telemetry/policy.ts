import { telemetryOptOutVariable } from "../media-use/lib/telemetry-opt-out.mjs";
import { isConsentRegion } from "../media-use/lib/consent-region.mjs";
import { isDevMode } from "../utils/env.js";
import { isManagedCloudSandbox } from "../utils/attendedTerminal.js";
import { POSTHOG_API_KEY } from "./posthogKey.js";
import { detectCI } from "./system.js";
import type { HyperframesConfig } from "./config.js";

export type TelemetryStatusSource =
  | "config"
  | "HYPERFRAMES_NO_TELEMETRY"
  | "DO_NOT_TRACK"
  | "dev_mode"
  | "managed_sandbox"
  | "ci"
  | "telemetry_disabled_build"
  | "consent_required";

export type TelemetryStatus = {
  enabled: boolean;
  source: TelemetryStatusSource;
};

/**
 * Return the runtime/build override that suppresses telemetry before the
 * persisted preference is considered.
 */
export function telemetryRuntimeOverride(): Exclude<
  TelemetryStatusSource,
  "config" | "consent_required"
> | null {
  const envOptOut = telemetryOptOutVariable(process.env);
  if (envOptOut) return envOptOut;
  if (isDevMode()) {
    return "dev_mode";
  }
  if (isManagedCloudSandbox()) return "managed_sandbox";
  if (detectCI()) return "ci";
  if (!POSTHOG_API_KEY.startsWith("phc_")) {
    return "telemetry_disabled_build";
  }
  return null;
}

/**
 * The single effective-status policy shared by the user-facing command and
 * the event emitter. This prevents `telemetry status` from disagreeing with
 * whether events can actually be sent.
 */
export function effectiveTelemetryStatus(choice: TelemetryChoice): TelemetryStatus {
  const override = telemetryRuntimeOverride();
  if (override !== null) return { enabled: false, source: override };
  return configuredTelemetryStatus(choice);
}

export const CONSENT_REQUIRED_HINT =
  "Usage data is off in your region. Run `hyperframes telemetry enable` to share it.";

type TelemetryChoice = Pick<HyperframesConfig, "telemetryEnabled" | "telemetryConsent">;

/** The persisted choice alone, read where no runtime override applies; it asks for a yes where one is needed. */
export function configuredTelemetryStatus(choice: TelemetryChoice): TelemetryStatus {
  if (choice.telemetryConsent === "no") return { enabled: false, source: "config" };
  if (choice.telemetryEnabled && choice.telemetryConsent !== "yes" && isConsentRegion(process.env))
    return { enabled: false, source: "consent_required" };
  return { enabled: choice.telemetryEnabled, source: "config" };
}
