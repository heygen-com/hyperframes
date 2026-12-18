import { historyUndoProof } from "@hyperframes/core/preview-proof";
import type { Hono } from "hono";
import type { PreviewHistory } from "./previewHistory.js";
import { mountProvenHistoryRoute } from "./provenHistoryRoute.js";

/** Lets another program of this user undo one named step of the history this preview keeps, and nothing else. */
export function mountHistoryUndo(app: Hono, undoNamed: PreviewHistory["undoNamed"]): void {
  mountProvenHistoryRoute(app, {
    path: "/__hyperframes_history/undo",
    header: "x-hyperframes-history-undo",
    extra: ({ entryId }) => (typeof entryId === "string" && entryId ? { entryId } : null),
    proof: historyUndoProof,
    act: async (ask) => {
      const answer = await undoNamed(ask);
      return { answer, status: answer.outcome === "undone" ? 200 : 409 };
    },
  });
}
