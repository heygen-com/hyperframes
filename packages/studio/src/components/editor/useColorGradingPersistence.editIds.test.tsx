// @vitest-environment happy-dom
import React, { act, type MutableRefObject } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import {
  normalizeHfColorGrading,
  type NormalizedHfColorGrading,
} from "@hyperframes/core/color-grading";
import { currentStudioEditIds } from "../../utils/studioPendingEdits";
import { useColorGradingPersistence } from "./useColorGradingPersistence";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(() => vi.useRealTimers());

it("writes a colour grade under an edit id, whether a timer or a flush started it", () => {
  vi.useFakeTimers();
  const seen: string[][] = [];
  const grading = normalizeHfColorGrading({ adjust: { exposure: 0.2 } });
  if (!grading) throw new Error("the fixture grading did not normalize");
  const fixture: NormalizedHfColorGrading = grading;
  const ref = <T,>(current: T): MutableRefObject<T> => ({ current });
  let controls!: ReturnType<typeof useColorGradingPersistence>;
  function Probe() {
    controls = useColorGradingPersistence({
      identityKey: "a",
      identityKeyRef: ref("a"),
      latestGradingRef: ref(fixture),
      confirmedGradingRef: ref(fixture),
      onSetAttributeQuiet: () => void seen.push(currentStudioEditIds() ?? []),
      onSaveFailed: () => {},
    });
    return null;
  }
  const root = createRoot(document.createElement("div"));
  act(() => root.render(React.createElement(Probe)));

  controls.schedulePersist(fixture);
  act(() => void vi.advanceTimersByTime(1000));
  controls.schedulePersist(fixture);
  act(() => void controls.flushPendingPersist());

  expect(seen).toHaveLength(2);
  for (const ids of seen) expect(ids).toHaveLength(1);
  act(() => root.unmount());
});
