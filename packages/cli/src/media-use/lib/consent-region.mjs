// Where usage data waits for an explicit yes: the EU/EEA, the UK and Switzerland, told apart offline by
// the system time zone, with UTC counted as unknown. No imports, so the CLI, media-use and Studio's build read it.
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

// Zones that say nothing about where the computer is. Node reports `TZ=GMT` as "+00:00".
export const UNREADABLE_TIME_ZONES = [
  "Etc/Unknown",
  "UTC",
  "Etc/UTC",
  "UCT",
  "Etc/UCT",
  "Universal",
  "Etc/Universal",
  "Zulu",
  "Etc/Zulu",
  "GMT",
  "Etc/GMT",
  "GMT0",
  "Etc/GMT0",
  "GMT+0",
  "Etc/GMT+0",
  "GMT-0",
  "Etc/GMT-0",
  "Greenwich",
  "Etc/Greenwich",
  "+00:00",
];

function systemTimeZone() {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone;
  } catch {
    return undefined;
  }
}

/** True where usage data needs an explicit yes, or the zone cannot be read or is UTC; the variable overrides. */
export function isConsentRegion(env, timeZone = systemTimeZone()) {
  const region = env.HYPERFRAMES_TELEMETRY_REGION?.trim().toLowerCase();
  if (region === "consent") return true;
  if (region === "other") return false;
  return (
    !timeZone || UNREADABLE_TIME_ZONES.includes(timeZone) || CONSENT_TIME_ZONES.includes(timeZone)
  );
}
