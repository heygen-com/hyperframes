// @vitest-environment happy-dom
import { expect, it, vi } from "vitest";
import { persistSdkSerialize } from "./sdkEditTransaction";
import { claimIdsSeenByFlush } from "./trackedClaim.testUtils";

vi.mock("../utils/studioTelemetry", () => ({ trackStudioEvent: vi.fn() }));

it("makes an SDK write started outside any edit visible to a flush, under the id it claims with", async () => {
  const { claimed, flushed } = await claimIdsSeenByFlush((recordEdit) =>
    persistSdkSerialize(
      (current) => `${current}<!-- edited -->`,
      "index.html",
      "<html></html>",
      { editHistory: { recordEdit }, writeProjectFile: async () => {}, reloadPreview: () => {} },
      { label: "Edit" },
    ),
  );
  expect(claimed).toHaveLength(1);
  expect(flushed).toEqual(claimed);
});
