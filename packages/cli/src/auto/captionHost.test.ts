import { lintHyperframeHtml } from "@hyperframes/lint";
import { trackKindOf } from "@hyperframes/parsers";
import { expect, it } from "vitest";
import { styleCaptionHost } from "./layout.js";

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
  const row = styleCaptionHost("compositions/auto-captions.html", clip);
  const attrs = Object.fromEntries(
    [...row.matchAll(/([\w-]+)="([^"]*)"/g)].map((m) => [m[1], m[2]]),
  );
  expect(attrs["data-track-index"]).toBe("2");
  expect(trackKindOf({ tag: "div", attrs, children: [] })).toEqual({
    kind: "captions",
    source: "attribute",
  });
  const { findings } = await lintHyperframeHtml(page([row]));
  expect(findings.filter(({ code }) => captionCodes.has(code))).toEqual([]);
});
