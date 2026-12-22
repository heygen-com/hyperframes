// Where usage data waits for an explicit yes: the EU/EEA, the UK and Switzerland, told apart offline by
// the system time zone. No imports, so the CLI, the media-use scripts and Studio's build all read it.
export const CONSENT_TIME_ZONES = [
  "Europe/Vienna",
  "Europe/Brussels",
  "Europe/Sofia",
  "Europe/Zagreb",
  "Asia/Nicosia",
  "Asia/Famagusta",
  "Europe/Prague",
  "Europe/Copenhagen",
  "Europe/Tallinn",
  "Europe/Helsinki",
  "Europe/Mariehamn",
  "Europe/Paris",
  "America/Guadeloupe",
  "America/Martinique",
  "America/Cayenne",
  "America/Marigot",
  "Indian/Reunion",
  "Indian/Mayotte",
  "Europe/Berlin",
  "Europe/Busingen",
  "Europe/Athens",
  "Europe/Budapest",
  "Europe/Dublin",
  "Europe/Rome",
  "Europe/Riga",
  "Europe/Vilnius",
  "Europe/Luxembourg",
  "Europe/Malta",
  "Europe/Amsterdam",
  "Europe/Warsaw",
  "Europe/Lisbon",
  "Atlantic/Madeira",
  "Atlantic/Azores",
  "Europe/Bucharest",
  "Europe/Bratislava",
  "Europe/Ljubljana",
  "Europe/Madrid",
  "Atlantic/Canary",
  "Africa/Ceuta",
  "Europe/Stockholm",
  "Atlantic/Reykjavik",
  "Europe/Vaduz",
  "Europe/Oslo",
  "Arctic/Longyearbyen",
  "Europe/Zurich",
  "Europe/London",
  "Europe/Gibraltar",
  "Europe/Isle_of_Man",
  "Europe/Jersey",
  "Europe/Guernsey",
  "Europe/Belfast",
  "GB",
  "GB-Eire",
  "Eire",
  "Europe/Nicosia",
  "CET",
  "MET",
  "EET",
  "WET",
  "Poland",
  "Portugal",
  "Iceland",
  "Atlantic/Jan_Mayen",
];

function systemTimeZone() {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone;
  } catch {
    return undefined;
  }
}

/** True where usage data needs an explicit yes, or the zone cannot be read; the variable overrides. */
export function isConsentRegion(env, timeZone = systemTimeZone()) {
  const region = env.HYPERFRAMES_TELEMETRY_REGION?.trim().toLowerCase();
  if (region === "consent") return true;
  if (region === "other") return false;
  return !timeZone || timeZone === "Etc/Unknown" || CONSENT_TIME_ZONES.includes(timeZone);
}
