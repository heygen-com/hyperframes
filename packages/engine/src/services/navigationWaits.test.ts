import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
import type { Page } from "puppeteer-core";
import { gotoNamingWaits } from "./navigationWaits.js";
import { ownerFilesOf } from "./ownerFiles.js";

const request = (url: string, kind = "document") => ({ url: () => url, resourceType: () => kind });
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
      gotoNamingWaits(page, "http://127.0.0.1:9/index.html", { timeout: 5000 }, true),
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
    await expect(gotoNamingWaits(page, "http://127.0.0.1:9/index.html", {}, true)).rejects.toThrow(
      /still waiting on http:\/\/127\.0\.0\.1:9\/index\.html \(response 200, body not finished\); last page event: navigated at \d+ ms$/,
    );
  });

  // fails without the fix: a host that keeps file names out of its logs had them in this error.
  it("says what kind of file it waits on when file names are off, and has the paths beside the text", async () => {
    const page = fakePage((p) => {
      p.emit("request", request("http://127.0.0.1:9/index.html"));
      p.emit("request", request("http://127.0.0.1:9/js/launch.js?t=secret", "script"));
    });
    const error = await gotoNamingWaits(page, "http://127.0.0.1:9/index.html", {}, false).catch(
      (e: Error) => e,
    );
    expect(error).toMatchObject({
      message:
        "Navigation timeout of 5000 ms exceeded; still waiting on a document (sent, no response), a script (sent, no response); last page event: none",
    });
    expect(ownerFilesOf(error)).toEqual(["js/launch.js"]);
  });

  it("says when the browser sent no request at all, and keeps the original error as the cause", async () => {
    const page = fakePage(() => {});
    const error = await gotoNamingWaits(page, "http://127.0.0.1:9/index.html", {}, true).catch(
      (e: Error) => e,
    );
    expect(error.message).toBe(
      "Navigation timeout of 5000 ms exceeded; still waiting on no request; last page event: none",
    );
    expect((error.cause as Error).message).toBe("Navigation timeout of 5000 ms exceeded");
    expect(page.listenerCount("request")).toBe(0);
  });
});
