import { defineConfig } from "tsup";

export default defineConfig({
  entry: ["src/index.ts"],
  format: ["esm", "cjs", "iife"],
  globalName: "HyperShader",
  noExternal: ["html2canvas", "@hyperframes/core"],
  dts: process.env.HF_SKIP_DTS !== "1",
  clean: true,
  minify: true,
});
