import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
import type { Page } from "puppeteer-core";
import { gotoNamingWaits } from "./navigationWaits.js";

const request = (url: string) => ({ url: () => url });
const response = (req: ReturnType<typeof request>, status: number) => ({
  request: () => req,
  status: () => status,
});

function fakePage(run: (page: EventEmitter) => void) {
  const page = new EventEmitter() as EventEmitter & { goto: () => Promise<null> };
  page.goto = async () => {
    run(page);
    throw new Error("Navigation timeout of 5000 ms exceeded");
  };
  return page as unknown as Page;
}

// fails without the fix: a Windows queue run said only "Navigation timeout of 5000 ms exceeded", naming nothing.
describe("a navigation that times out", () => {
  it("names the document still waiting on its response and the last page event", async () => {
    const page = fakePage((p) =>
      p.emit("request", request("http://127.0.0.1:9/index.html?t=secret")),
    );
    await expect(
      gotoNamingWaits(page, "http://127.0.0.1:9/index.html", { timeout: 5000 }),
    ).rejects.toThrow(
      "Navigation timeout of 5000 ms exceeded; still waiting on http://127.0.0.1:9/index.html (sent, no response); last page event: none",
    );
  });

  it("drops finished requests and names one whose body has not finished", async () => {
    const page = fakePage((p) => {
      const doc = request("http://127.0.0.1:9/index.html");
      const pic = request("http://127.0.0.1:9/picture.gif");
      p.emit("request", doc);
      p.emit("request", pic);
      p.emit("response", response(doc, 200));
      p.emit("requestfinished", pic);
      p.emit("framenavigated", {});
    });
    await expect(gotoNamingWaits(page, "http://127.0.0.1:9/index.html", {})).rejects.toThrow(
      /still waiting on http:\/\/127\.0\.0\.1:9\/index\.html \(response 200, body not finished\); last page event: navigated at \d+ ms$/,
    );
  });

  it("says when the browser sent no request at all, and keeps the original error as the cause", async () => {
    const page = fakePage(() => {});
    const error = await gotoNamingWaits(page, "http://127.0.0.1:9/index.html", {}).catch(
      (e: Error) => e,
    );
    expect(error.message).toBe(
      "Navigation timeout of 5000 ms exceeded; still waiting on no request; last page event: none",
    );
    expect((error.cause as Error).message).toBe("Navigation timeout of 5000 ms exceeded");
    expect(page.listenerCount("request")).toBe(0);
  });
});
