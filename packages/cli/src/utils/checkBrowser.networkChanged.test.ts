import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MAX_NETWORK_RECHECKS, networkChangesStillFailing } from "./checkBrowser.js";

const previousRestrict = process.env.PRODUCER_RESTRICT_PAGE_NETWORK;

beforeEach(() => {
  delete process.env.PRODUCER_RESTRICT_PAGE_NETWORK;
});

afterEach(() => {
  vi.restoreAllMocks();
  if (previousRestrict === undefined) delete process.env.PRODUCER_RESTRICT_PAGE_NETWORK;
  else process.env.PRODUCER_RESTRICT_PAGE_NETWORK = previousRestrict;
});

function draft(url: string) {
  return {
    code: "request_failed",
    severity: "error" as const,
    message: url,
    time: 31,
    url,
    networkChanged: true,
  };
}

async function listen(
  host: string,
  handler: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<{ base: string; close: () => Promise<void> }> {
  const server = createServer(handler);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, host, () => resolve());
  });
  const port = (server.address() as AddressInfo).port;
  const formattedHost = host.includes(":") ? `[${host}]` : host;
  return {
    base: `http://${formattedHost}:${port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

describe("networkChangesStillFailing", () => {
  it("names the cut requests whose file is still unreachable, not the ones that load again", async () => {
    const server = await listen("127.0.0.1", (req, res) => {
      res.statusCode = req.url === "/gone.mp4" ? 404 : 206;
      res.end("x");
    });
    try {
      const failing = await networkChangesStillFailing(
        [
          draft(`${server.base}/clip.mp4`),
          draft(`${server.base}/gone.mp4`),
          { ...draft(`${server.base}/other.mp4`), networkChanged: false },
        ],
        `${server.base}/`,
      );
      expect([...failing]).toEqual([`${server.base}/gone.mp4`]);
    } finally {
      await server.close();
    }
    expect([
      ...(await networkChangesStillFailing([draft(`${server.base}/clip.mp4`)], `${server.base}/`)),
    ]).toEqual([`${server.base}/clip.mp4`]);
  });

  it("rechecks at most 100 URLs and keeps the rest as failed", async () => {
    const stderr = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const asked: (string | undefined)[] = [];
    const server = await listen("127.0.0.1", (req, res) => {
      asked.push(req.url);
      res.statusCode = 206;
      res.end("x");
    });
    const urls = Array.from({ length: 1000 }, (_, i) => `${server.base}/${i}.mp4`);
    try {
      const failing = await networkChangesStillFailing(
        urls.map((url) => draft(url)),
        `${server.base}/`,
      );
      expect(MAX_NETWORK_RECHECKS).toBe(100);
      expect(asked).toHaveLength(100);
      expect([...failing]).toEqual(urls.slice(100));
      expect(stderr.mock.calls).toEqual([
        ["[hyperframes] check: 900 of 1000 requests cut by a network change were not tried again"],
      ]);
    } finally {
      await server.close();
    }
  });

  it("sends same-origin Referer only for the check's own page server, never for other origins", async () => {
    const pageReferers: Array<string | undefined> = [];
    const otherReferers: Array<string | undefined> = [];
    const pageServer = await listen("127.0.0.1", (req, res) => {
      pageReferers.push(req.headers.referer);
      if (req.url === "/redirect-away") {
        res.writeHead(302, { location: `${otherServer.base}/redirected.mp4` });
        res.end();
        return;
      }
      res.statusCode = req.headers.referer === `${pageServer.base}/` ? 206 : 403;
      res.end("x");
    });
    const otherServer = await listen("127.0.0.1", (req, res) => {
      otherReferers.push(req.headers.referer);
      res.statusCode = 206;
      res.end("x");
    });
    try {
      const failing = await networkChangesStillFailing(
        [
          draft(`${pageServer.base}/clip.mp4?hf-proxy=h264`),
          draft(`${otherServer.base}/external.mp4`),
          draft(`${pageServer.base}/redirect-away`),
        ],
        `${pageServer.base}/`,
      );
      expect([...failing]).toEqual([]);
      expect(pageReferers).toEqual([`${pageServer.base}/`, `${pageServer.base}/`]);
      expect(otherReferers).toEqual([undefined, undefined]);

      otherReferers.length = 0;
      const withoutPageOrigin = await networkChangesStillFailing([
        draft(`${otherServer.base}/no-page-server.mp4`),
      ]);
      expect([...withoutPageOrigin]).toEqual([]);
      expect(otherReferers).toEqual([undefined]);
    } finally {
      await Promise.all([pageServer.close(), otherServer.close()]);
    }
  });

  it("under a restricted page network, reaches only the check's own page server and refuses non-public addresses without connecting", async () => {
    process.env.PRODUCER_RESTRICT_PAGE_NETWORK = "true";
    const pageHits: Array<string | undefined> = [];
    const otherHits: string[] = [];
    const ipv6Hits: string[] = [];

    const pageServer = await listen("127.0.0.1", (req, res) => {
      pageHits.push(req.headers.referer);
      if (req.url === "/bounce-local") {
        res.writeHead(302, { location: `${otherServer.base}/secret` });
        res.end();
        return;
      }
      res.statusCode = req.headers.referer === `${pageServer.base}/` ? 206 : 403;
      res.end("x");
    });
    const otherServer = await listen("127.0.0.1", (req, res) => {
      otherHits.push(req.url ?? "");
      res.statusCode = 200;
      res.end("internal");
    });
    const ipv6Server = await listen("::1", (req, res) => {
      ipv6Hits.push(req.url ?? "");
      res.statusCode = 200;
      res.end("v6-internal");
    }).catch(() => undefined);

    const otherPort = new URL(otherServer.base).port;
    const refusedUrls = [
      `${otherServer.base}/clip.mp4`,
      `http://localhost:${otherPort}/clip.mp4`,
      ...(ipv6Server ? [`${ipv6Server.base}/clip.mp4`] : []),
      "http://[::1]:80/clip.mp4",
      "http://[fe80::1]/clip.mp4",
      "http://[::ffff:127.0.0.1]/clip.mp4",
      "http://10.0.0.1/clip.mp4",
      "http://192.168.1.1/clip.mp4",
      "http://169.254.169.254/latest/meta-data/",
      "http://metadata.google.internal/computeMetadata/v1/",
      `${pageServer.base}/bounce-local`,
    ];

    try {
      const failing = await networkChangesStillFailing(
        [
          draft(`${pageServer.base}/clip.mp4?hf-proxy=h264`),
          ...refusedUrls.map((url) => draft(url)),
        ],
        `${pageServer.base}/`,
      );
      expect([...failing]).toEqual(refusedUrls);
      expect(pageHits).toEqual([`${pageServer.base}/`, `${pageServer.base}/`]);
      expect(otherHits).toEqual([]);
      expect(ipv6Hits).toEqual([]);
    } finally {
      await Promise.all([pageServer.close(), otherServer.close(), ipv6Server?.close()]);
    }
  });
});
