/**
 * @vitest-environment jsdom
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { applyVariableBindings } from "./applyVariableBindings";
import {
  RUNTIME_GIF_RENDER_MESSAGE,
  RUNTIME_GIF_STALLED_MESSAGE,
  keepPreparedGifs,
  markAuthoredGifs,
  runtimeGif,
  runtimeGifRenderError,
  scriptSetGifs,
} from "./runtimeGif";

const frame = [0x21, 0xf9, 0x04, 0, 10, 0, 0, 0, 0x2c, 0, 0, 0, 0, 1, 0, 1, 0, 0, 2, 2, 0x4c, 1, 0];
const gif = (frames: number) =>
  Uint8Array.from([
    0x47,
    0x49,
    0x46,
    0x38,
    0x39,
    0x61,
    1,
    0,
    1,
    0,
    0,
    0,
    0,
    ...Array(frames).fill(frame).flat(),
    0x3b,
  ]);

const prepared = `<video id="pic" data-hf-gif-src="bar.gif" data-hf-gif-video="_animated_gif/bar.webm" src="_animated_gif/bar.webm"></video>`;

afterEach(() => {
  vi.restoreAllMocks();
  document.documentElement.removeAttribute("data-composition-variables");
  document.body.innerHTML = "";
});

describe("a prepared GIF the page sets again", () => {
  // Fails without the fix: the script's src write left the video on the GIF, and the render refused it.
  it("gets its prepared video back when a script sets the same GIF", () => {
    document.body.innerHTML = prepared;
    const pic = document.getElementById("pic")!;
    pic.setAttribute("src", "bar.gif");

    keepPreparedGifs(document);

    expect(pic.getAttribute("src")).toBe("_animated_gif/bar.webm");
    expect(runtimeGif(pic)).toEqual({ src: "bar.gif", authored: true });
  });

  // Fails without the fix: the variable binding wrote the GIF over the prepared video.
  it("gets its prepared video back when a variable names the same GIF", () => {
    document.documentElement.setAttribute(
      "data-composition-variables",
      JSON.stringify([{ id: "pic", type: "string", label: "Picture", default: "bar.gif" }]),
    );
    document.body.innerHTML = `<div data-hf-root data-composition-id="main">${prepared.replace("<video ", '<video data-var-src="pic" ')}</div>`;

    applyVariableBindings(document);

    expect(document.getElementById("pic")!.getAttribute("src")).toBe("_animated_gif/bar.webm");
  });

  it("never writes a prepared video address that is not a media URL", () => {
    document.body.innerHTML = prepared.replaceAll("_animated_gif/bar.webm", "javascript:alert(1)");
    const pic = document.getElementById("pic")!;
    pic.setAttribute("src", "bar.gif");

    keepPreparedGifs(document);

    expect(pic.getAttribute("src")).toBe("bar.gif");
  });

  it("keeps a different GIF the page sets, and reports it as not the one the HTML names", () => {
    document.body.innerHTML = prepared;
    const pic = document.getElementById("pic")!;
    pic.setAttribute("src", "other.gif");

    keepPreparedGifs(document);

    expect(pic.getAttribute("src")).toBe("other.gif");
    expect(runtimeGif(pic)).toEqual({ src: "other.gif", authored: false });
  });

  it("treats an image the bundler inlined as the GIF its HTML names", () => {
    document.body.innerHTML = `<img id="pic" data-hf-gif-src="bar.gif" src="data:image/gif;base64,R0lGOD">`;
    const pic = document.getElementById("pic")!;
    expect(runtimeGif(pic)).toBeNull();
    pic.setAttribute("src", "bar.gif");
    expect(runtimeGif(pic)).toEqual({ src: "bar.gif", authored: true });
  });
});

describe("a GIF the HTML names that compile didn't prepare", () => {
  // Fails without the fix: a remote GIF in the HTML was read as set by a script, and the render refused it.
  it("is the HTML's own, is never read, and keeps its src", async () => {
    const fetch = vi.spyOn(globalThis, "fetch");
    document.body.innerHTML = `<img id="pic" src="https://elsewhere.test/a.gif"><img id="still" src="b.png">`;

    markAuthoredGifs(document);
    keepPreparedGifs(document);

    const pic = document.getElementById("pic")!;
    expect(runtimeGif(pic)).toEqual({ src: "https://elsewhere.test/a.gif", authored: true });
    expect(pic.getAttribute("src")).toBe("https://elsewhere.test/a.gif");
    expect(document.getElementById("still")!.hasAttribute("data-hf-gif-src")).toBe(false);
    expect(await scriptSetGifs(document)).toEqual([]);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("keeps the src a bundler or the swap already recorded", () => {
    document.body.innerHTML = `<img id="pic" data-hf-gif-src="bar.gif" src="data:image/gif;base64,R0lGOD">`;
    markAuthoredGifs(document);
    expect(document.getElementById("pic")!.getAttribute("data-hf-gif-src")).toBe("bar.gif");
  });
});

describe("GIFs set after compile", () => {
  const respond = (body: Uint8Array, ok = true) =>
    vi.spyOn(globalThis, "fetch").mockResolvedValue({
      ok,
      arrayBuffer: async () => body.buffer,
    } as Response);

  it("reads nothing when no element shows a GIF that was not prepared", async () => {
    const fetch = respond(gif(2));
    document.body.innerHTML = `${prepared}<img src="still.png"><img data-hf-gif-src="a.gif" src="a.gif">`;

    expect(await scriptSetGifs(document)).toEqual([]);
    expect(fetch).not.toHaveBeenCalled();
  });

  // Fails without the fix: a GIF set on a still image played on the browser's clock, and nothing said so.
  it("finds an animated GIF a script set on an image, and passes a one-frame GIF", async () => {
    document.body.innerHTML = `<img id="pic" src="still.png">`;
    document.getElementById("pic")!.setAttribute("src", "bar.gif");

    respond(gif(2));
    const animated = await scriptSetGifs(document);
    expect(animated).toEqual([{ selector: "#pic", src: "bar.gif", read: "animated" }]);
    expect(runtimeGifRenderError(animated)).toBe(RUNTIME_GIF_RENDER_MESSAGE);

    vi.restoreAllMocks();
    respond(gif(1));
    expect(await scriptSetGifs(document)).toEqual([]);
  });

  it("names a GIF it cannot read, and does not fail a render for it", async () => {
    document.body.innerHTML = `<img id="pic" src="https://elsewhere.test/a.gif">`;
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new TypeError("Failed to fetch"));

    const found = await scriptSetGifs(document);

    expect(found).toEqual([
      { selector: "#pic", src: "https://elsewhere.test/a.gif", read: "unreadable" },
    ]);
    expect(runtimeGifRenderError(found)).toBeNull();
  });

  it("fails a render with its own sentence when a GIF does not answer in time", async () => {
    document.body.innerHTML = `<img id="pic" src="slow.gif">`;
    const fetch = vi
      .spyOn(globalThis, "fetch")
      .mockRejectedValue(new DOMException("signal timed out", "TimeoutError"));

    const found = await scriptSetGifs(document);

    expect(fetch.mock.calls[0]?.[1]?.signal).toBeInstanceOf(AbortSignal);
    expect(found[0]?.read).toBe("stalled");
    expect(runtimeGifRenderError(found)).toBe(RUNTIME_GIF_STALLED_MESSAGE);
  });
});
