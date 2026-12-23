// @vitest-environment node
import { EventEmitter } from "node:events";
import { afterEach, expect, it, vi } from "vitest";
import { stillAnswers } from "./windowsProcessLife";

const net = vi.hoisted(() => ({ connect: vi.fn() }));
vi.mock("node:net", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:net")>()),
  connect: net.connect,
}));

afterEach(() => vi.clearAllMocks());

/** A connection to an owner's pipe on which `happens` is the next thing. */
function pipeWhere(happens: (asking: EventEmitter, timedOut: () => void) => void) {
  net.connect.mockImplementation(() => {
    let timedOut = () => {};
    const asking = Object.assign(new EventEmitter(), {
      destroy: vi.fn(),
      setTimeout: (_ms: number, then: () => void) => void (timedOut = then),
    });
    queueMicrotask(() => happens(asking, () => timedOut()));
    return asking;
  });
}

const refusing = (code: string) =>
  pipeWhere((asking) => asking.emit("error", Object.assign(new Error(code), { code })));

it.each(["EPERM", "EACCES", "EBUSY", "ETIMEDOUT", "EMFILE", "UNKNOWN"])(
  "takes an owner whose pipe refuses with %s as alive",
  async (code) => {
    refusing(code);
    expect(await stillAnswers(42, "1700000000000")).toBe(true);
  },
);

it("takes an owner that does not answer in time as alive", async () => {
  pipeWhere((_asking, timedOut) => timedOut());
  expect(await stillAnswers(42, "1700000000000")).toBe(true);
});

it("takes an owner as dead only when there is no such pipe", async () => {
  refusing("ENOENT");
  expect(await stillAnswers(42, "1700000000000")).toBe(false);
});
