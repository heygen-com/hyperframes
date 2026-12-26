import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { build } from "esbuild";
import { expect, it } from "vitest";
import { HF_BRIDGE_SCRIPT } from "./bridge.js";

it("bundles the capture bridge for a browser without loading the producer server", async () => {
  const result = await build({
    stdin: {
      contents: `import { HF_BRIDGE_SCRIPT } from "@hyperframes/producer/bridge";
                 window.script = HF_BRIDGE_SCRIPT;`,
      resolveDir: fileURLToPath(new URL(".", import.meta.url)),
    },
    platform: "browser",
    bundle: true,
    write: false,
  });
  const window = { script: "" };
  runInNewContext(result.outputFiles[0]!.text, { window });
  expect(window.script).toBe(HF_BRIDGE_SCRIPT);
});
