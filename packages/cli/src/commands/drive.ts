import { defineCommand } from "../utils/defineCommand.js";

export default defineCommand({
  meta: { name: "drive", description: "Sync a project folder with its remote copy" },
  subCommands: {
    pull: () => import("./drive/pull.js").then((m) => m.default),
    push: () => import("./drive/push.js").then((m) => m.default),
  },
  async run({ args }) {
    if (!args._?.[0]) console.log("hyperframes drive <pull|push> [args]");
  },
});
