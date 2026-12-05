// @vitest-environment node
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { afterEach, describe, expect, it, vi } from "vitest";
import { registerFileRoutes } from "./files";
import { stubAdapter } from "./stubAdapter.test-helpers";

const dirs: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

interface Anim {
  id: string;
  targetSelector: string;
  resolvedStart?: number;
  method: string;
}

const notHold = (a: Anim) => a.method !== "set";

function app(script: string): Hono {
  const dir = mkdtempSync(join(tmpdir(), "hf-replace-in-place-"));
  dirs.push(dir);
  const html = `<!DOCTYPE html><html><body data-duration="10">
<div id="a"></div><div id="b"></div><div id="c"></div>
<script data-hyperframes-gsap>
const tl = gsap.timeline({ paused: true });
${script}
window.__timelines = { main: tl };
</script>
</body></html>`;
  writeFileSync(join(dir, "comp.html"), html);
  const hono = new Hono();
  registerFileRoutes(hono, stubAdapter(dir));
  return hono;
}

async function animations(hono: Hono): Promise<Anim[]> {
  const res = await hono.request("http://localhost/projects/demo/gsap-animations/comp.html");
  return ((await res.json()) as { animations: Anim[] }).animations;
}

// The script's calls, without the hold sets the server keeps before a first position keyframe.
const calls = (code: string) =>
  code.split("\n").filter((line) => line.startsWith("tl.") && !line.includes("hf-hold"));

/** A move on `selector` at the playhead, sent the way the playhead writer sends it. */
async function moveAtPlayhead(script: string, selector: string) {
  const hono = app(script);
  const before = await animations(hono);
  const edited = before.find((a) => a.targetSelector === selector)!;
  const res = await hono.request("http://localhost/projects/demo/gsap-mutations/comp.html", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      type: "replace-with-keyframes",
      animationId: edited.id,
      targetSelector: selector,
      position: edited.resolvedStart,
      duration: 1,
      keyframes: [
        { percentage: 0, properties: { x: 0 } },
        { percentage: 50, properties: { x: 40 } },
        { percentage: 100, properties: { x: 100 } },
      ],
      easeEach: "none",
    }),
  });
  const { after: html } = (await res.json()) as { after: string };
  const after = await animations(hono);
  const starts = (list: Anim[]) => list.map((a) => [a.targetSelector, a.resolvedStart]);
  return { html, starts: starts(after.filter(notHold)), was: starts(before) };
}

describe("an edit at the playhead rewrites its tween where it stands", () => {
  it.each([
    [
      "no position argument",
      `tl.to("#a", { x: 100, duration: 1 });\ntl.to("#b", { y: 50, duration: 1 });`,
    ],
    [
      "'<' and '+='",
      `tl.to("#a", { x: 100, duration: 1 }, 1);\ntl.to("#b", { y: 50, duration: 1 }, "<");\ntl.to("#c", { y: 9, duration: 1 }, "+=0.5");`,
    ],
    [
      "'>'",
      `tl.to("#a", { x: 100, duration: 1 }, 0.5);\ntl.to("#b", { y: 50, duration: 1 }, ">");`,
    ],
    [
      "a label",
      `tl.addLabel("intro", 2);\ntl.to("#a", { x: 100, duration: 1 }, "intro");\ntl.to("#b", { y: 50, duration: 1 }, "intro+=0.5");`,
    ],
    [
      "a from() entrance",
      `tl.from("#a", { x: -60, duration: 1 });\ntl.to("#b", { y: 50, duration: 1 });`,
    ],
  ])("leaves every other tween's source and start alone after %s", async (_, script) => {
    const { html, starts, was } = await moveAtPlayhead(script, "#a");

    expect(starts).toEqual(was);
    const others = calls(script).filter((line) => !line.includes('"#a"'));
    expect(calls(html).filter((line) => !line.includes('"#a"'))).toEqual(others);
    expect(calls(html).findIndex((line) => line.includes('"#a"'))).toBe(
      calls(script).findIndex((line) => line.includes('"#a"')),
    );
  });

  it("keeps a chained call's next link in place", async () => {
    const script = `tl.to("#a", { x: 100, duration: 1 }).to("#b", { y: 50, duration: 1 });`;
    const { html, starts, was } = await moveAtPlayhead(script, "#a");

    expect(starts).toEqual(was);
    expect(calls(html)).toHaveLength(1);
    expect(calls(html)[0]).toMatch(
      /^tl\.to\("#a", \{ keyframes: .*\}\)\.to\("#b", \{ y: 50, duration: 1 \}\);$/,
    );
  });

  it.each([
    [
      "a relative one",
      `tl.to("#b", { y: 50, duration: 1 }, 0);\ntl.to("#a", { x: 100, duration: 1 }, "<");`,
      `"<");`,
    ],
    [
      "a label",
      `tl.addLabel("intro", 2);\ntl.to("#a", { x: 100, duration: 1 }, "intro");`,
      `"intro");`,
    ],
    [
      "the last tween's number",
      `tl.to("#b", { y: 50, duration: 1 }, 0);\ntl.to("#a", { x: 100, duration: 1 }, 1);`,
      `}, 1);`,
    ],
  ])("keeps the edited tween's own position argument when it is %s", async (_, script, tail) => {
    const { html, starts, was } = await moveAtPlayhead(script, "#a");

    expect(starts).toEqual(was);
    const edited = calls(html).find((line) => line.includes('"#a"'))!;
    expect(edited.endsWith(tail)).toBe(true);
    expect(calls(html).indexOf(edited)).toBe(calls(script).findIndex((l) => l.includes('"#a"')));
  });
});

