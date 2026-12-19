import { writeFileSync } from "node:fs";
import puppeteer from "puppeteer-core";
import {
  type OwnedTestProcess,
  testOwnedDescendants,
  testOwnedProcess,
} from "../utils/processTestUtils.js";

const serialize = (entries: readonly OwnedTestProcess[]) =>
  entries.map(({ pid, started }) => ({
    pid,
    ...(started !== undefined ? { started: started.toString() } : {}),
  }));

const processFile = process.env.HF_TEST_PROCESS_FILE;
if (!processFile) throw new Error("Missing process file");
const launch = puppeteer.launch.bind(puppeteer);
puppeteer.launch = async (options) => {
  const browser = await launch(options);
  const pid = browser.process()?.pid;
  if (!pid) throw new Error("Browser did not expose its process");
  const newPage = browser.newPage.bind(browser);
  browser.newPage = async () => {
    const page = await newPage();
    writeFileSync(
      processFile,
      JSON.stringify({
        chrome: serialize([await testOwnedProcess(pid), ...(await testOwnedDescendants(pid))]),
        watchdog: serialize(await testOwnedDescendants(process.pid, /^node/i)),
      }),
    );
    return page;
  };
  return browser;
};
await import("../cli.js");
