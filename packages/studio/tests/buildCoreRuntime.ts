import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

// Browser tests load core's built page runtime into their frames: build it from this checkout's source first.
export default function buildCoreRuntime() {
  execFileSync("bun", ["run", "build:hyperframes-runtime"], {
    cwd: fileURLToPath(new URL("../../core", import.meta.url)),
    stdio: ["ignore", "ignore", "inherit"],
  });
}
