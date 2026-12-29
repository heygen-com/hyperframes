import { describe, it, expect, afterEach, beforeAll } from "vitest";
import { DEFAULT_IMAGE_TIMELINE_DURATION_SECONDS } from "@hyperframes/parsers/media-duration";
import { createRuntimeStartTimeResolver } from "./startResolver";

// jsdom doesn't provide CSS.escape — polyfill it
beforeAll(() => {
  if (typeof globalThis.CSS === "undefined") {
    (globalThis as any).CSS = {};
  }
  if (typeof CSS.escape !== "function") {
    CSS.escape = (value: string) => value.replace(/([^\w-])/g, "\\$1");
  }
});

describe("createRuntimeStartTimeResolver", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });

  describe("resolveStartForElement", () => {
    it("resolves absolute numeric data-start", () => {
      const el = document.createElement("div");
      el.setAttribute("data-start", "5");
      document.body.appendChild(el);
      const resolver = createRuntimeStartTimeResolver({});
      expect(resolver.resolveStartForElement(el)).toBe(5);
    });

    it("resolves zero start", () => {
      const el = document.createElement("div");
      el.setAttribute("data-start", "0");
      document.body.appendChild(el);
      const resolver = createRuntimeStartTimeResolver({});
      expect(resolver.resolveStartForElement(el)).toBe(0);
    });

    it("returns fallback when no data-start", () => {
      const el = document.createElement("div");
      document.body.appendChild(el);
      const resolver = createRuntimeStartTimeResolver({});
      expect(resolver.resolveStartForElement(el, 3)).toBe(3);
    });

    it("resolves reference to another element (after end)", () => {
      const a = document.createElement("div");
      a.id = "scene-1";
      a.setAttribute("data-start", "2");
      a.setAttribute("data-duration", "3");
      document.body.appendChild(a);

      const b = document.createElement("div");
      b.setAttribute("data-start", "scene-1");
      document.body.appendChild(b);

      const resolver = createRuntimeStartTimeResolver({});
      // scene-1 starts at 2, duration 3, so b starts at 2+3 = 5
      expect(resolver.resolveStartForElement(b)).toBe(5);
    });

    it("excludes chains timed from the root's end only while measuring that root", () => {
      document.body.innerHTML = `<div data-composition-id="main" data-duration="8">
        <div id="outro" data-start="main - 1" data-duration="2"></div>
        <div id="title" data-start="outro" data-duration="1"></div>
      </div>`;
      const root = document.body.firstElementChild;
      const title = document.getElementById("title")!;

      const playback = createRuntimeStartTimeResolver({});
      const measuring = createRuntimeStartTimeResolver({ durationRoot: root });
      expect(playback.resolveStartForElement(title)).toBe(9);
      expect(measuring.resolveStartForElement(title)).toBeNaN();
    });

    it.each(["id", "data-composition-id"])(
      "keeps mounted %s references available only to playback",
      (attr) => {
        document.body.innerHTML = `<div data-composition-id="main">
        <div data-composition-file="scene.html">
          <div ${attr}="intro" data-start="0" data-duration="8"></div>
        </div>
        <div id="title" data-start="intro + 1" data-duration="2"></div>
      </div>`;
        const title = document.getElementById("title")!;
        const playback = createRuntimeStartTimeResolver({});
        const measuring = createRuntimeStartTimeResolver({
          durationRoot: document.body.firstElementChild,
          includeReferenceTarget: (node) => !node.closest("[data-composition-file]"),
        });
        expect(playback.resolveStartForElement(title)).toBe(9);
        expect(measuring.resolveStartForElement(title, 0)).toBe(0);
      },
    );

    it("uses loaded video length for playback only when a title follows the video", () => {
      document.body.innerHTML = `<div data-composition-id="main" data-duration="10">
        <video id="v" data-start="0"></video>
        <div id="title" data-start="v + 1" data-duration="3"></div>
      </div>`;
      const video = document.querySelector("video")!;
      const title = document.getElementById("title")!;
      Object.defineProperty(video, "duration", { value: 4 });
      const playback = createRuntimeStartTimeResolver({});
      const measuring = createRuntimeStartTimeResolver({
        durationRoot: document.body.firstElementChild,
      });
      expect(playback.resolveDurationForElement(video)).toBe(4);
      expect(playback.resolveStartForElement(title)).toBe(5);
      expect(measuring.resolveDurationForElement(video)).toBeNull();
      expect(measuring.resolveStartForElement(title)).toBeNaN();
    });

    it("bounds missing references by the nested scene only while measuring the root", () => {
      document.body.innerHTML = `<div data-composition-id="main" data-duration="2">
        <div data-composition-id="scene" data-start="5" data-duration="3">
          <div id="title" data-start="deleted" data-duration="6"></div>
        </div>
      </div>`;
      const title = document.getElementById("title")!;
      const measuring = createRuntimeStartTimeResolver({
        durationRoot: document.body.firstElementChild,
      });
      expect(measuring.resolvePlaybackStartForElement(title)).toBe(5);
      expect(measuring.resolveHostSlotsForElement(title)).toEqual([{ start: 5, end: 8 }]);
      expect(createRuntimeStartTimeResolver({}).resolveHostSlotsForElement(title)).toEqual([]);
    });

    it("resolves reference with positive offset", () => {
      const a = document.createElement("div");
      a.id = "intro";
      a.setAttribute("data-start", "0");
      a.setAttribute("data-duration", "5");
      document.body.appendChild(a);

      const b = document.createElement("div");
      b.setAttribute("data-start", "intro + 2");
      document.body.appendChild(b);

      const resolver = createRuntimeStartTimeResolver({});
      // intro ends at 5, offset +2 → 7
      expect(resolver.resolveStartForElement(b)).toBe(7);
    });

    it("resolves reference with negative offset", () => {
      const a = document.createElement("div");
      a.id = "scene-a";
      a.setAttribute("data-start", "0");
      a.setAttribute("data-duration", "10");
      document.body.appendChild(a);

      const b = document.createElement("div");
      b.setAttribute("data-start", "scene-a - 3");
      document.body.appendChild(b);

      const resolver = createRuntimeStartTimeResolver({});
      // scene-a ends at 10, offset -3 → 7
      expect(resolver.resolveStartForElement(b)).toBe(7);
    });

    it("clamps resolved start to 0", () => {
      const a = document.createElement("div");
      a.id = "clip";
      a.setAttribute("data-start", "1");
      a.setAttribute("data-duration", "2");
      document.body.appendChild(a);

      const b = document.createElement("div");
      b.setAttribute("data-start", "clip - 100");
      document.body.appendChild(b);

      const resolver = createRuntimeStartTimeResolver({});
      expect(resolver.resolveStartForElement(b)).toBe(0);
    });

    it("handles circular references gracefully", () => {
      const a = document.createElement("div");
      a.id = "a";
      a.setAttribute("data-start", "b");
      document.body.appendChild(a);

      const b = document.createElement("div");
      b.id = "b";
      b.setAttribute("data-start", "a");
      document.body.appendChild(b);

      const resolver = createRuntimeStartTimeResolver({});
      // Should not infinite loop — returns fallback
      expect(resolver.resolveStartForElement(a)).toBeGreaterThanOrEqual(0);
      expect(resolver.resolveStartForElement(b)).toBeGreaterThanOrEqual(0);
    });

    it("uses data-composition-id selector for lookup", () => {
      const comp = document.createElement("div");
      comp.setAttribute("data-composition-id", "hero");
      comp.setAttribute("data-start", "0");
      comp.setAttribute("data-duration", "5");
      document.body.appendChild(comp);

      const after = document.createElement("div");
      after.setAttribute("data-start", "hero");
      document.body.appendChild(after);

      const resolver = createRuntimeStartTimeResolver({});
      expect(resolver.resolveStartForElement(after)).toBe(5);
    });

    it("uses preserved authored duration when live composition duration was sanitized", () => {
      const slide1 = document.createElement("div");
      slide1.id = "slide-1";
      slide1.setAttribute("data-composition-id", "slide-1");
      slide1.setAttribute("data-start", "0");
      slide1.setAttribute("data-hf-authored-duration", "14");
      document.body.appendChild(slide1);

      const slide2 = document.createElement("div");
      slide2.id = "slide-2";
      slide2.setAttribute("data-start", "slide-1");
      slide2.setAttribute("data-hf-authored-duration", "12");
      document.body.appendChild(slide2);

      const slide3 = document.createElement("div");
      slide3.setAttribute("data-start", "slide-2");
      document.body.appendChild(slide3);

      const resolver = createRuntimeStartTimeResolver({ includeAuthoredTimingAttrs: true });
      expect(resolver.resolveStartForElement(slide2)).toBe(14);
      expect(resolver.resolveStartForElement(slide3)).toBe(26);
    });

    it("adds composition host offset for nested absolute starts", () => {
      const host = document.createElement("div");
      host.id = "slide-5";
      host.setAttribute("data-composition-id", "slide-video-agent");
      host.setAttribute("data-start", "54");
      host.setAttribute("data-duration", "45");
      document.body.appendChild(host);

      const innerRoot = document.createElement("div");
      innerRoot.setAttribute("data-composition-id", "slide-video-agent");
      host.appendChild(innerRoot);

      const video = document.createElement("video");
      video.setAttribute("data-start", "0");
      innerRoot.appendChild(video);

      const resolver = createRuntimeStartTimeResolver({});
      expect(resolver.resolveStartForElement(video)).toBe(54);
    });

    it("walks up to the host's data-start when the inner root has none (host has its own data-composition-id)", () => {
      const host = document.createElement("div");
      host.setAttribute("data-composition-id", "montage");
      host.setAttribute("data-start", "10");
      document.body.appendChild(host);

      const innerRoot = document.createElement("div");
      innerRoot.setAttribute("data-composition-id", "scene-10");
      host.appendChild(innerRoot);

      const resolver = createRuntimeStartTimeResolver({});
      expect(resolver.resolveStartForElement(innerRoot)).toBe(10);
    });

    it("walks up to the host's data-start via data-composition-file (anonymous host, post-inlining)", () => {
      // A host mounted via data-composition-src with no data-composition-id of
      // its own. After inlining, data-composition-src is stripped and replaced
      // with data-composition-file, and the composition's own id is restored
      // onto the wrapper (which has no data-start of its own).
      const host = document.createElement("div");
      host.setAttribute("data-composition-file", "compositions/reveal1.html");
      host.setAttribute("data-start", "4.619");
      document.body.appendChild(host);

      const wrapper = document.createElement("div");
      wrapper.setAttribute("data-composition-id", "reveal1");
      wrapper.setAttribute("data-hf-inner-root", "true");
      host.appendChild(wrapper);

      const resolver = createRuntimeStartTimeResolver({});
      expect(resolver.resolveStartForElement(wrapper)).toBe(4.619);
    });

    describe.each([
      ['data-composition-src="child.html"'],
      ['data-composition-id="host"'],
      ['data-composition-file="compositions/child.html"'],
    ])("an inner root under a %s host", (marker) => {
      it.each([0, 1, 2])("takes the host's start through %i neutral wrappers", (wrappers) => {
        const open = "<section>".repeat(wrappers);
        const close = "</section>".repeat(wrappers);
        document.body.innerHTML = `
          <div data-composition-id="root" data-start="0">
            <div ${marker} data-start="5">
              ${open}<div id="inner" data-composition-id="child"></div>${close}
            </div>
          </div>`;
        const inner = document.getElementById("inner")!;
        expect(createRuntimeStartTimeResolver({}).resolveStartForElement(inner)).toBe(5);
      });
    });

    it("takes the nearest host, not an outer one, across a wrapper", () => {
      document.body.innerHTML = `
        <div data-composition-src="outer.html" data-start="2">
          <div data-composition-id="outer">
            <div data-composition-src="inner.html" data-start="3">
              <canvas><div id="inner" data-composition-id="inner"></div></canvas>
            </div>
          </div>
        </div>`;
      const inner = document.getElementById("inner")!;
      // The inner host's 3 s is local to the outer composition, which starts at 2 s.
      expect(createRuntimeStartTimeResolver({}).resolveStartForElement(inner)).toBe(5);
    });

    it("takes a timed wrapper's start over its host's", () => {
      document.body.innerHTML = `
        <div data-composition-id="root" data-start="0">
          <div data-composition-id="scene" data-start="5">
            <section data-start="2"><div id="inner" data-composition-id="child"></div></section>
          </div>
        </div>`;
      const inner = document.getElementById("inner")!;
      // The wrapper shows the inner composition from 2 s into the scene; its clock starts then.
      expect(createRuntimeStartTimeResolver({}).resolveStartForElement(inner)).toBe(7);
    });

    it("keeps nested references in the host composition timeline", () => {
      const host = document.createElement("div");
      host.id = "slide-5";
      host.setAttribute("data-composition-id", "slide-video-agent");
      host.setAttribute("data-start", "54");
      host.setAttribute("data-duration", "45");
      document.body.appendChild(host);

      const innerRoot = document.createElement("div");
      innerRoot.setAttribute("data-composition-id", "slide-video-agent");
      host.appendChild(innerRoot);

      const firstClip = document.createElement("div");
      firstClip.id = "bullet-reveal";
      firstClip.setAttribute("data-start", "1");
      firstClip.setAttribute("data-duration", "2");
      innerRoot.appendChild(firstClip);

      const secondClip = document.createElement("div");
      secondClip.setAttribute("data-start", "bullet-reveal + 1");
      innerRoot.appendChild(secondClip);

      const resolver = createRuntimeStartTimeResolver({});
      expect(resolver.resolveStartForElement(firstClip)).toBe(55);
      expect(resolver.resolveStartForElement(secondClip)).toBe(58);
    });

    it("adds the nearest composition root start for nested absolute media in inlined compositions", () => {
      const root = document.createElement("div");
      root.setAttribute("data-composition-id", "main");
      document.body.appendChild(root);

      const slide1 = document.createElement("div");
      slide1.id = "slide-1";
      slide1.setAttribute("data-composition-id", "slide-core-conviction");
      slide1.setAttribute("data-start", "0");
      slide1.setAttribute("data-hf-authored-duration", "14");
      root.appendChild(slide1);

      const slide2 = document.createElement("div");
      slide2.id = "slide-2";
      slide2.setAttribute("data-composition-id", "slide-avatar-v");
      slide2.setAttribute("data-start", "slide-1");
      slide2.setAttribute("data-hf-authored-duration", "12");
      root.appendChild(slide2);

      const slide3 = document.createElement("div");
      slide3.id = "slide-3";
      slide3.setAttribute("data-composition-id", "slide-translation");
      slide3.setAttribute("data-start", "slide-2");
      slide3.setAttribute("data-hf-authored-duration", "16");
      root.appendChild(slide3);

      const video = document.createElement("video");
      video.setAttribute("data-start", "0");
      slide3.appendChild(video);

      const resolver = createRuntimeStartTimeResolver({ includeAuthoredTimingAttrs: true });
      expect(resolver.resolveStartForElement(slide2)).toBe(14);
      expect(resolver.resolveStartForElement(slide3)).toBe(26);
      expect(resolver.resolveStartForElement(video)).toBe(26);
    });

    it("resolves a reference inside the referencing clip's own composition", () => {
      const mount = (hostId: string, start: string) => {
        const host = document.createElement("div");
        host.id = hostId;
        host.setAttribute("data-composition-id", "card");
        host.setAttribute("data-start", start);
        host.setAttribute("data-duration", "2");
        document.body.appendChild(host);

        const first = document.createElement("div");
        first.id = "first";
        first.setAttribute("data-start", "0");
        first.setAttribute("data-duration", "1");
        host.appendChild(first);

        const second = document.createElement("div");
        second.setAttribute("data-start", "first");
        second.setAttribute("data-duration", "1");
        host.appendChild(second);
        return second;
      };
      const secondInA = mount("card-a", "0");
      const secondInB = mount("card-b", "2");

      const resolver = createRuntimeStartTimeResolver({});
      expect(resolver.resolveStartForElement(secondInA)).toBe(1);
      expect(resolver.resolveStartForElement(secondInB)).toBe(3);
    });

    it("returns fallback when reference target not found", () => {
      const el = document.createElement("div");
      el.setAttribute("data-start", "nonexistent");
      document.body.appendChild(el);

      const resolver = createRuntimeStartTimeResolver({});
      expect(resolver.resolveStartForElement(el, 0)).toBe(0);
    });

    it("caches resolved values (second call is same result)", () => {
      const el = document.createElement("div");
      el.setAttribute("data-start", "3.5");
      document.body.appendChild(el);

      const resolver = createRuntimeStartTimeResolver({});
      const first = resolver.resolveStartForElement(el);
      const second = resolver.resolveStartForElement(el);
      expect(first).toBe(second);
      expect(first).toBe(3.5);
    });

    it("resolves explicit data-start with caller fallbacks inside a start-less composition root", () => {
      document.body.innerHTML =
        '<div id="root" data-composition-id="main" data-duration="5">' +
        '<div id="clip" data-start="2" data-duration="3"></div></div>';
      const root = document.getElementById("root")!;
      const clip = document.getElementById("clip")!;

      const resolver = createRuntimeStartTimeResolver({});
      expect(resolver.resolveStartForElement(root, Number.NaN)).toBeNaN();
      expect(resolver.resolveHostStartForElement(clip)).toBe(0);
      expect(resolver.resolveStartForElement(clip, Number.NaN)).toBe(2);
      expect(resolver.resolveStartForElement(clip, 3)).toBe(2);
    });

    it("does not cache a caller fallback on unresolved or inherited-host elements", () => {
      document.body.innerHTML =
        '<div id="plain"></div>' +
        '<div id="dangling" data-start="missing"></div>' +
        '<div data-composition-src="child.html"><div id="inner" data-composition-id="child"></div></div>';
      const plain = document.getElementById("plain")!;
      const dangling = document.getElementById("dangling")!;
      const inner = document.getElementById("inner")!;

      const resolver = createRuntimeStartTimeResolver({});
      expect(resolver.resolveStartForElement(plain, 0)).toBe(0);
      expect(resolver.resolveStartForElement(plain, 3)).toBe(3);
      expect(resolver.resolveStartForElement(plain, Number.NaN)).toBeNaN();

      expect(resolver.resolveStartForElement(dangling, 0)).toBe(0);
      expect(resolver.resolveStartForElement(dangling, 4)).toBe(4);
      expect(resolver.resolveStartForElement(dangling, Number.NaN)).toBeNaN();

      expect(resolver.resolveStartForElement(inner, 0)).toBe(0);
      expect(resolver.resolveStartForElement(inner, 3)).toBe(3);
      expect(resolver.resolveStartForElement(inner, Number.NaN)).toBeNaN();
    });

    it("keeps sub-composition media start and end-derived duration consistent in either lookup order", () => {
      const mount = () => {
        document.body.innerHTML =
          '<div data-composition-id="main" data-start="0">' +
          '<div data-composition-id="scene-local" data-start="5">' +
          '<audio id="local" data-end="2"></audio>' +
          '<div id="after-local" data-start="local"></div>' +
          '<video id="global" data-start="7" data-end="10" data-hf-media-start-basis="global"></video>' +
          '<div id="after-global" data-start="global"></div>' +
          '<div id="lead" data-start="0" data-duration="2"></div>' +
          '<audio id="global-ref" data-start="lead" data-end="10" data-hf-media-start-basis=" Global "></audio>' +
          '<div id="after-global-ref" data-start="global-ref"></div>' +
          "</div>" +
          '<div data-composition-id="scene-inpoint" data-start="2" data-playback-start="5">' +
          '<audio id="inpoint" data-end="6"></audio>' +
          "</div></div>";
        return {
          local: document.getElementById("local")!,
          afterLocal: document.getElementById("after-local")!,
          global: document.getElementById("global")!,
          afterGlobal: document.getElementById("after-global")!,
          globalRef: document.getElementById("global-ref")!,
          afterGlobalRef: document.getElementById("after-global-ref")!,
          inpoint: document.getElementById("inpoint")!,
        };
      };

      const durationFirst = createRuntimeStartTimeResolver({});
      const first = mount();
      expect(durationFirst.resolveDurationForElement(first.local)).toBe(2);
      expect(durationFirst.resolveMediaStartForElement(first.local)).toBe(5);
      expect(durationFirst.resolveStartForElement(first.afterLocal)).toBe(7);
      expect(durationFirst.resolveDurationForElement(first.global)).toBe(3);
      expect(durationFirst.resolveMediaStartForElement(first.global)).toBe(7);
      expect(durationFirst.resolveStartForElement(first.afterGlobal)).toBe(10);
      expect(durationFirst.resolveDurationForElement(first.globalRef)).toBe(3);
      expect(durationFirst.resolveMediaStartForElement(first.globalRef)).toBe(7);
      expect(durationFirst.resolveStartForElement(first.afterGlobalRef)).toBe(10);
      expect(durationFirst.resolveDurationForElement(first.inpoint)).toBe(6);
      expect(durationFirst.resolveMediaStartForElement(first.inpoint)).toBe(-3);

      const startFirst = createRuntimeStartTimeResolver({});
      const second = mount();
      expect(startFirst.resolveMediaStartForElement(second.local)).toBe(5);
      expect(startFirst.resolveDurationForElement(second.local)).toBe(2);
      expect(startFirst.resolveStartForElement(second.afterLocal)).toBe(7);
      expect(startFirst.resolveMediaStartForElement(second.global)).toBe(7);
      expect(startFirst.resolveDurationForElement(second.global)).toBe(3);
      expect(startFirst.resolveStartForElement(second.afterGlobal)).toBe(10);
      expect(startFirst.resolveMediaStartForElement(second.globalRef)).toBe(7);
      expect(startFirst.resolveDurationForElement(second.globalRef)).toBe(3);
      expect(startFirst.resolveStartForElement(second.afterGlobalRef)).toBe(10);
      expect(startFirst.resolveMediaStartForElement(second.inpoint)).toBe(-3);
      expect(startFirst.resolveDurationForElement(second.inpoint)).toBe(6);
    });

    it("aligns relative references to start-less nested targets with timeline placement in either order", () => {
      const mount = () => {
        document.body.innerHTML =
          '<div data-composition-id="main" data-start="0">' +
          '<div data-composition-id="scene" data-start="5">' +
          '<video id="first" data-duration="3"></video>' +
          '<div id="after-video" data-start="first"></div>' +
          '<img id="end-photo" data-end="9" />' +
          '<div id="after-end-photo" data-start="end-photo"></div>' +
          '<div id="end-box" data-end="9"></div>' +
          '<div id="after-end-box" data-start="end-box"></div>' +
          "</div>" +
          '<div data-composition-id="inpoint-scene" data-start="5" data-duration="10" data-playback-start="1">' +
          '<img id="photo" data-duration="3" />' +
          '<div id="after-photo" data-start="photo"></div>' +
          "</div></div>";
        return {
          first: document.getElementById("first")!,
          afterVideo: document.getElementById("after-video")!,
          endPhoto: document.getElementById("end-photo")!,
          afterEndPhoto: document.getElementById("after-end-photo")!,
          endBox: document.getElementById("end-box")!,
          afterEndBox: document.getElementById("after-end-box")!,
          photo: document.getElementById("photo")!,
          afterPhoto: document.getElementById("after-photo")!,
        };
      };

      const dependentFirst = createRuntimeStartTimeResolver({});
      const domA = mount();
      expect(dependentFirst.resolveStartForElement(domA.afterVideo)).toBe(8);
      expect(dependentFirst.resolveMediaStartForElement(domA.first)).toBe(5);
      expect(dependentFirst.resolveStartForElement(domA.afterEndPhoto)).toBe(9);
      expect(dependentFirst.resolveDurationForElement(domA.endPhoto)).toBe(4);
      expect(dependentFirst.resolveStartForElement(domA.afterEndBox)).toBe(9);
      expect(dependentFirst.resolveDurationForElement(domA.endBox)).toBe(4);
      expect(dependentFirst.resolveStartForElement(domA.afterPhoto)).toBe(8);

      const targetFirst = createRuntimeStartTimeResolver({});
      const domB = mount();
      expect(targetFirst.resolveMediaStartForElement(domB.first)).toBe(5);
      expect(targetFirst.resolveStartForElement(domB.afterVideo)).toBe(8);
      expect(targetFirst.resolveStartForElement(domB.endPhoto, 5)).toBe(5);
      expect(targetFirst.resolveDurationForElement(domB.endPhoto)).toBe(4);
      expect(targetFirst.resolveStartForElement(domB.afterEndPhoto)).toBe(9);
      expect(targetFirst.resolveStartForElement(domB.endBox, 5)).toBe(5);
      expect(targetFirst.resolveDurationForElement(domB.endBox)).toBe(4);
      expect(targetFirst.resolveStartForElement(domB.afterEndBox)).toBe(9);
      expect(targetFirst.resolveStartForElement(domB.photo, 5)).toBe(5);
      expect(targetFirst.resolveStartForElement(domB.afterPhoto)).toBe(8);
    });

    it("does not subtract a media element's own in-point as its enclosing host offset", () => {
      document.body.innerHTML =
        '<video id="self-host" data-composition-id="clip" data-start="1" data-media-start="4"></video>';
      const el = document.getElementById("self-host")!;
      const resolver = createRuntimeStartTimeResolver({});
      expect(resolver.resolveMediaStartForElement(el)).toBe(1);
    });
  });

  describe("resolveDurationForElement", () => {
    it("resolves explicit data-duration", () => {
      const el = document.createElement("div");
      el.setAttribute("data-duration", "7");
      document.body.appendChild(el);

      const resolver = createRuntimeStartTimeResolver({});
      expect(resolver.resolveDurationForElement(el)).toBe(7);
    });

    it("resolves from data-end minus start", () => {
      const el = document.createElement("div");
      el.setAttribute("data-start", "2");
      el.setAttribute("data-end", "8");
      document.body.appendChild(el);

      const resolver = createRuntimeStartTimeResolver({});
      expect(resolver.resolveDurationForElement(el)).toBe(6);
    });

    it.each([["data-start"], ["data-track-index"]])(
      "gives an img with only %s the dropped-image default",
      (attr) => {
        const el = document.createElement("img");
        el.setAttribute(attr, "1");
        document.body.appendChild(el);
        const resolver = createRuntimeStartTimeResolver({});
        expect(resolver.resolveDurationForElement(el)).toBe(
          DEFAULT_IMAGE_TIMELINE_DURATION_SECONDS,
        );
      },
    );

    it("leaves a bare img with no length", () => {
      const el = document.createElement("img");
      document.body.appendChild(el);
      const resolver = createRuntimeStartTimeResolver({});
      expect(resolver.resolveDurationForElement(el)).toBeNull();
    });

    it("returns null when no duration info available", () => {
      const el = document.createElement("div");
      document.body.appendChild(el);

      const resolver = createRuntimeStartTimeResolver({});
      expect(resolver.resolveDurationForElement(el)).toBeNull();
    });

    it("resolves from timeline registry for compositions", () => {
      const el = document.createElement("div");
      el.setAttribute("data-composition-id", "comp-1");
      document.body.appendChild(el);

      const mockTimeline = {
        duration: () => 12,
        time: () => 0,
        play: () => {},
        pause: () => {},
        seek: () => {},
        add: () => {},
        paused: () => {},
        set: () => {},
      };
      const resolver = createRuntimeStartTimeResolver({
        timelineRegistry: { "comp-1": mockTimeline as any },
      });
      expect(resolver.resolveDurationForElement(el)).toBe(12);
    });

    it("prefers data-duration over timeline registry", () => {
      const el = document.createElement("div");
      el.setAttribute("data-composition-id", "comp-1");
      el.setAttribute("data-duration", "5");
      document.body.appendChild(el);

      const mockTimeline = {
        duration: () => 12,
        time: () => 0,
        play: () => {},
        pause: () => {},
        seek: () => {},
        add: () => {},
        paused: () => {},
        set: () => {},
      };
      const resolver = createRuntimeStartTimeResolver({
        timelineRegistry: { "comp-1": mockTimeline as any },
      });
      expect(resolver.resolveDurationForElement(el)).toBe(5);
    });

    it("resolves preserved authored duration when runtime stripped the public attr", () => {
      const el = document.createElement("div");
      el.setAttribute("data-composition-id", "comp-1");
      el.setAttribute("data-hf-authored-duration", "9");
      document.body.appendChild(el);

      const resolver = createRuntimeStartTimeResolver({ includeAuthoredTimingAttrs: true });
      expect(resolver.resolveDurationForElement(el)).toBe(9);
    });

    it("ignores preserved authored duration by default", () => {
      const el = document.createElement("div");
      el.setAttribute("data-composition-id", "comp-1");
      el.setAttribute("data-hf-authored-duration", "9");
      document.body.appendChild(el);

      const resolver = createRuntimeStartTimeResolver({});
      expect(resolver.resolveDurationForElement(el)).toBeNull();
    });

    it("caches duration results", () => {
      const el = document.createElement("div");
      el.setAttribute("data-duration", "4");
      document.body.appendChild(el);

      const resolver = createRuntimeStartTimeResolver({});
      const first = resolver.resolveDurationForElement(el);
      const second = resolver.resolveDurationForElement(el);
      expect(first).toBe(second);
    });
  });
});

