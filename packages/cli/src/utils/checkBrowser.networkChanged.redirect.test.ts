import { createServer, type IncomingMessage, type RequestOptions } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const PUBLIC_IP = "93.184.216.34";

const transport = vi.hoisted(() => ({
  resolve4: vi.fn(),
  dials: [] as RequestOptions[],
}));

vi.mock("node:dns", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:dns")>();
  return {
    ...real,
    promises: {
      ...real.promises,
      Resolver: class {
        resolve4 = transport.resolve4;
        cancel() {}
      },
    },
  };
});

// Map only the validated public numeric peer to our local redirect fixture server.
vi.mock("node:http", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:http")>();
  return {
    ...original,
    request(options: RequestOptions, callback: (response: IncomingMessage) => void) {
      if (options.hostname !== PUBLIC_IP) {
        throw new Error(`Unexpected peer ${String(options.hostname)}`);
      }
      transport.dials.push(options);
      return original.request({ ...options, hostname: "127.0.0.1" }, callback);
    },
  };
});

import { networkChangesStillFailing } from "./checkBrowser.js";

function draft(url: string) {
  return {
    code: "request_failed",
    severity: "error" as const,
    message: url,
    time: 12,
    url,
    networkChanged: true,
  };
}

const previousRestrict = process.env.PRODUCER_RESTRICT_PAGE_NETWORK;
const previousCaptureProxy = process.env.HYPERFRAMES_CAPTURE_PROXY;

let publicServer: ReturnType<typeof createServer>;
let secretServer: ReturnType<typeof createServer>;
let pageServer: ReturnType<typeof createServer>;
let publicPort: number;
let secretPort: number;
let pagePort: number;

const publicReceipts: Array<{
  host: string | undefined;
  path: string | undefined;
  referer: string | undefined;
}> = [];
const secretHits: string[] = [];
const pageHits: string[] = [];

beforeAll(async () => {
  secretServer = createServer((req, res) => {
    secretHits.push(req.url ?? "");
    res.statusCode = 200;
    res.end("secret");
  });
  pageServer = createServer((req, res) => {
    pageHits.push(req.url ?? "");
    res.statusCode = 206;
    res.end("page-asset");
  });
  publicServer = createServer((req, res) => {
    publicReceipts.push({
      host: req.headers.host,
      path: req.url,
      referer: req.headers.referer,
    });
    if (req.url === "/redirect-public") {
      res.writeHead(302, { location: `http://cdn.public-media.org:${publicPort}/ok.mp4` });
      res.end();
      return;
    }
    if (req.url === "/redirect-loopback") {
      res.writeHead(302, { location: `http://127.0.0.1:${secretPort}/secret` });
      res.end();
      return;
    }
    if (req.url === "/redirect-page-server") {
      res.writeHead(302, { location: `http://127.0.0.1:${pagePort}/clip.mp4?hf-proxy=h264` });
      res.end();
      return;
    }
    if (req.url === "/redirect-private") {
      res.writeHead(302, { location: "http://10.0.0.1/internal.mp4" });
      res.end();
      return;
    }
    if (req.url === "/redirect-link-local") {
      res.writeHead(302, { location: "http://169.254.169.254/latest/meta-data/" });
      res.end();
      return;
    }
    if (req.url === "/redirect-ipv6") {
      res.writeHead(302, { location: "http://[::1]:80/secret" });
      res.end();
      return;
    }
    if (req.url === "/gone.mp4") {
      res.statusCode = 404;
      res.end("missing");
      return;
    }
    res.statusCode = 206;
    res.end("x");
  });

  await Promise.all(
    [secretServer, pageServer, publicServer].map(
      (server) => new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve)),
    ),
  );
  secretPort = (secretServer.address() as AddressInfo).port;
  pagePort = (pageServer.address() as AddressInfo).port;
  publicPort = (publicServer.address() as AddressInfo).port;
});

afterAll(async () => {
  await Promise.all(
    [publicServer, secretServer, pageServer].map(
      (server) => new Promise<void>((resolve) => server.close(() => resolve())),
    ),
  );
});

