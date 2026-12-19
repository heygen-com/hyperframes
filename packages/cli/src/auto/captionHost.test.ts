import { lintHyperframeHtml } from "@hyperframes/lint";
import { trackKindOf } from "@hyperframes/parsers";
import { expect, it } from "vitest";
import { captionHost } from "./layout.js";

const clip = { seconds: 12, width: 1080, height: 1920 };
const page = (rows: string[]) => `<!doctype html><html><body>
  <div id="root" data-composition-id="main" data-start="0" data-duration="12" data-width="1080" data-height="1920">
    <div id="auto-p1" data-composition-id="auto-p1" data-composition-src="compositions/auto-p1.html" data-start="1" data-duration="3" data-track-index="1" data-width="1080" data-height="1920"></div>
${rows.join("\n")}
  </div>
</body></html>`;
const captionCodes = new Set(["caption_track_kind_missing", "multiple_caption_tracks"]);

// fails without the fix: the style's captions host carried no track kind, so timelines read it as graphics.
it("marks a style's captions host as captions", async () => {
  const row = captionHost(
    "auto-auto-captions",
    "Captions",
    "auto-captions",
    "compositions/auto-captions.html",
    clip,
  );
  const attrs = Object.fromEntries(
    [...row.matchAll(/([\w-]+)="([^"]*)"/g)].map((m) => [m[1], m[2]]),
  );
  expect(trackKindOf({ tag: "div", attrs, children: [] })).toEqual({
    kind: "captions",
    source: "attribute",
  });
  const { findings } = await lintHyperframeHtml(page([row]));
  expect(findings.filter(({ code }) => captionCodes.has(code))).toEqual([]);
});

// fails without the fix: each caption treatment sat on its own track, splitting captions over several.
it("puts every caption treatment on one captions track", async () => {
  const rows = ["pop", "karaoke", "sub"].map((id) =>
    captionHost(`auto-${id}`, id, id, `compositions/auto-${id}.html`, clip),
  );
  expect(new Set(rows.map((row) => /data-track-index="(\d+)"/.exec(row)?.[1]))).toEqual(
    new Set(["2"]),
  );
  const { findings } = await lintHyperframeHtml(page(rows));
  expect(findings.filter(({ code }) => captionCodes.has(code))).toEqual([]);
});

it("escapes a treatment's name in its label", () => {
  expect(captionHost("auto-x", 'Big "bold"', "x", "compositions/auto-x.html", clip)).toContain(
    'data-label="Big &quot;bold&quot;"',
  );
});
