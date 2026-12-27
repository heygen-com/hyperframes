import "./utils/hideChildConsoles.js";
import "./utils/windowsExeSearch.js";
import { constants, setPriority } from "node:os";
import { withoutHyperframesOwner } from "@hyperframes/core/browser-marker";
import { historyDeps } from "./utils/historyOwner.js";
import { readLeftFiles } from "./utils/readLeftFiles.js";

try {
  setPriority(constants.priority.PRIORITY_LOW);
} catch {}
// What it cannot read waits for the next command, not for a reader after this one.
historyDeps.startLeftReader = async () => {};
const [projectDir] = withoutHyperframesOwner(process.argv.slice(2));
if (projectDir) await readLeftFiles(projectDir).catch(() => undefined);
