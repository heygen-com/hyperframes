// @vitest-environment jsdom
import { ensureHfIds } from "@hyperframes/parsers";
import { describe, expect, it } from "vitest";
import {
  pasteElementHtml,
  pasteTimelineClips,
  resolveFreeTrack,
  type PlacedClip,
} from "./useClipboard";
import { extendRootDurationInSource } from "../utils/rootDuration";
import type { TimelineClipboardClip } from "../utils/clipboardPayload";
import type { TimelineElement } from "../player";

const ROOT =
  '<div id="claude-paper" data-composition-id="claude-paper" data-start="0" data-duration="10"></div>';

const hfIdsIn = (html: string) =>
  Array.from(html.matchAll(/data-hf-id=["']([^"']+)/g), (m) => m[1]);

function clip(id: string, start: number, duration: number, track: number): TimelineClipboardClip {
  return {
    html: `<audio id="${id}" src="typenew.mp3" data-start="${start}" data-duration="${duration}" data-track-index="${track}"></audio>`,
    start,
    duration,
    track,
  };
}

function liveElement(track: number, start: number, duration: number): TimelineElement {
  return { id: `x-${track}`, tag: "audio", start, duration, track, authoredTrack: track };
}

describe("resolveFreeTrack", () => {
  it("keeps the preferred track when nothing occupies it", () => {
    const track = resolveFreeTrack({ track: 5, start: 10, duration: 1 }, []);
    expect(track).toBe(5);
  });

  it("bumps to a new track when the preferred one overlaps in time", () => {
    const taken: PlacedClip[] = [{ track: 5, start: 10.2, duration: 0.5 }];
    const track = resolveFreeTrack({ track: 5, start: 10, duration: 1 }, taken);
    expect(track).toBe(6);
  });

  it("keeps the preferred track when an occupant on it does not overlap in time", () => {
    const taken: PlacedClip[] = [{ track: 5, start: 50, duration: 1 }];
    const track = resolveFreeTrack({ track: 5, start: 10, duration: 1 }, taken);
    expect(track).toBe(5);
  });

  it("picks the next track above the highest taken one, not just +1 from preferred", () => {
    const taken: PlacedClip[] = [
      { track: 5, start: 10, duration: 1 },
      { track: 9, start: 30, duration: 1 },
    ];
    const track = resolveFreeTrack({ track: 5, start: 10.1, duration: 1 }, taken);
    expect(track).toBe(10);
  });
});

describe("pasteTimelineClips", () => {
  it("anchors a single clip's data-start at the anchor time and keeps its track", () => {
    const { content, ids } = pasteTimelineClips(ROOT, [clip("sfx-23", 21.61, 0.57, 132)], 40, []);
    expect(content).toContain('data-start="40"');
    expect(content).toContain('data-track-index="132"');
    expect(ids).toEqual(["sfx-23"]);
  });

  it("preserves each clip's relative offset from the group's earliest clip", () => {
    const clips = [
      clip("sfx-23", 21.61, 0.57, 132),
      clip("sfx-24", 21.73, 0.57, 133),
      clip("sfx-25", 21.84, 0.57, 134),
    ];
    const { content } = pasteTimelineClips(ROOT, clips, 40, []);
    // Offsets from the earliest clip (21.61): 0, 0.12, 0.23 -> 40, 40.12, 40.23
    expect(content).toContain('id="sfx-23" src="typenew.mp3" data-start="40"');
    expect(content).toContain('id="sfx-24" src="typenew.mp3" data-start="40.12"');
    expect(content).toContain('id="sfx-25" src="typenew.mp3" data-start="40.23"');
  });

  it("moves a clip to a new track when its original track is occupied at the target time", () => {
    const live = [liveElement(132, 40, 0.57)];
    const { content } = pasteTimelineClips(ROOT, [clip("sfx-23", 21.61, 0.57, 132)], 40, live);
    expect(content).not.toContain('data-track-index="132"');
    expect(content).toMatch(/data-track-index="133"/);
  });

  it("gives a pasted clip a fresh data-hf-id, never the copied one", () => {
    const clipWithHfId: TimelineClipboardClip = {
      html: '<audio data-hf-id="hf-75o7" id="sfx-type-0" src="typenew.mp3" data-start="7.8" data-duration="0.57" data-track-index="109"></audio>',
      start: 7.8,
      duration: 0.57,
      track: 109,
    };
    const { content } = pasteTimelineClips(ROOT, [clipWithHfId], 40, []);
    expect(content).not.toContain("hf-75o7");
    expect(hfIdsIn(content)).toHaveLength(1);
  });

  it("leaves nothing for the server to stamp, so the file undo recorded is what stays on disk", () => {
    const stamped = ensureHfIds(
      ROOT.replace("</div>", `${clip("sfx-1", 1, 2, 0).html}${clip("sfx-2", 3, 2, 0).html}</div>`),
    );
    const copies = hfIdsIn(stamped).length;
    const original = (id: string) => ({
      ...clip(id, 1, 2, 0),
      html: stamped.match(new RegExp(`<audio[^>]*id="${id}"[^>]*></audio>`))![0],
    });
    const { content } = pasteTimelineClips(stamped, [original("sfx-1"), original("sfx-2")], 11, []);
    const ids = hfIdsIn(content);
    expect(ids).toHaveLength(copies + 2);
    expect(new Set(ids).size).toBe(ids.length);
    expect(hfIdsIn(ensureHfIds(content))).toHaveLength(ids.length);
  });

  it("remints a nested clip's descendants clear of their originals already in the file", () => {
    const nested =
      '<div id="comp-1" data-start="1" data-duration="2" data-track-index="0"><span>a</span><span>b</span></div>';
    const stamped = ensureHfIds(ROOT.replace("</div>", `${nested}</div>`));
    const copied = stamped.match(/<div[^>]*id="comp-1"[^>]*>.*?<\/div>/)![0];
    const { content } = pasteTimelineClips(
      stamped,
      [{ html: copied, start: 1, duration: 2, track: 0 }],
      11,
      [],
    );
    const ids = hfIdsIn(content);
    expect(ids).toHaveLength(hfIdsIn(stamped).length + 3);
    expect(new Set(ids).size).toBe(ids.length);
    expect(hfIdsIn(ensureHfIds(content))).toHaveLength(ids.length);
  });

  it("remints a nested descendant's data-hf-id too, not just the root's", () => {
    // A composition-instance clip's descendants carry their own hf-ids; a
    // clone must remint all of them, not just the root, or the descendants
    // collide with their originals the same way the root would.
    const nested: TimelineClipboardClip = {
      html: '<div data-hf-id="hf-root" id="comp-1" data-start="7.8" data-duration="0.57" data-track-index="109"><span data-hf-id="hf-child"></span></div>',
      start: 7.8,
      duration: 0.57,
      track: 109,
    };
    const { content } = pasteTimelineClips(ROOT, [nested], 40, []);
    expect(content).not.toContain("hf-root");
    expect(content).not.toContain("hf-child");
    expect(hfIdsIn(content)).toHaveLength(2);
  });

  it("does not strip text content that happens to contain the data-hf-id string", () => {
    const withText: TimelineClipboardClip = {
      html: '<div id="cap-1" data-start="7.8" data-duration="0.57" data-track-index="109"><span>talking about data-hf-id="hf-xyz" in my video</span></div>',
      start: 7.8,
      duration: 0.57,
      track: 109,
    };
    const { content } = pasteTimelineClips(ROOT, [withText], 40, []);
    expect(content).toContain('talking about data-hf-id="hf-xyz" in my video');
  });

  it("bumps the second clip in a batch off the first clip's own new track when their offsets collide", () => {
    // Both clips start life a track apart but paste to overlapping times on
    // the SAME track, so the second must dodge the first's placement, not
    // just the live elements it was checked against.
    const clips = [clip("sfx-23", 21.61, 0.57, 132), clip("sfx-24", 21.7, 0.57, 132)];
    const { content } = pasteTimelineClips(ROOT, clips, 40, []);
    expect(content).toContain(
      'id="sfx-23" src="typenew.mp3" data-start="40" data-duration="0.57" data-track-index="132"',
    );
    expect(content).toContain(
      'id="sfx-24" src="typenew.mp3" data-start="40.09" data-duration="0.57" data-track-index="133"',
    );
  });

  it("dedupes an id that already exists in the target file", () => {
    const withExisting = ROOT.replace(
      "</div>",
      '<audio id="sfx-23" data-start="1" data-duration="1" data-track-index="0"></audio></div>',
    );
    const { content, ids } = pasteTimelineClips(
      withExisting,
      [clip("sfx-23", 21.61, 0.57, 132)],
      40,
      [],
    );
    expect(ids[0]).not.toBe("sfx-23");
    expect(ids[0]).toMatch(/^sfx-23-\d+$/);
    expect(content).toContain(`id="${ids[0]}"`);
  });

  it("remints a single-quoted data-hf-id, not just a double-quoted one", () => {
    const singleQuoted: TimelineClipboardClip = {
      html: '<audio data-hf-id=\'hf-75o7\' id="sfx-type-0" src="typenew.mp3" data-start="7.8" data-duration="0.57" data-track-index="109"></audio>',
      start: 7.8,
      duration: 0.57,
      track: 109,
    };
    const { content } = pasteTimelineClips(ROOT, [singleQuoted], 40, []);
    expect(content).not.toContain("hf-75o7");
    expect(hfIdsIn(content)).toHaveLength(1);
  });

  it("remints data-hf-id even when an earlier attribute value contains a literal >", () => {
    // A `>` inside title's value would close a bracket-scoped tag regex
    // early, leaving data-hf-id (which comes after it) outside the matched
    // span and unstripped. A real parser doesn't have this failure mode.
    const gtInAttr: TimelineClipboardClip = {
      html: '<div title="a > b" id="cap-1" data-hf-id="hf-xyz" data-start="7.8" data-duration="0.57" data-track-index="109"></div>',
      start: 7.8,
      duration: 0.57,
      track: 109,
    };
    const { content } = pasteTimelineClips(ROOT, [gtInAttr], 40, []);
    expect(content).not.toContain("hf-xyz");
    expect(hfIdsIn(content)).toHaveLength(1);
  });

  it("refuses bare text with no element root", () => {
    const noRoot: TimelineClipboardClip = {
      html: 'text mentioning data-hf-id="hf-leak" with no tag at all',
      start: 0,
      duration: 1,
      track: 0,
    };
    expect(() => pasteTimelineClips(ROOT, [noRoot], 0, [])).toThrow(/^Couldn't paste/);
  });

  it("gives a tag a document would hoist out of body (e.g. title) a fresh data-hf-id, never the copied one", () => {
    // Only an in-file copy gets that far: from anywhere else a <title> is refused.
    const hoisted: TimelineClipboardClip = {
      html: '<title data-hf-id="hf-leak">x</title>',
      readFrom: "index.html",
      start: 0,
      duration: 1,
      track: 0,
    };
    const { content } = pasteTimelineClips(ROOT, [hoisted], 0, [], true, "index.html");
    expect(content).not.toContain("hf-leak");
    expect(() => pasteTimelineClips(ROOT, [{ ...hoisted, readFrom: null }], 0, [])).toThrow(
      /^Couldn't paste/,
    );
  });

  it("captures the root's own id, not a data-id that happens to precede it", () => {
    const withDataId: TimelineClipboardClip = {
      html: '<audio data-id="not-the-id" id="sfx-23" src="typenew.mp3" data-start="21.61" data-duration="0.57" data-track-index="132"></audio>',
      start: 21.61,
      duration: 0.57,
      track: 132,
    };
    const { ids } = pasteTimelineClips(ROOT, [withDataId], 40, []);
    expect(ids).toEqual(["sfx-23"]);
  });

  it("writes a whole-number track when the copied or the live clips' tracks are not numbers", () => {
    const textTrack = '0" onload="x' as unknown as number;
    const live = [
      { ...liveElement(5, 0, 1), authoredTrack: "$' onclick=\"y" as unknown as number },
    ];
    for (const saved of [false, true]) {
      const copied = { ...clip("sfx-23", 21.61, 0.57, 132), track: textTrack, saved };
      const { content } = pasteTimelineClips(ROOT, [copied], 40, live);
      expect(content).toMatch(/<audio id="sfx-23"[^>]* data-track-index="0"/);
      expect(content).not.toContain("onload");
      expect(content).not.toContain("onclick");
    }
  });

  it("reports the furthest clip end across the whole batch as requiredEnd, not just the last clip's", () => {
    // The batch is placed in order sfx-23, sfx-24, sfx-25, but sfx-24 ends up
    // the furthest forward once offsets are applied; requiredEnd must track
    // the max across all placed clips, not whichever one the loop saw last.
    const clips = [
      clip("sfx-23", 21.61, 0.57, 132),
      clip("sfx-24", 21.9, 5, 133),
      clip("sfx-25", 21.73, 0.1, 134),
    ];
    const { requiredEnd } = pasteTimelineClips(ROOT, clips, 40, []);
    expect(requiredEnd).toBeCloseTo(40.29 + 5, 2);
  });
});

describe("pasteTimelineClips + extendRootDurationInSource", () => {
  it("grows the root composition's duration when a paste lands past its current end", () => {
    const pasted = pasteTimelineClips(ROOT, [clip("sfx-23", 21.61, 0.57, 132)], 40, []);
    const extended = extendRootDurationInSource(pasted.content, pasted.requiredEnd);
    expect(extended).toContain('data-duration="40.57"');
  });

  it("leaves the root composition's duration unchanged when the paste fits inside it", () => {
    const pasted = pasteTimelineClips(ROOT, [clip("sfx-23", 1, 0.5, 132)], 2, []);
    const extended = extendRootDurationInSource(pasted.content, pasted.requiredEnd);
    expect(extended).toContain('data-duration="10"');
  });
});

describe("pasteElementHtml", () => {
  it("refuses code the parser hoists out of the body unless Studio read it from the file it writes to", () => {
    const html = "<script>alert(1)</script>";
    expect(() => pasteElementHtml(ROOT, { html })).toThrow(/^Couldn't paste/);
    expect(() =>
      pasteElementHtml(ROOT, { html, readFrom: "other.html" }, false, "index.html"),
    ).toThrow(/^Couldn't paste/);
    expect(pasteElementHtml(ROOT, { html, readFrom: "index.html" }, false, "index.html")).toContain(
      html,
    );
  });

  it("gives a pasted element and its children ids of their own, so an edit to the copy stays on it", () => {
    const stamped = ensureHfIds(
      ROOT.replace("</div>", '<p id="title" class="t">Hello <b>there</b></p></div>'),
    );
    const copied = stamped.match(/<p[^>]*id="title"[^>]*>.*?<\/p>/)![0];
    const content = pasteElementHtml(
      stamped,
      { html: copied, readFrom: "index.html" },
      true,
      "index.html",
    );
    expect(content.indexOf("</p>") + 4).toBe(content.indexOf("\n<p"));
    const ids = hfIdsIn(content);
    expect(ids).toHaveLength(hfIdsIn(stamped).length + 2);
    expect(new Set(ids).size).toBe(ids.length);
    expect(hfIdsIn(ensureHfIds(content))).toHaveLength(ids.length);
  });
});

describe("the paint order of pasted clips", () => {
  const video = '<video data-track-index="3" id="film"></video>';
  const top = '<p data-track-index="0" id="badge">Badge</p>';
  const title = (id: string, track = 1) => ({
    html: `<h1 id="${id}" data-hf-id="hf-${id}" data-track-index="${track}" data-start="1" data-duration="2">Title</h1>`,
    start: 1,
    track,
    duration: 2,
    readFrom: "index.html",
  });
  const film = (body: string) => ROOT.replace("</div>", body + "</div>");
  const order = (html: string) =>
    Array.from(
      new DOMParser().parseFromString(html, "text/html").querySelectorAll("[id]"),
      (el) => el.id,
    ).slice(1);

  it("pastes a cut title on track zero above a full-screen video on track one", () => {
    const source = film('<video id="film" data-track-index="1" data-duration="8"></video>');
    const { content } = pasteTimelineClips(
      source,
      [title("a", 0)],
      4,
      [liveElement(1, 0, 8)],
      true,
      "index.html",
    );
    expect(order(content)).toEqual(["film", "a"]);
  });

  it("pastes over the original on a free track below the other clips", () => {
    const a = title("a");
    const source = film(
      '<video id="film" data-track-index="0"></video>' +
        a.html +
        '<p id="badge" data-track-index="3">Badge</p>',
    );
    const { content } = pasteTimelineClips(
      source,
      [a],
      2,
      [liveElement(0, 0, 8), liveElement(1, 1, 2), liveElement(3, 0, 8)],
      true,
      "index.html",
    );
    expect(order(content)).toEqual(["a-2", "film", "a", "badge"]);
    expect(content).toMatch(/id="a-2"[^>]*data-track-index="4"/);
  });

  it("writes the new track when the original used the default track", () => {
    const a = title("a", 0);
    a.html = a.html.replace(' data-track-index="0"', "");
    const { content } = pasteTimelineClips(
      film(a.html),
      [a],
      2,
      [liveElement(0, 1, 2)],
      true,
      "index.html",
    );
    expect(order(content)).toEqual(["a-2", "a"]);
    expect(content).toMatch(/id="a-2"[^>]*data-track-index="1"/);
  });

  it("keeps group styles even when the copy paints above a higher-track video outside the group", () => {
    const a = title("a");
    const source = film(video + '<section style="color:red">' + a.html + "</section>");
    const { content } = pasteTimelineClips(
      source,
      [a],
      2,
      [liveElement(1, 1, 2), liveElement(3, 0, 8)],
      true,
      "index.html",
    );
    const group = new DOMParser().parseFromString(content, "text/html").querySelector("section")!;
    expect(Array.from(group.children, (el) => el.id)).toEqual(["a-2", "a"]);
    expect(group.firstElementChild?.getAttribute("data-track-index")).toBe("4");
    expect(order(content)).toEqual(["film", "a-2", "a"]);
  });

  it.each([2, 5])("keeps notes in the hidden paragraph when pasting at %i seconds", (time) => {
    const a = title("a");
    const source = film("<section><p hidden>Notes" + a.html + "</section>");
    const { content } = pasteTimelineClips(
      source,
      [a],
      time,
      [liveElement(1, 1, 2), liveElement(1, 4, 3)],
      true,
      "index.html",
    );
    expect(content).toContain("<p hidden>Notes");
    expect(order(content)).toEqual(["a-2", "a"]);
  });

  it.each([2, 5])("keeps a timed span in the hidden paragraph at %i seconds", (time) => {
    const a = title("a");
    const notes = '<p hidden><span data-start="0" data-duration="1">Private</span>Notes';
    const source = film("<section>" + notes + a.html + "</section>");
    const { content } = pasteTimelineClips(
      source,
      [a],
      time,
      [liveElement(1, 1, 2), liveElement(1, 4, 3)],
      true,
      "index.html",
    );
    expect(content).toContain(notes);
    expect(order(content)).toEqual(["a-2", "a"]);
  });

  it.each([
    ["li", "<ul><li hidden>Notes", "</ul>"],
    ["td", "<table><tbody><tr><td hidden>Notes", "</tr></tbody></table>"],
    ["svg", "<section><svg hidden><text>Notes</text></svg>", "</section>"],
    ["h1", "<section><p hidden>Notes<style>h1 { color:red }</style>", "</section>"],
  ])("keeps content before a moved %s intact", (tag, before, after) => {
    const a = title("a");
    a.html = a.html.replaceAll("h1", tag);
    const source = film(before + a.html + after);
    const { content } = pasteTimelineClips(
      source,
      [a],
      5,
      [liveElement(1, 4, 3)],
      true,
      "index.html",
    );
    const doc = new DOMParser().parseFromString(content, "text/html");
    expect(doc.querySelector("[hidden]")?.textContent).toContain("Notes");
    expect(doc.querySelector("#a-2")?.closest("[hidden]")).toBeNull();
    expect(order(content)).toEqual(["a-2", "a"]);
  });

  it.each([
    "<p hidden>Notes",
    "<p hidden>Notes<p hidden>Notes",
    "<p hidden>Notes<template><p>inner</p></template>",
    "<p hidden>Notes<span>",
  ])("keeps a cut image outside the implicitly closed paragraph in %s", (notes) => {
    const source = film(notes + title("a", 0).html);
    const image = {
      ...title("photo"),
      html: '<img id="photo" data-start="1" data-duration="2" data-track-index="1">',
    };
    const { content } = pasteTimelineClips(source, [image], 5, [], true, "index.html");
    const doc = new DOMParser().parseFromString(content, "text/html");
    expect(doc.querySelector("#photo")?.parentElement?.hasAttribute("data-composition-id")).toBe(
      true,
    );
    expect(doc.querySelector("p[hidden]")?.textContent?.trim()).toBe("Notes");
  });

  it.each([
    '<div hidden data-track-index="3" data-url=/notes/>Notes</div>',
    '<video data-track-index="3" src=/media/>Fallback</video>',
  ])("treats a final slash in an unquoted URL as part of the value in %s", (background) => {
    const a = title("a", 0);
    const { content } = pasteTimelineClips(film(background), [a], 5, [], true, "index.html");
    expect(content).toContain(background);
    expect(content.indexOf('id="a"')).toBeGreaterThan(content.indexOf(background));
  });

  it("duplicates a title beside its original inside the same group, above the video", () => {
    const a = title("title");
    const source = film(
      video + "<section><style>h1:nth-child(2){color:red}</style>" + a.html + "</section>" + top,
    );
    const { content } = pasteTimelineClips(source, [a], 4, [], true, "index.html");
    expect(order(content)).toEqual(["film", "title", "title-2", "badge"]);
    expect(content).toMatch(/title-2[^>]*>Title<\/h1>\s*<\/section>/);
    const doc = new DOMParser().parseFromString(content, "text/html");
    expect(doc.querySelector("h1:nth-child(2)")?.id).toBe("title");
  });

  it("keeps the source order of several copies in a template even when selected backwards", () => {
    const a = title("a");
    const b = title("b", 0);
    const source = '<template id="scene">' + film(video + a.html + b.html + top) + "</template>";
    const { content } = pasteTimelineClips(source, [b, a], 4, [], true, "index.html");
    const doc = new DOMParser().parseFromString(content, "text/html");
    const root = doc.querySelector("template")!.content.querySelector("[data-composition-id]")!;
    expect(Array.from(root.children, (el) => el.id)).toEqual([
      "film",
      "a",
      "a-2",
      "b",
      "b-2",
      "badge",
    ]);
  });

  it("ignores a matching id in another file and the tracks inside a nested scene", () => {
    const source = film(video + '<section data-track-index="0">' + title("a").html + "</section>");
    const { content } = pasteTimelineClips(source, [title("a")], 4, [], false, "other.html");
    expect(order(content)).toEqual(["film", "a-2", "a"]);
  });

  it("places a title between a background video and a higher video overlay", () => {
    const source = film(
      '<video id="background" data-track-index="2"></video><video id="overlay"></video>',
    );
    const { content } = pasteTimelineClips(source, [title("a")], 4, []);
    expect(order(content)).toEqual(["background", "a", "overlay"]);
  });

  it("ignores audio and stops at a higher overlay even with later low tracks", () => {
    const source = film(
      '<audio data-track-index="5"></audio>' +
        video +
        '<p id="badge" data-track-index="0" data-start="0" data-duration="6">Badge</p>' +
        '<audio id="music" data-track-index="0"></audio>' +
        '<video id="later" data-start="10" data-track-index="3"></video>',
    );
    const { content } = pasteTimelineClips(source, [title("a")], 4, []);
    expect(order(content)).toEqual(["film", "a", "badge", "music", "later"]);
    const late = pasteTimelineClips(source, [title("a")], 11, []);
    expect(order(late.content)).toEqual(["film", "badge", "music", "later", "a"]);
  });

  it("preserves a group that uses the default track", () => {
    const clips = ["a", "b"].map((id, start) => ({
      html: `<p id="${id}" data-start="${start}" data-duration="1">Title</p>`,
      start,
      duration: 1,
      track: 0,
    }));
    const { content } = pasteTimelineClips(film(video), clips, 4, []);
    expect(order(content)).toEqual(["film", "a", "b"]);
  });

  it.each([true, false])(
    "keeps a group in order above the video and below higher tracks (cut: %s)",
    (cut) => {
      const source = film(video + top);
      const { content } = pasteTimelineClips(
        source,
        [title("a", 2), title("b")],
        4,
        [],
        cut,
        cut ? "index.html" : "other.html",
      );
      expect(order(content)).toEqual(["film", "a", "b", "badge"]);
    },
  );
});