beforeEach(() => {
  process.env.PRODUCER_RESTRICT_PAGE_NETWORK = "true";
  delete process.env.HYPERFRAMES_CAPTURE_PROXY;
  publicReceipts.length = 0;
  secretHits.length = 0;
  pageHits.length = 0;
  transport.dials.length = 0;
  transport.resolve4.mockReset();
  transport.resolve4.mockResolvedValue([PUBLIC_IP]);
});

afterEach(() => {
  if (previousRestrict === undefined) delete process.env.PRODUCER_RESTRICT_PAGE_NETWORK;
  else process.env.PRODUCER_RESTRICT_PAGE_NETWORK = previousRestrict;
  if (previousCaptureProxy === undefined) delete process.env.HYPERFRAMES_CAPTURE_PROXY;
  else process.env.HYPERFRAMES_CAPTURE_PROXY = previousCaptureProxy;
});

describe("networkChangesStillFailing public-network redirect validation", () => {
  it("pins public hosts, omits Referer, and follows redirects to other public hosts", async () => {
    const okUrl = `http://cdn.public-media.org:${publicPort}/ok.mp4`;
    const redirectOkUrl = `http://cdn.public-media.org:${publicPort}/redirect-public`;
    const goneUrl = `http://cdn.public-media.org:${publicPort}/gone.mp4`;

    const failing = await networkChangesStillFailing(
      [draft(okUrl), draft(redirectOkUrl), draft(goneUrl)],
      `http://127.0.0.1:${pagePort}/`,
    );

    expect([...failing]).toEqual([goneUrl]);
    expect(transport.dials.every((dial) => dial.hostname === PUBLIC_IP)).toBe(true);
    expect(publicReceipts.every((receipt) => receipt.referer === undefined)).toBe(true);
    expect(publicReceipts.map((receipt) => receipt.path).sort()).toEqual([
      "/gone.mp4",
      "/ok.mp4",
      "/ok.mp4",
      "/redirect-public",
    ]);
  });

  it("refuses redirects from a public URL to loopback, private, link-local, IPv6, or the page server without connecting", async () => {
    const urls = [
      `http://cdn.public-media.org:${publicPort}/redirect-loopback`,
      `http://cdn.public-media.org:${publicPort}/redirect-page-server`,
      `http://cdn.public-media.org:${publicPort}/redirect-private`,
      `http://cdn.public-media.org:${publicPort}/redirect-link-local`,
      `http://cdn.public-media.org:${publicPort}/redirect-ipv6`,
    ];

    const failing = await networkChangesStillFailing(
      urls.map((url) => draft(url)),
      `http://127.0.0.1:${pagePort}/`,
    );

    expect([...failing]).toEqual(urls);
    expect(publicReceipts.map((receipt) => receipt.path).sort()).toEqual([
      "/redirect-ipv6",
      "/redirect-link-local",
      "/redirect-loopback",
      "/redirect-page-server",
      "/redirect-private",
    ]);
    expect(secretHits).toEqual([]);
    expect(pageHits).toEqual([]);
    expect(publicReceipts.every((receipt) => receipt.referer === undefined)).toBe(true);
  });

  it("refuses a hostname whose DNS answers include a non-public address", async () => {
    transport.resolve4.mockResolvedValue([PUBLIC_IP, "127.0.0.1"]);
    const url = `http://rebind.public-media.org:${publicPort}/ok.mp4`;

    const failing = await networkChangesStillFailing([draft(url)], `http://127.0.0.1:${pagePort}/`);

    expect([...failing]).toEqual([url]);
    expect(transport.dials).toEqual([]);
    expect(publicReceipts).toEqual([]);
  });

  it("pins public addresses directly even when HYPERFRAMES_CAPTURE_PROXY is set", async () => {
    process.env.HYPERFRAMES_CAPTURE_PROXY = `http://127.0.0.1:${secretPort}`;
    const url = `http://cdn.public-media.org:${publicPort}/ok.mp4`;

    const failing = await networkChangesStillFailing([draft(url)], `http://127.0.0.1:${pagePort}/`);

    expect([...failing]).toEqual([]);
    expect(secretHits).toEqual([]);
    expect(transport.dials).toHaveLength(1);
    expect(transport.dials[0]?.hostname).toBe(PUBLIC_IP);
  });
});