describe("documentRef", () => {
  it("resolves references against a supplied document instead of the global one", () => {
    const doc = document.implementation.createHTMLDocument("t");
    const intro = doc.createElement("div");
    intro.id = "intro";
    intro.setAttribute("data-start", "0");
    intro.setAttribute("data-duration", "4");
    doc.body.appendChild(intro);
    const outro = doc.createElement("div");
    outro.setAttribute("data-start", "intro + 2");
    doc.body.appendChild(outro);

    const resolver = createRuntimeStartTimeResolver({ documentRef: doc });
    // intro ends at 0 + 4; outro starts 2s after → 6.
    expect(resolver.resolveStartForElement(outro)).toBe(6);
  });

  it("resolves a composition reference without the browser CSS namespace", () => {
    const doc = document.implementation.createHTMLDocument("t");
    doc.body.innerHTML =
      '<div data-composition-id="intro" data-start="1" data-duration="4"></div>' +
      '<div id="outro" data-start="intro + 2"></div>';
    const css = globalThis.CSS;
    Reflect.deleteProperty(globalThis, "CSS");
    try {
      const resolver = createRuntimeStartTimeResolver({ documentRef: doc });
      expect(resolver.resolveStartForElement(doc.getElementById("outro")!)).toBe(7);
    } finally {
      globalThis.CSS = css;
    }
  });

  it("defaults to the global document when documentRef is omitted", () => {
    const el = document.createElement("div");
    el.id = "ref-a";
    el.setAttribute("data-start", "0");
    el.setAttribute("data-duration", "2");
    document.body.appendChild(el);
    const dependent = document.createElement("div");
    dependent.setAttribute("data-start", "ref-a");
    document.body.appendChild(dependent);

    const resolver = createRuntimeStartTimeResolver({});
    expect(resolver.resolveStartForElement(dependent)).toBe(2);
  });
});

