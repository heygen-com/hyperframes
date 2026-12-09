import { afterEach, expect, it, vi } from "vitest";
import { resolveDeVerifyMinDb } from "./psnr.js";

afterEach(() => vi.unstubAllEnvs());

it("applies the default floor to a config that names none, without reading the environment", () => {
  vi.stubEnv("HF_DE_VERIFY_MIN_DB", "60");
  expect(resolveDeVerifyMinDb(undefined)).toBe(32);
  expect(resolveDeVerifyMinDb(20)).toBe(20);
  expect(resolveDeVerifyMinDb(5)).toBe(32);
});
