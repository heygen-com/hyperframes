import { describe, expect, it } from "vitest";
import { Gate, whenFree } from "./busy.js";

describe("whenFree", () => {
  it("keeps to the gate's count and waits out a 429 instead of failing", async () => {
    const gate = new Gate(8);
    let open = 0;
    let most = 0;
    let busy = 2;
    const post = async () => {
      if (busy-- > 0)
        return new Response("{}", { status: 429, headers: { "retry-after": "0.01" } });
      open += 1;
      most = Math.max(most, open);
      await new Promise((done) => setTimeout(done, 20));
      open -= 1;
      return new Response("{}", { status: 200 });
    };
    const answers = await Promise.all(Array.from({ length: 20 }, () => whenFree(gate, post)));
    expect(answers.every((res) => res.status === 200)).toBe(true);
    expect(most).toBeLessThanOrEqual(8);
  });
});
