import { historyReleaseProof, historyUndoProof } from "@hyperframes/core/preview-proof";
import { Hono } from "hono";
import { beforeEach, expect, it, vi } from "vitest";
import { mountHistoryRelease } from "./historyReleaseRoute.js";
import { mountHistoryUndo } from "./historyUndoRoute.js";
import type { PreviewHistory, UndoNamedAnswer } from "./previewHistory.js";

const PORT = 3002;
const endpoint = { address: "127.0.0.1", port: PORT };
const socket = { remoteAddress: "127.0.0.1", localAddress: "127.0.0.1", localPort: PORT };
const ask = {
  historyId: "01234567-89ab-cdef-0123-456789abcdef",
  holderPid: 7,
  entryId: "step-1",
};
const undoNamed = vi.fn<PreviewHistory["undoNamed"]>();
const release = vi.fn<PreviewHistory["release"]>();
let app: Hono;

beforeEach(() => {
  undoNamed.mockReset().mockResolvedValue({ outcome: "undone", entryId: "undo-1" });
  release.mockReset().mockResolvedValue({ outcome: "released", reservedMs: 15_000 });
  app = new Hono();
  mountHistoryRelease(app, release);
  mountHistoryUndo(app, undoNamed);
});

interface From {
  headers?: Record<string, string>;
  socket?: Partial<typeof socket>;
}

async function post(body: object | string, { headers, ...from }: From = {}, path = "undo") {
  const response = await app.request(
    `/__hyperframes_history/${path}`,
    {
      method: "POST",
      headers: {
        host: `127.0.0.1:${PORT}`,
        "content-type": "application/json",
        "x-hyperframes-history-undo": "1",
        "x-hyperframes-release": "1",
        ...headers,
      },
      body: typeof body === "string" ? body : JSON.stringify(body),
    },
    { incoming: { socket: { ...socket, ...from.socket } } },
  );
  return { status: response.status, headers: response.headers, body: await response.json() };
}

async function challenge(path = "undo"): Promise<string> {
  const reply = await post(ask, {}, path);
  expect(reply.status).toBe(401);
  return reply.body.challenge;
}

async function proven() {
  const request = { ...ask, challenge: await challenge() };
  return { ...request, proof: historyUndoProof(request, endpoint) };
}

it("asks for a proof first, then undoes the named step, for no browser to read or keep", async () => {
  expect((await post(ask)).body).toEqual({
    protocol: 1,
    outcome: "challenge_required",
    challenge: expect.any(String),
  });
  expect(undoNamed).not.toHaveBeenCalled();

  const reply = await post(await proven());
  expect([reply.status, reply.body]).toEqual([
    200,
    { protocol: 1, outcome: "undone", entryId: "undo-1" },
  ]);
  expect(undoNamed).toHaveBeenCalledWith(expect.objectContaining(ask));
  expect(reply.headers.get("cache-control")).toBe("no-store");
  expect(reply.headers.get("access-control-allow-origin")).toBeNull();
});

it.each<UndoNamedAnswer>([
  { outcome: "not_undone", reason: "not_newest" },
  { outcome: "not_undone", reason: "turn_open" },
  { outcome: "not_undone", reason: "releasing" },
])("answers %o with 409", async (answer) => {
  undoNamed.mockResolvedValue(answer);
  const reply = await post(await proven());
  expect([reply.status, reply.body]).toEqual([409, { protocol: 1, ...answer }]);
});

it("answers a failure of the history with a typed 500 that carries the protocol", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  undoNamed.mockRejectedValue(new Error("the folder was replaced"));
  const reply = await post(await proven());
  expect([reply.status, reply.body]).toEqual([500, { protocol: 1, outcome: "failed" }]);
  warn.mockRestore();
});

it.each<[string, From]>([
  ["without its header", { headers: { "x-hyperframes-history-undo": "" } }],
  ["from a page", { headers: { origin: `http://127.0.0.1:${PORT}` } }],
  ["from a browser", { headers: { "sec-fetch-mode": "cors" } }],
  ["for another host name", { headers: { host: `evil.example:${PORT}` } }],
  ["for another port", { headers: { host: "127.0.0.1:3003" } }],
  ["from another machine", { socket: { remoteAddress: "192.168.1.5" } }],
])("refuses a proven request %s", async (_name, from) => {
  const reply = await post(await proven(), from);
  expect([reply.status, reply.body]).toEqual([403, { protocol: 1, outcome: "refused" }]);
  expect(undoNamed).not.toHaveBeenCalled();
});

it.each<[string, object]>([
  ["no step", { historyId: ask.historyId, holderPid: ask.holderPid }],
  ["an empty step", { ...ask, entryId: "" }],
  ["a step that is not text", { ...ask, entryId: 1 }],
])("refuses a body that names %s", async (_name, body) => {
  const reply = await post(body);
  expect([reply.status, reply.body]).toEqual([400, { protocol: 1, outcome: "refused" }]);
});

it("refuses a proof for another step, a release proof, and a challenge the release route made", async () => {
  const request = { ...ask, challenge: await challenge() };
  for (const proof of [
    historyUndoProof({ ...request, entryId: "step-2" }, endpoint),
    historyUndoProof(request, { ...endpoint, port: 3003 }),
    historyReleaseProof(request, endpoint),
  ]) {
    const reply = await post({ ...request, proof });
    expect([reply.status, reply.body.outcome]).toEqual([403, "refused"]);
  }
  const fromRelease = { ...ask, challenge: await challenge("release") };
  const reply = await post({ ...fromRelease, proof: historyUndoProof(fromRelease, endpoint) });
  expect(reply.body.outcome).toBe("challenge_required");
  expect(undoNamed).not.toHaveBeenCalled();
  expect(release).not.toHaveBeenCalled();
});

it("takes a challenge once", async () => {
  const used = await proven();
  expect((await post(used)).status).toBe(200);
  expect((await post(used)).body.outcome).toBe("challenge_required");
  expect(undoNamed).toHaveBeenCalledTimes(1);
});
