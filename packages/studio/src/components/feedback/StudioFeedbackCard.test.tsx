// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { FeedbackRequest } from "./feedbackTrigger";
import { StudioFeedbackCard } from "./StudioFeedbackCard";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const feedback = vi.hoisted(() => ({
  ask: undefined as ((request: FeedbackRequest) => void) | undefined,
}));

vi.mock("./feedbackTrigger", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./feedbackTrigger")>()),
  subscribeToFeedbackRequests: (next: (request: FeedbackRequest) => void) => {
    feedback.ask = next;
    return () => {};
  },
}));
vi.mock("../../telemetry/events");

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  document.body.innerHTML = "";
});

it("stays open on the Escape that cancels an IME conversion, and closes on the next one", () => {
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  act(() => root.render(<StudioFeedbackCard />));
  act(() => feedback.ask!({ reason: "render_failed" }));
  const field = () => document.querySelector("input");
  const pressEscape = (init: KeyboardEventInit) =>
    act(() => {
      field()!.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true, ...init }),
      );
      vi.advanceTimersByTime(1000);
    });

  pressEscape({ isComposing: true });
  expect(field()).not.toBeNull();
  pressEscape({});
  expect(field()).toBeNull();

  act(() => root.unmount());
});
