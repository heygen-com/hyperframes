import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { PREVIEW_ASSET_REVISION_PARAM } from "@hyperframes/core/preview-quality";
import { withAssetStamps } from "./assetStamp.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

it("stamps an asset the disk names in another Unicode form, and not one that is missing", () => {
  const dir = mkdtempSync(join(tmpdir(), "hf-stamp-unicode-"));
  dirs.push(dir);
  writeFileSync(join(dir, "Imagén.png".normalize("NFD")), "png");
  const html = withAssetStamps(
    `<img src="${"Imagén.png".normalize("NFC")}"><img src="Missing.png">`,
    dir,
  );
  const [found, missing] = [...html.matchAll(/<img src="([^"]*)"/g)].map((m) => m[1]);
  expect(found).toContain(`${PREVIEW_ASSET_REVISION_PARAM}=`);
  expect(missing).toBe("Missing.png");
});
