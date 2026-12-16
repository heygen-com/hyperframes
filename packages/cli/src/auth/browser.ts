/**
 * Open a URL in the user's default browser. Falls back to printing the URL when no browser is openable
 * (SSH session, CI, `BROWSER=none`, or `open` rejects). ponytail: `HF_BROWSER_LOG` is a test seam for
 * scripted journeys: the URL goes to that file, and a harness plays the person in its own browser.
 */

import { appendFileSync } from "node:fs";
import { terminalText } from "@hyperframes/core";
import { c } from "../ui/colors.js";
import { normalizeErrorMessage } from "../utils/errorMessage.js";

export interface OpenBrowserResult {
  /** True when we successfully invoked the platform "open" command. */
  opened: boolean;
}

export async function openBrowser(
  url: string,
  stop?: AbortSignal,
  stillValid: () => Promise<boolean> = async () => true,
): Promise<OpenBrowserResult> {
  if (stop?.aborted) return { opened: false };
  const log = process.env["HF_BROWSER_LOG"];
  if (log) {
    appendFileSync(log, `${url}\n`);
    return { opened: true };
  }
  if (process.env["BROWSER"] === "none" || process.env["HF_NO_BROWSER"] === "1") {
    printManualInstructions(url);
    return { opened: false };
  }
  try {
    const open = (await import("open")).default;
    if (stop?.aborted || !(await stillValid())) return { opened: false };
    await open(url);
    return { opened: true };
  } catch (err) {
    if (!stop?.aborted && (await stillValid())) {
      printManualInstructions(url, normalizeErrorMessage(err));
    }
    return { opened: false };
  }
}

function printManualInstructions(url: string, detail?: string): void {
  if (detail) {
    console.error(c.warn(`Could not open browser automatically (${terminalText(detail)}).`));
  } else {
    console.error(c.warn("Browser auto-open is disabled."));
  }
  console.error(`Open this URL manually to continue:\n  ${c.accent(terminalText(url))}`);
}
