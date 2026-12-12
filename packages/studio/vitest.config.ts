import { defineConfig, mergeConfig } from "vitest/config";
import viteConfig from "./vite.config";
import { BrowserTimeSequencer } from "./tests/browserShards";
import { BROWSER_HOOK_TIMEOUT_MS } from "./tests/chromeLaunchBudget";
import { phosphorBarrelPlugin } from "./tests/phosphorBarrelPlugin";

function flattenPlugins(items: unknown): unknown[] {
  return Array.isArray(items) ? items.flatMap(flattenPlugins) : [items];
}

const isTestOnlyPlugin = (plugin: unknown): boolean => {
  if (!plugin || typeof plugin !== "object" || !("name" in plugin)) return true;
  const name = String((plugin as { name?: unknown }).name ?? "");
  return !name.startsWith("@tailwindcss/vite:") && name !== "studio-dev-api";
};

const baseConfig = {
  ...viteConfig,
  plugins: flattenPlugins(viteConfig.plugins ?? []).filter(
    isTestOnlyPlugin,
  ) as typeof viteConfig.plugins,
};

// A Chrome started beside the unit tests on a busy runner can miss its launch window, so these run alone, after.
export default mergeConfig(
  baseConfig,
  defineConfig({
    plugins: [phosphorBarrelPlugin()],
    esbuild: { define: { "import.meta.hot": "undefined" } },
    test: {
      setupFiles: ["../../scripts/vitest-file-tmp.mjs"],
      sequence: { sequencer: BrowserTimeSequencer },
      projects: [
        {
          extends: true,
          test: {
            name: "unit",
            pool: "threads",
            exclude: ["**/*.browser.test.ts"],
            sequence: { groupOrder: 1 },
          },
        },
        {
          extends: true,
          test: {
            name: "browser",
            include: ["**/*.browser.test.ts"],
            globalSetup: ["./tests/buildCoreRuntime.ts"],
            fileParallelism: process.platform !== "win32",
            maxWorkers: process.platform === "win32" ? 1 : 2,
            maxConcurrency: process.platform === "win32" ? 2 : 4,
            hookTimeout: BROWSER_HOOK_TIMEOUT_MS,
            sequence: { groupOrder: 2 },
          },
        },
      ],
    },
  }),
);
