import { parseHTML } from "linkedom";
import postcss from "postcss";
import { describe, expect, it } from "vitest";
import { readMediaOffsetSeconds } from "@hyperframes/parsers/media-duration";
import {
  patchElementInHtml,
  removeElementFromHtml,
  removeElementsFromHtml,
  splitElementInHtml,
  relinkSplitHalvesInHtml,
  trimElementInHtml,
  unwrapElementsFromHtml,
  wrapElementsInHtml,
} from "./sourceMutation.js";

describe("splitElementInHtml — hfId clone isolation", () => {
  it("does not copy data-hf-id to the cloned second half", () => {
    const source = `<html><body><div data-composition-id="root"><div id="clip1" class="clip" data-start="0" data-duration="10" data-hf-id="hf-abc123"></div></div></body></html>`;
    const { html, matched } = splitElementInHtml(source, { id: "clip1" }, 5, "clip2");

    expect(matched).toBe(true);
    const { document } = parseHTML(html);
    const occurrences = (html.match(/data-hf-id="hf-abc123"/g) ?? []).length;
    expect(occurrences).toBe(1);
    expect(document.getElementById("clip2")?.getAttribute("data-hf-id")).toMatch(/^hf-/);
    expect(document.getElementById("clip2")?.getAttribute("data-hf-id")).not.toBe("hf-abc123");
  });
});

// A second split at the same playhead: the first one wrote the left half's end rounded to the millisecond (2.346 for a
// playhead at 2.3456), so the same cut lands a fraction inside that edge and its sliver rounded to data-duration="0".
describe("splitElementInHtml — a cut at an existing edge", () => {
  const clip = (start: number, duration: number) =>
    `<html><body><div data-composition-id="root"><div id="a" class="clip" data-start="${start}" data-duration="${duration}"></div></div></body></html>`;
  const durations = (html: string) =>
    [...parseHTML(html).document.querySelectorAll(".clip")].map((el) =>
      Number(el.getAttribute("data-duration")),
    );

  it("leaves the file as it was when the cut is within the split margin of either edge", () => {
    for (const at of [2.3456, 2.346, 1, 1.0004, 2.33]) {
      const source = clip(1, 1.346);
      const result = splitElementInHtml(source, { id: "a" }, at, "a-split");
      expect(result.matched, `a cut at ${at}`).toBe(false);
      expect(result.html, `a cut at ${at}`).toBe(source);
    }
  });

  it("still cuts at the margin itself, and no half it writes is ever zero long", () => {
    const result = splitElementInHtml(clip(1, 1.346), { id: "a" }, 1.03, "a-split");
    expect(result.matched).toBe(true);
    expect(durations(result.html)).toEqual([0.03, 1.316]);
  });
});

