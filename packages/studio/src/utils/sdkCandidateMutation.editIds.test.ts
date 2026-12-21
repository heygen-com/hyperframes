// @vitest-environment happy-dom
import { expect, it, vi } from "vitest";
import { openComposition } from "@hyperframes/sdk";
import { persistSdkCandidateMutation } from "./sdkEditTransaction";
import { claimIdsSeenByFlush, UUID_PATTERN } from "./trackedClaim.testUtils";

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
