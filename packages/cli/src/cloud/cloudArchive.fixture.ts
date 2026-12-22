// fallow-ignore-file unused-file
import { writeFileSync } from "node:fs";
import { registerRootExitRequester } from "../utils/commandResult.js";
import { stagePublishFiles } from "../utils/publishProject.js";
import { zipWithinUploadLimit } from "./cloudArchive.js";

const [projectDir, donePath] = process.argv.slice(2);
if (!projectDir || !donePath) throw new Error("Missing fixture arguments");

const exitOnceOutputIsWritten = (exitCode: number) =>
  void setTimeout(() => process.exit(exitCode), 50);
registerRootExitRequester(exitOnceOutputIsWritten);
await zipWithinUploadLimit(stagePublishFiles(projectDir, 1024)).catch((error: unknown) => {
  writeFileSync(`${donePath}.failed`, String(error));
});
writeFileSync(donePath, "zipped");
setInterval(() => undefined, 1_000);
