import { afterEach, describe, expect, it, vi } from "vitest";
import { CLIP_HIDDEN_ATTR } from "@hyperframes/core/runtime/clip-reveal";
import {
  cornersOnScreen,
  installPageSideCompositor,
  isPageSideCompositingSupported,
  PAGE_COMPOSITOR_BUILD_CANARY,
  PAGE_COMPOSITOR_CANVAS_ID,
} from "./engineModePageComposite.js";

type Form = "layoutsubtree" | "drawable";

// The canvas members core's html-in-canvas check reads, per form.
const FORM_MEMBERS: Record<Form, object> = {
  layoutsubtree: { requestPaint: () => undefined, layoutSubtree: true },
  drawable: { requestPaint: () => undefined, updateElementGeometry: () => undefined },
};

function stubBrowser(win: Record<string, unknown>, doc: Record<string, unknown>): void {
  win.CanvasRenderingContext2D = { prototype: { drawElementImage: () => undefined } };
  win.document = doc;
  vi.stubGlobal("window", win);
  vi.stubGlobal("document", doc);
  vi.stubGlobal("getComputedStyle", () => ({ visibility: "visible", overflowX: "visible" }));
}

describe("isPageSideCompositingSupported", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("returns false outside the browser (no window)", () => {
    vi.stubGlobal("window", undefined);
    expect(isPageSideCompositingSupported()).toBe(false);
  });

  it("returns false outside the browser (no document)", () => {
    vi.stubGlobal("window", {});
    vi.stubGlobal("document", undefined);
    expect(isPageSideCompositingSupported()).toBe(false);
  });

  const webGlCanvas = (form: Form) => ({
    ...FORM_MEMBERS[form],
    getContext: (type: string) =>
      type === "webgl" ? { getExtension: () => ({ loseContext: () => undefined }) } : null,
  });

  it.each(["layoutsubtree", "drawable"] as const)(
    "returns true when html-in-canvas (%s form) and WebGL are both available",
    (form) => {
      stubBrowser({}, { createElement: () => webGlCanvas(form) });
      expect(isPageSideCompositingSupported()).toBe(true);
    },
  );

  it("returns false when drawElementImage is missing", () => {
    stubBrowser({}, { createElement: () => webGlCanvas("drawable") });
    (window as unknown as Record<string, unknown>).CanvasRenderingContext2D = { prototype: {} };
    expect(isPageSideCompositingSupported()).toBe(false);
  });

  it("returns false when WebGL is unavailable", () => {
    stubBrowser(
      {},
      { createElement: () => ({ ...FORM_MEMBERS.drawable, getContext: () => null }) },
    );
    expect(isPageSideCompositingSupported()).toBe(false);
  });
});

// A WebGL context whose every call succeeds.
function fakeWebGl(): object {
  return new Proxy(
    {},
    {
      get: (_target, key) => {
        if (key === "getShaderParameter" || key === "getProgramParameter") return () => true;
        if (key === "getExtension") return () => ({ loseContext: () => undefined });
        return () => ({});
      },
    },
  );
}

