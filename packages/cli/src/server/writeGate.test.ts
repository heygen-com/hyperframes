import { expect, it, vi } from "vitest";
import { createWriteGate } from "./writeGate.js";

it("waits for a request in flight before it holds new saves", async () => {
  vi.useFakeTimers({ toFake: ["performance"] });
  try {
    const gate = createWriteGate();
    const reading = await gate.begin("claim");
    let shut = false;
    const holding = gate.shutOnceQuiet(10_000).then((open) => {
      shut = open !== null;
      return open;
    });
    vi.advanceTimersByTime(1_000);
    await new Promise((settle) => setTimeout(settle, 100));
    expect(shut).toBe(false);
    reading();
    vi.advanceTimersByTime(1_000);
    (await holding)?.();
    expect(shut).toBe(true);
  } finally {
    vi.useRealTimers();
  }
});
