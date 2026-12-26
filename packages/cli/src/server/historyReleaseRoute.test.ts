import {
  historyReleaseProof,
  newPreviewNonce,
  previewProof,
} from "@hyperframes/core/preview-proof";
import { Hono } from "hono";
import { beforeEach, expect, it, vi } from "vitest";
import { mountHistoryRelease } from "./historyReleaseRoute.js";
import type { PreviewHistory, ReleaseAnswer } from "./previewHistory.js";

const PORT = 3002;
const endpoint = { address: "127.0.0.1", port: PORT };
const socket = { remoteAddress: "127.0.0.1", localAddress: "127.0.0.1", localPort: PORT };
const ask = { historyId: "01234567-89ab-cdef-0123-456789abcdef", holderPid: 7 };
const release = vi.fn<PreviewHistory["release"]>();
let app: Hono;

function route(): Hono {
  const mounted = new Hono();
  mountHistoryRelease(mounted, release);
  return mounted;
}

beforeEach(() => {
  release.mockReset().mockResolvedValue({ outcome: "released", reservedMs: 15_000 });
  app = route();
});

interface From {
  headers?: Record<string, string>;
  socket?: Partial<typeof socket>;
}

async function post(body: object | string, { headers, ...from }: From = {}, to = app) {
  const response = await to.request(
    "/__hyperframes_history/release",
    {
      method: "POST",
      headers: {
        host: `127.0.0.1:${PORT}`,
        "content-type": "application/json",
        "x-hyperframes-release": "1",
        ...headers,
      },
      body: typeof body === "string" ? body : JSON.stringify(body),
    },
    { incoming: { socket: { ...socket, ...from.socket } } },
  );
  return { status: response.status, headers: response.headers, body: await response.json() };
}

async function challenge(to = app): Promise<string> {
  const reply = await post(ask, {}, to);
  expect(reply.status).toBe(401);
  return reply.body.challenge;
}

async function proven(to = app) {
  const request = { ...ask, challenge: await challenge(to) };
  return { ...request, proof: historyReleaseProof(request, endpoint) };
}

it("asks for a proof first, then passes on what the preview answers, for no browser to read or keep", async () => {
  const first = await post(ask);
  expect(first.body).toEqual({
    protocol: 1,
    outcome: "challenge_required",
    challenge: expect.any(String),
  });
  expect(release).not.toHaveBeenCalled();

  const reply = await post(await proven());
  expect([reply.status, reply.body]).toEqual([
    200,
    { protocol: 1, outcome: "released", reservedMs: 15_000 },
  ]);
  expect(release).toHaveBeenCalledWith(expect.objectContaining(ask));
  expect(reply.headers.get("cache-control")).toBe("no-store");
  expect(reply.headers.get("access-control-allow-origin")).toBeNull();
});

it.each<[ReleaseAnswer, number]>([
  [{ outcome: "releasing" }, 200],
  [{ outcome: "busy", reason: "turn_open" }, 409],
  [{ outcome: "not_holder", reclaims: true }, 409],
])("answers %o with status %i", async (answer, status) => {
  release.mockResolvedValue(answer);
  const reply = await post(await proven());
  expect([reply.status, reply.body]).toEqual([status, { protocol: 1, ...answer }]);
});

it.each<[string, From]>([
  ["without its header", { headers: { "x-hyperframes-release": "" } }],
  ["from a page", { headers: { origin: `http://127.0.0.1:${PORT}` } }],
  ["from a browser", { headers: { "sec-fetch-site": "none" } }],
  ["for another host name", { headers: { host: `evil.example:${PORT}` } }],
  ["for another port", { headers: { host: "127.0.0.1:3003" } }],
  ["for no port", { headers: { host: "localhost" } }],
  ["from another machine", { socket: { remoteAddress: "192.168.1.5" } }],
  ["on a connection it cannot place", { socket: { localAddress: undefined } }],
])("refuses a proven request %s", async (_name, from) => {
  const reply = await post(await proven(), from);
  expect([reply.status, reply.body]).toEqual([403, { protocol: 1, outcome: "refused" }]);
  expect(release).not.toHaveBeenCalled();
});

it.each<[string, Partial<typeof socket>, string]>([
  ["IPv4 in IPv6 form", { remoteAddress: "::ffff:127.0.0.1" }, `localhost:${PORT}`],
  ["IPv6", { remoteAddress: "::1" }, `[::1]:${PORT}`],
])("serves this machine over %s", async (_name, from, host) => {
  expect((await post(ask, { socket: from, headers: { host } })).status).toBe(401);
});

it.each<[string, object | string]>([
  ["not JSON", "{"],
  ["not an object", "null"],
  ["a history id that is a path", { ...ask, historyId: "../x" }],
  ["a pid that is not a number", { ...ask, holderPid: "7" }],
  ["a proof that is not text", { ...ask, proof: 1 }],
  ["over 2 KB", { ...ask, challenge: "c".repeat(2_048) }],
])("refuses a body that is %s", async (_name, body) => {
  const reply = await post(body);
  expect([reply.status, reply.body]).toEqual([400, { protocol: 1, outcome: "refused" }]);
});

it("refuses a proof made for another request, another port or another purpose", async () => {
  const request = { ...ask, challenge: await challenge() };
  const nonce = newPreviewNonce();
  for (const proof of [
    historyReleaseProof({ ...request, holderPid: 8 }, endpoint),
    historyReleaseProof(
      { ...request, historyId: "fedcba98-7654-3210-fedc-ba9876543210" },
      endpoint,
    ),
    historyReleaseProof(request, { ...endpoint, port: 3003 }),
    previewProof(nonce, endpoint, request),
    "0".repeat(64),
  ]) {
    const reply = await post({ ...request, proof });
    expect([reply.status, reply.body.outcome]).toEqual([403, "refused"]);
  }
  expect(release).not.toHaveBeenCalled();
  expect((await post({ ...request, proof: historyReleaseProof(request, endpoint) })).status).toBe(
    200,
  );
});

it("takes a challenge once, for 10 s, and only one it made itself", async () => {
  vi.useFakeTimers({ toFake: ["performance"] });
  try {
    const used = await proven();
    await post(used);
    expect((await post(used)).body.outcome).toBe("challenge_required");

    const late = await proven();
    vi.advanceTimersByTime(10_000);
    expect((await post(late)).body.outcome).toBe("challenge_required");

    const foreign = await proven(route());
    expect((await post(foreign)).body.outcome).toBe("challenge_required");
    expect((await post({ ...foreign, challenge: "x" })).body.outcome).toBe("challenge_required");
    expect(release).toHaveBeenCalledTimes(1);
  } finally {
    vi.useRealTimers();
  }
});

it("answers 500 with the protocol when the release throws, so a caller does not read it as unsupported", async () => {
  release.mockRejectedValueOnce(new Error("history closed"));
  const reply = await post(await proven());
  expect([reply.status, reply.body]).toEqual([500, { protocol: 1, outcome: "failed" }]);
  expect(reply.headers.get("cache-control")).toBe("no-store");
});