describe("page-side compositor seek", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  class FakeScene {
    style = { visibility: "hidden" };
    constructor(private readonly attrs: Record<string, string>) {}
    getAttribute(name: string) {
      return this.attrs[name] ?? null;
    }
  }

  // A browser with drawElementImage and a WebGL context whose every call succeeds.
  function installWithHiddenScenes(
    timing: Record<string, readonly [start: string, duration: string]>,
  ) {
    const gl = fakeWebGl();
    const canvas = () => ({
      style: {},
      width: 0,
      height: 0,
      ...FORM_MEMBERS.layoutsubtree,
      firstChild: null,
      setAttribute: () => undefined,
      remove: () => undefined,
      getContext: (type: string) => (type === "2d" ? { drawElementImage: () => undefined } : gl),
    });
    const scenes = new Map(
      Object.entries(timing).map(([id, [start, duration]]) => [
        id,
        new FakeScene({ "data-start": start, "data-duration": duration }),
      ]),
    );
    let startPolling: (() => void) | undefined;
    const hf = { seek: vi.fn() };
    vi.stubGlobal("HTMLElement", FakeScene);
    stubBrowser(
      {
        __hf: hf,
        setInterval: (poll: () => void) => {
          startPolling = poll;
          return 1;
        },
        clearInterval: () => undefined,
      },
      {
        createElement: canvas,
        getElementById: (id: string) => scenes.get(id) ?? null,
        body: { appendChild: () => undefined },
      },
    );
    const installed = installPageSideCompositor({
      scenes: ["s4", "s5"],
      transitions: [{ time: 4.4, duration: 0.8, shader: "domain-warp" }],
      bgColor: "#000",
      accentColors: { accent: [1, 1, 1], dark: [0, 0, 0], bright: [1, 1, 1] },
      width: 1920,
      height: 1080,
      defaultDuration: 0.8,
    });
    startPolling?.();
    return { installed, hf, scenes };
  }

  // s4 runs 2.8 to 4.8 s, s5 4.4 to 8.0 s; a plain scene plays before and after them.
  const film = { s4: ["2.8", "2"], s5: ["4.4", "3.6"] } as const;

  it("leaves the runtime's hide on a shader scene before its window", () => {
    const { installed, hf, scenes } = installWithHiddenScenes(film);
    expect(installed).toBe(true);
    hf.seek(2.4);
    expect(scenes.get("s4")?.style.visibility).toBe("hidden");
  });

  it("leaves the runtime's hide on the last shader scene after its window", () => {
    const { hf, scenes } = installWithHiddenScenes(film);
    hf.seek(8.8);
    expect(scenes.get("s5")?.style.visibility).toBe("hidden");
  });
});

