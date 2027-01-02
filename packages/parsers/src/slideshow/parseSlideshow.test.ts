// packages/core/src/slideshow/parseSlideshow.test.ts
import { describe, it, expect } from "vitest";
import { parseSlideshowManifest, resolveSlideshow, slideshowIslandRegex } from "./parseSlideshow";

const ISLAND = `<!doctype html><html><body>
<script type="application/hyperframes-slideshow+json">
{ "slides": [
    { "sceneId": "a", "fragments": [2.0, 1.0], "hotspots": [{ "id": "h1", "label": "Why?", "target": "deep" }] },
    { "sceneId": "b" }
  ],
  "slideSequences": [ { "id": "deep", "label": "Deep dive", "slides": [ { "sceneId": "c" } ] } ]
}
</script>
</body></html>`;

const SCENES = [
  { id: "a", start: 0, duration: 5 },
  { id: "b", start: 5, duration: 5 },
  { id: "c", start: 10, duration: 3 },
];

describe("parseSlideshowManifest", () => {
  it("returns null when no island present", () => {
    expect(parseSlideshowManifest("<html></html>")).toBeNull();
  });

  it.each(["data-type", "prototype", "notype"])(
    "ignores a script whose %s attribute is not its MIME type",
    (attribute) => {
      const other = `<script ${attribute}="application/hyperframes-slideshow+json">window.ready = true;</script>`;
      expect(parseSlideshowManifest(other)).toBeNull();
      expect(slideshowIslandRegex("i").test(other)).toBe(false);
      expect(parseSlideshowManifest(other + ISLAND)?.slides).toHaveLength(2);
    },
  );

  it.each(["scripture", "script-widget"])("ignores a <%s> custom element", (tag) => {
    const other = `<${tag} type="application/hyperframes-slideshow+json">not a deck</${tag}>`;
    expect(parseSlideshowManifest(other + ISLAND)?.slides).toHaveLength(2);
    expect(slideshowIslandRegex("i").exec(other + ISLAND)?.[1]).toContain('"slides"');
  });

  it("parses the island JSON", () => {
    const m = parseSlideshowManifest(ISLAND);
    expect(m?.slides.length).toBe(2);
    expect(m?.slideSequences?.[0].id).toBe("deep");
  });

  it.each([
    'type = "application/hyperframes-slideshow+json"',
    "type\t=\t'application/hyperframes-slideshow+json'",
    'type\n =\r\n "application/hyperframes-slideshow+json"',
    'type\f=\f"application/hyperframes-slideshow+json"',
  ])("reads a slideshow island with HTML whitespace in %s", (attribute) => {
    const manifest = { slides: [{ sceneId: "a" }, { sceneId: "b" }] };
    const json = JSON.stringify(manifest);
    const island = `<script id="deck" ${attribute}>${json}</script>`;
    const html = `<html><body>${island}</body></html>`;
    expect(parseSlideshowManifest(html)).toEqual(manifest);
    expect(slideshowIslandRegex("i").exec(html)?.[1]).toBe(json);
    expect((island + island).replace(slideshowIslandRegex("gi"), "")).toBe("");
  });

  it.each([" ", "\t", "\n", "\r\n", "\f"])(
    "reads and removes islands with HTML whitespace before the closing bracket %j",
    (space) => {
      const manifest = { slides: [{ sceneId: "a" }, { sceneId: "b" }] };
      const json = JSON.stringify(manifest);
      const island = `<script type="application/hyperframes-slideshow+json">${json}</script${space}>`;

      expect(parseSlideshowManifest(island)).toEqual(manifest);
      expect(slideshowIslandRegex("i").exec(island)?.[1]).toBe(json);
      expect((island + island).replace(slideshowIslandRegex("gi"), "")).toBe("");
    },
  );

  it("does not treat a longer closing tag name as the end of an island", () => {
    const island =
      '<script type="application/hyperframes-slideshow+json">{"slides":[]}</scripture>';
    expect(parseSlideshowManifest(island)).toBeNull();
    expect(slideshowIslandRegex("i").test(island)).toBe(false);
  });

  it("finds the island in every page exactly where the island regex does", () => {
    const viaRegex = (html: string) => {
      const raw = slideshowIslandRegex("i").exec(html)?.[1]?.trim();
      return raw
        ? parseSlideshowManifest(
            `<script type="application/hyperframes-slideshow+json">${raw}</script>`,
          )
        : null;
    };
    const outcome = (read: () => unknown) => {
      try {
        return { value: read() };
      } catch (error) {
        return { error: String(error) };
      }
    };
    const tokens = [
      "<script",
      "<SCRIPT ",
      ">",
      "</script>",
      "</SCRIPT>",
      "</script >",
      ' type="application/hyperframes-slideshow+json"',
      " TYPE = 'APPLICATION/HYPERFRAMES-SLIDESHOW+JSON'",
      ' type="text/javascript"',
      '{"slides":[{"sceneId":"a"}]}',
      "{",
      " ",
      "\n",
      "x",
    ];
    let seed = 3;
    const next = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
    for (let i = 0; i < 20_000; i++) {
      const html = Array.from(
        { length: 1 + Math.floor(next() * 16) },
        () => tokens[Math.floor(next() * tokens.length)],
      ).join("");
      expect(
        outcome(() => parseSlideshowManifest(html)),
        html,
      ).toEqual(outcome(() => viaRegex(html)));
    }
  });

  it("reads a 4 MB page of unclosed script tags in well under a second", () => {
    const html = "<script ".repeat(500_000);
    const started = performance.now();
    expect(parseSlideshowManifest(html)).toBeNull();
    expect(performance.now() - started).toBeLessThan(1000);
  });

  it("throws when slideSequences is present but not an array", () => {
    const html = `<script type="application/hyperframes-slideshow+json">
      { "slides": [{ "sceneId": "a" }], "slideSequences": {} }
    </script>`;
    expect(() => parseSlideshowManifest(html)).toThrow();
  });

  it("rejects a non-object manifest (e.g. a JSON array)", () => {
    const html = `<script type="application/hyperframes-slideshow+json">[42, null]</script>`;
    expect(() => parseSlideshowManifest(html)).toThrow();
  });

  it("throws when a slide entry is malformed (sceneId not a string)", () => {
    const html = `<script type="application/hyperframes-slideshow+json">
      { "slides": [{ "sceneId": 42 }] }
    </script>`;
    expect(() => parseSlideshowManifest(html)).toThrow();
  });

  it.each(['"0"', "null", "true", "{}", "[]", "1e400"])(
    "rejects nonnumeric or nonfinite slide bounds %s in main-line and branch slides",
    (value) => {
      for (const field of ["startTime", "endTime"]) {
        const slide = `{"sceneId":"a","${field}":${value}}`;
        for (const manifest of [
          `{"slides":[${slide}]}`,
          `{"slides":[],"slideSequences":[{"id":"deep","label":"Deep","slides":[${slide}]}]}`,
        ]) {
          const html = `<script type="application/hyperframes-slideshow+json">${manifest}</script>`;
          expect(() => parseSlideshowManifest(html)).toThrow("not a valid SlideshowManifest");
        }
      }
    },
  );

  it.each([
    null,
    42,
    "branch",
    [],
    {},
    { id: 1, label: "Go", target: "deep" },
    { id: "h1", label: null, target: "deep" },
    { id: "h1", label: "Go", target: [] },
    { id: "h1", label: "Go", target: "deep", region: null },
    { id: "h1", label: "Go", target: "deep", region: { x: 10, y: 20 } },
    { id: "h1", label: "Go", target: "deep", region: { x: "10", y: 20, w: 30, h: 40 } },
  ])("rejects malformed hotspot %j in main-line and branch slides", (hotspot) => {
    for (const manifest of [
      { slides: [{ sceneId: "a", hotspots: [hotspot] }] },
      {
        slides: [{ sceneId: "a" }],
        slideSequences: [
          { id: "deep", label: "Deep", slides: [{ sceneId: "c", hotspots: [hotspot] }] },
        ],
      },
    ]) {
      const html = `<script type="application/hyperframes-slideshow+json">${JSON.stringify(manifest)}</script>`;
      expect(() => parseSlideshowManifest(html)).toThrow("not a valid SlideshowManifest");
    }
  });

  it("preserves valid hotspot regions and optional hotspot arrays", () => {
    const manifest = {
      slides: [
        {
          sceneId: "a",
          hotspots: [
            { id: "h1", label: "Go", target: "deep", region: { x: 0, y: 12.5, w: 100, h: 20 } },
          ],
        },
      ],
      slideSequences: [{ id: "deep", label: "Deep", slides: [{ sceneId: "c", hotspots: [] }] }],
    };
    const html = `<script type="application/hyperframes-slideshow+json">${JSON.stringify(manifest)}</script>`;
    expect(parseSlideshowManifest(html)).toEqual(manifest);
  });

  it("rejects a hotspot region whose JSON number overflows to infinity", () => {
    const html = `<script type="application/hyperframes-slideshow+json">
      {"slides":[{"sceneId":"a","hotspots":[{"id":"h1","label":"Go","target":"deep","region":{"x":1e400,"y":0,"w":30,"h":20}}]}]}
    </script>`;
    expect(() => parseSlideshowManifest(html)).toThrow("not a valid SlideshowManifest");
  });
});

