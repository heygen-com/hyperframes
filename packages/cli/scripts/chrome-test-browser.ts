// The chrome project's tests read their browser from these two names, and CI set neither, so 151 of them skipped
// there. This hands them the CLI's own browser, found once under the real home (each test file gets its own home).
import { ensureBrowser } from "../src/browser/manager.js";

export default async function setup() {
  const { executablePath } = await ensureBrowser();
  process.env.PUPPETEER_EXECUTABLE_PATH ??= executablePath;
  process.env.HYPERFRAMES_TEST_BROWSER_PATH ??= executablePath;
}
