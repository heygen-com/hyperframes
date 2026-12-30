import { strict as assert } from "node:assert";
import { test } from "node:test";
import { isConsentRegion } from "./consent-region.mjs";

test("asks for a yes in EU, EEA, UK and Swiss time zones and on UTC, and lets the variable decide first", () => {
  for (const [env, timeZone, expected] of [
    [{}, "Europe/Berlin", true],
    [{}, "Atlantic/Canary", true],
    [{}, "Europe/London", true],
    [{}, "Europe/Zurich", true],
    [{}, "America/New_York", false],
    [{}, "UTC", true],
    [{}, "Etc/UTC", true],
    [{}, "+00:00", true],
    [{ HYPERFRAMES_TELEMETRY_REGION: "other" }, "UTC", false],
    [{}, null, true],
    [{}, "Etc/Unknown", true],
    [{ HYPERFRAMES_TELEMETRY_REGION: "other" }, "Europe/Paris", false],
    [{ HYPERFRAMES_TELEMETRY_REGION: " Consent " }, "Asia/Tokyo", true],
  ])
    assert.equal(isConsentRegion(env, timeZone), expected, `${JSON.stringify(env)} ${timeZone}`);
});
