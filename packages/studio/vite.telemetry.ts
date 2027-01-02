import { TELEMETRY_OPT_OUT_VALUES } from "../cli/src/media-use/lib/telemetry-opt-out.mjs";
import {
  CONSENT_TIME_ZONES,
  UNREADABLE_TIME_ZONES,
} from "../cli/src/media-use/lib/consent-region.mjs";

/** The opt-out spellings and the time zones that wait for a yes (consent regions, unreadable zones and UTC)
 * that Studio's browser code reads from the CLI's shared modules. */
export const TELEMETRY_OPT_OUT_DEFINE = {
  __HF_TELEMETRY_OPT_OUT_VALUES__: JSON.stringify(TELEMETRY_OPT_OUT_VALUES),
  __HF_CONSENT_TIME_ZONES__: JSON.stringify([...UNREADABLE_TIME_ZONES, ...CONSENT_TIME_ZONES]),
};
