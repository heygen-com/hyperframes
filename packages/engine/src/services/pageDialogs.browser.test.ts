import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { listenOnLoopback } from "./__fixtures__/loopback.js";
import { resolveHeadlessShellPath } from "./browserManager.js";
import type { Dialog, Page } from "puppeteer-core";
import {
  closeCaptureSession,
  createCaptureSession,
  createStaticVerificationPage,
  initializeSession,
  type CaptureSession,
} from "./frameCapture.js";
import { answerPageDialogs, openFilmPage } from "./openPage.js";

const chromePath = resolveHeadlessShellPath();
const hasBrowser = chromePath !== undefined && spawnSync(chromePath, ["--version"]).status === 0;
const READY_MS = 2_000;
const PIXEL = "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";

const film = (head: string, body: string) =>
  `<!doctype html><html><head>${head}</head><body><h1>film</h1>${body}` +
  `<script>window.__hf = { duration: 1, seek() {} }</script></body></html>`;
const image = `<img src="/picture.gif">`;

describe.skipIf(!hasBrowser)("a page that shows a dialog before capture", () => {
  let server: Server;
  let origin: string;
  let outputDir: string;
  let html = "";

  beforeAll(async () => {
    server = createServer((req, res) => {
      if (!req.url?.startsWith("/index.html")) {
        res.writeHead(200, { "content-type": "image/gif" });
        return void res.end(Buffer.from(PIXEL.split(",")[1] ?? "", "base64"));
      }
      res.writeHead(200, { "content-type": "text/html" });
      res.end(html);
    });
    origin = await listenOnLoopback(server);
    outputDir = mkdtempSync(join(tmpdir(), "hf-page-open-"));
  });
  afterAll(() => {
    server?.close();
    if (outputDir) rmSync(outputDir, { recursive: true, force: true });
  });

  async function withSession<T>(page: string, use: (session: CaptureSession) => Promise<T>) {
    html = page;
    const session = await createCaptureSession(
      origin,
      outputDir,
      { width: 320, height: 180, fps: { num: 30, den: 1 }, format: "jpeg" },
      null,
      {
        forceScreenshot: true,
        enableBrowserPool: false,
        pageNavigationTimeout: 12_000,
        playerReadyTimeout: READY_MS,
        protocolTimeout: 15_000,
      },
    );
    try {
      return await use(session);
    } finally {
      await closeCaptureSession(session);
    }
  }
  const open = (page: string) =>
    withSession(page, async (session) => {
      await initializeSession(session);
      return session.warnings;
    });

  it("opens a page that shows none", async () => {
    expect(await open(film("", image))).toEqual([]);
  }, 60_000);

  const readyAfter = (question: string) =>
    `<script>delete window.__hf; setTimeout(() => { ${question}; window.__hf = { duration: 1, seek() {} }; }, 60)</script>`;

  it.each([
    ["an alert while the page loads", `<script>alert("x")</script>`, ""],
    ["a confirm before the film is ready", "", readyAfter(`confirm("x")`)],
    ["a prompt before the film is ready", "", readyAfter(`prompt("x")`)],
  ])(
    "opens a page that shows %s",
    async (_name, atLoad, afterLoad) => {
      expect(await open(film("", image + atLoad) + afterLoad)).toEqual([]);
    },
    60_000,
  );

  it("opens the still-frame check's own page when it shows an alert", async () => {
    const title = await withSession(film("", `<script>alert("x")</script>`), async (session) => {
      const page = await createStaticVerificationPage(session);
      return page.evaluate("document.querySelector('h1').textContent");
    });
    expect(title).toBe("film");
  }, 60_000);

  const answered = `prompt("x")`;
  const ownAnswer = (page: Page) => page.on("dialog", (dialog) => void dialog.accept("mine"));

  it("leaves a dialog to a caller that answers it, and answers itself once that caller stops", async () => {
    const answers = await withSession(film("", ""), async (session) => {
      const { page } = session;
      await initializeSession(session);
      const own = (dialog: Dialog) => void dialog.accept("mine");
      page.on("dialog", own);
      const during = await page.evaluate(answered);
      page.off("dialog", own);
      return [during, await page.evaluate(answered)];
    });
    expect(answers).toEqual(["mine", null]);
  }, 60_000);

  it("leaves a dialog to a caller that asked to answer before the page was opened", async () => {
    const own = await withSession(film("", ""), async (session) => {
      ownAnswer(session.page);
      await initializeSession(session);
      return session.page.evaluate(answered);
    });
    expect(own).toBe("mine");
  }, 60_000);

  it("leaves the first dialog to a one-shot caller that answers late, and declines the next", async () => {
    const answers = await withSession(film("", ""), async (session) => {
      const { browser } = session;
      browser.once("targetcreated", async (target) => {
        const created = await target.page();
        created?.once("dialog", async (dialog) => {
          await Promise.resolve();
          await dialog.accept("mine");
        });
      });
      const page = await openFilmPage(browser);
      try {
        return [await page.evaluate(answered), await page.evaluate(answered)];
      } finally {
        await page.close();
      }
    });
    expect(answers).toEqual(["mine", null]);
  }, 60_000);

  const seenBy = (page: Page) => {
    const seen: string[] = [];
    page.on("*", (...[type, event]: unknown[]) => {
      if (type === "dialog") seen.push((event as Dialog).message());
    });
    return seen;
  };

  it("shows an observer of every event a dialog it declines", async () => {
    const result = await withSession(film("", ""), async (session) => {
      const { page } = session;
      const seen = seenBy(page);
      await initializeSession(session);
      return [await page.evaluate(`prompt("declined")`), seen];
    });
    expect(result).toEqual([null, ["declined"]]);
  }, 60_000);

  it("shows an observer of every event a dialog its caller has not answered, and leaves it open", async () => {
    const result = await withSession(film("", ""), async (session) => {
      const { page } = session;
      const seen = seenBy(page);
      await initializeSession(session);
      const shown = new Promise<Dialog>((resolve) => page.on("dialog", resolve));
      const answer = page.evaluate(`prompt("unanswered")`);
      const dialog = await shown;
      const handled = dialog.handled;
      await dialog.accept("late");
      return [handled, seen, await answer];
    });
    expect(result).toEqual([false, ["unanswered"], "late"]);
  }, 60_000);

  it("leaves a dialog an observer of every event has answered", async () => {
    const answer = await withSession(film("", ""), async (session) => {
      const { page } = session;
      page.on("*", (...[type, event]: unknown[]) => {
        if (type === "dialog") void (event as Dialog).accept("observer");
      });
      await initializeSession(session);
      return page.evaluate(answered);
    });
    expect(answer).toBe("observer");
  }, 60_000);

  it("declines a dialog even when an observer throws", async () => {
    const answer = await withSession(film("", ""), async ({ page }) => {
      const dialog = {
        type: () => "prompt",
        handled: false,
        dismiss: async () => void (dialog.handled = true),
      };
      page.on("*", () => {
        throw new Error("observer");
      });
      expect(() => page.emit("dialog", dialog as unknown as Dialog)).toThrow("observer");
      return dialog.handled;
    });
    expect(answer).toBe(true);
  }, 60_000);

  it("returns what the page returned, and only when a listener is named for the event", async () => {
    const result = await withSession(film("", ""), async ({ page }) => {
      const dialog = { type: () => "alert", dismiss: async () => undefined } as unknown as Dialog;
      const before = page.emit("dialog", dialog);
      page.on("dialog", () => undefined);
      return [before, page.emit("dialog", dialog)];
    });
    expect(result).toEqual([false, true]);
  }, 60_000);

  it("emits on the page it is called on, whose dialogs are not its own to answer", async () => {
    const result = await withSession(film("", ""), async ({ browser, page }) => {
      const other = await browser.newPage();
      const onFilm = seenBy(page);
      const onOther = seenBy(other);
      let declined = 0;
      const dialog = {
        type: () => "alert",
        message: () => "x",
        dismiss: async () => void declined++,
      };
      page.emit.call(other, "dialog", dialog as unknown as Dialog);
      await other.close();
      return { onFilm, onOther, declined };
    });
    expect(result).toEqual({ onFilm: [], onOther: ["x"], declined: 0 });
  }, 60_000);

  it("takes a page over once however often it is prepared", async () => {
    const prepared = await withSession(film("", ""), async ({ page }) => {
      const { emit } = page;
      answerPageDialogs(page);
      return [page.emit === emit, await page.evaluate(answered)];
    });
    expect(prepared).toEqual([true, null]);
  }, 60_000);
});
