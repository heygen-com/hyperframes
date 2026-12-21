import { historyReleaseProof } from "@hyperframes/core/preview-proof";
import type { Hono } from "hono";
import type { PreviewHistory } from "./previewHistory.js";
import { mountProvenHistoryRoute } from "./provenHistoryRoute.js";

/** Lets another program of this user take over the project's history. */
export function mountHistoryRelease(app: Hono, release: PreviewHistory["release"]): void {
  mountProvenHistoryRoute(app, {
    path: "/__hyperframes_history/release",
    header: "x-hyperframes-release",
    extra: () => ({}),
    proof: historyReleaseProof,
    act: async (ask) => {
      const answer = await release(ask).catch(() => null);
      if (!answer) return { answer: { outcome: "failed" }, status: 500 };
      const gave = answer.outcome === "released" || answer.outcome === "releasing";
      return { answer, status: gave ? 200 : 409 };
    },
  });
}
