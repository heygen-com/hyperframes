import { describe, expect, it } from "vitest";
import { lintHyperframeHtml } from "../hyperframeLinter.js";

const page = (script: string) => `
<html><body>
  <div data-composition-id="c1" data-width="1920" data-height="1080"></div>
  <script>
    window.__timelines = window.__timelines || {};
    window.__timelines["c1"] = gsap.timeline({ paused: true });
    ${script}
  </script>
</body></html>`;

const findingsIn = async (script: string) =>
  (await lintHyperframeHtml(page(script))).findings.filter(
    ({ code }) => code === "seek_waits_on_timer",
  );

const onSeek = (body: string, before = "") =>
  `${before}\nwindow.addEventListener("hf-seek", (e) => { ${body} });`;

const SLEEP = "const sleep = (ms) => new Promise((done) => setTimeout(done, ms));";

describe("seek_waits_on_timer", () => {
  it.each([
    ["a promise in place", onSeek("e.detail.waitUntil(new Promise((r) => setTimeout(r, 50)));")],
    [
      "a function body that settles inside the timer",
      onSeek(
        "e.detail.waitUntil(new Promise((r) => { window.setTimeout(() => { draw(); r(); }, 0); }));",
      ),
    ],
    ["a helper, then the drawing", onSeek("e.detail.waitUntil(sleep(30).then(draw));", SLEEP)],
    ["a variable", onSeek("const p = sleep(30); e.detail.waitUntil?.(p);", SLEEP)],
    [
      "a poll",
      onSeek(
        "e.detail.waitUntil(ready());",
        `function ready() {
      return new Promise((r) => {
        const id = setInterval(() => { if (window.loaded) { clearInterval(id); r(); } }, 10);
      });
    }`,
      ),
    ],
    [
      "an async handler function",
      onSeek(
        "e.detail.waitUntil(drawLate());",
        `${SLEEP} async function drawLate() { await sleep(5); draw(); }`,
      ),
    ],
    [
      "one part of several",
      onSeek("e.detail.waitUntil(Promise.all([image.decode(), sleep(5)]));", SLEEP),
    ],
    [
      "a wait after other work",
      onSeek("e.detail.waitUntil(image.decode().then(() => sleep(5)));", SLEEP),
    ],
    [
      "an event and a fallback that both go through a timer",
      onSeek(
        "e.detail.waitUntil(settle().then(() => draw(e.detail.time)));",
        `function settle() {
        return new Promise((r) => {
          if (video.readyState >= 2) { setTimeout(r, 30); return; }
          const done = () => { video.removeEventListener("seeked", done); setTimeout(r, 30); };
          video.addEventListener("seeked", done);
          setTimeout(r, 1000);
        });
      }`,
      ),
    ],
    [
      "a named callback only the timer runs",
      onSeek(
        "const { waitUntil } = e.detail; waitUntil(new Promise((r) => { const end = () => r(); setTimeout(end, 9); }));",
      ),
    ],
  ])("reports a wait on %s", async (_name, script) => {
    const findings = await findingsIn(script);
    expect(findings.map(({ severity }) => severity)).toEqual(["error"]);
  });

  it.each([
    [
      "a time limit on real work",
      onSeek("e.detail.waitUntil(Promise.race([image.decode(), sleep(5000)]));", SLEEP),
    ],
    [
      "an event with a timer behind it",
      onSeek("e.detail.waitUntil(new Promise((r) => { image.onload = r; setTimeout(r, 5000); }));"),
    ],
    [
      "a timer that only fails the wait",
      onSeek(
        "e.detail.waitUntil(new Promise((r, no) => { image.onload = r; setTimeout(no, 5000); }));",
      ),
    ],
    ["a wait without a timer", onSeek("e.detail.waitUntil(device.queue.onSubmittedWorkDone());")],
    [
      "a timer the frame does not wait for",
      onSeek("setTimeout(hide, 500); e.detail.waitUntil(image.decode());"),
    ],
    [
      "a poll that checks once before it starts",
      onSeek(
        "e.detail.waitUntil(new Promise((r) => { const poll = () => (window.loaded ? r() : setTimeout(poll, 10)); poll(); }));",
      ),
    ],
    [
      "a timer on one path only",
      onSeek("e.detail.waitUntil(late ? sleep(5) : image.decode());", SLEEP),
    ],
    [
      "a helper that may return early",
      onSeek(
        "e.detail.waitUntil(settle());",
        `${SLEEP} async function settle() { if (window.loaded) return; await sleep(5); }`,
      ),
    ],
    [
      "a setTimeout of its own",
      onSeek(
        "e.detail.waitUntil(new Promise((r) => setTimeout(r)));",
        "const setTimeout = (run) => run();",
      ),
    ],
    [
      "another promise under the same name",
      onSeek("{ const p = sleep(5); } const p = image.decode(); e.detail.waitUntil(p);", SLEEP),
    ],
    [
      "setup before the first frame",
      `${SLEEP} window.__hf = { buildReady: { c1: sleep(30) } }; ${onSeek("draw(e.detail.time);")}`,
    ],
    // Timers keep the wall clock until the first frame, so this one has fired by then.
    [
      "a promise started while the page loads",
      onSeek("e.detail.waitUntil(ready.then(draw));", `${SLEEP} const ready = sleep(30);`),
    ],
    [
      "the same inside a wrapper function",
      `(() => { ${onSeek("e.detail.waitUntil(ready);", `${SLEEP} const ready = sleep(30);`)} })();`,
    ],
    [
      "a commented-out wait",
      onSeek("// e.detail.waitUntil(new Promise((r) => setTimeout(r, 50)));"),
    ],
  ])("does not report %s", async (_name, script) => {
    expect(await findingsIn(script)).toEqual([]);
  });

  it("reports the line of the call", async () => {
    const script = onSeek("e.detail.waitUntil(new Promise((r) => setTimeout(r, 50)));");
    const line =
      page(script)
        .split("\n")
        .findIndex((text) => text.includes("waitUntil")) + 1;
    expect((await findingsIn(script))[0]?.line).toBe(line);
  });
});
