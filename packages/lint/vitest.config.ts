import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    setupFiles: ["../../scripts/vitest-file-tmp.mjs"],
    include: ["src/**/*.test.ts"],
    environment: "jsdom",
  },
});
