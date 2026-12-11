import { defineConfig, mergeConfig } from "vitest/config";
import viteConfig from "./vite.config";
import { BrowserTimeSequencer } from "./tests/browserShards";
import { BROWSER_HOOK_TIMEOUT_MS } from "./tests/chromeLaunchBudget";
import { phosphorBarrelPlugin } from "./tests/phosphorBarrelPlugin";

// A Chrome started beside the unit tests on a busy runner can miss its launch window, so these run alone, after.
export default mergeConfig(
  viteConfig,
  defineConfig({
    plugins: [phosphorBarrelPlugin()],
    esbuild: { define: { "import.meta.hot": "undefined" } },
    test: {
      setupFiles: ["../../scripts/vitest-file-tmp.mjs"],
      sequence: { sequencer: BrowserTimeSequencer },
      projects: [
        {
          extends: true,
          test: { name: "unit", exclude: ["**/*.browser.test.ts"], sequence: { groupOrder: 1 } },
        },
        {
          extends: true,
          test: {
            name: "browser",
            include: ["**/*.browser.test.ts"],
            globalSetup: ["./tests/buildCoreRuntime.ts"],
            fileParallelism: false,
            maxConcurrency: process.platform === "win32" ? 2 : 4,
            hookTimeout: BROWSER_HOOK_TIMEOUT_MS,
            sequence: { groupOrder: 2 },
          },
        },
      ],
    },
  }),
);