// The transparent inset case: 640x360 #main holding scenes inset 90px 160px, as in the
// page-side-shader-compositor-render-compat fixture with a transparent page.
describe("page-side compositor scene copies", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  // CSS animations the stylesheet gives an element ("::before glow" runs on its pseudo-element),
  // and the live times of those still running.
  const CSS_ANIMATIONS: Record<string, string[]> = {
    stage: ["pulse", "intro", "::before glow", "::before pulse"],
    scene: ["pulse"],
  };
  const LIVE_TIMES: Record<string, Record<string, number>> = {
    stage: { pulse: 400, "::before glow": 250, "::before pulse": 150 },
    scene: { pulse: 900 },
  };

  class FakeAnimation {
    currentTime: number | null = 0;
    state = "running";
    readonly animationName: string;
    readonly effect: { target: FakeEl; pseudoElement: string | null };
    constructor(spec: string, target: FakeEl) {
      const [pseudo, name] = spec.includes(" ") ? spec.split(" ") : [null, spec];
      this.animationName = name!;
      this.effect = { target, pseudoElement: pseudo ?? null };
    }
    pause() {
      this.state = "paused";
    }
    cancel() {
      this.state = "cancelled";
    }
  }

  class FakeEl {
    style: Record<string, string> = Object.defineProperty({}, "setProperty", {
      value(this: Record<string, string>, name: string, value: string) {
        this[name] = value;
      },
    });
    attributes = new Set<string>();
    children: FakeEl[] = [];
    parentElement: FakeEl | null = null;
    animations: FakeAnimation[] = [];
    constructor(
      readonly id: string,
      readonly copyOf: FakeEl | null = null,
    ) {}
    getAttribute() {
      return null;
    }
    closest() {
      return this.hasAttribute("data-composition-id") ? this : null;
    }
    getBoundingClientRect() {
      const left = this.id === "right" ? 320 : 0;
      return { left, top: 0, right: left + 320, bottom: 360 };
    }
    hasAttribute(name: string) {
      return this.attributes.has(name);
    }
    setAttribute(name: string) {
      this.attributes.add(name);
    }
    removeAttribute(name: string) {
      this.attributes.delete(name);
    }
    get key(): string {
      return (this.copyOf ?? this).id.replace(/^scene-.*/, "scene");
    }
    ownAnimations(): FakeAnimation[] {
      if (this.copyOf) return this.animations;
      return Object.entries(LIVE_TIMES[this.key] ?? {}).map(([spec, time]) => {
        const live = new FakeAnimation(spec, this);
        live.currentTime = time;
        return live;
      });
    }
    getAnimations(options?: { subtree?: boolean }): FakeAnimation[] {
      if (!options?.subtree) return this.ownAnimations();
      return [...this.ownAnimations(), ...this.children.flatMap((c) => c.getAnimations(options))];
    }
    cloneNode(deep: boolean) {
      const copy = new FakeEl(`${this.id}-copy`, this);
      copy.attributes = new Set(this.attributes);
      copy.animations = (CSS_ANIMATIONS[this.key] ?? []).map(
        (spec) => new FakeAnimation(spec, copy),
      );
      if (deep) copy.children = this.children.map((c) => c.cloneNode(true));
      return copy;
    }
    appendChild(child: FakeEl) {
      this.children.push(child);
      child.parentElement = this;
      return child;
    }
    querySelectorAll(selector: string): FakeEl[] {
      if (selector !== "[data-start]") return [];
      return this.children.flatMap((c) => [
        ...(c.hasAttribute("data-start") ? [c] : []),
        ...c.querySelectorAll(selector),
      ]);
    }
  }

  function installTransparentInsetFilm(
    opts: {
      failDraw?: boolean;
      underBody?: boolean;
      markIncoming?: boolean;
      form?: Form;
      /** Seconds into the film at which the part that holds the scenes starts. */
      startsAt?: number;
      /** Where the part's own timeline ends, as GSAP rounds it. */
      endsAt?: number;
      /** A second part with the same transition, starting here. */
      laterPartAt?: number;
    } = {},
  ) {
    const calls: Array<{ canvas: number; op: string; args: unknown[] }> = [];
    const gl = new Proxy(fakeWebGl(), {
      get: (target, key) => {
        if (key === "texImage2D" || key === "uniform1f") {
          return (...args: unknown[]) => calls.push({ canvas: -1, op: key, args });
        }
        return Reflect.get(target, key);
      },
    });
    const canvases: Array<{
      id?: string;
      style: Record<string, string>;
      attrs: Record<string, string>;
    }> = [];
    const createCanvas = () => {
      const index = canvases.length;
      const children: FakeEl[] = [];
      const record =
        (op: string) =>
        (...args: unknown[]) => {
          calls.push({ canvas: index, op, args });
          if (op === "drawElementImage" && opts.failDraw) throw new Error("No cached paint record");
        };
      const ctx = {
        fillStyle: "",
        fillRect: record("fillRect"),
        clearRect: record("clearRect"),
        drawElementImage: record("drawElementImage"),
        drawImage: record("drawImage"),
      };
      const attrs: Record<string, string> = {};
      const canvas: {
        id?: string;
        style: Record<string, string>;
        attrs: Record<string, string>;
        [key: string]: unknown;
      } = {
        style: {},
        attrs,
        width: 0,
        height: 0,
        ...FORM_MEMBERS[opts.form ?? "layoutsubtree"],
        setAttribute: (name: string, value: string) => (attrs[name] = value),
        remove: () => undefined,
        get firstChild() {
          return children[0] ?? null;
        },
        get firstElementChild() {
          return children[0] ?? null;
        },
        appendChild: (child: FakeEl) => children.push(child),
        removeChild: () => children.shift(),
        querySelectorAll: () => [],
        getContext: (type: string) => (type === "2d" ? ctx : gl),
      };
      canvases.push(canvas);
      return canvas;
    };
    const body = new FakeEl("body");
    // An unsized wrapper between the composition root and the scenes, as in authored films.
    const parent = opts.underBody
      ? body
      : body.appendChild(new FakeEl("main")).appendChild(new FakeEl("stage"));
    const scenes = new Map([
      ["scene-a", parent.appendChild(new FakeEl("scene-a"))],
      ["scene-b", parent.appendChild(new FakeEl("scene-b"))],
    ]);
    if (opts.markIncoming) {
      // The incoming scene before its own start, as the runtime's visibility pass leaves it.
      const incoming = scenes.get("scene-b")!;
      const title = incoming.appendChild(new FakeEl("title"));
      for (const el of [incoming, title]) {
        el.setAttribute("data-start");
        el.setAttribute(CLIP_HIDDEN_ATTR);
        el.style.visibility = "hidden";
      }
    }
    let startPolling: (() => void) | undefined;
    let filmTime = 0;
    const hf = { seek: vi.fn((time: number) => void (filmTime = time)) };
    const win: Record<string, unknown> = {
      __hf: hf,
      setInterval: (poll: () => void) => {
        startPolling = poll;
        return 1;
      },
      clearInterval: () => undefined,
    };
    vi.stubGlobal("HTMLElement", FakeEl);
    stubBrowser(win, {
      createElement: (tag: string) => (tag === "canvas" ? createCanvas() : new FakeEl(tag)),
      getElementById: (id: string) => scenes.get(id) ?? null,
      body,
      documentElement: null,
    });
    const install = (partScenes: string[], startsAt: number) => {
      installPageSideCompositor({
        scenes: partScenes,
        transitions: [{ time: 0.75, duration: 0.85, shader: "glitch" }],
        bgColor: "transparent",
        accentColors: { accent: [1, 1, 1], dark: [0, 0, 0], bright: [1, 1, 1] },
        width: 640,
        height: 360,
        defaultDuration: 0.85,
        ownTime: () => Math.min(opts.endsAt ?? Infinity, filmTime - startsAt),
      });
      startPolling?.();
    };
    install(["scene-a", "scene-b"], opts.startsAt ?? 0);
    if (opts.laterPartAt !== undefined) {
      const row = parent.parentElement!;
      const right = row.appendChild(new FakeEl("right"));
      for (const el of [row, parent, right]) el.setAttribute("data-composition-id");
      for (const id of ["scene-c", "scene-d"]) scenes.set(id, right.appendChild(new FakeEl(id)));
      install(["scene-c", "scene-d"], opts.laterPartAt);
    }
    const composite = async (time: number) => {
      hf.seek(time);
      await (win.__hf_page_composite_prepare as () => Promise<boolean>)();
      return (win.__hf_page_composite_resolve as () => boolean)();
    };
    const overlay = () => canvases.find((c) => c.id === PAGE_COMPOSITOR_CANVAS_ID)!;
    return { calls, canvases, composite, overlay, scenes, install };
  }

  it.each([
    ["layoutsubtree", { "data-hf-ignore": "", layoutsubtree: "" }, false],
    ["drawable", { "data-hf-ignore": "", content: "drawable" }, true],
  ] as const)(
    "marks the staging canvases and each staged copy in the %s form",
    async (form, canvasAttrs, copyMarked) => {
      const { calls, canvases, composite } = installTransparentInsetFilm({ form });
      expect(await composite(1.2)).toBe(true);
      const draws = calls.filter((c) => c.op === "drawElementImage");
      expect(draws).toHaveLength(2);
      for (const draw of draws) {
        expect(canvases[draw.canvas]?.attrs).toEqual(canvasAttrs);
        expect((draw.args[0] as FakeEl).hasAttribute("drawable")).toBe(copyMarked);
      }
    },
  );

  it("stages each scene copy inside unaltered ancestor copies in a full-frame box", async () => {
    const { calls, composite } = installTransparentInsetFilm();
    expect(await composite(1.2)).toBe(true);
    const draws = calls.filter((c) => c.op === "drawElementImage");
    expect(draws).toHaveLength(2);
    for (const [index, sceneId] of [
      [0, "scene-a"],
      [1, "scene-b"],
    ] as const) {
      const frame = draws[index]?.args[0] as FakeEl;
      expect(draws[index]?.args.slice(1)).toEqual([0, 0, 640, 360]);
      expect(frame.style.cssText).toContain("width:640px;height:360px");
      const main = frame.children[0]!;
      const stage = main.children[0]!;
      const scene = stage.children[0]!;
      expect([main, stage, scene].map((el) => el.copyOf?.id)).toEqual(["main", "stage", sceneId]);
      expect(main.style).toEqual({});
      expect(stage.style).toEqual({});
      expect(scene.style).toEqual({ opacity: "1", visibility: "visible" });
    }
  });

  it("lifts the runtime's hidden mark from a marked scene's copy and its timed clips", async () => {
    const { calls, composite, scenes } = installTransparentInsetFilm({ markIncoming: true });
    expect(await composite(1.2)).toBe(true);
    const frame = calls.filter((c) => c.op === "drawElementImage")[1]?.args[0] as FakeEl;
    const scene = frame.children[0]!.children[0]!.children[0]!;
    const title = scene.children[0]!;
    expect([scene, title].map((el) => [el.copyOf?.id, el.hasAttribute(CLIP_HIDDEN_ATTR)])).toEqual([
      ["scene-b", false],
      ["title", false],
    ]);
    expect([scene.style.visibility, title.style.visibility]).toEqual(["visible", "visible"]);
    expect(scenes.get("scene-b")!.hasAttribute(CLIP_HIDDEN_ATTR)).toBe(true);
  });

  it("holds copied CSS animations at the live time and cancels ones finished live", async () => {
    const { calls, composite } = installTransparentInsetFilm();
    await composite(1.2);
    const frame = calls.find((c) => c.op === "drawElementImage")?.args[0] as FakeEl;
    const stage = frame.children[0]!.children[0]!;
    const [pulse, intro, glow, pseudoPulse] = stage.animations;
    expect(pulse).toMatchObject({ animationName: "pulse", state: "paused", currentTime: 400 });
    expect(intro).toMatchObject({ animationName: "intro", state: "cancelled" });
    expect(glow).toMatchObject({ animationName: "glow", state: "paused", currentTime: 250 });
    // The same name on the stage's ::before and on the scene keeps each one's own time.
    expect(pseudoPulse).toMatchObject({ state: "paused", currentTime: 150 });
    expect(stage.children[0]!.animations[0]).toMatchObject({ state: "paused", currentTime: 900 });
  });

  it("draws a sub-composition's transition at the sub-composition's own time", async () => {
    const { composite } = installTransparentInsetFilm({ startsAt: 2 });
    expect(await composite(1.2)).toBe(false);
    expect(await composite(3.2)).toBe(true);
  });

  it("ends the last transition although the timeline's length is rounded below its end", async () => {
    const { composite, overlay } = installTransparentInsetFilm({ endsAt: 1.5999999 });
    expect(await composite(1.2)).toBe(true);
    expect(await composite(4)).toBe(false);
    expect(overlay().style.display).toBe("none");
  });

  it("starts a transition although the timeline's time is rounded below its start", async () => {
    const { composite } = installTransparentInsetFilm({ startsAt: 2.00000004 });
    expect(await composite(2.75)).toBe(true);
  });

  it("draws the transitions of every part with one WebGL canvas", async () => {
    const { canvases, composite, overlay } = installTransparentInsetFilm({ laterPartAt: 5 });
    expect(await composite(1.2)).toBe(true);
    expect(await composite(3)).toBe(false);
    expect(await composite(6.2)).toBe(true);
    expect(overlay().style.display).toBe("block");
    expect(canvases.filter((c) => c.id === PAGE_COMPOSITOR_CANVAS_ID)).toHaveLength(1);
  });

  it("uses the replacement timeline when a part is installed again", async () => {
    const { install, composite } = installTransparentInsetFilm({ laterPartAt: 2 });
    install(["scene-c", "scene-d"], 3);
    expect(await composite(1)).toBe(true);
    expect(await composite(3)).toBe(false);
    expect(await composite(4)).toBe(true);
  });

  it("draws both parts through an overlap, including after a backward seek", async () => {
    const { calls, composite, canvases } = installTransparentInsetFilm({ laterPartAt: 0.5 });
    for (const time of [1.42, 1.76, 1.42]) {
      calls.length = 0;
      expect(await composite(time)).toBe(true);
      const progress = calls.filter((c) => c.op === "uniform1f").map((c) => c.args[1]);
      const starts = time < 1.6 ? [0.75, 1.25] : [1.25];
      expect(progress).toHaveLength(starts.length);
      starts.forEach((start, i) => expect(progress[i]).toBeCloseTo((time - start) / 0.85));
      const draws = calls.filter((c) => c.op === "drawElementImage");
      expect(draws.map((draw) => draw.args[1])).toEqual(time < 1.6 ? [0, 0, 320, 320] : [320, 320]);
      const visible = canvases.filter((c) => c.style.display === "block");
      expect(visible).toHaveLength(starts.length);
      expect(visible.map((c) => c.style.clipPath)).toContain("inset(0px 0px 0px 320px round 0px)");
    }
  });

  it("does not draw a finished transition again when another effect asks for a composite", async () => {
    const { calls, composite } = installTransparentInsetFilm();
    await composite(1.2);
    calls.length = 0;
    expect(await composite(4)).toBe(false);
    expect(calls).toEqual([]);
  });

  it("stages a scene directly under body in the full-frame box", async () => {
    const { calls, composite } = installTransparentInsetFilm({ underBody: true });
    expect(await composite(1.2)).toBe(true);
    const draws = calls.filter((c) => c.op === "drawElementImage");
    for (const draw of draws) {
      const frame = draw.args[0] as FakeEl;
      expect(frame.children.map((c) => c.copyOf?.id.slice(0, 5))).toEqual(["scene"]);
      expect(draw.args.slice(1)).toEqual([0, 0, 640, 360]);
    }
  });

  it("clears both staging bitmaps after the textures are uploaded", async () => {
    const { calls, composite } = installTransparentInsetFilm();
    await composite(1.2);
    const lastUpload = calls.map((c) => c.op).lastIndexOf("texImage2D");
    const staging = new Set(calls.filter((c) => c.op === "drawElementImage").map((c) => c.canvas));
    expect(staging.size).toBe(2);
    for (const canvas of staging) {
      const lastClear = Math.max(
        ...calls.flatMap((c, n) => (c.canvas === canvas && c.op === "clearRect" ? [n] : [])),
      );
      expect(lastClear).toBeGreaterThan(lastUpload);
      const drawn = calls.findIndex((c) => c.canvas === canvas && c.op === "drawElementImage");
      const clearedBeforeUpload = calls.some(
        (c, n) => c.canvas === canvas && c.op === "clearRect" && n > drawn && n < lastUpload,
      );
      expect(clearedBeforeUpload).toBe(false);
    }
  });

  it("clears the staging bitmaps and hides the overlay when a scene capture fails", async () => {
    const { calls, composite, overlay } = installTransparentInsetFilm({ failDraw: true });
    expect(await composite(1.2)).toBe(false);
    const drawn = calls.find((c) => c.op === "drawElementImage")?.canvas;
    expect(calls.some((c) => c.canvas === drawn && c.op === "clearRect")).toBe(true);
    expect(overlay().style.display).toBe("none");
  });
});