describe("resolveSlideshow", () => {
  it("resolves scene time ranges and sorts fragments", () => {
    const m = parseSlideshowManifest(ISLAND);
    if (!m) throw new Error("manifest expected");
    const { resolved, errors } = resolveSlideshow(m, SCENES);
    expect(errors).toEqual([]);
    expect(resolved.slides[0].start).toBe(0);
    expect(resolved.slides[0].end).toBe(5);
    expect(resolved.slides[0].fragments).toEqual([1.0, 2.0]); // sorted
    expect(resolved.sequences.deep.slides[0].start).toBe(10);
  });

  it("honors explicit startTime/endTime overrides", () => {
    const m: import("./slideshow.types").SlideshowManifest = {
      slides: [{ sceneId: "a", startTime: 1, endTime: 4 }],
    };
    const { resolved } = resolveSlideshow(m, SCENES);
    expect(resolved.slides[0].start).toBe(1);
    expect(resolved.slides[0].end).toBe(4);
  });

  it("reports an error for an unresolved sceneId", () => {
    const m: import("./slideshow.types").SlideshowManifest = {
      slides: [{ sceneId: "missing" }],
    };
    const { errors } = resolveSlideshow(m, SCENES);
    expect(errors.some((e) => e.includes("missing"))).toBe(true);
  });

  it("flags duplicate slideSequence ids instead of silently overwriting", () => {
    const m: import("./slideshow.types").SlideshowManifest = {
      slides: [{ sceneId: "a" }],
      slideSequences: [
        { id: "dup", label: "First", slides: [{ sceneId: "c" }] },
        { id: "dup", label: "Second", slides: [{ sceneId: "c" }] },
      ],
    };
    const { errors } = resolveSlideshow(m, SCENES);
    expect(errors.some((e) => e.includes("duplicate slideSequence id"))).toBe(true);
  });

  it("reports an error for a fragment outside the slide range", () => {
    const m: import("./slideshow.types").SlideshowManifest = {
      slides: [{ sceneId: "a", fragments: [99] }],
    };
    const { errors } = resolveSlideshow(m, SCENES);
    expect(errors.some((e) => e.includes("fragment"))).toBe(true);
  });

  it("reports an error for a hotspot target with no sequence", () => {
    const m: import("./slideshow.types").SlideshowManifest = {
      slides: [{ sceneId: "a", hotspots: [{ id: "h", label: "x", target: "nope" }] }],
    };
    const { errors } = resolveSlideshow(m, SCENES);
    expect(errors.some((e) => e.includes("nope"))).toBe(true);
  });

  it("reports an error for overlapping main-line slides", () => {
    const m: import("./slideshow.types").SlideshowManifest = {
      slides: [
        { sceneId: "a", startTime: 0, endTime: 6 },
        { sceneId: "b", startTime: 5, endTime: 10 },
      ],
    };
    const { errors } = resolveSlideshow(m, SCENES);
    expect(errors.some((e) => e.includes("overlap"))).toBe(true);
  });

  // Partial-override cases
  it("fills missing endTime from scene when only startTime is provided and scene exists", () => {
    const m: import("./slideshow.types").SlideshowManifest = {
      slides: [{ sceneId: "a", startTime: 2 }],
    };
    const { resolved, errors } = resolveSlideshow(m, SCENES);
    expect(errors).toEqual([]);
    expect(resolved.slides[0].start).toBe(2);
    expect(resolved.slides[0].end).toBe(5); // scene a: start=0, duration=5
  });

  it("fills missing startTime from scene when only endTime is provided and scene exists", () => {
    const m: import("./slideshow.types").SlideshowManifest = {
      slides: [{ sceneId: "a", endTime: 3 }],
    };
    const { resolved, errors } = resolveSlideshow(m, SCENES);
    expect(errors).toEqual([]);
    expect(resolved.slides[0].start).toBe(0); // scene a: start=0
    expect(resolved.slides[0].end).toBe(3);
  });

  it("reports an error when startTime is past the scene end", () => {
    const m: import("./slideshow.types").SlideshowManifest = {
      slides: [{ sceneId: "a", startTime: 6 }],
    };
    const { errors } = resolveSlideshow(m, SCENES);
    expect(errors).toEqual(['slide "a" has endTime (5) <= startTime (6)']);
  });

  it("reports an error when endTime is before the scene start", () => {
    const m: import("./slideshow.types").SlideshowManifest = {
      slides: [{ sceneId: "b", endTime: 4 }],
    };
    const { errors } = resolveSlideshow(m, SCENES);
    expect(errors).toEqual(['slide "b" has endTime (4) <= startTime (5)']);
  });

  it("reports a clear error when only startTime is provided but scene is absent", () => {
    const m: import("./slideshow.types").SlideshowManifest = {
      slides: [{ sceneId: "x", startTime: 2 }],
    };
    const { errors } = resolveSlideshow(m, SCENES);
    expect(errors).toHaveLength(1);
    // Must mention the missing bound (endTime), not the misleading "unresolved sceneId"
    expect(errors.some((e) => e.includes("endTime"))).toBe(true);
    expect(errors.some((e) => e.includes("unresolved sceneId"))).toBe(false);
  });

  it("reports a clear error when only endTime is provided but scene is absent", () => {
    const m: import("./slideshow.types").SlideshowManifest = {
      slides: [{ sceneId: "x", endTime: 5 }],
    };
    const { errors } = resolveSlideshow(m, SCENES);
    expect(errors).toHaveLength(1);
    // Must mention the missing bound (startTime), not the misleading "unresolved sceneId"
    expect(errors.some((e) => e.includes("startTime"))).toBe(true);
    expect(errors.some((e) => e.includes("unresolved sceneId"))).toBe(false);
  });

  it("reports an error for an inverted explicit range (endTime <= startTime)", () => {
    const m: import("./slideshow.types").SlideshowManifest = {
      slides: [{ sceneId: "a", startTime: 5, endTime: 2 }],
    };
    const { errors } = resolveSlideshow(m, SCENES);
    expect(errors.some((e) => e.includes("endTime") && e.includes("startTime"))).toBe(true);
  });

  it("de-duplicates fragments before resolving", () => {
    const m: import("./slideshow.types").SlideshowManifest = {
      slides: [{ sceneId: "a", fragments: [2, 1, 2, 1, 3] }],
    };
    const { resolved, errors } = resolveSlideshow(m, SCENES);
    expect(errors).toEqual([]);
    expect(resolved.slides[0].fragments).toEqual([1, 2, 3]);
  });

  it("reports an error for a hotspot targeting an empty sequence", () => {
    const m: import("./slideshow.types").SlideshowManifest = {
      slides: [{ sceneId: "a", hotspots: [{ id: "h", label: "x", target: "empty" }] }],
      slideSequences: [{ id: "empty", label: "Empty", slides: [] }],
    };
    const { errors } = resolveSlideshow(m, SCENES);
    expect(errors.some((e) => e.includes("empty sequence"))).toBe(true);
  });

  it("full override with no scene produces no error", () => {
    const m: import("./slideshow.types").SlideshowManifest = {
      slides: [{ sceneId: "noexist", startTime: 1, endTime: 4 }],
    };
    const { resolved, errors } = resolveSlideshow(m, SCENES);
    expect(errors).toEqual([]);
    expect(resolved.slides[0].start).toBe(1);
    expect(resolved.slides[0].end).toBe(4);
  });

  it("parses and carries through the per-slide autoplay flag", () => {
    const island = `<script type="application/hyperframes-slideshow+json">
      { "slides": [ { "sceneId": "a", "autoplay": true }, { "sceneId": "b" } ] }
    </script>`;
    const m = parseSlideshowManifest(island);
    expect(m?.slides[0].autoplay).toBe(true);
    expect(m?.slides[1].autoplay).toBeUndefined();
    const { resolved } = resolveSlideshow(m!, SCENES);
    expect(resolved.slides[0].autoplay).toBe(true);
    expect(resolved.slides[1].autoplay).toBeUndefined();
  });

  it("rejects a manifest whose slide autoplay is not a boolean", () => {
    const island = `<script type="application/hyperframes-slideshow+json">
      { "slides": [ { "sceneId": "a", "autoplay": "yes" } ] }
    </script>`;
    expect(() => parseSlideshowManifest(island)).toThrow();
  });
});