describe("a host's in-point", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("shifts what a host holds by the host's in-point, through nested hosts", () => {
    document.body.innerHTML =
      `<div data-composition-id="main">` +
      `<div id="half" data-composition-id="scene" data-start="5" data-duration="4" data-playback-start="5">` +
      `<video id="v2" data-start="4"></video><video id="v3" data-start="8"></video></div>` +
      `<div data-composition-id="early" data-start="2" data-duration="4" data-playback-start="5">` +
      `<video id="legacy" data-start="3" data-hf-media-start-basis="global"></video></div>` +
      `<div data-composition-id="outer" data-start="5" data-duration="10" data-playback-start="1">` +
      `<div id="inner" data-composition-id="inner" data-start="2" data-duration="5">` +
      `<video id="deep" data-start="0"></video></div></div></div>`;
    const resolver = createRuntimeStartTimeResolver({});
    const media = (id: string) =>
      resolver.resolveMediaStartForElement(document.getElementById(id)!);

    // The half starts at 5 with in-point 5: local t plays at 5 + t - 5.
    expect([media("v2"), media("v3")]).toEqual([4, 8]);
    expect(resolver.resolveHostStartForElement(document.getElementById("v2")!)).toBe(0);
    // Root-time media keeps its authored time, even where the in-point puts local 0 before 0.
    expect(media("legacy")).toBe(3);
    // Outer at 5 with in-point 1 puts the inner host at 5 - 1 + 2 = 6.
    expect(resolver.resolveStartForElement(document.getElementById("inner")!)).toBe(6);
    expect(media("deep")).toBe(6);
  });

  it("places a relative start where the same local time written as a number lands", () => {
    // A host at 0 with in-point 5 puts local 0 at -5.
    document.body.innerHTML =
      `<div data-composition-id="main"><div data-composition-id="half" data-start="0" data-duration="7" data-playback-start="5">` +
      `<div id="x" data-start="0" data-duration="1"></div>` +
      `<video id="relative" data-start="x + 3"></video><video id="numeric" data-start="4"></video></div></div>`;
    const resolver = createRuntimeStartTimeResolver({});
    const media = (id: string) =>
      resolver.resolveMediaStartForElement(document.getElementById(id)!);

    expect([media("relative"), media("numeric")]).toEqual([-1, -1]);
  });
});