describe("an edit the writer can't make safely", () => {
  it("refuses keyframe replacement on a tween with a computed callback, leaving the file and every start as they were", async () => {
    const script = `tl.to("#a", { x: 100, ["onComplete"]: () => done(), duration: 1 }, 0);\ntl.to("#b", { y: 50, duration: 1 }, ">");`;
    const hono = app(script);
    const before = await animations(hono);
    const edited = before.find((a) => a.targetSelector === "#a")!;
    const res = await hono.request("http://localhost/projects/demo/gsap-mutations/comp.html", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        type: "replace-with-keyframes",
        animationId: edited.id,
        targetSelector: "#a",
        position: 0,
        duration: 1,
        keyframes: [
          { percentage: 0, properties: { x: 0 } },
          { percentage: 100, properties: { x: 100 } },
        ],
      }),
    });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toMatch(/one plain object/);
    expect(await animations(hono)).toEqual(before);
  });

  const post = (hono: Hono, body: object) =>
    hono.request("http://localhost/projects/demo/gsap-mutations/comp.html", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });

  const replaceX = (animationId: string) => ({
    type: "replace-with-keyframes",
    animationId,
    targetSelector: "#a",
    position: 0,
    duration: 1,
    keyframes: [
      { percentage: 0, properties: { x: 0 } },
      { percentage: 100, properties: { x: 100 } },
    ],
  });

  it.each(["acorn", "recast"])(
    "refuses, in %s, keyframe replacement on a tween with a named spread, leaving it as written",
    async (writer) => {
      vi.stubEnv("HYPERFRAMES_GSAP_WRITER", writer);
      const hono = app(
        `const preset = { opacity: 0.5, onComplete: () => 1 };\ntl.to("#a", { ...preset, x: 100, duration: 1 }, 0);`,
      );
      const before = await animations(hono);
      const res = await post(hono, replaceX(before[0]!.id));
      expect(res.status).toBe(400);
      expect(await animations(hono)).toEqual(before);
    },
  );

  it.each(["acorn", "recast"])(
    "refuses, in %s, keyframe replacement on an id it can't find, never adding a second tween",
    async (writer) => {
      vi.stubEnv("HYPERFRAMES_GSAP_WRITER", writer);
      const hono = app(`tl.to("#a", { x: 100, duration: 1 }, 0);`);
      const before = await animations(hono);
      const res = await post(hono, replaceX("#a-to-0-missing"));
      expect(res.status).toBe(404);
      expect(await animations(hono)).toEqual(before);
    },
  );

  it.each(["acorn", "recast"])(
    "keeps, in %s, a position write whose vars it can't read when a move consolidates the rest",
    async (writer) => {
      vi.stubEnv("HYPERFRAMES_GSAP_WRITER", writer);
      const hono = app(
        `const preset = { opacity: 0.4 };\ntl.set("#a", { x: 25, ...preset }, 0);\ntl.to("#a", { x: 100, duration: 1 }, 1);`,
      );
      const before = await animations(hono);
      const res = await post(hono, { type: "consolidate-position-writes", targetSelector: "#a" });
      expect(res.status).toBe(200);
      expect((await animations(hono)).map((a) => a.method)).toEqual(before.map((a) => a.method));
    },
  );

  it("refuses an ease reset across keyframes beside a computed key", async () => {
    const hono = app(
      `const ease = "opacity";\ntl.to("#a", { keyframes: { "0%": { x: 0 }, "100%": { x: 100, [ease]: 0.35 } }, duration: 1 }, 0);`,
    );
    const [tween] = await animations(hono);
    const res = await post(hono, {
      type: "update-meta",
      animationId: tween!.id,
      updates: { easeEach: "none", resetKeyframeEases: true },
    });
    expect(res.status).toBe(400);
  });

  it("refuses a split whose new clip would inherit a value from a tween with a computed key", async () => {
    const hono = app(
      `const pick = () => "opacity";\ntl.to("#a", { x: 100, [pick()]: 0.35, duration: 1 }, 0);`,
    );
    const res = await post(hono, {
      type: "split-animations",
      originalId: "a",
      newId: "b",
      splitTime: 2,
      elementStart: 0,
      elementDuration: 4,
    });
    expect(res.status).toBe(400);
  });
});
