import { createReadStream } from "node:fs";
import { Readable } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { answerFailedRoute, responseBody } from "./failedResponse.js";

const NAME = "film\u001b[2J\u009b31m\u202egnp";
const request = {
  newResponse: (body: ReadableStream | null, init: Response) => new Response(body, init),
  text: (body: string, status: 500) => new Response(body, { status }),
};

describe("answerFailedRoute", () => {
  it("answers 500 and prints the error with its marks escaped", async () => {
    const print = vi.spyOn(console, "error").mockImplementation(() => {});
    const answer = answerFailedRoute(new Error(`cannot open ${NAME}`), request);
    const printed = print.mock.calls;
    print.mockRestore();
    expect([answer.status, await answer.text()]).toEqual([500, "Internal Server Error"]);
    expect(printed).toEqual([
      [expect.stringContaining("cannot open film\\x1b[2J\\x9b31m\\u202egnp\n")],
    ]);
  });

  it("gives an error that holds its own response that response, and prints nothing", async () => {
    const print = vi.spyOn(console, "error").mockImplementation(() => {});
    const own = Object.assign(new Error("no"), {
      getResponse: () => new Response("signed out", { status: 401 }),
    });
    const answer = answerFailedRoute(own, request);
    const calls = print.mock.calls.length;
    print.mockRestore();
    expect([answer.status, await answer.text(), calls]).toEqual([401, "signed out", 0]);
  });
});

it("responseBody fails with the read's own error, its message, stack and path escaped", async () => {
  const failed = await new Response(responseBody(createReadStream(`/nowhere/${NAME}`)))
    .text()
    .catch((error: NodeJS.ErrnoException) => error);
  if (typeof failed === "string") throw new Error("the read did not fail");
  expect(failed.code).toBe("ENOENT");
  for (const text of [failed.message, failed.stack, failed.path])
    expect(text).toContain("film\\x1b[2J\\x9b31m\\u202egnp");
});

it.each(["closed early", Object.freeze(new Error("closed early"))])(
  "responseBody passes on a failure it cannot rewrite: %s",
  async (reason) => {
    const stream = new Readable({ read() {} });
    const body = new Response(responseBody(stream)).text().catch((error: unknown) => error);
    stream.destroy(reason as Error);
    expect(await body).toBe(reason);
  },
);
