import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    globalSetup: ["../../scripts/vitest-run-tmp.mjs"],
    setupFiles: ["../../scripts/vitest-file-tmp.mjs"],
    include: ["src/**/*.test.ts"],
    environment: "node",
  },
});
