import "./utils/hideChildConsoles.js";
import "./utils/envProxyFetch.js";
import "./utils/windowsExeSearch.js";
import { sendKeptFromBackground, shouldTrack } from "./telemetry/client.js";
import { checkForUpdate } from "./utils/updateCheck.js";
import { refreshSkillsCache } from "./utils/skillsUpdateCheck.js";

// Detached child of launchBackgroundChecks: refreshes the caches the next run's notices read, sends kept events.
const [projectDir, ...due] = process.argv.slice(2);
await Promise.allSettled([
  due.includes("update") && checkForUpdate(),
  due.includes("skills") && refreshSkillsCache(projectDir),
  shouldTrack() && sendKeptFromBackground(),
]);
