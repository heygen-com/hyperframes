import { describe, expect, it } from "vitest";
import { openComposition } from "../session.js";

const film = (js: string, link = "") => `<!doctype html><html><body>
<div data-hf-id="root" id="root" data-composition-id="main" data-start="0" data-duration="12">
<h1 id="t" data-hf-id="hf-t" class="c" ${link} data-start="4" data-duration="2">T</h1>
<h1 id="u" data-hf-id="hf-u" class="c" ${link} data-start="${link ? 4 : 6}" data-duration="2">U</h1></div>
<script>window.__timelines=window.__timelines||{};const tl=gsap.timeline({paused:true});
${js}
window.__timelines.main=tl;</script></body></html>`;

const ask = async (js: string, timing: { start?: number; duration?: number }, link?: string) => {
  const comp = await openComposition(film(js, link));
  const before = comp.serialize();
  const answer = comp.can({ type: "setTiming", target: "hf-t", ...timing });
  expect(comp.serialize()).toBe(before);
  comp.setTiming("hf-t", timing);
  return { answer, moved: comp.serialize() };
};

describe("can(setTiming) names the animations a move leaves behind", () => {
  it.each([
    ["a loop", "['#t','#u'].forEach((s,i)=>tl.to(s,{x:1,duration:1},4+i*2));"],
    ["one animation on several titles", "tl.to('.c',{x:1,duration:1},4);"],
    ["a list of titles", "tl.to(['#t','#u'],{x:1,duration:1},4);"],
    [
      "one written time for two titles",
      "function both(at){tl.to('#t',{x:1,duration:1},at);tl.to('#u',{x:1,duration:1},at)}both(4);",
    ],
  ])("%s", async (_name, js) => {
    const { answer, moved } = await ask(js, { start: 1 });
    expect(answer).toMatchObject({ ok: true });
    expect(answer.ok && answer.animationsLeftBehind).toHaveLength(1);
    expect(moved).toContain('data-start="1"');
    expect(moved).toContain(js);
  });

  it.each([
    ["a variable it can write over", "const at=4;tl.to('#t',{x:1,duration:1},at);"],
    ["a plain tween", "tl.to('#t',{x:1,duration:1},4);"],
    [
      "a helper called twice",
      "function go(s,at){tl.to(s,{x:1,duration:1},at)}go('#t',4);go('#u',6);",
    ],
    ["a tween chained on a moved one", "tl.to('#t',{x:1,duration:1},4).to('#t',{y:1,duration:1});"],
    ["another clip's loop", "['#u'].forEach((s,i)=>tl.to(s,{x:1,duration:1},6+i));"],
    [
      "one line that hides every title at 0",
      "tl.set('.c',{opacity:0},0);tl.to('#t',{opacity:1,duration:1},4);",
    ],
    ["no animation", ""],
  ])("says nothing for %s", async (_name, js) => {
    expect((await ask(js, { start: 1 })).answer).toEqual({ ok: true });
  });

  it("names both animations of two linked titles that share a time", async () => {
    const js = "['#t','#u'].forEach(s=>tl.to(s,{x:1,duration:1},4));";
    const { answer, moved } = await ask(js, { start: 1 }, 'data-link="a"');
    expect(answer.ok && answer.animationsLeftBehind).toHaveLength(2);
    expect(moved).toContain(js);
  });

  it.each([
    [
      "the second chained on the first",
      "tl.to('#t',{x:1,duration:1},4).to('#u',{x:1,duration:1});",
    ],
    [
      "the first chained on the second",
      "tl.to('#u',{x:1,duration:1},4).to('#t',{x:1,duration:1});",
    ],
    ["both at one start", "tl.to('#t',{x:1,duration:1},4).to('#u',{x:1,duration:1},'<');"],
  ])("says nothing for two linked titles, %s", async (_name, js) => {
    expect((await ask(js, { start: 1 }, 'data-link="a"')).answer).toEqual({ ok: true });
  });

  const chain = (n: number, duration: number) =>
    `tl.to('#t',{x:1,duration:${duration}},4)${`.to('#t',{y:1,duration:${duration}})`.repeat(n)};`;
  it.each([
    ["a long chain, each length rounded", chain(14, 0.2), { duration: 1.3 }],
    [
      "a gap that keeps its length",
      "tl.to('#t',{x:1,duration:.5},4).to('#t',{y:1,duration:.5},'+=0.5');",
      { duration: 4 },
    ],
    [
      "a move stopped at zero",
      "tl.to('#t',{x:1,duration:1},2).to('#t',{y:1,duration:1});",
      { start: 0 },
    ],
  ])("says nothing for %s, which moves but not to the exact time", async (_name, js, timing) => {
    expect((await ask(js, timing)).answer).toEqual({ ok: true });
  });

  it("says nothing for a shared opening state when the clip moves later", async () => {
    const js = "tl.set('.c',{opacity:0},0);tl.to('#t',{opacity:1,duration:1},4);";
    expect((await ask(js, { start: 7 })).answer).toEqual({ ok: true });
  });

  it("says nothing when no time changes", async () => {
    const js = "['#t','#u'].forEach((s,i)=>tl.to(s,{x:1,duration:1},4+i*2));";
    expect((await ask(js, { start: 4 })).answer).toEqual({ ok: true });
  });
});
