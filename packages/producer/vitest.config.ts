import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    globalSetup: [fileURLToPath(new URL("../../scripts/vitest-run-tmp.mjs", import.meta.url))],
    setupFiles: [fileURLToPath(new URL("../../scripts/vitest-file-tmp.mjs", import.meta.url))],
  },
});
