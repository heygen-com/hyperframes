// @vitest-environment node
import { afterEach, expect, it, vi } from "vitest";
import { stillAnswers } from "./windowsProcessLife";

const fs = vi.hoisted(() => ({ open: vi.fn() }));
vi.mock("node:fs/promises", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:fs/promises")>()),
  open: fs.open,
}));

afterEach(() => vi.clearAllMocks());

const refusing = (code: string) =>
  fs.open.mockRejectedValue(Object.assign(new Error(code), { code }));

it.each(["EPERM", "EACCES", "EBUSY", "ETIMEDOUT", "EMFILE", "UNKNOWN"])(
  "takes an owner whose pipe refuses with %s as alive",
  async (code) => {
    refusing(code);
    expect(await stillAnswers(42, "1700000000000")).toBe(true);
  },
);

it("closes the pipe of an owner that lets it in", async () => {
  const close = vi.fn(async () => {});
  fs.open.mockResolvedValue({ close });
  expect(await stillAnswers(42, "1700000000000")).toBe(true);
  expect(close).toHaveBeenCalledOnce();
});

it("takes an owner as dead only when there is no such pipe", async () => {
  refusing("ENOENT");
  expect(await stillAnswers(42, "1700000000000")).toBe(false);
});
