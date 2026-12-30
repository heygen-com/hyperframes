import { defineConfig } from "vitest/config";

export default defineConfig({
  // Workspace packages list "bun" (their source) before "node" (their build), so tests read the branch's code.
  // Node tests resolve through ssr, happy-dom tests through the client conditions; both start from vite's defaults.
  resolve: { conditions: ["bun", "module", "browser", "development|production"] },
  ssr: { resolve: { conditions: ["bun", "module", "node", "development|production"] } },
  test: {
    globalSetup: ["../../scripts/vitest-run-tmp.mjs"],
    setupFiles: ["../../scripts/vitest-file-tmp.mjs"],
    include: ["src/**/*.test.ts"],
    environment: "node",
    environmentOptions: {
      happyDOM: { settings: { enableIframePageLoading: true } },
    },
  },
});
