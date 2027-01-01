// Draws a film, has its rename refused, and hangs after the first copied chunk: a render to be killed there.
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { ArtifactTransaction } from "../artifactTransaction.js";
import { publishRefusedRename } from "../refusedRename.js";

const actAs = (platform: string) => Object.defineProperty(process, "platform", { value: platform });
const real = process.platform;
const refuse = () => {
  throw Object.assign(new Error("refused"), { code: "EPERM" });
};
const transaction = new ArtifactTransaction(process.argv[2]!, "file", {
  existsSync,
  renameSync: () => {
    actAs("win32"); // where a refused rename is tried another way
    refuse();
  },
  rmSync,
  publishRefusedRename: (from, to, options) => {
    actAs(real);
    return publishRefusedRename(from, to, {
      ...options,
      ops: {
        link: async () => refuse(),
        append: async (target, chunk) => {
          await target.writeFile(chunk);
          console.log("half");
          await new Promise((resolve) => setTimeout(resolve, 2 ** 30));
        },
      },
    });
  },
});
writeFileSync(transaction.stagingPath, Buffer.alloc(9_000_001, 7));
void transaction.commit();
