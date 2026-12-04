import { afterEach, expect, it, vi } from "vitest";
import { resolveDeVerifyMinDb } from "./psnr.js";

afterEach(() => vi.unstubAllEnvs());

it("reads the floor from the environment when called with no floor, and keeps a requested one", () => {
  vi.stubEnv("HF_DE_VERIFY_MIN_DB", "40");
  expect(resolveDeVerifyMinDb()).toBe(40);
  expect(resolveDeVerifyMinDb(20)).toBe(20);
  expect(resolveDeVerifyMinDb(5)).toBe(32);
});
