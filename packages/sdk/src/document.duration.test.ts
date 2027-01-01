import { describe, expect, it } from "vitest";
import { openComposition } from "./index.js";

describe("an element snapshot's duration", () => {
  it("reads data-duration, the way most clips are timed, as well as data-end", async () => {
    const comp =
      await openComposition(`<div data-hf-root data-width="540" data-height="960" data-duration="6">
<video data-hf-id="hf-a" src="a.mp4" data-start="1" data-duration="4"></video>
<img data-hf-id="hf-b" src="b.png" data-start="2" data-end="5">
<p data-hf-id="hf-c">untimed</p>
</div>`);
    const timing = (id: string) => [comp.getElement(id)?.start, comp.getElement(id)?.duration];
    expect([timing("hf-a"), timing("hf-b"), timing("hf-c")]).toEqual([
      [1, 4],
      [2, 3],
      [null, null],
    ]);
    comp.dispose();
  });
});
