import { afterEach, describe, expect, it } from "vitest";
import { handleFor } from "../editingHandles";
import { removeElements } from "./removeElements";

afterEach(() => {
  document.body.innerHTML = "";
});

function film() {
  document.body.innerHTML = `
    <div id="root" data-composition-id="main" data-start="0" data-duration="8">
      <div id="a" class="clip" data-start="0" data-duration="4"></div>
      <div id="b" class="clip" data-start="4" data-duration="4"><span id="inner">B</span></div>
      <div id="host" data-composition-id="intro" data-composition-src="intro.html"></div>
      <script id="s">/* film script */</script>
    </div>`;
  const handle = (id: string) => handleFor(document.getElementById(id)!);
  const present = () =>
    ["root", "a", "b", "inner", "host", "s"].filter((id) => document.getElementById(id));
  return { handle, present };
}

function kinds() {
  document.body.innerHTML = `
      <div id="root" data-composition-id="main" data-start="0" data-duration="8">
        <img id="pic" src="a.png" />
        <video id="vid" src="a.mp4"></video>
        <audio id="aud" src="a.mp3"></audio>
        <div id="lane" data-track-index="2"></div>
        <div id="timed" data-start="1"></div>
      </div>`;
}

describe("remove-elements", () => {
  it("removes every named clip, a composition host among them", () => {
    const { handle, present } = film();
    expect(removeElements({ handles: [handle("a"), handle("host")] })).toEqual({ removed: 2 });
    expect(present()).toEqual(["root", "b", "inner", "s"]);
  });

  it.each([
    ["an image", "pic"],
    ["a video without data-start", "vid"],
    ["an audio without data-start", "aud"],
    ["a clip placed only by data-track-index", "lane"],
  ])("removes %s, which the runtime's timeline lists as a clip", (_, id) => {
    kinds();
    expect(removeElements({ handles: [handleFor(document.getElementById(id)!)] })).toEqual({
      removed: 1,
    });
    expect(document.getElementById(id)).toBeNull();
  });

  it.each([
    ["the clip first", ["p", "c", "p"]],
    ["its child first", ["c", "p"]],
  ])(
    "counts each clip once, though a batch names it twice or names its child too (%s)",
    (_, ids) => {
      document.body.innerHTML = `
      <div id="root" data-composition-id="main" data-start="0" data-duration="8">
        <div id="p" data-start="0"><div id="c" data-start="1"></div></div>
      </div>`;
      const handles = ids.map((id) => handleFor(document.getElementById(id)!));
      expect(removeElements({ handles })).toEqual({ removed: 1 });
      expect(document.getElementById("p")).toBeNull();
    },
  );

  it("removes every kind of clip the runtime's timeline lists, all of them in one mixed delete", () => {
    kinds();
    const ids = ["pic", "vid", "aud", "lane", "timed"];
    const handles = ids.map((id) => handleFor(document.getElementById(id)!));
    expect(removeElements({ handles })).toEqual({ removed: 5 });
    expect(ids.filter((id) => document.getElementById(id))).toEqual([]);
    expect(document.getElementById("root")).not.toBeNull();
  });

  it.each([
    ["the root composition", "root"],
    ["an element that is not a clip", "inner"],
    ["a script", "s"],
  ])("removes nothing when one handle names %s", (_, id) => {
    const { handle, present } = film();
    expect(removeElements({ handles: [handle("a"), handle(id)] })).toEqual({ removed: 0 });
    expect(present()).toEqual(["root", "a", "b", "inner", "host", "s"]);
  });

  it("removes nothing for the page's own elements or a handle of an element already gone", () => {
    const { handle, present } = film();
    const gone = handle("b");
    document.getElementById("b")!.remove();
    expect(removeElements({ handles: [handle("a"), gone] })).toEqual({ removed: 0 });
    expect(removeElements({ handles: [handleFor(document.body)] })).toEqual({ removed: 0 });
    expect(removeElements({ handles: [handleFor(document.documentElement)] })).toEqual({
      removed: 0,
    });
    expect(present()).toEqual(["root", "a", "host", "s"]);
  });

  it("refuses to remove flattened or preserved sub-composition roots, while allowing host and child deletes", () => {
    document.body.innerHTML = `
      <div id="root" data-composition-id="main" data-start="0" data-duration="10">
        <div id="flat-host" data-composition-id="scene-1" data-composition-file="compositions/scene-1.html" data-start="0" data-duration="5">
          <div id="flat-root" data-hf-inner-root="true" data-start="0" data-duration="5">
            <div id="flat-child" data-start="0" data-duration="4">A</div>
          </div>
        </div>
        <div id="slot-host" data-composition-id="slot" data-composition-file="compositions/scene-2.html" data-start="5" data-duration="5">
          <div id="stage" data-start="0" data-duration="5">
            <div id="preserved-root" data-composition-id="scene-2" data-width="1920" data-height="1080">
              <div id="slot-child" data-start="0" data-duration="4">B</div>
            </div>
          </div>
        </div>
      </div>`;
    const handle = (id: string) => handleFor(document.getElementById(id)!);
    expect(removeElements({ handles: [handle("flat-root")] })).toEqual({ removed: 0 });
    expect(removeElements({ handles: [handle("preserved-root")] })).toEqual({ removed: 0 });
    expect(removeElements({ handles: [handle("stage")] })).toEqual({ removed: 0 });
    expect(document.getElementById("preserved-root")).not.toBeNull();

    expect(removeElements({ handles: [handle("slot-child"), handle("flat-child")] })).toEqual({
      removed: 2,
    });
    expect(document.getElementById("preserved-root")).not.toBeNull();

    expect(removeElements({ handles: [handle("slot-host")] })).toEqual({ removed: 1 });
    expect(document.getElementById("slot-host")).toBeNull();
  });

  // fails without the fix: external mounts sitting beside the explicit page root were treated as roots.
  it("removes external mounts sitting beside the explicit page root while protecting the root and mounted inner roots", () => {
    document.body.innerHTML = `
      <div id="before-host" data-composition-id="scene-a" data-composition-file="compositions/a.html" data-start="0" data-duration="4">
        <div id="before-inner" data-hf-inner-root="true" data-start="0" data-duration="4"></div>
      </div>
      <div id="root" data-composition-id="main" data-root="true" data-start="0" data-duration="10"></div>
      <div id="after-host" data-composition-id="slot" data-composition-file="compositions/b.html" data-start="4" data-duration="4">
        <div id="after-inner" data-composition-id="scene-b" data-start="0" data-duration="4"></div>
      </div>`;
    const handle = (id: string) => handleFor(document.getElementById(id)!);
    expect(removeElements({ handles: [handle("root")] })).toEqual({ removed: 0 });
    expect(removeElements({ handles: [handle("before-inner")] })).toEqual({ removed: 0 });
    expect(removeElements({ handles: [handle("after-inner")] })).toEqual({ removed: 0 });

    expect(removeElements({ handles: [handle("before-host"), handle("after-host")] })).toEqual({
      removed: 2,
    });
    expect(document.getElementById("before-host")).toBeNull();
    expect(document.getElementById("after-host")).toBeNull();
    expect(document.getElementById("root")).not.toBeNull();
  });

  // fails without the fix: data-composition-file on the page root hid it from findPageCompositionRoot.
  it("protects a page root stamped with data-composition-file while still removing its mounted hosts", () => {
    document.body.innerHTML = `
      <div id="root" data-composition-id="main" data-composition-file="index.html" data-start="0" data-duration="10">
        <div id="host" data-composition-id="scene-1" data-composition-file="compositions/scene-1.html" data-start="0" data-duration="5">
          <div id="inner" data-hf-inner-root="true" data-start="0" data-duration="5"></div>
        </div>
      </div>`;
    const handle = (id: string) => handleFor(document.getElementById(id)!);
    expect(removeElements({ handles: [handle("root")] })).toEqual({ removed: 0 });
    expect(removeElements({ handles: [handle("inner")] })).toEqual({ removed: 0 });
    expect(removeElements({ handles: [handle("host")] })).toEqual({ removed: 1 });
    expect(document.getElementById("root")).not.toBeNull();
  });

  // fails without the fix: an anonymous external mount before an implicit root stole page-root selection.
  it("protects an implicit page root after an anonymous external mount while allowing mount removal", () => {
    document.body.innerHTML = `
      <div id="anon-host" data-composition-file="compositions/banner.html" data-start="0" data-duration="5">
        <div id="banner-root" data-composition-id="banner" data-start="0" data-duration="5"></div>
      </div>
      <div id="main" data-composition-id="main" data-start="0" data-duration="10">
        <div id="clip" data-start="0" data-duration="3"></div>
      </div>`;
    const handle = (id: string) => handleFor(document.getElementById(id)!);
    expect(removeElements({ handles: [handle("main")] })).toEqual({ removed: 0 });
    expect(removeElements({ handles: [handle("banner-root")] })).toEqual({ removed: 0 });

    expect(removeElements({ handles: [handle("clip"), handle("anon-host")] })).toEqual({
      removed: 2,
    });
    expect(document.getElementById("clip")).toBeNull();
    expect(document.getElementById("anon-host")).toBeNull();
    expect(document.getElementById("main")).not.toBeNull();
  });
});
