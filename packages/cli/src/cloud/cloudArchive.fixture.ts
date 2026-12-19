// fallow-ignore-file unused-file
import { writeFileSync } from "node:fs";
import { registerRootExitRequester } from "../utils/commandResult.js";
import { stagePublishFiles } from "../utils/publishProject.js";
import { zipWithinUploadLimit } from "./cloudArchive.js";

const [projectDir, donePath] = process.argv.slice(2);
if (!projectDir || !donePath) throw new Error("Missing fixture arguments");

registerRootExitRequester((exitCode) => process.exit(exitCode));
await zipWithinUploadLimit(stagePublishFiles(projectDir, 1024));
writeFileSync(donePath, "zipped");
setInterval(() => undefined, 1_000);