describe("splitElementInHtml", () => {
  const source = `<!DOCTYPE html><html><head><style>#box { position: absolute; top: 100px; background: red; }</style></head><body><div data-composition-id="root"><div id="box" class="clip" data-start="1" data-duration="6">Hello</div></div></body></html>`;

  it("splits element at the given time", () => {
    const result = splitElementInHtml(source, { id: "box" }, 3, "box-split");
    expect(result.matched).toBe(true);
    expect(result.html).toContain('data-duration="2"');
    expect(result.html).toContain('id="box-split"');
    expect(result.html).toContain('data-start="3"');
    expect(result.html).toContain('data-duration="4"');
  });

  it("pins both halves to the caller-supplied track so an unauthored clip's split half can't drift to a new row", () => {
    // #box has no data-track-index/data-layer — this is the common, unauthored
    // case that relies on the runtime's positional-index fallback. Without an
    // explicit stamp, splitting only the clone changes DOM sibling order and
    // the runtime resolves the clone to a different fallback track.
    const result = splitElementInHtml(source, { id: "box" }, 3, "box-split", {
      start: 1,
      duration: 6,
      track: 2,
    });
    expect(result.matched).toBe(true);
    expect(result.html.match(/data-track-index="2"/g)).toHaveLength(2);
  });

  it("canonicalizes legacy timing attributes on both split halves", () => {
    const legacy = source.replace(
      'data-start="1" data-duration="6"',
      'data-start="1" data-end="7" data-layer="3"',
    );
    const result = splitElementInHtml(legacy, { id: "box" }, 3, "box-split");

    expect(result.matched).toBe(true);
    expect(result.html).not.toContain("data-end=");
    expect(result.html).not.toContain("data-layer=");
    expect(result.html.match(/data-track-index="3"/g)).toHaveLength(2);
    expect(result.html).toContain('data-duration="2"');
    expect(result.html).toContain('data-duration="4"');
  });

  it("duplicates CSS rules for the new element ID", () => {
    const result = splitElementInHtml(source, { id: "box" }, 3, "box-split");
    expect(result.html).toContain("#box-split");
    expect(result.html).toContain("background: red");
    const cssMatches = result.html.match(/#box-split\s*\{/g);
    expect(cssMatches?.length).toBeGreaterThanOrEqual(1);
  });

  it("writes a new id into the stylesheet only as one escaped id selector", () => {
    const result = splitElementInHtml(source, { id: "box" }, 3, "x{} body { display: none } #q");
    const css = parseHTML(result.html).document.querySelector("style")!.textContent!;
    const selectors = postcss.parse(css).nodes.map((rule) => (rule as postcss.Rule).selector);
    expect(selectors).toEqual(["#box", String.raw`#x\{\}\ body\ \{\ display\:\ none\ \}\ \#q`]);
  });

  it("deduplicates IDs when the requested newId already exists", () => {
    const withExisting = source.replace(
      "</div></div>",
      '</div><div id="box-split" data-start="5" data-duration="1">Existing</div></div>',
    );
    const result = splitElementInHtml(withExisting, { id: "box" }, 3, "box-split");
    expect(result.matched).toBe(true);
    expect(result.html).toContain('id="box-split-2"');
  });

  it("keeps clip class on the cloned element", () => {
    const result = splitElementInHtml(source, { id: "box" }, 3, "box-split");
    expect(result.html).toMatch(/id="box-split"[^>]*class="clip"/);
  });

  it("keeps every half of a split composition mount on the root it mounts", () => {
    const composition = source.replace(
      'id="box" class="clip"',
      'id="box" class="clip" data-composition-id="headline" data-composition-src="headline.html"',
    );

    const first = splitElementInHtml(composition, { id: "box" }, 3, "box-split");
    const second = splitElementInHtml(first.html, { id: "box-split" }, 4, "box-split-2");

    const { document } = parseHTML(second.html);
    const mounts = Array.from(document.querySelectorAll("[data-composition-src]"));
    expect(mounts.map((element) => element.getAttribute("data-composition-id"))).toEqual([
      "headline",
      "headline",
      "headline",
    ]);
    expect(new Set(mounts.map((element) => element.id)).size).toBe(3);
  });

  it("keeps a split inline-template mount on its template", () => {
    const composition = source
      .replace('id="box" class="clip"', 'id="box" class="clip" data-composition-id="headline"')
      .replace(
        "</body>",
        '<template id="headline-template"><div data-composition-id="headline"></div></template></body>',
      );

    const result = splitElementInHtml(composition, { id: "box" }, 3, "box-split");

    expect(result.html).toMatch(
      /id="box-split"[^>]*data-composition-id="headline"|data-composition-id="headline"[^>]*id="box-split"/,
    );
  });

  it("returns matched false for out-of-range split time", () => {
    expect(splitElementInHtml(source, { id: "box" }, 0.5, "box-split").matched).toBe(false);
    expect(splitElementInHtml(source, { id: "box" }, 7.5, "box-split").matched).toBe(false);
  });

  it("splits a GSAP element with no authored timing using fallback timing", () => {
    const gsapSource = `<html><body><div data-composition-id="root"><h1 id="title" class="title">Hi</h1></div></body></html>`;
    const result = splitElementInHtml(gsapSource, { id: "title" }, 2, "title-split", {
      start: 0,
      duration: 6,
    });
    expect(result.matched).toBe(true);
    const original = result.html.match(/<h1[^>]*\bid="title"[^>]*>/);
    const clone = result.html.match(/<h1[^>]*\bid="title-split"[^>]*>/);
    expect(original?.[0]).toContain('data-start="0"');
    expect(original?.[0]).toContain('data-duration="2"');
    expect(clone?.[0]).toContain('data-start="2"');
    expect(clone?.[0]).toContain('data-duration="4"');
  });

  it("still rejects a no-timing element when no fallback timing is given", () => {
    const gsapSource = `<html><body><div data-composition-id="root"><h1 id="title">Hi</h1></div></body></html>`;
    expect(splitElementInHtml(gsapSource, { id: "title" }, 2, "title-split").matched).toBe(false);
  });

  it("adjusts media playback-start for the second half", () => {
    const mediaSource = source.replace(
      'id="box" class="clip" data-start="1" data-duration="6"',
      'id="box" class="clip" data-start="1" data-duration="6" data-playback-start="0"',
    );
    const result = splitElementInHtml(mediaSource, { id: "box" }, 3, "box-split");
    expect(result.html).toMatch(/id="box-split"[^>]*data-playback-start="2"/);
  });

  it.each(["audio", "video"])(
    "seeds the second %s half with a media in-point when the source starts at zero",
    (tag) => {
      const mediaSource = `<!DOCTYPE html><html><body><div data-composition-id="root"><${tag} id="media" class="clip" src="asset.mp4" data-start="1" data-duration="6"></${tag}></div></body></html>`;

      const result = splitElementInHtml(mediaSource, { id: "media" }, 3, "media-split");
      const { document } = parseHTML(result.html);

      expect(result.matched).toBe(true);
      expect(document.getElementById("media")?.getAttribute("data-media-start")).toBe("0");
      expect(document.getElementById("media-split")?.getAttribute("data-media-start")).toBe("2");
    },
  );

  it("advances a zero-based media in-point by playback rate", () => {
    const mediaSource = `<!DOCTYPE html><html><body><div data-composition-id="root"><video id="media" class="clip" src="asset.mp4" data-start="1" data-duration="6" data-playback-rate="2"></video></div></body></html>`;

    const result = splitElementInHtml(mediaSource, { id: "media" }, 3, "media-split");
    const { document } = parseHTML(result.html);

    expect(document.getElementById("media-split")?.getAttribute("data-media-start")).toBe("4");
  });

  it("leaves the first half's authored in-point exactly as written", () => {
    const mediaSource = `<!DOCTYPE html><html><body><div data-composition-id="root"><video id="media" class="clip" src="asset.mp4" data-start="1" data-duration="6" data-media-start="3.296375" data-playback-rate="0.25"></video></div></body></html>`;

    const result = splitElementInHtml(mediaSource, { id: "media" }, 3, "media-split");
    const { document } = parseHTML(result.html);

    expect(document.getElementById("media")?.getAttribute("data-media-start")).toBe("3.296375");
  });

  it.each([
    ['data-playback-start="-1" data-media-start="2"', "data-playback-start", 2, 4],
    ['data-playback-start="abc" data-media-start="2"', "data-playback-start", 2, 4],
    ['data-media-start="-1"', "data-media-start", 0, 2],
    ['data-media-start="junk"', "data-media-start", 0, 2],
    ['data-media-start="1.5s"', "data-media-start", 0, 2],
  ])("splits %s where playback reads it", (inPoint, attr, left, right) => {
    const mediaSource = `<!DOCTYPE html><html><body><div data-composition-id="root"><video id="media" class="clip" src="asset.mp4" data-start="0" data-duration="6" ${inPoint}></video></div></body></html>`;

    const { document } = parseHTML(splitElementInHtml(mediaSource, { id: "media" }, 2, "b").html);
    const playbackReads = (id: string) =>
      readMediaOffsetSeconds((name) => document.getElementById(id)?.getAttribute(name));

    expect([playbackReads("media"), playbackReads("b")]).toEqual([left, right]);
    expect(document.getElementById("b")?.getAttribute(attr)).toBe(String(right));
  });

  it("does not add a media in-point to non-media elements", () => {
    const result = splitElementInHtml(source, { id: "box" }, 3, "box-split");

    expect(result.html).not.toContain("data-media-start");
    expect(result.html).not.toContain("data-playback-start");
  });

  it.each(['data-composition-src="scene.html"', 'data-composition-id="scene"'])(
    "stamps an in-point on both halves of a sub-composition host (%s)",
    (host) => {
      const hostSource = source.replace('id="box"', `id="box" ${host}`);
      const { document } = parseHTML(
        splitElementInHtml(hostSource, { id: "box" }, 3, "box-split").html,
      );

      expect(document.getElementById("box")?.getAttribute("data-playback-start")).toBe("0");
      expect(document.getElementById("box-split")?.getAttribute("data-playback-start")).toBe("2");
    },
  );

  it("stamps a legacy composition offset and advances the second half by playback rate", () => {
    const hostSource = source.replace('id="box"', 'id="box" data-composition-src="scene.html"');
    const result = splitElementInHtml(hostSource, { id: "box" }, 3, "box-split", {
      start: 1,
      duration: 6,
      playbackStart: 1.5,
      playbackRate: 2,
    });

    const { document } = parseHTML(result.html);
    expect(document.getElementById("box")?.getAttribute("data-playback-start")).toBe("1.5");
    expect(document.getElementById("box-split")?.getAttribute("data-playback-start")).toBe("5.5");
  });

  it("splits the timed video inside an untimed wrapper and leaves both wrappers untimed", () => {
    const wrapped = `<!DOCTYPE html><html><head><style>#v { object-fit: cover; }</style></head><body><div data-composition-id="root"><div id="wrap" class="frame"><video id="v" class="clip" src="a.mp4" data-start="1" data-duration="6"></video></div></div></body></html>`;
    // The requested wrapper id is the media's natural split id: both must still come out unique.
    const result = splitElementInHtml(wrapped, { id: "wrap" }, 3, "v-split", {
      start: 1,
      duration: 6,
    });
    const { document } = parseHTML(result.html);
    const wrappers = [...document.querySelectorAll("div.frame")];
    const [first, second] = [...document.querySelectorAll("video")];

    expect(result.matched).toBe(true);
    expect(wrappers).toHaveLength(2);
    for (const wrapper of wrappers) {
      expect(wrapper.hasAttribute("data-start")).toBe(false);
      expect(wrapper.hasAttribute("data-duration")).toBe(false);
    }
    expect(first?.id).toBe("v");
    expect(second?.id).toBeTruthy();
    const ids = [...document.querySelectorAll("[id]")].map((node) => node.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(result.html).toContain(`#${second?.id} {`);
    expect(first?.getAttribute("data-duration")).toBe("2");
    expect(second?.getAttribute("data-start")).toBe("3");
    expect(second?.getAttribute("data-duration")).toBe("4");
    expect(second?.getAttribute("data-media-start")).toBe("2");
  });

  it.each(['data-start="1"', 'data-duration="6"', 'data-composition-id="scene"'])(
    "cuts a wrapper with %s itself, not the video inside it",
    (wrapperAttrs) => {
      const wrapped = `<!DOCTYPE html><html><body><div data-composition-id="root"><div id="wrap" ${wrapperAttrs}><video id="v" src="a.mp4" data-start="1" data-duration="6"></video></div></div></body></html>`;
      const result = splitElementInHtml(wrapped, { id: "wrap" }, 3, "wrap-split", {
        start: 1,
        duration: 6,
      });
      const { document } = parseHTML(result.html);

      expect(document.getElementById("wrap-split")?.hasAttribute("data-start")).toBe(true);
      expect(document.getElementById("v")?.getAttribute("data-duration")).toBe("6");
    },
  );

  it("keeps cutting a GSAP scene on its own window when it holds a shorter timed video", () => {
    const scene = `<!DOCTYPE html><html><body><div data-composition-id="root"><div id="card"><video id="v" src="a.mp4" data-start="2" data-duration="3"></video></div></div></body></html>`;
    const result = splitElementInHtml(scene, { id: "card" }, 7, "card-split", {
      start: 0,
      duration: 10,
    });
    const { document } = parseHTML(result.html);

    expect(result.matched).toBe(true);
    expect(document.getElementById("card")?.getAttribute("data-duration")).toBe("7");
    expect(document.getElementById("card-split")?.getAttribute("data-start")).toBe("7");
  });
});

describe("wrapElementsInHtml / unwrapElementsFromHtml", () => {
  const FIXTURE = `<!doctype html><html><body><div data-composition-id="main">
<div id="title" class="clip" style="position: absolute; left: 260px; top: 100px">Title</div>
<div id="logo" class="clip" style="position: absolute; left: 300px; top: 200px; transform: translate(10px, 5px)">Logo</div>
<div id="badge" class="clip" style="position: absolute; left: 400px; top: 50px; --hf-studio-offset: 12px">Badge</div>
<div id="outside" class="clip" style="position: absolute; left: 10px; top: 10px">Outside</div>
</div></body></html>`;

  const BBOX = { left: 260, top: 50, width: 300, height: 300 };
  const REBASES = [
    { target: { id: "title" }, left: 0, top: 50 },
    { target: { id: "logo" }, left: 40, top: 150 },
    { target: { id: "badge" }, left: 140, top: 0 },
  ];
  const TARGETS = [{ id: "title" }, { id: "logo" }, { id: "badge" }];

  function leftTop(el: Element): { left: number; top: number } {
    const style = el.getAttribute("style") ?? "";
    const left = parseFloat(/(?:^|;)\s*left\s*:\s*([\d.]+)px/.exec(style)?.[1] ?? "NaN");
    const top = parseFloat(/(?:^|;)\s*top\s*:\s*([\d.]+)px/.exec(style)?.[1] ?? "NaN");
    return { left, top };
  }

  function requireElement(document: Document, selector: string): Element {
    const element = document.querySelector(selector);
    if (!element) throw new Error(`Expected ${selector} to match`);
    return element;
  }

  it.each([
    ["Group 1", "group-1"],
    [" --HELLO___World!! ", "hello-world"],
    ["a---b---c", "a-b-c"],
    ["--123--", "123"],
    ["", "group"],
    [" --- ", "group"],
    ["你好", "group"],
    ["-".repeat(100_000) + "Title" + "-".repeat(100_000), "title"],
  ])("preserves normalized group IDs and collision suffixes (case %#)", (name, id) => {
    const source = FIXTURE.replace(
      "</body>",
      `<div id="${id}"></div><div id="${id}-2"></div></body>`,
    );
    const result = wrapElementsInHtml(source, TARGETS, name, BBOX, REBASES);
    expect(result.matched).toBe(true);
    const { document } = parseHTML(result.html);
    const group = document.getElementById(`${id}-3`);
    expect(group?.getAttribute("data-hf-group")).toBe(name);
    expect(Array.from(group?.children ?? []).map((child) => child.id)).toEqual([
      "title",
      "logo",
      "badge",
    ]);
  });

  it.each(["script", "style"])("never wraps a <%s> into a group", (tag) => {
    const raw = `<${tag} id="raw">.raw{}</${tag}>`;
    const source = FIXTURE.replace("</div></body>", `${raw}</div></body>`);
    const alone = wrapElementsInHtml(source, [{ id: "raw" }], "Group 1", BBOX, []);
    expect(alone.matched).toBe(false);
    expect(alone.html).toBe(source);
    const mixed = wrapElementsInHtml(source, [{ id: "title" }, { id: "raw" }], "Group 1", BBOX, []);
    const group = parseHTML(mixed.html).document.querySelector("[data-hf-group]");
    expect(Array.from(group?.children ?? []).map((child) => child.id)).toEqual(["title"]);
    expect(mixed.html).toContain(raw);
  });

  it("wraps members in a data-hf-group div, preserving order and rebasing left/top", () => {
    const { html, matched, groupId } = wrapElementsInHtml(
      FIXTURE,
      TARGETS,
      "Group 1",
      BBOX,
      REBASES,
    );
    expect(matched).toBe(true);
    expect(groupId).toBe("Group 1");

    const { document } = parseHTML(html);
    const group = requireElement(document, '[data-hf-group="Group 1"]');

    expect(leftTop(group)).toEqual({ left: 260, top: 50 });
    expect(Array.from(group.children).map((c) => c.id)).toEqual(["title", "logo", "badge"]);
    expect(requireElement(document, "#outside").parentElement).toBe(
      requireElement(document, '[data-composition-id="main"]'),
    );
    expect(leftTop(requireElement(document, "#title"))).toEqual({ left: 0, top: 50 });
    expect(leftTop(requireElement(document, "#logo"))).toEqual({ left: 40, top: 150 });
    expect(requireElement(document, "#logo").getAttribute("style")).toContain(
      "transform: translate(10px, 5px)",
    );
    expect(leftTop(requireElement(document, "#badge"))).toEqual({ left: 140, top: 0 });
    expect(requireElement(document, "#badge").getAttribute("style")).toContain(
      "--hf-studio-offset: 12px",
    );
  });

  it("stamps each member's resolved track so grouping an unauthored clip can't drift it to a new row", () => {
    const rebasesWithTrack = [
      { target: { id: "title" }, left: 0, top: 50, track: 1 },
      { target: { id: "logo" }, left: 40, top: 150, track: 3 },
      { target: { id: "badge" }, left: 140, top: 0 },
    ];
    const { html } = wrapElementsInHtml(FIXTURE, TARGETS, "Group 1", BBOX, rebasesWithTrack);
    const { document } = parseHTML(html);
    expect(requireElement(document, "#title").getAttribute("data-track-index")).toBe("1");
    expect(requireElement(document, "#logo").getAttribute("data-track-index")).toBe("3");
    expect(requireElement(document, "#badge").hasAttribute("data-track-index")).toBe(false);
  });

  it("round-trips: unwrap restores original structure and coordinates", () => {
    const wrapped = wrapElementsInHtml(FIXTURE, TARGETS, "Group 1", BBOX, REBASES).html;
    const { html, unwrapped } = unwrapElementsFromHtml(wrapped, {
      selector: '[data-hf-group="Group 1"]',
    });
    expect(unwrapped).toBe(true);

    const { document } = parseHTML(html);
    expect(document.querySelector("[data-hf-group]")).toBeNull();

    const main = requireElement(document, '[data-composition-id="main"]');
    expect(Array.from(main.children).map((c) => c.id)).toEqual([
      "title",
      "logo",
      "badge",
      "outside",
    ]);
    expect(leftTop(requireElement(document, "#title"))).toEqual({ left: 260, top: 100 });
    expect(leftTop(requireElement(document, "#logo"))).toEqual({ left: 300, top: 200 });
    expect(requireElement(document, "#logo").getAttribute("style")).toContain(
      "transform: translate(10px, 5px)",
    );
    expect(leftTop(requireElement(document, "#badge"))).toEqual({ left: 400, top: 50 });
    expect(requireElement(document, "#badge").getAttribute("style")).toContain(
      "--hf-studio-offset: 12px",
    );
  });

  it("leaves members where a moved group shows them", () => {
    const wrapped = wrapElementsInHtml(FIXTURE, TARGETS, "Group 1", BBOX, REBASES).html;
    const target = { selector: '[data-hf-group="Group 1"]' };
    const moved = patchElementInHtml(wrapped, target, [
      { type: "inline-style", property: "translate", value: "160.1px -30px" },
    ]).html;
    const { document } = parseHTML(unwrapElementsFromHtml(moved, target).html);
    expect(leftTop(requireElement(document, "#title"))).toEqual({ left: 420.1, top: 70 });
    expect(leftTop(requireElement(document, "#badge"))).toEqual({ left: 560.1, top: 20 });
  });

  it("stamps each child's resolved track on ungroup so it can't drift to a new row when it moves back out of the wrapper", () => {
    const wrapped = wrapElementsInHtml(FIXTURE, TARGETS, "Group 1", BBOX, REBASES).html;
    const childTracks = [
      { target: { id: "title" }, track: 1 },
      { target: { id: "logo" }, track: 3 },
    ];
    const { html } = unwrapElementsFromHtml(
      wrapped,
      { selector: '[data-hf-group="Group 1"]' },
      childTracks,
    );
    const { document } = parseHTML(html);
    expect(requireElement(document, "#title").getAttribute("data-track-index")).toBe("1");
    expect(requireElement(document, "#logo").getAttribute("data-track-index")).toBe("3");
    expect(requireElement(document, "#badge").hasAttribute("data-track-index")).toBe(false);
  });

  it("rejects members that do not share a single parent", () => {
    const split = `<!doctype html><html><body><div data-composition-id="main"><div id="a" style="position:absolute;left:0;top:0"></div><section><div id="b" style="position:absolute;left:0;top:0"></div></section></div></body></html>`;
    const result = wrapElementsInHtml(split, [{ id: "a" }, { id: "b" }], "Group 1", BBOX, [
      { target: { id: "a" }, left: 0, top: 0 },
      { target: { id: "b" }, left: 0, top: 0 },
    ]);
    expect(result.matched).toBe(false);
    expect(result.error).toMatch(/single parent/);
    expect(result.html).toBe(split);
  });

  it("lifts the group to the topmost member's slot so an interleaved non-member falls below it", () => {
    const fixture = `<!doctype html><html><body><div data-composition-id="main"><div id="low" style="position:absolute;left:0;top:0;z-index:2"></div><div id="middle" style="position:absolute;left:0;top:0;z-index:3"></div><div id="high" style="position:absolute;left:0;top:0;z-index:4"></div></div></body></html>`;
    const { html, matched } = wrapElementsInHtml(
      fixture,
      [{ id: "low" }, { id: "high" }],
      "Group 1",
      { left: 0, top: 0, width: 10, height: 10 },
      [
        { target: { id: "low" }, left: 0, top: 0 },
        { target: { id: "high" }, left: 0, top: 0 },
      ],
    );
    expect(matched).toBe(true);
    const { document } = parseHTML(html);
    const parent = requireElement(document, '[data-composition-id="main"]');
    const group = requireElement(document, '[data-hf-group="Group 1"]');
    expect(Array.from(group.children).map((c) => c.id)).toEqual(["low", "high"]);
    const topChildren = Array.from(parent.children).map(
      (c) => c.getAttribute("data-hf-group") ?? c.id,
    );
    expect(topChildren).toEqual(["middle", "Group 1"]);
    expect(group.getAttribute("style")).toMatch(/z-index:\s*4/);
  });

  it("refuses to unwrap an element without data-hf-group (no silent corruption)", () => {
    const html = `<!doctype html><html><body><div data-composition-id="main"><div id="plain" style="position:absolute;left:0;top:0"><span id="kid"></span></div></div></body></html>`;
    const result = unwrapElementsFromHtml(html, { id: "plain" });
    expect(result.unwrapped).toBe(false);
    expect(result.html).toBe(html);
  });
});

describe("relinkSplitHalvesInHtml", () => {
  it("makes each half of a split linked pair its own pair", () => {
    const source =
      '<div data-composition-id="c"><video id="v" src="t.mp4" muted data-link="lk-1" data-start="0" data-duration="4"></video><audio id="a" src="t.mp4" data-link="lk-1" data-start="0" data-duration="4"></audio></div>';
    const first = splitElementInHtml(source, { id: "v" }, 2, "v-split");
    const second = splitElementInHtml(first.html, { id: "a" }, 2, "a-split");
    const html = relinkSplitHalvesInHtml(second.html, ["v-split", "a-split"]);
    const link = (id: string) => new RegExp(`id="${id}"[^>]*data-link="([^"]+)"`).exec(html)?.[1];
    expect(link("v")).toBe("lk-1");
    expect(link("a")).toBe("lk-1");
    expect(link("v-split")).toBe("lk-2");
    expect(link("a-split")).toBe("lk-2");
  });

  it("gives an unlinked pair's right halves their own sync origin", () => {
    const source =
      '<div data-composition-id="c"><video id="v" src="t.mp4" muted data-sync-origin="lk-1" data-start="0" data-duration="4"></video><audio id="a" src="t.mp4" data-sync-origin="lk-1" data-start="0" data-duration="4"></audio></div>';
    const first = splitElementInHtml(source, { id: "v" }, 2, "v-split");
    const second = splitElementInHtml(first.html, { id: "a" }, 2, "a-split");
    const html = relinkSplitHalvesInHtml(second.html, ["v-split", "a-split"]);
    const origin = (id: string) =>
      new RegExp(`id="${id}"[^>]*data-sync-origin="([^"]+)"`).exec(html)?.[1];
    expect(origin("v")).toBe("lk-1");
    expect(origin("v-split")).not.toBe("lk-1");
    expect(origin("v-split")).toBe(origin("a-split"));
  });

  it("leaves unlinked splits byte-identical", () => {
    const source = '<div><img id="i" data-start="0" data-duration="4"></div>';
    expect(relinkSplitHalvesInHtml(source, ["i"])).toBe(source);
  });
});

describe("removeElementFromHtml, rules that name the element by data-hf-id", () => {
  const page = (css: string, body = "") =>
    `<!doctype html><html><head><style>${css}</style></head><body><i data-hf-id="hf-a"></i><i data-hf-id="hf-b"></i>${body}</body></html>`;
  const styleAfter = (html: string) =>
    /<style>(.*?)<\/style>/s.exec(removeElementFromHtml(html, { hfId: "hf-a" }))?.[1];
  it.each([
    [
      "its own rule",
      '[data-hf-id="hf-a"]{opacity:1}[data-hf-id="hf-b"]{opacity:0}',
      '[data-hf-id="hf-b"]{opacity:0}',
    ],
    ["a rule for something inside it", "[data-hf-id=hf-a] b{opacity:1}", ""],
  ])("goes with %s", (_, css, left) => expect(styleAfter(page(css))).toBe(left));
  it.each([
    '[data-hf-id="hf-a"],[data-hf-id="hf-b"]{opacity:1}',
    'i:not([data-hf-id="hf-a"]){opacity:1}',
    'i:NOT([data-hf-id="hf-a"]){opacity:1}',
    ':is([data-hf-id="hf-a"],.keep){opacity:1}',
    '[data-hf-id="hf-a"]/*,*/,.keep{opacity:1}',
    ":is(.hf-a, !){opacity:1}",
    ':where([data-hf-id="hf-a"],.keep){opacity:1}',
    'body:has([data-hf-id="hf-a"],.keep){opacity:1}',
    '[data-hf-id="hf-a" i]{opacity:1}',
    '[data-hf-id^="hf-a"]{opacity:1}',
    '[title="hf-a"]{opacity:1}',
  ])("leaves %s, which styles others too", (css) => expect(styleAfter(page(css))).toBe(css));
  it("goes with the elements inside it, cut again and again", () => {
    let html =
      '<!doctype html><html><head><style>#title{color:red}[data-hf-id="hf-kid"]{opacity:1}</style></head><body><div data-composition-id="m">' +
      '<div id="a" data-hf-id="hf-a" data-start="0" data-duration="60"><h1 id="title" data-hf-id="hf-kid">x</h1></div></div></body></html>';
    for (let i = 0; i < 3; i++) {
      const tail = splitElementInHtml(html, { id: "a" }, 20 + i, `a-${i + 2}`);
      const middle = splitElementInHtml(tail.html, { id: "a" }, 10 + i, "a-cut");
      html = removeElementFromHtml(middle.html, { id: "a-cut" });
    }
    const [body, css] = [
      html.replace(/<style>.*<\/style>/s, ""),
      /<style>(.*)<\/style>/s.exec(html)![1]!,
    ];
    const named = [...css.matchAll(/#([\w-]+)|data-hf-id="([\w-]+)"/g)].map((m) => m[1] ?? m[2]!);
    expect(named.length).toBeGreaterThan(3);
    for (const name of named) expect(body).toContain(`"${name}"`);
  });
  it("goes with a rule for several elements when one delete takes them all", () => {
    const css = '[data-hf-id="hf-a"],[data-hf-id="hf-b"]{opacity:1}';
    const left = removeElementsFromHtml(page(css), [{ hfId: "hf-a" }, { hfId: "hf-b" }]);
    expect(left).toContain("<style></style>");
  });
  it.each([
    ["a nested rule that reaches others", ":is(&,.keep){color:red}", '<b class="keep">x</b>'],
    ["a nested layer, which sets the order of layers", "@layer x{color:red}", ""],
    ["an id that differs only in its case", "color:red", '<b id="A">x</b>'],
  ])("leaves %s", (_why, body, other) => {
    const html = `<html><body><style>#a{${body}}</style><i id="a">x</i>${other}</body></html>`;
    expect(removeElementsFromHtml(html, [{ id: "a" }])).toContain("#a{");
  });

  it("goes from a style sheet inside a template", () => {
    const html = `<template><style>[data-hf-id=hf-a]{color:red}.b{color:blue}</style><i data-hf-id="hf-a">x</i><b class="b">y</b></template>`;
    const after = removeElementsFromHtml(html, [{ hfId: "hf-a" }]);
    expect(after).not.toContain("hf-a");
    expect(after).toContain(".b{color:blue}");
  });

  it("goes from an element that holds very many", () => {
    const html = `<style>#a{color:red}</style><div id="a">${"<i></i>".repeat(130_000)}</div><b>keep</b>`;
    const after = removeElementsFromHtml(html, [{ id: "a" }]);
    expect(after).toContain("keep");
    expect(after).not.toContain("#a");
  });

  it("takes the elements that were meant when several are named by their place", () => {
    const html = `<i>one</i><i>two</i><i>three</i>`;
    const targets = [0, 1].map((selectorIndex) => ({ selector: "i", selectorIndex }));
    const after = removeElementsFromHtml(html, targets);
    expect(after).toContain("three");
    expect(after).not.toMatch(/one|two/);
  });

  it("leaves a rule that a second element of the same name still has", () => {
    const css = '[data-hf-id="hf-a"]{opacity:1}';
    expect(styleAfter(page(css, '<b data-hf-id="hf-a"></b>'))).toBe(css);
  });
});

describe("splitElementInHtml — id CSS rules across repeated cuts", () => {
  it("keeps one rule set per live id when a clip is cut again and again", () => {
    let html =
      "<html><head><style>#a{opacity:.5;width:10px}#a:hover,#a.on{opacity:1}.clip:not(#a-cut){filter:blur(2px)}</style></head><body>" +
      '<div id="root" data-composition-id="m"><video id="a" src="a.mp4" data-start="0" data-duration="60" ' +
      'data-track-index="0"></video></div></body></html>';
    for (let i = 0; i < 5; i++) {
      const tail = splitElementInHtml(html, { id: "a" }, 20 + i, `a-${i + 2}`);
      const middle = splitElementInHtml(tail.html, { id: "a" }, 10 + i, "a-cut");
      html = removeElementFromHtml(middle.html, { id: "a-cut" });
    }
    const css = /<style>([\s\S]*?)<\/style>/.exec(html)?.[1] ?? "";
    // two rules per live id, none left by the removed cut piece
    const live = html.match(/<video\b/g)?.length ?? 0;
    expect(css.match(/\{/g)).toHaveLength(live * 2 + 1);
    expect(css).not.toContain("#a-cut{");
    expect(css).toContain(".clip:not(#a-cut){filter:blur(2px)}");
  });
});

// A clip that starts after another ("b", "b + 1") has no start of its own in the file: where it plays is where b
// ends, which only the studio's resolved range knows. Read as 0, a cut inside the clip's real time was refused, and
// a cut before it was accepted and rewrote the clip to start at 0.
describe("splitElementInHtml — a start that names another clip", () => {
  const after = (start: string) =>
    `<html><body><div data-composition-id="root"><div id="b" class="clip" data-start="0" data-duration="3"></div><div id="a" class="clip" data-start="${start}" data-duration="4"></div></div></body></html>`;
  const halves = (html: string) =>
    ["a", "a-split"].map((id) => {
      const el = parseHTML(html).document.getElementById(id);
      return [el?.getAttribute("data-start"), el?.getAttribute("data-duration")];
    });

  it("cuts at the time the studio gives and keeps both halves tied to the clip they follow", () => {
    const { html, matched } = splitElementInHtml(after("b"), { id: "a" }, 5, "a-split", {
      start: 3,
      duration: 4,
    });
    expect(matched).toBe(true);
    expect(halves(html)).toEqual([
      ["b", "2"],
      ["b + 2", "2"],
    ]);
  });

  it("keeps an offset: the second half starts the first half's length further after the clip", () => {
    const { html, matched } = splitElementInHtml(after("b + 1"), { id: "a" }, 5, "a-split", {
      start: 4,
      duration: 4,
    });
    expect(matched).toBe(true);
    expect(halves(html)).toEqual([
      ["b + 1", "1"],
      ["b + 2", "3"],
    ]);
  });

  it("leaves the file as it was for a cut before the clip's real start, instead of rewriting it to start at 0", () => {
    const source = after("b");
    const result = splitElementInHtml(source, { id: "a" }, 2, "a-split", { start: 3, duration: 4 });
    expect(result).toEqual({
      html: source,
      matched: false,
      newId: null,
      refusal: "outside-clip",
    });
  });

  it("refuses when it cannot know where the clip plays", () => {
    const source = after("b");
    expect(splitElementInHtml(source, { id: "a" }, 5, "a-split")).toEqual({
      html: source,
      matched: false,
      newId: null,
      refusal: "reference-without-range",
    });
  });
});

// Repro: `hyperframes timeline split '#a' 0.8` on two clips where #b has data-start="a". The cut must not move #b.
describe("clips timed from a clip that is cut or removed", () => {
  const page = (...clips: string[]) =>
    `<html><body><div data-composition-id="root" data-duration="9">${clips.join("")}</div></body></html>`;
  const clip = (id: string, start: string, attrs = 'data-duration="2"') =>
    `<div id="${id}" class="clip" data-start="${start}" ${attrs}></div>`;
  const startOf = (html: string, id: string) =>
    /data-start="([^"]*)"/.exec(new RegExp(`<[^>]*\\bid="${id}"[^>]*>`).exec(html)![0])![1];
  const cut = (source: string, id: string, at: number) => {
    const result = splitElementInHtml(source, { id }, at, null, { start: 1, duration: 2 });
    expect(result.matched).toBe(true);
    return result.html;
  };

  it.each([
    ["a", "a-split"],
    ["a + 0.5", "a-split + 0.5"],
    ["a - 0.25", "a-split - 0.25"],
  ])("times a clip that starts at %s from the right half", (written, expected) => {
    expect(startOf(cut(page(clip("a", "1"), clip("b", written)), "a", 1.8), "b")).toBe(expected);
  });

  it("keeps following the last piece through repeated cuts", () => {
    const once = cut(page(clip("a", "1"), clip("b", "a")), "a", 2);
    const again = splitElementInHtml(once, { id: "a-split" }, 2.5, null);
    expect(startOf(again.html, "b")).toBe(again.newId);
    expect(startOf(splitElementInHtml(once, { id: "a" }, 1.5, null).html, "b")).toBe("a-split");
  });

  it("follows a scene named by its composition id", () => {
    const scene = 'data-duration="2" data-composition-id="intro" data-composition-src="intro.html"';
    const html = cut(page(clip("host", "1", scene), clip("b", "intro + 1")), "host", 2);
    expect(startOf(html, "b")).toBe("host-split + 1");
  });

  it("leaves a clip of another composition that names its own clip of the same id", () => {
    const other = `<div data-composition-id="other" data-start="5" data-duration="4">${clip("a", "0")}${clip("c", "a")}</div>`;
    const html = cut(page(clip("a", "1"), clip("b", "a"), other), "a", 2);
    expect([startOf(html, "b"), startOf(html, "c")]).toEqual(["a-split", "a"]);
  });

  it("works on a composition file that is one template", () => {
    const source = `<template><div data-composition-id="root">${clip("a", "1")}${clip("b", "a")}</div></template>`;
    expect(startOf(cut(source, "a", 2), "b")).toBe("a-split");
    expect(startOf(removeElementFromHtml(source, { id: "a", selector: "#a" }), "b")).toBe("3");
  });

  it("leaves a clip where it plays when the one it is timed from is removed", () => {
    const source = page(clip("a", "1"), clip("b", "a + 0.5"), clip("c", "b"));
    const html = removeElementFromHtml(source, { id: "a" });
    expect([startOf(html, "b"), startOf(html, "c")]).toEqual(["3.5", "b"]);
    const both = removeElementsFromHtml(source, [{ id: "a" }, { id: "b" }]);
    expect(startOf(both, "c")).toBe("5.5");
  });

  it("leaves a clip where it plays when the right half is cut off", () => {
    const html = cut(page(clip("a", "1"), clip("b", "a")), "a", 2);
    expect(startOf(removeElementFromHtml(html, { id: "a-split" }), "b")).toBe("3");
  });

  it("writes no guess when only the removed media's own length says when it ends", () => {
    const media = `<video id="a" src="a.mp4" data-start="1"></video>`;
    expect(startOf(removeElementFromHtml(page(media, clip("b", "a")), { id: "a" }), "b")).toBe("a");
  });

  it.each([
    ["a", "b", "a + 2"],
    ["a + 0.25", "b - 0.5", "a + 1.75"],
    ["a - 0.5", "b + 0.25", "a + 1.75"],
    ["a + 0.5", "b - 2.5", "a"],
    ["a - 2", "b - 2.5", "a - 2.5"],
  ])("retargets %s and %s across a removed clip to %s", (before, after, expected) => {
    const media = `<video id="a" src="a.mp4" data-start="1"></video>`;
    const source = page(media, clip("b", before), clip("c", after));
    expect(startOf(removeElementFromHtml(source, { id: "b" }), "c")).toBe(expected);
  });

  it.each([
    ["a", 'data-duration="2"', "a + 3.5"],
    ["a + 2", 'data-duration="0.125"', "a + 3.625"],
  ])("retargets timing through several removed clips starting at %s", (start, attrs, expected) => {
    const media = `<video id="a" src="a.mp4" data-start="1"></video>`;
    const source = page(media, clip("b", start, attrs), clip("c", "b - 0.5"), clip("d", "c"));
    expect(startOf(removeElementsFromHtml(source, [{ id: "b" }, { id: "c" }]), "d")).toBe(expected);
    expect(startOf(removeElementsFromHtml(source, [{ id: "c" }, { id: "b" }]), "d")).toBe(expected);
  });

  it("retargets through clips removed with their parent", () => {
    const media = `<video id="a" src="a.mp4" data-start="1"></video>`;
    const group = `<div id="group">${clip("b", "a")}${clip("c", "b + 0.5")}</div>`;
    const source = page(media, group, clip("d", "c - 0.25"));
    expect(startOf(removeElementFromHtml(source, { id: "group" }), "d")).toBe("a + 4.25");
  });

  it("leaves the reference when combining offsets could move a clip clamped to zero", () => {
    const media = `<video id="a" src="a.mp4" data-start="1"></video>`;
    const source = page(media, clip("b", "a - 1.5"), clip("c", "b"));
    expect(startOf(removeElementFromHtml(source, { id: "b" }), "c")).toBe("b");
  });

  it("leaves a follower's legacy timing fields when retargeting its start", () => {
    const media = `<video id="a" src="a.mp4" data-start="1"></video>`;
    const source = page(media, clip("b", "a"), clip("c", "b", 'data-end="8" data-layer="4"'));
    const { document } = parseHTML(removeElementFromHtml(source, { id: "b" }));
    const follower = document.getElementById("c");
    expect(follower?.getAttribute("data-start")).toBe("a + 2");
    expect(follower?.getAttribute("data-end")).toBe("8");
    expect(follower?.getAttribute("data-layer")).toBe("4");
  });

  it("leaves the reference when the removed clip's duration depends on its start", () => {
    const media = `<video id="a" src="a.mp4" data-start="1"></video>`;
    const source = page(media, clip("b", "a", 'data-end="5"'), clip("c", "b"));
    expect(startOf(removeElementFromHtml(source, { id: "b" }), "c")).toBe("b");
  });

  it.each(["missing", "a * 2", "c"])(
    "does not retarget through an anchor starting at %s",
    (start) => {
      const media = `<video id="a" src="a.mp4" data-start="${start}"></video>`;
      const source = page(media, clip("b", "a"), clip("c", "b"));
      expect(startOf(removeElementFromHtml(source, { id: "b" }), "c")).toBe("b");
    },
  );

  it("does not switch to a different anchor with the same id in another composition", () => {
    const media = `<video id="a" src="a.mp4" data-start="1"></video>`;
    const other = `<div data-composition-id="other" data-start="5" data-duration="4">${clip("a", "0")}${clip("inner", "b")}</div>`;
    const source = page(media, clip("b", "a"), clip("outer", "b"), other);
    const html = removeElementFromHtml(source, { id: "b" });
    expect([startOf(html, "outer"), startOf(html, "inner")]).toEqual(["a + 2", "b"]);
  });
});

describe("splitElementInHtml — a cut the file's own timing does not allow", () => {
  const clip = `<html><body><div data-composition-id="root"><div id="a" class="clip" data-start="2" data-duration="4"></div></div></body></html>`;
  const untouched = { html: clip, matched: false, newId: null, refusal: "outside-clip" };

  it.each([
    ["exactly at the clip's start", 2, { start: 2, duration: 4 }],
    ["past the clip's end", 7, { start: 2, duration: 4 }],
    // The file is the truth: a studio that thinks the clip starts at 5 is out of date, and its cut at 6 is not cut.
    [
      "where the studio thinks the clip is but the file says otherwise",
      6,
      { start: 5, duration: 4 },
    ],
  ])("leaves the file as it was for a cut %s", (_name, at, range) => {
    expect(splitElementInHtml(clip, { id: "a" }, at, "a-split", range)).toEqual(untouched);
  });
});

describe("splitElementInHtml — the right half is whole", () => {
  const page = (body: string) =>
    `<html><body><div data-composition-id="root">${body}</div></body></html>`;

  it("renames every id inside the right half", () => {
    const { html } = splitElementInHtml(
      page(`<div id="card" data-start="0" data-duration="4"><h1 id="title">Hi</h1></div>`),
      { id: "card" },
      2,
      null,
    );
    expect(html.match(/id="title"/g)).toHaveLength(1);
  });

  it("keeps a copied rule inside its @media", () => {
    const { html } = splitElementInHtml(
      page(`<style>@media (min-width: 1px) { #a { opacity: 0.5; } }</style>
<div id="a" data-start="0" data-duration="4">A</div>`),
      { id: "a" },
      2,
      null,
    );
    const css = parseHTML(html).document.querySelector("style")!.textContent!;
    const media = postcss.parse(css).first as postcss.AtRule;
    expect(media.nodes.map((rule) => (rule as postcss.Rule).selector)).toEqual(["#a", "#a-split"]);
  });

  it("hands the right half the tweens on its children after the cut", () => {
    const { html } = splitElementInHtml(
      page(`<div id="t" data-start="0" data-duration="4"><span class="w">Hi</span></div>
<script>var tl = gsap.timeline({ paused: true });
tl.to("#t .w", { x: 100, duration: 0.5 }, 3);
window.__timelines = { root: tl };</script>`),
      { id: "t" },
      2,
      null,
    );
    expect(html).toContain('"#t-split .w"');
  });
});

describe("trimElementInHtml", () => {
  it("removes stale data-end without altering data-layer or track assignment", () => {
    const source = `<html><body><div data-composition-id="root"><video id="clip" src="a.mp4" data-start="0" data-end="10" data-layer="2"></video></div></body></html>`;
    const result = trimElementInHtml(
      source,
      { id: "clip" },
      { start: 0 },
      { start: 2, duration: 4 },
    );

    expect(result.refusal).toBeUndefined();
    const el = parseHTML(result.html).document.getElementById("clip");
    expect(el?.getAttribute("data-start")).toBe("2");
    expect(el?.getAttribute("data-duration")).toBe("4");
    expect(el?.getAttribute("data-media-start")).toBe("2");
    expect(el?.getAttribute("data-end")).toBeNull();
    expect(el?.getAttribute("data-layer")).toBe("2");
    expect(el?.getAttribute("data-track-index")).toBeNull();
  });

  it("removes stale data-end when trimming an audio clip past its old end", () => {
    const source = `<html><body><div data-composition-id="root"><audio id="vo" src="vo.wav" data-start="0" data-end="5"></audio></div></body></html>`;
    const result = trimElementInHtml(source, { id: "vo" }, { start: 0 }, { start: 5, duration: 4 });

    expect(result.refusal).toBeUndefined();
    const el = parseHTML(result.html).document.getElementById("vo");
    expect(el?.getAttribute("data-start")).toBe("5");
    expect(el?.getAttribute("data-duration")).toBe("4");
    expect(el?.getAttribute("data-end")).toBeNull();
  });
});
