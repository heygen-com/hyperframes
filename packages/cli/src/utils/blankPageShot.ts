import type { Page } from "puppeteer-core";

/** A screenshot of what `build` draws on a blank page of the same size, which shares nothing with `page`. */
export async function screenshotOnBlankPage(
  page: Page,
  build: (blank: Page) => Promise<void>,
): Promise<string> {
  const blank = await page.browser().newPage();
  try {
    const viewport = page.viewport();
    if (viewport) await blank.setViewport(viewport);
    await build(blank);
    return await blank.screenshot({ encoding: "base64", type: "png" });
  } finally {
    await blank.close();
  }
}
