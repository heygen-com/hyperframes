// @vitest-environment jsdom
import { afterEach, expect, it } from "vitest";
import { usePlayerStore } from "../player/store/playerStore";
import { openStudioEdit } from "../utils/studioPendingEdits";
import { claimIdsSeenByEarlyFlush, UUID_PATTERN } from "../utils/trackedClaim.testUtils";
import { deleteSelectedKeyframes } from "./deleteSelectedKeyframes";

afterEach(() => usePlayerStore.getState().reset());

it("claims under its own edit id when a flush starts while its removals are writing", async () => {
  usePlayerStore.setState({
    selectedElementId: "card",
    selectedKeyframes: new Set(["card:10", "card:50"]),
  });
  const { claimed, flushed } = await claimIdsSeenByEarlyFlush((recordEdit) =>
    deleteSelectedKeyframes({
      selectedGsapAnimations: [{ id: "card-position", keyframes: {} }],
      handleGsapRemoveKeyframe: (animationId, percentage, options) => {
        const editIds = openStudioEdit((ids) => ids);
        if (!options?.softReload) return Promise.resolve();
        return Promise.resolve().then(() =>
          recordEdit({ label: `Remove ${animationId} ${percentage}`, files: {}, editIds }),
        );
      },
    }),
  );
  expect(claimed).toEqual([expect.stringMatching(UUID_PATTERN)]);
  expect(flushed).toEqual(claimed);
});
