/** A host's answer for a project whose history another live process keeps for now. */
export const HISTORY_HELD_ELSEWHERE = "held-elsewhere";

export type HistoryHeldElsewhere = typeof HISTORY_HELD_ELSEWHERE;

export const HELD_ELSEWHERE_MESSAGE =
  "Another app is using this project's history. Try again once it finishes or closes.";
