import { describe, expect, it, vi } from "vitest";
import { createDriveApi } from "./api.js";
import { ApiError, LeaseUnavailableError } from "./sync/errors.js";
import { holdLease } from "./sync/lease.js";
import type { Clock } from "./sync/types.js";

vi.mock("../cloud/auth.js", () => ({
  resolveCloudAuthHeaders: async () => ({ "x-api-key": "k" }),
}));
vi.mock("../auth/client.js", () => ({
  heygenApiBase: () => ({ url: "https://api.example.test", gateway: false }),
}));

const clock: Clock = {
  now: () => 0,
  every: () => () => undefined,
  after: () => () => undefined,
};

function leaseWith(body: string, status = 200) {
  const fetchImpl = (async () => new Response(body, { status })) as unknown as typeof fetch;
  return createDriveApi({ projectId: "p1", fetchImpl }).lease("run1");
}

describe("drive api lease", () => {
  it("reads an acquired and a renewed answer", async () => {
    const fresh = await leaseWith(
      JSON.stringify({ status: "acquired", lease_id: "L1", ttl_s: 30 }),
    ).acquire();
    expect(fresh).toEqual({ kind: "acquired", leaseId: "L1", ttlS: 30, renewed: false });
    const again = await leaseWith(JSON.stringify({ status: "renewed", lease_id: "L1" })).acquire();
    expect(again).toEqual({ kind: "acquired", leaseId: "L1", renewed: true });
  });

  it.each([
    ["a body that isn't JSON", "not json"],
    ["a missing lease_id", JSON.stringify({ status: "acquired" })],
    ["an empty lease_id", JSON.stringify({ status: "renewed", lease_id: "" })],
    ["a missing status", JSON.stringify({ lease_id: "L1" })],
    ["an unknown status", JSON.stringify({ status: "queued", lease_id: "L1" })],
  ])("refuses %s", async (_name, body) => {
    const failure = await leaseWith(body)
      .acquire()
      .catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(ApiError);
    expect((failure as ApiError).apiCode).toBe("bad_lease_answer");
  });

  it("reports an unreadable first answer as unavailable", async () => {
    await expect(holdLease(leaseWith("not json"), clock)).rejects.toBeInstanceOf(
      LeaseUnavailableError,
    );
  });
});
