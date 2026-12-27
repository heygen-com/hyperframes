import { laneClipsOf } from "../timelineLanes";
import { DEFAULT_IMAGE_TIMELINE_DURATION_SECONDS } from "@hyperframes/parsers/media-duration";
import { describe, it, expect, afterEach } from "vitest";
import {
  collectRuntimeTimelinePayload,
  isRuntimeElementVisibleAt,
  runtimeElementWindow,
} from "./timeline";
import { createRuntimeStartTimeResolver } from "./startResolver";
import { rememberSourceLength } from "./sourceLength";

type TimelineTestWindow = Window & {
  __timelines?: Record<string, { duration: () => number }>;
};

describe("collectRuntimeTimelinePayload", () => {
  afterEach(() => {
    document.body.innerHTML = "";
    delete (window as TimelineTestWindow).__timelines;
  });

  const defaultParams = { canonicalFps: 30 };

  function appendTimedCompositionClip(
    id: string,
    duration: string,
    authoredDuration?: string,
  ): HTMLDivElement {
    const root = document.createElement("div");
    root.setAttribute("data-composition-id", "main");
    root.setAttribute("data-duration", "10");
    document.body.appendChild(root);
    const clip = document.createElement("div");
    clip.id = id;
    clip.setAttribute("data-composition-id", id);
    clip.setAttribute("data-start", "0");
    clip.setAttribute("data-duration", duration);
    if (authoredDuration != null) {
      clip.setAttribute("data-hf-authored-duration", authoredDuration);
    }
    root.appendChild(clip);
    return clip;
  }

  it("returns minimal payload for empty document", () => {
    const result = collectRuntimeTimelinePayload(defaultParams);
    expect(result.source).toBe("hf-preview");
    expect(result.type).toBe("timeline");
    expect(result.clips).toEqual([]);
    expect(result.scenes).toEqual([]);
    expect(result.durationInFrames).toBeGreaterThanOrEqual(1);
    expect(result.compositionWidth).toBe(1920);
    expect(result.compositionHeight).toBe(1080);
    expect(result).toMatchObject({
      protocolVersion: 1,
      compositionContractVersion: 1,
      durationSeconds: 1,
      fps: { numerator: 30, denominator: 1 },
    });
  });

  // Regression: id-less timed elements (root index.html children carry
  // data-hf-id, not id) must get their data-hf-id as the clip id — not null —
  // so the manifest aligns with __clipTree and inline expansion can join them.
  it("ids an id-less clip by its data-hf-id", () => {
    const root = document.createElement("div");
    root.setAttribute("data-composition-id", "main");
    root.setAttribute("data-duration", "10");
    document.body.appendChild(root);

    const clip = document.createElement("h1");
    clip.setAttribute("data-hf-id", "hf-headline");
    clip.setAttribute("data-start", "1");
    clip.setAttribute("data-duration", "3");
    root.appendChild(clip);

    const result = collectRuntimeTimelinePayload(defaultParams);
    expect(result.clips[0].id).toBe("hf-headline");
  });

  // fails without the fix: a clip's id or data-hf-id reached a host only through a page it could read, so a sealed
  // preview whose page copy did not come had rows no edit could find in the file.
  it("names each clip's own id and data-hf-id, apart, for a host that cannot read the page", () => {
    const root = document.createElement("div");
    root.setAttribute("data-composition-id", "main");
    root.setAttribute("data-duration", "10");
    document.body.appendChild(root);
    root.innerHTML =
      '<h1 id="title" data-hf-id="hf-1" data-start="0" data-duration="3"></h1>' +
      '<p data-hf-id="hf-2" data-start="1" data-duration="3"></p>' +
      '<p class="clip" data-start="2" data-duration="3"></p>';

    const result = collectRuntimeTimelinePayload(defaultParams);
    expect(result.clips.map(({ domId, hfId }) => [domId, hfId])).toEqual([
      ["title", "hf-1"],
      [null, "hf-2"],
      [null, null],
    ]);
    // A host keeps these only for clips in the main file: one composition above them, the root.
    expect(result.clips.map((clip) => clip.compositionAncestors)).toEqual([
      ["main"],
      ["main"],
      ["main"],
    ]);
  });

  it("names a clip inside a sub-composition with that composition among its ancestors", () => {
    const root = document.createElement("div");
    root.setAttribute("data-composition-id", "main");
    root.setAttribute("data-duration", "10");
    document.body.appendChild(root);
    root.innerHTML =
      '<div id="scene-host" data-composition-id="scene" data-start="0" data-duration="5">' +
      '<h1 id="title" data-start="0" data-duration="3"></h1></div>';

    const nested = collectRuntimeTimelinePayload(defaultParams).clips.find(
      (c) => c.domId === "title",
    );
    expect(nested?.compositionAncestors).toEqual(["main", "scene"]);
  });

  // Regression: the authored data-track-index must round-trip verbatim, even
  // when clips of DIFFERENT kinds (video vs element) share a track. The old
  // mixed-kind renumber split them onto separate tracks, which made the
  // written track drift from the displayed one on every editor move.
  it("honors authored track indices verbatim for mixed-kind tracks", () => {
    const root = document.createElement("div");
    root.setAttribute("data-composition-id", "main");
    root.setAttribute("data-duration", "20");
    document.body.appendChild(root);

    const video = document.createElement("video");
    video.id = "clip-video";
    video.setAttribute("data-start", "1");
    video.setAttribute("data-duration", "3");
    video.setAttribute("data-track-index", "1");
    root.appendChild(video);

    const caption = document.createElement("div");
    caption.id = "clip-caption";
    caption.setAttribute("data-start", "8");
    caption.setAttribute("data-duration", "3");
    caption.setAttribute("data-track-index", "1");
    root.appendChild(caption);

    const other = document.createElement("div");
    other.id = "clip-other";
    other.setAttribute("data-start", "0");
    other.setAttribute("data-duration", "3");
    other.setAttribute("data-track-index", "2");
    root.appendChild(other);

    const result = collectRuntimeTimelinePayload(defaultParams);
    const trackOf = (id: string) => result.clips.find((c) => c.id === id)?.track;
    expect(trackOf("clip-video")).toBe(1);
    expect(trackOf("clip-caption")).toBe(1);
    expect(trackOf("clip-other")).toBe(2);
  });

  it("gives an untracked clip the track laneClipsOf gives it, so a count made without a DOM matches the rows drawn", () => {
    const root = document.createElement("div");
    root.setAttribute("data-composition-id", "main");
    root.setAttribute("data-duration", "10");
    root.innerHTML = `
      <div id="first" data-start="0" data-duration="4" data-track-index="0"></div>
      <div id="second" data-start="5" data-duration="4"></div>
      <div id="inner" data-composition-id="inner" data-start="0" data-duration="8" data-track-index="1">
        <div id="n0" data-start="0" data-duration="4" data-track-index="0"></div>
      </div>`;
    document.body.appendChild(root);

    const runtime = new Map(
      collectRuntimeTimelinePayload(defaultParams).clips.map((clip) => [clip.id, clip.track]),
    );
    const lanes = laneClipsOf(root).map(({ key, track }) => [key, track]);
    expect(lanes).toEqual([
      ["first", 0],
      ["second", 2],
      ["inner", 1],
    ]);
    expect(lanes.map(([key]) => [key, runtime.get(key as string)])).toEqual(lanes);
  });

  // Each page's rows as [id, track, start, duration], from the runtime and from laneClipsOf over the same root.
  it.each([
    [
      "untimed and track-only clips, and starts that name another clip",
      "10",
      `<div id="a" data-start="0" data-duration="4" data-track-index="0"></div>
      <p id="untimed" data-start="1">x</p>
      <p id="trackonly" data-track-index="5">y</p>
      <div id="b" data-start="a" data-duration="1" data-track-index="0"></div>
      <div id="c" data-start="a + 1" data-duration="1" data-track-index="0"></div>`,
    ],
    [
      "a start naming a clip written after it",
      "10",
      `<div id="b" data-start="z" data-duration="1"></div><div id="z" data-start="2" data-duration="3"></div>`,
    ],
    [
      "a start naming a clip with no duration",
      "10",
      `<p id="u" data-start="1">u</p><div id="b" data-start="u" data-duration="1"></div>`,
    ],
    [
      "a start naming audio with no duration",
      "10",
      `<audio id="m" src="m.mp3" data-start="0"></audio><div id="b" data-start="m" data-duration="1"></div>`,
    ],
    ["a start naming no clip", "10", `<div id="d" data-start="nope" data-duration="1"></div>`],
    ["an image with no duration", "10", `<img id="i" src="i.png" data-start="1">`],
    [
      "a root with no duration",
      null,
      `<p id="untimed" data-start="1">x</p><p id="trackonly" data-track-index="5">y</p>`,
    ],
  ])("agrees with laneClipsOf on %s", (_name, rootDuration, html) => {
    const root = document.createElement("div");
    root.setAttribute("data-composition-id", "main");
    if (rootDuration) root.setAttribute("data-duration", rootDuration);
    root.innerHTML = html;
    document.body.appendChild(root);

    type Row = { id: string | null; track: number; start: number; duration: number };
    const rows = (clips: Row[]) => clips.map((c) => [c.id, c.track, c.start, c.duration]);
    const runtime = rows(collectRuntimeTimelinePayload(defaultParams).clips);
    expect(rows(laneClipsOf(root).map((clip) => ({ ...clip, id: clip.key })))).toEqual(runtime);
  });

  it("names both clips of a GSAP transition on the clip message, for a preview that cannot read the page", () => {
    const root = document.createElement("div");
    root.setAttribute("data-composition-id", "main");
    root.setAttribute("data-duration", "10");
    root.innerHTML = `
      <div id="a" data-start="0" data-duration="3" data-track-index="0"></div>
      <div id="b" data-start="2" data-duration="3" data-track-index="0"></div>
      <div id="c" data-start="5" data-duration="3" data-track-index="0"></div>`;
    document.body.appendChild(root);
    (window as TimelineTestWindow).__timelines = {
      main: { duration: () => 10, labels: { "hf:transition:a:b:fade": 2 } } as never,
    };

    const labels = collectRuntimeTimelinePayload(defaultParams).clips.map((clip) => [
      clip.id,
      clip.transitionLabel,
    ]);
    expect(labels).toEqual([
      ["a", "hf:transition:a:b:fade"],
      ["b", "hf:transition:a:b:fade"],
      ["c", null],
    ]);
  });

  // fails without the fix: a sealed preview's timeline could not tell a nested composition's own timeline length
  // from the one it inherits from its parent, so it showed a row an open preview leaves out.
  it("sends a nested composition's own timeline length, and none for one with no timeline", () => {
    const root = document.createElement("div");
    root.setAttribute("data-composition-id", "main");
    root.setAttribute("data-duration", "20");
    root.innerHTML = `
      <div id="intro" data-composition-id="intro" data-start="2" data-duration="10">
        <div id="logo" data-composition-id="logo" data-start="3"></div>
      </div>
      <div id="outro" data-composition-id="outro" data-start="12"></div>`;
    document.body.appendChild(root);
    (window as TimelineTestWindow).__timelines = {
      main: { duration: () => 20 },
      intro: { duration: () => 9 },
      outro: { duration: () => 4 },
    };

    const lengths = collectRuntimeTimelinePayload(defaultParams).clips.map((clip) => [
      clip.id,
      clip.duration,
      clip.timelineDuration,
    ]);
    expect(lengths).toEqual([
      ["intro", 10, 9],
      ["logo", 7, null],
      ["outro", 4, 4],
    ]);
  });

  it("still lists every clip, with the labels it can read, when one timeline's labels throw", () => {
    const root = document.createElement("div");
    root.setAttribute("data-composition-id", "main");
    root.setAttribute("data-duration", "10");
    root.innerHTML = `
      <div id="a" data-start="0" data-duration="3" data-track-index="0"></div>
      <div id="b" data-start="2" data-duration="3" data-track-index="0"></div>`;
    document.body.appendChild(root);
    (window as TimelineTestWindow).__timelines = {
      broken: {
        duration: () => 10,
        getLabels: () => {
          throw new Error("a page's own timeline");
        },
      } as never,
      main: { duration: () => 10, labels: { "hf:transition:a:b:fade": 2 } } as never,
    };

    const labels = collectRuntimeTimelinePayload(defaultParams).clips.map((clip) => [
      clip.id,
      clip.transitionLabel,
    ]);
    expect(labels).toEqual([
      ["a", "hf:transition:a:b:fade"],
      ["b", "hf:transition:a:b:fade"],
    ]);
  });

  it("collects clips from elements with data-start and data-duration", () => {
    const root = document.createElement("div");
    root.setAttribute("data-composition-id", "main");
    root.setAttribute("data-duration", "10");
    document.body.appendChild(root);

    const clip = document.createElement("div");
    clip.id = "text-1";
    clip.setAttribute("data-start", "1");
    clip.setAttribute("data-duration", "3");
    clip.setAttribute("data-track-index", "0");
    root.appendChild(clip);

    const result = collectRuntimeTimelinePayload(defaultParams);
    expect(result.clips).toHaveLength(1);
    expect(result.clips[0].id).toBe("text-1");
    expect(result.clips[0].start).toBe(1);
    expect(result.clips[0].duration).toBe(3);
    expect(result.clips[0].track).toBe(0);
    expect(result.clips[0].kind).toBe("element");
  });

  it("sends a plain text layer's words and look, capped, and no text for any other layer", () => {
    const root = document.createElement("div");
    root.setAttribute("data-composition-id", "main");
    root.setAttribute("data-duration", "10");
    document.body.appendChild(root);
    const title = document.createElement("h1");
    title.id = "title";
    title.setAttribute("data-start", "0");
    title.setAttribute("data-duration", "5");
    title.style.color = "rgb(255, 255, 255)";
    title.textContent = `  Hello\n   ${"x".repeat(500)} `;
    const card = document.createElement("div");
    card.id = "card";
    card.setAttribute("data-start", "0");
    card.setAttribute("data-duration", "5");
    card.innerHTML = "<img src='a.png'> Caption";
    root.append(title, card);

    const [titleClip, cardClip] = collectRuntimeTimelinePayload(defaultParams).clips;

    expect(titleClip.text?.value).toBe(`Hello ${"x".repeat(194)}`);
    expect(titleClip.text?.color).toBe("rgb(255, 255, 255)");
    expect(cardClip.text).toBeNull();
  });

  it("parses inline z-index for timeline clips", () => {
    const root = document.createElement("div");
    root.setAttribute("data-composition-id", "main");
    root.setAttribute("data-duration", "10");
    document.body.appendChild(root);

    const clip = document.createElement("div");
    clip.id = "layered";
    clip.style.zIndex = "11";
    clip.setAttribute("data-start", "0");
    clip.setAttribute("data-duration", "4");
    root.appendChild(clip);

    const result = collectRuntimeTimelinePayload(defaultParams);
    expect(result.clips[0].zIndex).toBe(11);
  });

  it("uses zero z-index sentinel when a timeline clip has no inline z-index", () => {
    const root = document.createElement("div");
    root.setAttribute("data-composition-id", "main");
    root.setAttribute("data-duration", "10");
    document.body.appendChild(root);

    const clip = document.createElement("div");
    clip.id = "auto-layer";
    clip.setAttribute("data-start", "0");
    clip.setAttribute("data-duration", "4");
    root.appendChild(clip);

    const result = collectRuntimeTimelinePayload(defaultParams);
    expect(result.clips[0].zIndex).toBe(0);
  });

  it("partitions clips by their nearest real CSS stacking context", () => {
    const root = document.createElement("div");
    root.setAttribute("data-composition-id", "main");
    root.setAttribute("data-duration", "10");
    document.body.appendChild(root);

    const contextA = document.createElement("div");
    contextA.style.transform = "translateX(0px)";
    const contextB = document.createElement("div");
    contextB.style.opacity = "0.9";
    root.append(contextA, contextB);

    const addClip = (parent: Element, id: string) => {
      const clip = document.createElement("div");
      clip.id = id;
      clip.setAttribute("data-start", "0");
      clip.setAttribute("data-duration", "2");
      parent.appendChild(clip);
    };
    addClip(contextA, "a-1");
    addClip(contextA, "a-2");
    addClip(contextB, "b-1");

    const result = collectRuntimeTimelinePayload(defaultParams);
    const contextOf = (id: string) =>
      result.clips.find((clip) => clip.id === id)?.stackingContextId;

    expect(contextOf("a-1")).toBe(contextOf("a-2"));
    expect(contextOf("a-1")).not.toBe(contextOf("b-1"));
    expect(contextOf("a-1")).not.toBe("css:root");
  });

  it("keeps clips without a stacking-context ancestor in the shared root scope", () => {
    const root = document.createElement("div");
    root.setAttribute("data-composition-id", "main");
    root.setAttribute("data-duration", "10");
    document.body.appendChild(root);

    const plainWrapper = document.createElement("div");
    root.appendChild(plainWrapper);
    for (const [parent, id] of [
      [root, "root-layer"],
      [plainWrapper, "wrapped-layer"],
    ] as const) {
      const clip = document.createElement("div");
      clip.id = id;
      clip.setAttribute("data-start", "0");
      clip.setAttribute("data-duration", "2");
      parent.appendChild(clip);
    }

    const result = collectRuntimeTimelinePayload(defaultParams);
    const contextOf = (id: string) =>
      result.clips.find((clip) => clip.id === id)?.stackingContextId;
    expect(contextOf("root-layer")).toBe("css:root");
    expect(contextOf("wrapped-layer")).toBe("css:root");
  });

  it("scopes an element's own z-index in its parent context, not a context it creates", () => {
    const root = document.createElement("div");
    root.setAttribute("data-composition-id", "main");
    root.setAttribute("data-duration", "10");
    document.body.appendChild(root);

    for (const id of ["layer-a", "layer-b"]) {
      const clip = document.createElement("div");
      clip.id = id;
      clip.style.cssText = "position: relative; z-index: 1";
      clip.setAttribute("data-start", "0");
      clip.setAttribute("data-duration", "2");
      root.appendChild(clip);
    }

    const result = collectRuntimeTimelinePayload(defaultParams);
    const contexts = result.clips.map((clip) => clip.stackingContextId);
    expect(contexts).toEqual(["css:root", "css:root"]);
  });

  it.each([
    ["positioned z-index", "", "position: relative; z-index: 1"],
    ["fixed position", "", "position: fixed"],
    ["sticky position", "", "position: sticky"],
    ["transform", "", "transform: translateX(0px)"],
    ["opacity", "", "opacity: 0.9"],
    ["isolation", "", "isolation: isolate"],
    ["filter", "", "filter: blur(1px)"],
    ["perspective", "", "perspective: 100px"],
    ["mix blend mode", "", "mix-blend-mode: multiply"],
    ["contain", "", "contain: paint"],
    ["container type", "", "container-type: inline-size"],
    ["will change", "", "will-change: transform"],
    ["z-indexed flex item", "display: flex", "z-index: 1"],
    ["z-indexed grid item", "display: grid", "z-index: 1"],
  ])("recognizes a %s stacking-context ancestor", (_label, rootCssText, contextCssText) => {
    const root = document.createElement("div");
    root.style.cssText = rootCssText;
    root.setAttribute("data-composition-id", "main");
    root.setAttribute("data-duration", "10");
    document.body.appendChild(root);

    const context = document.createElement("div");
    context.style.cssText = contextCssText;
    root.appendChild(context);
    const clip = document.createElement("div");
    clip.id = "nested-layer";
    clip.setAttribute("data-start", "0");
    clip.setAttribute("data-duration", "2");
    context.appendChild(clip);

    const result = collectRuntimeTimelinePayload(defaultParams);
    expect(result.clips.find((item) => item.id === clip.id)?.stackingContextId).not.toBe(
      "css:root",
    );
  });

  // fails without the fix: a far clip the runtime let go of dropped out of the clip list.
  it("keeps an untrimmed clip the runtime let go of, at its measured length", () => {
    const root = document.createElement("div");
    root.setAttribute("data-composition-id", "main");
    document.body.appendChild(root);
    const video = document.createElement("video");
    video.id = "far";
    video.src = "far.mp4";
    video.setAttribute("data-start", "300");
    root.appendChild(video);
    Object.defineProperty(video, "duration", { value: 600, writable: true, configurable: true });
    rememberSourceLength(video);
    video.duration = Number.NaN;

    const far = collectRuntimeTimelinePayload(defaultParams).clips.find(
      (clip) => clip.id === "far",
    );
    expect(far?.duration).toBe(600);
  });

  it("identifies video clips by tag", () => {
    const root = document.createElement("div");
    root.setAttribute("data-composition-id", "main");
    root.setAttribute("data-duration", "10");
    document.body.appendChild(root);

    const video = document.createElement("video");
    video.id = "v1";
    video.setAttribute("data-start", "0");
    video.setAttribute("data-duration", "5");
    root.appendChild(video);

    const result = collectRuntimeTimelinePayload(defaultParams);
    expect(result.clips[0].kind).toBe("video");
  });

  it("identifies audio clips by tag", () => {
    const root = document.createElement("div");
    root.setAttribute("data-composition-id", "main");
    root.setAttribute("data-duration", "10");
    document.body.appendChild(root);

    const audio = document.createElement("audio");
    audio.id = "a1";
    audio.setAttribute("data-start", "0");
    audio.setAttribute("data-duration", "5");
    root.appendChild(audio);

    const result = collectRuntimeTimelinePayload(defaultParams);
    expect(result.clips[0].kind).toBe("audio");
  });

  it("identifies image clips by tag", () => {
    const root = document.createElement("div");
    root.setAttribute("data-composition-id", "main");
    root.setAttribute("data-duration", "10");
    document.body.appendChild(root);

    const img = document.createElement("img");
    img.id = "img1";
    img.setAttribute("data-start", "0");
    img.setAttribute("data-duration", "5");
    root.appendChild(img);

    const result = collectRuntimeTimelinePayload(defaultParams);
    expect(result.clips[0].kind).toBe("image");
  });

  it("gives a timed image with no data-duration the dropped-image default, not the composition remainder", () => {
    const root = document.createElement("div");
    root.setAttribute("data-composition-id", "main");
    root.setAttribute("data-duration", "10");
    document.body.appendChild(root);

    const timed = document.createElement("img");
    timed.id = "timed";
    timed.setAttribute("data-start", "2");
    root.appendChild(timed);

    const timedClip = collectRuntimeTimelinePayload(defaultParams).clips.find(
      (c) => c.id === "timed",
    );
    expect([timedClip?.start, timedClip?.duration]).toEqual([
      2,
      DEFAULT_IMAGE_TIMELINE_DURATION_SECONDS,
    ]);
  });

  it("trims a timed image with data-end and no data-duration to end minus start", () => {
    const root = document.createElement("div");
    root.setAttribute("data-composition-id", "main");
    root.setAttribute("data-duration", "10");
    document.body.appendChild(root);
    const img = document.createElement("img");
    img.id = "trimmed";
    img.setAttribute("data-start", "2");
    img.setAttribute("data-end", "6");
    root.appendChild(img);

    const clip = collectRuntimeTimelinePayload(defaultParams).clips.find((c) => c.id === "trimmed");
    expect([clip?.start, clip?.duration]).toEqual([2, 4]);
  });

  it("places a follower after a start-less nested image in either DOM order, including under an in-point host", () => {
    const check = (innerHtml: string, expectedPhoto: [number, number], expectedAfter: number) => {
      document.body.innerHTML = innerHtml;
      const clips = collectRuntimeTimelinePayload(defaultParams).clips;
      const photo = clips.find((c) => c.id === "photo");
      const after = clips.find((c) => c.id === "after");
      expect([photo?.start, photo?.duration]).toEqual(expectedPhoto);
      expect(after?.start).toBe(expectedAfter);
    };

    const endOnlyPhoto = '<img id="photo" src="a.png" data-end="9" data-track-index="0" />';
    const durationPhoto = '<img id="photo" src="a.png" data-duration="3" data-track-index="0" />';
    const follower = '<div id="after" data-start="photo" data-duration="2"></div>';

    // End-only nested image (5..9s): follower starts at 9s and runtime window stays visible at 6s in either DOM order.
    for (const ordered of [`${endOnlyPhoto}${follower}`, `${follower}${endOnlyPhoto}`]) {
      check(
        `<div data-composition-id="main" data-start="0" data-duration="20"><div data-composition-id="scene" data-start="5" data-duration="10">${ordered}</div></div>`,
        [5, 4],
        9,
      );
      const photo = document.getElementById("photo")!;
      const resolver = createRuntimeStartTimeResolver({});
      expect(runtimeElementWindow(photo, { timelineRegistry: {}, resolver })).toEqual({
        start: 5,
        end: 9,
      });
      expect(
        isRuntimeElementVisibleAt(photo, {
          currentTime: 6,
          compositionDuration: 20,
          canonicalFps: 30,
          timelineRegistry: {},
          resolver,
        }),
      ).toBe(true);
    }

    // Duration-only nested image under a host with a 1s in-point (5..8s): follower starts at 8s in either DOM order.
    check(
      `<div data-composition-id="main" data-start="0" data-duration="20"><div data-composition-id="scene" data-start="5" data-duration="10" data-playback-start="1">${durationPhoto}${follower}</div></div>`,
      [5, 3],
      8,
    );
    check(
      `<div data-composition-id="main" data-start="0" data-duration="20"><div data-composition-id="scene" data-start="5" data-duration="10" data-playback-start="1">${follower}${durationPhoto}</div></div>`,
      [5, 3],
      8,
    );

    // The outer in-point puts the inner composition below 0. The timeline clamps its fallback to 0,
    // so the photo spans 2..5s and the follower starts at 5s.
    const longPhoto = '<img id="photo" src="a.png" data-duration="5" data-track-index="0" />';
    for (const ordered of [`${longPhoto}${follower}`, `${follower}${longPhoto}`]) {
      check(
        `<div data-composition-id="main" data-start="0" data-duration="20"><div data-composition-id="outer" data-start="2" data-duration="10" data-playback-start="5"><div data-composition-id="inner" data-start="1" data-duration="10">${ordered}</div></div></div>`,
        [2, 3],
        5,
      );
    }
  });

  it("identifies composition clips", () => {
    const root = document.createElement("div");
    root.setAttribute("data-composition-id", "main");
    root.setAttribute("data-duration", "20");
    document.body.appendChild(root);

    const comp = document.createElement("div");
    comp.id = "scene-1";
    comp.setAttribute("data-composition-id", "scene-1");
    comp.setAttribute("data-start", "0");
    comp.setAttribute("data-duration", "10");
    comp.setAttribute("data-playback-start", "1.5");
    comp.setAttribute("data-playback-rate", "2");
    root.appendChild(comp);

    const result = collectRuntimeTimelinePayload(defaultParams);
    expect(result.clips[0].kind).toBe("composition");
    expect(result.clips[0].playbackStart).toBe(1.5);
    expect(result.clips[0].playbackRate).toBe(2);
  });

  it("defaults a legacy composition host playback window to zero at unit rate", () => {
    const root = document.createElement("div");
    root.setAttribute("data-composition-id", "main");
    root.setAttribute("data-duration", "20");
    document.body.appendChild(root);

    const comp = document.createElement("div");
    comp.id = "scene-legacy";
    comp.setAttribute("data-composition-id", "scene-legacy");
    comp.setAttribute("data-start", "0");
    comp.setAttribute("data-duration", "10");
    root.appendChild(comp);

    const clip = collectRuntimeTimelinePayload(defaultParams).clips[0];
    expect(clip.playbackStart).toBe(0);
    expect(clip.playbackRate).toBe(1);
  });

  it.each([
    [0, 2, 5],
    [2, 2, 4],
    [2, 0.01, 80],
    [2, 20, 0.8],
    [0, "2x", 5],
    [0, "0x2", 10],
  ])("rate-scales natural media duration (start=%s rate=%s)", (mediaStart, rate, expected) => {
    document.body.innerHTML = '<div data-composition-id="main" data-duration="100"></div>';
    const root = document.body.firstElementChild!;
    const video = document.createElement("video");
    video.id = "natural";
    video.setAttribute("data-start", "0");
    video.setAttribute("data-media-start", String(mediaStart));
    video.setAttribute("data-playback-rate", String(rate));
    Object.defineProperty(video, "duration", { value: 10, configurable: true });
    root.appendChild(video);
    expect(collectRuntimeTimelinePayload(defaultParams).clips[0].duration).toBeCloseTo(expected);
  });

  it.each([10, 11])(
    "does not replace a known zero media span with root duration (start=%s)",
    (start) => {
      document.body.innerHTML = '<div data-composition-id="main" data-duration="100"></div>';
      const video = document.createElement("video");
      video.id = "at-eof";
      video.setAttribute("data-start", "0");
      video.setAttribute("data-media-start", String(start));
      Object.defineProperty(video, "duration", { value: 10, configurable: true });
      document.body.firstElementChild!.appendChild(video);
      expect(collectRuntimeTimelinePayload(defaultParams).clips).toEqual([]);
    },
  );

  it("keeps explicit media duration ahead of natural rate scaling", () => {
    document.body.innerHTML =
      '<div data-composition-id="main" data-duration="100"><video id="v" data-start="0" data-duration="7" data-playback-rate="2"></video></div>';
    expect(collectRuntimeTimelinePayload(defaultParams).clips[0].duration).toBe(7);
  });

  it("collects scenes from composition nodes", () => {
    const root = document.createElement("div");
    root.setAttribute("data-composition-id", "main");
    root.setAttribute("data-duration", "20");
    document.body.appendChild(root);

    const scene = document.createElement("div");
    scene.setAttribute("data-composition-id", "scene-intro");
    scene.setAttribute("data-start", "0");
    scene.setAttribute("data-duration", "10");
    scene.setAttribute("data-label", "Intro");
    root.appendChild(scene);

    const result = collectRuntimeTimelinePayload(defaultParams);
    expect(result.scenes).toHaveLength(1);
    expect(result.scenes[0].id).toBe("scene-intro");
    expect(result.scenes[0].label).toBe("Intro");
    expect(result.scenes[0].start).toBe(0);
    expect(result.scenes[0].duration).toBe(10);
  });

  it("skips caption and ambient compositions from scenes", () => {
    const root = document.createElement("div");
    root.setAttribute("data-composition-id", "main");
    root.setAttribute("data-duration", "20");
    document.body.appendChild(root);

    const caption = document.createElement("div");
    caption.setAttribute("data-composition-id", "caption-1");
    caption.setAttribute("data-start", "0");
    caption.setAttribute("data-duration", "5");
    root.appendChild(caption);

    const ambient = document.createElement("div");
    ambient.setAttribute("data-composition-id", "ambient-bg");
    ambient.setAttribute("data-start", "0");
    ambient.setAttribute("data-duration", "5");
    root.appendChild(ambient);

    const result = collectRuntimeTimelinePayload(defaultParams);
    expect(result.scenes).toHaveLength(0);
  });

  it("reads composition dimensions from root", () => {
    const root = document.createElement("div");
    root.setAttribute("data-composition-id", "main");
    root.setAttribute("data-width", "3840");
    root.setAttribute("data-height", "2160");
    root.setAttribute("data-duration", "5");
    document.body.appendChild(root);

    const result = collectRuntimeTimelinePayload(defaultParams);
    expect(result.compositionWidth).toBe(3840);
    expect(result.compositionHeight).toBe(2160);
  });

  it("reads a px-suffixed composition size the way the runtime lays it out", () => {
    const root = document.createElement("div");
    root.setAttribute("data-composition-id", "main");
    root.setAttribute("data-width", "1080px");
    root.setAttribute("data-height", "1920px");
    root.setAttribute("data-duration", "5");
    document.body.appendChild(root);

    const result = collectRuntimeTimelinePayload(defaultParams);
    expect(result.compositionWidth).toBe(1080);
    expect(result.compositionHeight).toBe(1920);
  });

  it("reads the size and duration of the explicit root when another composition comes first", () => {
    document.body.innerHTML = `<div data-composition-id="card" data-duration="3" data-width="800" data-height="600"></div><div data-composition-id="main" data-root="true" data-width="1920" data-height="1080"></div>`;
    (window as TimelineTestWindow).__timelines = { main: { duration: () => 7 } };

    const result = collectRuntimeTimelinePayload(defaultParams);
    expect(result.compositionWidth).toBe(1920);
    expect(result.compositionHeight).toBe(1080);
    expect(result.durationInFrames).toBe(210);
  });

  it("reports the real length of a film shorter than one second", () => {
    document.body.innerHTML = `<div data-composition-id="main" data-duration="0.2"><div id="clip" data-start="0" data-duration="0.2"></div></div>`;
    (window as TimelineTestWindow).__timelines = { main: { duration: () => 0.2 } };

    const result = collectRuntimeTimelinePayload(defaultParams);
    expect(result.durationSeconds).toBe(0.2);
    expect(result.durationInFrames).toBe(6);
  });

  it("reports the real length of a sub-second root with no timed clips", () => {
    document.body.innerHTML = `<div data-composition-id="main" data-duration="0.2"></div>`;

    const result = collectRuntimeTimelinePayload(defaultParams);
    expect(result.durationSeconds).toBe(0.2);
  });

  it("defaults composition dimensions to 1920x1080", () => {
    const result = collectRuntimeTimelinePayload(defaultParams);
    expect(result.compositionWidth).toBe(1920);
    expect(result.compositionHeight).toBe(1080);
  });

  it("computes durationInFrames from max clip end", () => {
    const root = document.createElement("div");
    root.setAttribute("data-composition-id", "main");
    root.setAttribute("data-duration", "10");
    document.body.appendChild(root);

    const clip = document.createElement("div");
    clip.setAttribute("data-start", "0");
    clip.setAttribute("data-duration", "10");
    root.appendChild(clip);

    const result = collectRuntimeTimelinePayload(defaultParams);
    expect(result.durationInFrames).toBe(300); // 10s * 30fps
  });

  it("ceil durationInFrames to match render frame count", () => {
    const root = document.createElement("div");
    root.setAttribute("data-composition-id", "main");
    root.setAttribute("data-duration", "1.01");
    document.body.appendChild(root);

    const clip = document.createElement("div");
    clip.setAttribute("data-start", "0");
    clip.setAttribute("data-duration", "1.01");
    root.appendChild(clip);

    const result = collectRuntimeTimelinePayload(defaultParams);
    expect(result.durationInFrames).toBe(31); // ceil(1.01s * 30fps), same as render.
  });

  it("preserves the authored root duration when clips end earlier", () => {
    const root = document.createElement("div");
    root.setAttribute("data-composition-id", "main");
    root.setAttribute("data-duration", "7");
    document.body.appendChild(root);

    const clip = document.createElement("div");
    clip.id = "trimmed";
    clip.setAttribute("data-start", "0");
    clip.setAttribute("data-duration", "5");
    root.appendChild(clip);

    const result = collectRuntimeTimelinePayload(defaultParams);
    expect(result.durationInFrames).toBe(210); // 7s * 30fps
  });

  it("respects long composition durations without capping", () => {
    const root = document.createElement("div");
    root.setAttribute("data-composition-id", "main");
    root.setAttribute("data-duration", "5000");
    document.body.appendChild(root);

    const clip = document.createElement("div");
    clip.setAttribute("data-start", "0");
    clip.setAttribute("data-duration", "5000");
    root.appendChild(clip);

    const result = collectRuntimeTimelinePayload({ canonicalFps: 30 });
    expect(result.durationInFrames).toBe(5000 * 30);
  });

  it("skips script/style/meta nodes", () => {
    const root = document.createElement("div");
    root.setAttribute("data-composition-id", "main");
    root.setAttribute("data-duration", "10");
    document.body.appendChild(root);

    const script = document.createElement("script");
    script.setAttribute("data-start", "0");
    script.setAttribute("data-duration", "5");
    root.appendChild(script);

    const style = document.createElement("style");
    style.setAttribute("data-start", "0");
    style.setAttribute("data-duration", "5");
    root.appendChild(style);

    const result = collectRuntimeTimelinePayload(defaultParams);
    expect(result.clips).toHaveLength(0);
  });

  it("resolves asset URLs from src attribute", () => {
    const root = document.createElement("div");
    root.setAttribute("data-composition-id", "main");
    root.setAttribute("data-duration", "10");
    document.body.appendChild(root);

    const img = document.createElement("img");
    img.id = "hero";
    img.setAttribute("src", "https://example.com/hero.jpg");
    img.setAttribute("data-start", "0");
    img.setAttribute("data-duration", "5");
    root.appendChild(img);

    const result = collectRuntimeTimelinePayload(defaultParams);
    expect(result.clips[0].assetUrl).toBe("https://example.com/hero.jpg");
  });

  it("uses label from data-timeline-label", () => {
    const root = document.createElement("div");
    root.setAttribute("data-composition-id", "main");
    root.setAttribute("data-duration", "10");
    document.body.appendChild(root);

    const clip = document.createElement("div");
    clip.id = "clip-1";
    clip.setAttribute("data-start", "0");
    clip.setAttribute("data-duration", "5");
    clip.setAttribute("data-timeline-label", "Hero Shot");
    root.appendChild(clip);

    const result = collectRuntimeTimelinePayload(defaultParams);
    expect(result.clips[0].label).toBe("Hero Shot");
  });

  it("uses a friendly label and null id for anonymous clips", () => {
    const root = document.createElement("div");
    root.setAttribute("data-composition-id", "main");
    root.setAttribute("data-duration", "10");
    document.body.appendChild(root);

    const clip = document.createElement("div");
    clip.className = "clip hero-card";
    clip.setAttribute("data-start", "0");
    clip.setAttribute("data-duration", "5");
    root.appendChild(clip);

    const result = collectRuntimeTimelinePayload(defaultParams);
    expect(result.clips[0].id).toBeNull();
    expect(result.clips[0].label).toBe("Hero Card");
  });

  it("capitalizes words, not the letter after an accented one, in a label from a file name", () => {
    document.body.innerHTML = `<div data-composition-id="main" data-duration="10">
      <audio data-start="0" data-duration="5" src="assets/música_fondo.mp3"></audio>
      <div class="clip señor-ñandú" data-start="0" data-duration="5"></div>
    </div>`;

    const result = collectRuntimeTimelinePayload(defaultParams);
    expect(result.clips.map((clip) => clip.label)).toEqual(["Música Fondo", "Señor Ñandú"]);
  });

  it("capitalizes words the same way when the accents are separate code points (NFD)", () => {
    document.body.innerHTML = `<div data-composition-id="main" data-duration="10">
      <audio data-start="0" data-duration="5" src="assets/mu%CC%81sica_fondo.mp3"></audio>
      <div class="clip ${"señor-ñandú".normalize("NFD")}" data-start="0" data-duration="5"></div>
    </div>`;

    const result = collectRuntimeTimelinePayload(defaultParams);
    expect(result.clips.map((clip) => clip.label)).toEqual(
      ["Música Fondo", "Señor Ñandú"].map((label) => label.normalize("NFD")),
    );
  });

  it("cuts a long text label between graphemes, never inside an emoji", () => {
    document.body.innerHTML = `<div data-composition-id="main" data-duration="10">
      <div data-start="0" data-duration="5">${"a".repeat(30)}🎉🎉 and more text</div>
    </div>`;

    const [label] = collectRuntimeTimelinePayload(defaultParams).clips.map((clip) => clip.label);
    expect(label).toBe(`${"a".repeat(30)}🎉...`);
    expect(label.isWellFormed()).toBe(true);
  });

  it("names each instance of a repeated scene by its authored id, not the id the loader gave it", () => {
    document.body.innerHTML = `<div data-composition-id="main" data-duration="10">
      <div class="clip" data-composition-id="benefit-fresh__hf1" data-hf-original-composition-id="benefit-fresh"
        data-start="0" data-duration="3"></div>
      <div class="clip" data-composition-id="benefit-fresh__hf2" data-hf-original-composition-id="benefit-fresh"
        data-start="3" data-duration="3"></div>
    </div>`;

    const result = collectRuntimeTimelinePayload(defaultParams);
    expect(result.clips.map((clip) => clip.label)).toEqual(["Benefit Fresh", "Benefit Fresh"]);
    expect(result.scenes.map((scene) => scene.label)).toEqual(["benefit-fresh", "benefit-fresh"]);
  });

  it("falls back to a readable ordinal label instead of a node index id", () => {
    const root = document.createElement("div");
    root.setAttribute("data-composition-id", "main");
    root.setAttribute("data-duration", "10");
    document.body.appendChild(root);

    const clip = document.createElement("div");
    clip.setAttribute("data-start", "0");
    clip.setAttribute("data-duration", "5");
    root.appendChild(clip);

    const result = collectRuntimeTimelinePayload(defaultParams);
    expect(result.clips[0].id).toBeNull();
    expect(result.clips[0].label).toBe("Element 1");
  });

  it("handles timeline registry for composition duration", () => {
    const root = document.createElement("div");
    root.setAttribute("data-composition-id", "main");
    document.body.appendChild(root);

    const comp = document.createElement("div");
    comp.setAttribute("data-composition-id", "scene-1");
    comp.setAttribute("data-start", "0");
    root.appendChild(comp);

    (window as any).__timelines = {
      main: {
        duration: () => 15,
        time: () => 0,
        play: () => {},
        pause: () => {},
        seek: () => {},
        add: () => {},
        paused: () => {},
        set: () => {},
      },
      "scene-1": {
        duration: () => 8,
        time: () => 0,
        play: () => {},
        pause: () => {},
        seek: () => {},
        add: () => {},
        paused: () => {},
        set: () => {},
      },
    };

    const result = collectRuntimeTimelinePayload(defaultParams);
    // scene-1 should get duration 8 from timeline registry
    const sceneClip = result.clips.find((c) => c.compositionId === "scene-1");
    expect(sceneClip).toBeDefined();
    expect(sceneClip?.duration).toBe(8);
  });

  it("keeps composition clips sequential when authored durations were preserved privately", () => {
    const root = document.createElement("div");
    root.setAttribute("data-composition-id", "main");
    document.body.appendChild(root);

    const slide1 = document.createElement("div");
    slide1.id = "slide-1";
    slide1.setAttribute("data-composition-id", "slide-1");
    slide1.setAttribute("data-start", "0");
    slide1.setAttribute("data-hf-authored-duration", "14");
    root.appendChild(slide1);

    const slide2 = document.createElement("div");
    slide2.id = "slide-2";
    slide2.setAttribute("data-composition-id", "slide-2");
    slide2.setAttribute("data-start", "slide-1");
    slide2.setAttribute("data-hf-authored-duration", "12");
    root.appendChild(slide2);

    const slide3 = document.createElement("div");
    slide3.id = "slide-3";
    slide3.setAttribute("data-composition-id", "slide-3");
    slide3.setAttribute("data-start", "slide-2");
    slide3.setAttribute("data-hf-authored-duration", "16");
    root.appendChild(slide3);

    const result = collectRuntimeTimelinePayload(defaultParams);
    const starts = Object.fromEntries(result.clips.map((clip) => [clip.id, clip.start]));
    expect(starts["slide-1"]).toBe(0);
    expect(starts["slide-2"]).toBe(14);
    expect(starts["slide-3"]).toBe(26);
    expect(result.durationInFrames).toBe(42 * 30);
  });

  it("uses preserved duration when a normalized timeline clip retains public zero", () => {
    const clip = appendTimedCompositionClip("normalized-zero", "0", "3.5");

    const result = collectRuntimeTimelinePayload(defaultParams);
    expect(result.clips.find((candidate) => candidate.id === clip.id)?.duration).toBe(3.5);
  });

  it.each(["0", "-2"])(
    "drops an explicit nonpositive duration %s before timeline fallback",
    (duration) => {
      const clip = appendTimedCompositionClip("invalid-window", duration);
      (window as TimelineTestWindow).__timelines = {
        "invalid-window": { duration: () => 5 },
      };

      const result = collectRuntimeTimelinePayload(defaultParams);
      expect(result.clips.find((candidate) => candidate.id === clip.id)).toBeUndefined();
    },
  );

  it("discovers GSAP-animated scene elements via timeline introspection", () => {
    const root = document.createElement("div");
    root.setAttribute("data-composition-id", "main");
    root.setAttribute("data-duration", "12");
    root.setAttribute("data-width", "1920");
    root.setAttribute("data-height", "1080");
    document.body.appendChild(root);

    const scene1 = document.createElement("div");
    scene1.id = "scene1";
    root.appendChild(scene1);

    const scene2 = document.createElement("div");
    scene2.id = "scene2";
    root.appendChild(scene2);

    // Mock GSAP timeline with getChildren that returns tweens targeting scene children
    const mockTweens = [
      {
        targets: () => [scene1],
        startTime: () => 0,
        duration: () => 3,
        parent: null,
      },
      {
        targets: () => [scene2],
        startTime: () => 3,
        duration: () => 3,
        parent: null,
      },
    ];

    (window as any).__timelines = {
      main: {
        duration: () => 12,
        time: () => 0,
        play: () => {},
        pause: () => {},
        seek: () => {},
        add: () => {},
        paused: () => {},
        set: () => {},
        getChildren: () => mockTweens,
      },
    };

    const result = collectRuntimeTimelinePayload(defaultParams);
    const s1 = result.clips.find((c) => c.id === "scene1");
    const s2 = result.clips.find((c) => c.id === "scene2");
    expect(s1).toBeDefined();
    expect(s1?.start).toBe(0);
    expect(s1?.duration).toBe(3);
    expect(s2).toBeDefined();
    expect(s2?.start).toBe(3);
    expect(s2?.duration).toBe(3);
  });

  it("does not offset GSAP scene clips by the master timeline start time", () => {
    const root = document.createElement("div");
    root.setAttribute("data-composition-id", "main");
    root.setAttribute("data-duration", "20");
    document.body.appendChild(root);

    const scene = document.createElement("div");
    scene.id = "scene-1";
    root.appendChild(scene);

    const masterTimeline = {
      duration: () => 20,
      time: () => 1.25,
      play: () => {},
      pause: () => {},
      seek: () => {},
      add: () => {},
      paused: () => {},
      set: () => {},
      startTime: () => 1.25,
      getChildren: () => [
        {
          targets: () => [scene],
          startTime: () => 4,
          duration: () => 3,
          parent: masterTimeline,
        },
      ],
    };

    (window as any).__timelines = {
      main: masterTimeline,
    };

    const result = collectRuntimeTimelinePayload(defaultParams);
    const clip = result.clips.find((c) => c.id === "scene-1");
    expect(clip).toBeDefined();
    expect(clip?.start).toBe(4);
    expect(clip?.duration).toBe(3);
  });

  it("does not offset GSAP scene clips when the registered timeline wraps the real one", () => {
    const root = document.createElement("div");
    root.setAttribute("data-composition-id", "main");
    root.setAttribute("data-duration", "20");
    document.body.appendChild(root);

    const scene = document.createElement("div");
    scene.id = "scene-1";
    root.appendChild(scene);

    const globalTimeline = { startTime: () => 0, parent: undefined };
    const realTimeline = {
      duration: () => 20,
      time: () => 0,
      play: () => {},
      pause: () => {},
      seek: () => {},
      add: () => {},
      paused: () => {},
      set: () => {},
      startTime: () => 0.05,
      parent: globalTimeline,
    };
    const wrapperTimeline = {
      __hfReal: realTimeline,
      __hfIsProxy: true,
      duration: () => 20,
      time: () => 0,
      play: () => {},
      pause: () => {},
      seek: () => {},
      add: () => {},
      paused: () => {},
      set: () => {},
      startTime: () => 0.05,
      getChildren: () => [
        {
          targets: () => [scene],
          startTime: () => 4,
          duration: () => 3,
          parent: realTimeline,
        },
      ],
    };

    (window as any).__timelines = {
      main: wrapperTimeline,
    };

    const result = collectRuntimeTimelinePayload(defaultParams);
    const clip = result.clips.find((c) => c.id === "scene-1");
    expect(clip).toBeDefined();
    expect(clip?.start).toBe(4);
    expect(clip?.duration).toBe(3);
  });

  it("keeps nested GSAP timeline offsets below the master timeline", () => {
    const root = document.createElement("div");
    root.setAttribute("data-composition-id", "main");
    root.setAttribute("data-duration", "20");
    document.body.appendChild(root);

    const scene = document.createElement("div");
    scene.id = "scene-1";
    root.appendChild(scene);

    const masterTimeline = {
      duration: () => 20,
      time: () => 1.25,
      play: () => {},
      pause: () => {},
      seek: () => {},
      add: () => {},
      paused: () => {},
      set: () => {},
      startTime: () => 1.25,
      getChildren: () => [] as unknown[],
    };
    const nestedTimeline = {
      startTime: () => 6,
      parent: masterTimeline,
    };
    const nestedTween = {
      targets: () => [scene],
      startTime: () => 2,
      duration: () => 3,
      parent: nestedTimeline,
    };
    masterTimeline.getChildren = () => [nestedTween];

    (window as any).__timelines = {
      main: masterTimeline,
    };

    const result = collectRuntimeTimelinePayload(defaultParams);
    const clip = result.clips.find((c) => c.id === "scene-1");
    expect(clip).toBeDefined();
    expect(clip?.start).toBe(8);
    expect(clip?.duration).toBe(3);
  });

  it("bubbles child tween ranges up to scene-level ancestors", () => {
    const root = document.createElement("div");
    root.setAttribute("data-composition-id", "main");
    root.setAttribute("data-duration", "10");
    document.body.appendChild(root);

    const scene = document.createElement("div");
    scene.id = "my-scene";
    root.appendChild(scene);

    const child = document.createElement("div");
    child.id = "child-elem";
    scene.appendChild(child);

    const mockTweens = [
      {
        targets: () => [child],
        startTime: () => 1,
        duration: () => 2,
        parent: null,
      },
      {
        targets: () => [scene],
        startTime: () => 4,
        duration: () => 0.5,
        parent: null,
      },
    ];

    (window as any).__timelines = {
      main: {
        duration: () => 10,
        time: () => 0,
        play: () => {},
        pause: () => {},
        seek: () => {},
        add: () => {},
        paused: () => {},
        set: () => {},
        getChildren: () => mockTweens,
      },
    };

    const result = collectRuntimeTimelinePayload(defaultParams);
    const clip = result.clips.find((c) => c.id === "my-scene");
    expect(clip).toBeDefined();
    // Range should span from child tween (1) to scene tween end (4.5)
    expect(clip?.start).toBe(1);
    expect(clip?.duration).toBeCloseTo(3.5);
  });

  it("includes persistent overlays as full-duration clips only when opted in", () => {
    const root = document.createElement("div");
    root.setAttribute("data-composition-id", "main");
    root.setAttribute("data-duration", "12");
    document.body.appendChild(root);

    const overlay = document.createElement("div");
    overlay.id = "grid-overlay";
    overlay.setAttribute("data-timeline-role", "overlay");
    root.appendChild(overlay);

    (window as any).__timelines = {
      main: {
        duration: () => 12,
        time: () => 0,
        play: () => {},
        pause: () => {},
        seek: () => {},
        add: () => {},
        paused: () => {},
        set: () => {},
        getChildren: () => [],
      },
    };

    const result = collectRuntimeTimelinePayload(defaultParams);
    const clip = result.clips.find((c) => c.id === "grid-overlay");
    expect(clip).toBeDefined();
    expect(clip?.start).toBe(0);
    expect(clip?.duration).toBe(12);
  });

  it("does not include persistent overlays by default", () => {
    const root = document.createElement("div");
    root.setAttribute("data-composition-id", "main");
    root.setAttribute("data-duration", "12");
    document.body.appendChild(root);

    const overlay = document.createElement("div");
    overlay.id = "grid-overlay";
    root.appendChild(overlay);

    (window as any).__timelines = {
      main: {
        duration: () => 12,
        time: () => 0,
        play: () => {},
        pause: () => {},
        seek: () => {},
        add: () => {},
        paused: () => {},
        set: () => {},
        getChildren: () => [],
      },
    };

    const result = collectRuntimeTimelinePayload(defaultParams);
    expect(result.clips.find((c) => c.id === "grid-overlay")).toBeUndefined();
  });

  it("does not include script/style elements as persistent overlays", () => {
    const root = document.createElement("div");
    root.setAttribute("data-composition-id", "main");
    root.setAttribute("data-duration", "10");
    document.body.appendChild(root);

    const script = document.createElement("script");
    script.id = "my-script";
    root.appendChild(script);

    (window as any).__timelines = {
      main: {
        duration: () => 10,
        time: () => 0,
        play: () => {},
        pause: () => {},
        seek: () => {},
        add: () => {},
        paused: () => {},
        set: () => {},
        getChildren: () => [],
      },
    };

    const result = collectRuntimeTimelinePayload(defaultParams);
    expect(result.clips.find((c) => c.id === "my-script")).toBeUndefined();
  });

  describe("root duration with no data-duration and a GSAP timeline past the voiceover", () => {
    function appendVoicedRoot(timelineSeconds: number) {
      const root = document.createElement("div");
      root.setAttribute("data-composition-id", "main");
      document.body.appendChild(root);
      const voiceover = document.createElement("audio");
      voiceover.id = "voiceover";
      voiceover.setAttribute("data-start", "0");
      voiceover.setAttribute("data-duration", "154.8");
      root.appendChild(voiceover);
      (window as TimelineTestWindow).__timelines = { main: { duration: () => timelineSeconds } };
    }

    it("reports the timeline when its animations simply end after the voiceover", () => {
      appendVoicedRoot(156);

      const result = collectRuntimeTimelinePayload(defaultParams);

      expect(result.durationSeconds).toBe(156);
      expect(result.durationInFrames).toBe(156 * 30);
    });

    it("reports the voiceover's window for an endless loop (GSAP repeat: -1), never Infinity", () => {
      appendVoicedRoot(1e10);

      const result = collectRuntimeTimelinePayload(defaultParams);

      expect(result.durationSeconds).toBe(154.8);
      expect(result.durationInFrames).toBe(Math.ceil(154.8 * 30));
    });
  });

  // Regression: mounted [data-hf-inner-root] nodes were emitted as deletable timeline clips.
  it("skips mounted data-hf-inner-root elements while keeping host and child clips", () => {
    document.body.innerHTML = `<div id="main" data-composition-id="main" data-start="0" data-duration="10">
      <div id="scene-1-host" data-composition-id="scene-1" data-composition-src="compositions/scene-1.html" data-start="0" data-duration="5">
        <div data-hf-inner-root="true" data-hf-id="hf-root-1" data-start="0" data-duration="5">
          <div id="title-1" data-start="0" data-duration="4">Hi</div>
        </div>
      </div>
      <div id="scene-2-host" data-composition-id="scene-2" data-composition-src="compositions/scene-2.html" data-start="5" data-duration="5">
        <div data-hf-inner-root="true" data-hf-id="hf-root-2" data-composition-id="scene-2">
          <div id="title-2" data-start="0" data-duration="4">Hi 2</div>
        </div>
      </div>
    </div>`;
    const result = collectRuntimeTimelinePayload(defaultParams);
    expect(result.clips.map((c) => c.id)).toEqual([
      "scene-1-host",
      "title-1",
      "scene-2-host",
      "title-2",
    ]);
  });

  // Regression: mismatched host/source composition IDs left the preserved root in timeline clips.
  it("skips a preserved sub-composition root under a differently named host", () => {
    document.body.innerHTML = `<div id="main" data-composition-id="main" data-start="0" data-duration="10">
      <div id="slot-host" data-composition-id="slot" data-composition-file="compositions/scene-1.html" data-start="0" data-duration="5">
        <div id="scene-root" data-composition-id="scene-1" data-width="1920" data-height="1080">
          <div id="title-1" data-start="0" data-duration="4">Hi</div>
        </div>
      </div>
      <div id="inline-host" data-composition-id="card" data-start="5" data-duration="5">
        <div id="card-root" data-composition-id="card-inner" data-width="1920" data-height="1080">
          <div id="title-2" data-start="0" data-duration="4">Card</div>
        </div>
      </div>
    </div>
    <template id="card-template"><div data-composition-id="card-inner"></div></template>`;
    const result = collectRuntimeTimelinePayload(defaultParams);
    expect(result.clips.map((c) => c.id)).toEqual([
      "slot-host",
      "title-1",
      "inline-host",
      "title-2",
    ]);
  });

  // fails without the fix: an anonymous external mount before an implicit root stole root selection.
  it("skips an anonymous external mount's inner root and selects the implicit page root", () => {
    document.body.innerHTML = `<div id="anon-host" data-composition-file="compositions/banner.html" data-start="0" data-duration="5">
      <div id="banner-root" data-composition-id="banner" data-start="0" data-duration="5"></div>
    </div>
    <div id="main" data-composition-id="main" data-start="0" data-duration="10">
      <div id="clip" data-start="0" data-duration="3">Clip</div>
    </div>`;
    const result = collectRuntimeTimelinePayload(defaultParams);
    expect(result.durationSeconds).toBe(10);
    expect(result.clips.map((c) => c.id)).toEqual(["anon-host", "clip"]);
  });
});

