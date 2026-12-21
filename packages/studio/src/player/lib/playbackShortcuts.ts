/**
 * Keyboard shortcut filtering logic for playback controls.
 *
 * Determines whether a keydown event should be handled as a playback shortcut
 * or ignored (e.g. when focus is in an input field, or when caption edit mode
 * is active and the user is navigating caption segments).
 */

import { shouldIgnorePlaybackShortcutTarget } from "@hyperframes/core/typing-target";
import type { ComboEvent } from "@hyperframes/core/key-combo";
import { isModalDialogOpen } from "../../utils/modalDialog";
import { pointerFocusedClip } from "./timelineClipFocus";
import { matchesKey } from "../components/studioShortcuts";
import { usePlayerStore } from "../store/playerStore";

const FRAME_STEP_ACTIONS = [
  "frameBack",
  "frameForward",
  "frameBackTen",
  "frameForwardTen",
] as const;

export { shouldIgnorePlaybackShortcutTarget };

interface PlaybackShortcutCaptionState {
  isCaptionEditMode: boolean;
  selectedCaptionSegmentCount: number;
}

type PlaybackShortcutEvent = ComboEvent & Pick<KeyboardEvent, "target">;

export function shouldIgnorePlaybackShortcutEvent(
  event: PlaybackShortcutEvent,
  captionState: PlaybackShortcutCaptionState = {
    isCaptionEditMode: false,
    selectedCaptionSegmentCount: 0,
  },
): boolean {
  if (
    shouldIgnorePlaybackShortcutTarget(event.target) &&
    !(pointerFocusedClip(event.target) && matchesKey(event, "playPause"))
  )
    return true;
  if (isModalDialogOpen()) return true;
  return (
    FRAME_STEP_ACTIONS.some((action) => matchesKey(event, action)) &&
    captionState.isCaptionEditMode &&
    captionState.selectedCaptionSegmentCount > 0
  );
}

/** JKL shuttle speeds (×1, ×2, ×4). */
export const SHUTTLE_SPEEDS = [1, 2, 4] as const;

/** The exit-razor combo while the razor is armed: the razor owns it, playback must leave it alone. */
export function razorClaimsKey(e: KeyboardEvent): boolean {
  return matchesKey(e, "exitRazor") && usePlayerStore.getState().activeTool === "razor";
}
