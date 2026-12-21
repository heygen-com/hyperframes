// @vitest-environment happy-dom
import { expect, it, vi } from "vitest";
import { openComposition } from "@hyperframes/sdk";
import { sdkDeletePersist } from "./sdkCutover";
import { persistSdkCandidateMutation } from "./sdkEditTransaction";
import { claimIdsSeenByFlush, UUID_PATTERN } from "./trackedClaim.testUtils";

vi.mock("../components/editor/manualEditingAvailability", () => ({
  STUDIO_SDK_CUTOVER_ENABLED: true,
  STUDIO_SDK_RESOLVER_SHADOW_ENABLED: false,
}));
vi.mock("../utils/studioTelemetry", () => ({ trackStudioEvent: vi.fn() }));

const html =
  '<!DOCTYPE html><html><body><div data-hf-id="hf-box" data-hf-root></div></body></html>';

it("makes a candidate write started outside any edit visible to a flush, under the id it claims with", async () => {
  const { claimed, flushed } = await claimIdsSeenByFlush(async (recordEdit) => {
    const live = await openComposition(html, { history: false });
    await persistSdkCandidateMutation(
      live,
      "/comp.html",
      html,
      {
        editHistory: { recordEdit },
        writeProjectFile: async () => {},
        reloadPreview: () => {},
        createCandidateSession: (source) => openComposition(source, { history: false }),
        publishSession: vi.fn().mockReturnValue("published"),
      },
      (next) => next.setStyle("hf-box", { color: "red" }),
    );
    live.dispose();
  });
  expect(claimed).toEqual([expect.stringMatching(UUID_PATTERN)]);
  expect(flushed).toEqual(claimed);
});

it("claims an SDK element delete under the ids it was handed, not a new edit", async () => {
  const recordEdit = vi.fn().mockResolvedValue(undefined);
  const live = await openComposition(html, { history: false });
  await sdkDeletePersist(
    "hf-box",
    html,
    "/comp.html",
    live,
    {
      editHistory: { recordEdit },
      writeProjectFile: async () => {},
      reloadPreview: () => {},
      createCandidateSession: (source) => openComposition(source, { history: false }),
      publishSession: vi.fn().mockReturnValue("published"),
    },
    ["edit-a"],
  );
  live.dispose();
  expect(recordEdit).toHaveBeenCalledWith(expect.objectContaining({ editIds: ["edit-a"] }));
});
