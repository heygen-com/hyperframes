import type { Page } from "puppeteer-core";
import type { CheckBrowserResult } from "./checkTypes.js";
import type { ProjectLintResult } from "./lintProject.js";

function watchFiles() {
  const files = new Set<string>();
  const selector = "[data-composition-file]";
  function record(host: Element) {
    const file = host.getAttribute("data-composition-file");
    if (file) files.add(file);
  }
  document.querySelectorAll(selector).forEach(record);
  const observer = new MutationObserver((records) => {
    for (const mutation of records) {
      if (mutation.type === "attributes" && mutation.target instanceof Element)
        record(mutation.target);
      for (const node of mutation.addedNodes) {
        if (!(node instanceof Element)) continue;
        record(node);
        node.querySelectorAll(selector).forEach(record);
      }
    }
  });
  observer.observe(document, {
    subtree: true,
    childList: true,
    attributeFilter: ["data-composition-file"],
  });
  return () => {
    observer.disconnect();
    return [...files].flatMap((file) => {
      const url = new URL(file, document.baseURI);
      return url.origin === location.origin ? [decodeURIComponent(url.pathname.slice(1))] : [];
    });
  };
}

export async function observeCompositionLoads(page: Page) {
  try {
    const handle = await page.evaluateHandle(watchFiles);
    return () => handle.evaluate((read) => read()).catch(() => undefined);
  } catch {
    return async () => undefined;
  }
}

export function unmountedFiles(lint: ProjectLintResult, browser?: CheckBrowserResult) {
  const fallback = lint.unmountedCompositions ?? [];
  if (!browser?.loadedCompositions || browser.skipped || browser.renderReadyTimedOut)
    return fallback;
  const loaded = new Set(browser.loadedCompositions);
  const scanned = lint.results.slice(1).map((entry) => entry.file);
  return [...scanned, ...fallback].filter((file) => !loaded.has(file)).sort();
}

type ReadLoads = Awaited<ReturnType<typeof observeCompositionLoads>>;

export async function readCompositionLoads(primary: ReadLoads, helper?: { readLoads: ReadLoads }) {
  const [main, extra] = await Promise.all([primary(), helper ? helper.readLoads() : []]);
  return main && extra ? [...main, ...extra] : undefined;
}
