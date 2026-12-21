// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import {
  openStudioEdit,
  flushStudioPendingEdits,
  trackedStudioEdit,
} from "../utils/studioPendingEdits";
import { usePersistentEditHistory } from "./usePersistentEditHistory";

afterEach(() => vi.unstubAllGlobals());

const OPEN = { state: "open", entries: [], back: null, forward: null };

async function historyWithHeldClaims() {
  const claims: Array<{ body: { editIds?: string[] }; answer: () => void }> = [];
  let claimArrived: () => void = () => {};
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", (url: string, init?: RequestInit) => {
    if (!url.endsWith("/history/claim")) return Promise.resolve(Response.json(OPEN));
    return new Promise<Response>((resolve) => {
      claims.push({
        body: JSON.parse(String(init?.body)),
        answer: () => resolve(Response.json({ claimed: { id: `entry-${claims.length}` } })),
      });
      claimArrived();
    });
  });
  let hook!: ReturnType<typeof usePersistentEditHistory>;
  function Harness() {
    hook = usePersistentEditHistory({ projectId: "demo" });
    return null;
  }
  const root = createRoot(document.createElement("div"));
  await act(async () => root.render(createElement(Harness)));
  const nextClaim = () =>
    claims.length ? Promise.resolve() : new Promise<void>((resolve) => (claimArrived = resolve));
  return {
    recordEdit: () => hook.recordEdit,
    claims,
    nextClaim,
    unmount: () => act(() => root.unmount()),
  };
}

it("sends the caller's edit ids in the history claim", async () => {
  const history = await historyWithHeldClaims();
  const files = { "index.html": { before: "A", after: "B" } };
  const recorded = history.recordEdit()({ label: "Move", files, editIds: ["edit-a"] });
  await history.nextClaim();
  history.claims[0]!.answer();
  await recorded;

  expect(history.claims[0]!.body.editIds).toEqual(["edit-a"]);
  await history.unmount();
});

it("ends a flush only once the flushed edit's claim is answered", async () => {
  const history = await historyWithHeldClaims();
  const files = { "index.html": { before: "A", after: "B" } };
  const edit = trackedStudioEdit(() => {
    const editIds = openStudioEdit((ids) => ids);
    return Promise.resolve().then(() => history.recordEdit()({ label: "Move", files, editIds }));
  });
  void edit();
  let flushed = false;
  const flushing = flushStudioPendingEdits().then((result) => ((flushed = true), result));
  await history.nextClaim();
  const flushedBeforeTheAnswer = flushed;
  history.claims[0]!.answer();
  const { editIds } = await flushing;

  expect(flushedBeforeTheAnswer).toBe(false);
  expect(editIds).toHaveLength(1);
  expect(history.claims[0]!.body.editIds).toEqual(editIds);
  await history.unmount();
});
