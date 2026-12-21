import { afterEach, expect, it, vi } from "vitest";
import { generateId } from "./generateId";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

afterEach(() => vi.unstubAllGlobals());

it("makes a UUID where crypto.randomUUID is missing, as on a plain HTTP origin", () => {
  vi.stubGlobal("crypto", { getRandomValues: crypto.getRandomValues.bind(crypto) });
  expect(generateId()).toMatch(UUID);
});

it("makes a UUID with no crypto at all", () => {
  vi.stubGlobal("crypto", undefined);
  expect(generateId()).toMatch(UUID);
});