describe("runtimeElementWindow", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });

  // A root with no data-duration and a 2 s timeline under a 6 s video went black from 2 s.
  it("ends a nested scene with its timeline, but never the root", () => {
    document.body.innerHTML = `<div id="main" data-composition-id="main" data-start="0">
      <div id="scene" data-composition-id="scene" data-start="0"></div></div>`;
    const timelineRegistry = { main: { duration: () => 2 }, scene: { duration: () => 2 } };
    const options = { timelineRegistry, resolver: createRuntimeStartTimeResolver({}) };
    expect(runtimeElementWindow(document.getElementById("main")!, options)).toEqual({
      start: 0,
      end: Number.POSITIVE_INFINITY,
    });
    expect(runtimeElementWindow(document.getElementById("scene")!, options)).toEqual({
      start: 0,
      end: 2,
    });
  });
});

describe("isRuntimeElementVisibleAt", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });

  // fails without the fix: snapshot and preview read the authored seconds, so a title held across two clips whose
  // second start sits a hair past 100 s went blank at exactly 100 s, the frame render shows it on.
  it("puts a clip edge a hair off a frame on that frame for preview and snapshot, as render does", () => {
    document.body.innerHTML = `<div id="main" data-composition-id="main" data-start="0" data-duration="110">
      <div id="held" data-start="90" data-duration="10"></div>
      <div id="rest" data-start="100.00002" data-duration="10"></div></div>`;
    const shownAt = (currentTime: number) =>
      ["held", "rest"].filter((id) =>
        isRuntimeElementVisibleAt(document.getElementById(id)!, {
          currentTime,
          compositionDuration: 110,
          canonicalFps: 30,
          timelineRegistry: {},
          resolver: createRuntimeStartTimeResolver({}),
        }),
      );
    expect(shownAt(99.875)).toEqual(["held"]);
    expect(shownAt(100)).toEqual(["rest"]);
    expect(shownAt(100.125)).toEqual(["rest"]);
  });
});
