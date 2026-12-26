import { defineConfig, mergeConfig } from "vitest/config";
import viteConfig from "./vite.config";

export default mergeConfig(
  viteConfig,
  defineConfig({
    test: {
      globalSetup: ["../../scripts/vitest-run-tmp.mjs"],
      setupFiles: ["../../scripts/vitest-file-tmp.mjs"],
    },
  }),
);
