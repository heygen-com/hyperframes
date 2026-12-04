import { defineConfig } from "vitest/config";

export default defineConfig({
  // Workspace packages list "bun" (their TypeScript source) before "node" (their build), so tests read the branch's code.
  ssr: { resolve: { conditions: ["bun", "module", "node", "development|production"] } },
  test: {
    include: ["src/**/*.test.ts"],
    environment: "node",
    environmentOptions: {
      happyDOM: { settings: { enableIframePageLoading: true } },
    },
  },
});