describe("cornersOnScreen", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  // 320x180, shown at half its size.
  const el = {
    offsetWidth: 320,
    offsetHeight: 180,
    getBoundingClientRect: () => ({ width: 160, height: 90 }),
  } as unknown as HTMLElement;
  const corners = (radius: string, overflowX = "hidden") => {
    vi.stubGlobal("getComputedStyle", () => ({
      overflowX,
      borderTopLeftRadius: radius,
      borderTopRightRadius: "0px",
      borderBottomRightRadius: radius,
      borderBottomLeftRadius: "0px",
    }));
    return cornersOnScreen(el);
  };

  it("scales pixel radii with the element", () => {
    expect(corners("60px 20px")).toBe("30px 0px 30px 0px / 10px 0px 10px 0px");
  });

  it("counts percentages from the element", () => {
    expect(corners("10%")).toBe("16px 0px 16px 0px / 9px 0px 9px 0px");
  });

  it("stays square where the element does not cut its content", () => {
    expect(corners("60px", "visible")).toBe("0px");
  });
});

describe("page-side compositor exported constants", () => {
  it("exports a stable canary string used by the bundled-CLI smoke", () => {
    expect(PAGE_COMPOSITOR_BUILD_CANARY).toBe("__hf_page_compositor_v1__");
  });

  it("exports a stable canvas id", () => {
    expect(PAGE_COMPOSITOR_CANVAS_ID).toBe("__hf-page-side-compositor");
  });
});
