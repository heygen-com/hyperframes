import { openProjectHistory } from "@hyperframes/studio-server/history";

const [projectDir = "", historyRoot = ""] = process.argv.slice(2);
await openProjectHistory({ projectDir, historyRoot });
console.log("holding");
setInterval(() => {}, 60_000);
