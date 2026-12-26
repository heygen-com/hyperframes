import { findRenderBrowser } from "../src/browser/manager.ts";

// The lookup render runs before it would download: a shard must find the pinned build it was handed.
const found = await findRenderBrowser();
if (found?.source !== "cache") {
  console.error(
    `The pinned Chrome is not in the cache (${found ? `found ${found.source}` : "not found"}); not downloading it here.`,
  );
  process.exit(1);
}
console.log(`Pinned Chrome found in the cache: ${found.executablePath}`);
