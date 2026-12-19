// fallow-ignore-file unused-file
import { writeFileSync } from "node:fs";
import { registerRootExitRequester } from "../utils/commandResult.js";
import { stagePublishFiles } from "../utils/publishProject.js";
import { zipWithinUploadLimit } from "./cloudArchive.js";

const [projectDir, donePath] = process.argv.slice(2);
if (!projectDir || !donePath) throw new Error("Missing fixture arguments");

// Stand-in for cli.ts.
registerRootExitRequester((exitCode) => process.exit(exitCode));
await zipWithinUploadLimit(stagePublishFiles(projectDir, 1024));
// The archive is kept, as an upload in progress keeps it.
writeFileSync(donePath, "zipped");
setInterval(() => undefined, 1_000);
