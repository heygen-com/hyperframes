import { expect, it, vi } from "vitest";
import { afterAnswer, runAfterAnswer } from "./afterAnswer.js";

it("holds every way a command ends until the work after its answer is over, failed or not", async () => {
  let runs = 0;
  let isOver = false;
  afterAnswer("other", () => Promise.reject(new Error("busy")));
  afterAnswer("film", async () => {
    runs += 1;
    await new Promise((settle) => setTimeout(settle, 20));
    isOver = true;
  });
  void runAfterAnswer();
  await runAfterAnswer();
  expect({ runs, isOver }).toEqual({ runs: 1, isOver: true });
});

it("a command with nothing left to do does not wait for its output", async () => {
  const write = vi.spyOn(process.stdout, "write").mockReturnValue(true);
  try {
    await runAfterAnswer();
    expect(write).not.toHaveBeenCalled();
  } finally {
    write.mockRestore();
  }
});
