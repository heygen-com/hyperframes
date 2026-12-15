import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { GSAP_CDN_VERSION, gsapCdnDist } from "@hyperframes/core/gsap-cdn";
import { _setDownloadFetchForTests } from "@hyperframes/engine";
import { inlineExternalScripts } from "./htmlCompiler.js";
import { GSAP_VENDOR_DIR_ENV } from "./bundledScripts.js";
import { defaultLogger } from "../logger.js";

const URL_ = `${gsapCdnDist()}gsap.min.js`;
const BYTES = "var gsap = 1;";
const page = (src: string, extra = "") =>
  `<html><body><script src="${src}"${extra}></script></body></html>`;
const failingFetch = () =>
  mock(async () => {
    throw new TypeError("net::ERR_INTERNET_DISCONNECTED");
  }) as unknown as typeof fetch;

/** The host's copy of `version`, laid out as the CLI ships it: `<root>/gsap@<version>/dist`. */
const ship = (version: string, file: string, bytes: string) => {
  const at = join(root, `gsap@${version}`, "dist");
  mkdirSync(at, { recursive: true });
  writeFileSync(join(at, file), bytes);
  return at;
};

let root: string;
const realEnv = process.env[GSAP_VENDOR_DIR_ENV];
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "gsap-vendor-"));
  process.env[GSAP_VENDOR_DIR_ENV] = ship(GSAP_CDN_VERSION, "gsap.min.js", BYTES);
});
afterEach(() => {
  _setDownloadFetchForTests();
  if (realEnv === undefined) delete process.env[GSAP_VENDOR_DIR_ENV];
  else process.env[GSAP_VENDOR_DIR_ENV] = realEnv;
  rmSync(root, { recursive: true, force: true });
});

describe("the host's own GSAP needs no network", () => {
  // fails without the fix: with the network gone the script stayed an external tag and the render failed.
  it("inlines the default CDN's gsap.min.js from the host's copy when fetch fails", async () => {
    const fetch = failingFetch();
    _setDownloadFetchForTests(fetch);
    expect(await inlineExternalScripts(page(URL_))).toContain(BYTES);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("downloads as before when the host ships no copy", async () => {
    delete process.env[GSAP_VENDOR_DIR_ENV];
    _setDownloadFetchForTests(mock(async () => new Response("var net = 1;")));
    expect(await inlineExternalScripts(page(URL_))).toContain("var net = 1;");
  });

  it("leaves a version the host does not ship, and a mirror's URL, to the network", async () => {
    _setDownloadFetchForTests(mock(async () => new Response("var net = 1;")));
    for (const other of [
      "https://cdn.jsdelivr.net/npm/gsap@3.12.5/dist/gsap.min.js",
      `https://mirror.example.com/gsap@${GSAP_CDN_VERSION}/dist/gsap.min.js`,
    ]) {
      expect(await inlineExternalScripts(page(other))).toContain("var net = 1;");
    }
  });

  // fails without the fix: our caption templates write gsap@3.14.2, and with jsDelivr blocked every export failed.
  it("inlines another version the host ships, and its plugins, with no network", async () => {
    ship("3.14.2", "gsap.min.js", "var gsap = 3142;");
    ship("3.14.2", "CustomEase.min.js", "var ease = 3142;");
    const fetch = failingFetch();
    _setDownloadFetchForTests(fetch);
    const old = "https://cdn.jsdelivr.net/npm/gsap@3.14.2/dist/";
    const html = await inlineExternalScripts(
      `<html><body><script src="${old}gsap.min.js"></script><script src="${old}CustomEase.min.js"></script></body></html>`,
    );
    expect(html).toContain("var gsap = 3142;");
    expect(html).toContain("var ease = 3142;");
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe("the producer's own copy, where no host names one", () => {
  // Where build.mjs puts it: beside the built modules, as this test file sits beside the source one.
  const own = fileURLToPath(new URL("./vendor", import.meta.url));
  const ownDist = join(own, "npm", `gsap@${GSAP_CDN_VERSION}`, "dist");
  const OWN_BYTES = "var gsap = 'own';";
  beforeEach(() => {
    mkdirSync(ownDist, { recursive: true });
    writeFileSync(join(ownDist, "gsap.min.js"), OWN_BYTES);
  });
  afterEach(() => rmSync(own, { recursive: true, force: true }));

  // fails without the fix: a server render with the setting unset downloaded GSAP, and failed when the CDN did.
  it("inlines the default CDN's gsap.min.js with the setting unset and no network", async () => {
    delete process.env[GSAP_VENDOR_DIR_ENV];
    const fetch = failingFetch();
    _setDownloadFetchForTests(fetch);
    expect(await inlineExternalScripts(page(URL_))).toContain(OWN_BYTES);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("gives way to the host's setting, an empty one included", async () => {
    _setDownloadFetchForTests(mock(async () => new Response("var net = 1;")));
    const named = await inlineExternalScripts(page(URL_));
    expect(named).toContain(BYTES);
    expect(named).not.toContain(OWN_BYTES);
    process.env[GSAP_VENDOR_DIR_ENV] = "";
    expect(await inlineExternalScripts(page(URL_))).toContain("var net = 1;");
  });
});

describe("a GSAP 3 file the CDN cannot bring", () => {
  const other = "https://cdn.jsdelivr.net/npm/gsap@3.12.5/dist/gsap.min.js";

  // fails without the fix: the tag stayed external, so the render browser failed on the blocked CDN too.
  it("is inlined as the host's own GSAP", async () => {
    _setDownloadFetchForTests(failingFetch());
    expect(await inlineExternalScripts(page(other))).toContain(BYTES);
  });

  it("stays the CDN's file when the CDN answers", async () => {
    _setDownloadFetchForTests(mock(async () => new Response("var gsap = 3125;")));
    const html = await inlineExternalScripts(page(other));
    expect(html).toContain("var gsap = 3125;");
    expect(html).not.toContain(BYTES);
  });

  it("is never replaced when its tag pins its bytes, nor when it is not GSAP 3 from the default CDN", async () => {
    _setDownloadFetchForTests(failingFetch());
    for (const html of [
      page(other, ' integrity="sha384-AAAA"'),
      page("https://cdn.jsdelivr.net/npm/gsap@2.1.3/dist/gsap.min.js"),
      page("https://cdn.jsdelivr.net/npm/three@0.160.0/build/three.min.js"),
      page(`https://mirror.example.com/gsap@3.12.5/dist/gsap.min.js`),
    ]) {
      expect(await inlineExternalScripts(html)).not.toContain(BYTES);
    }
  });

  const floating = ["3", "3.12"].map(
    (version) => `https://cdn.jsdelivr.net/npm/gsap@${version}/dist/gsap.min.js`,
  );

  // fails without the fix: a tag that names only GSAP's major or minor version got no stand-in, so the render failed.
  it("is inlined as the host's own GSAP when its tag names only a major or minor version", async () => {
    const warn = spyOn(defaultLogger, "warn").mockImplementation(() => {});
    _setDownloadFetchForTests(failingFetch());
    for (const src of floating) {
      expect(await inlineExternalScripts(page(src))).toContain(BYTES);
      expect(warn.mock.calls.at(-1)?.[0]).toContain(`Could not download ${src}`);
    }
    warn.mockRestore();
  });

  it("stays the CDN's file for a major or minor version when the CDN answers", async () => {
    const fetch = mock(async () => new Response("var gsap = 3999;"));
    _setDownloadFetchForTests(fetch);
    for (const src of floating) {
      const html = await inlineExternalScripts(page(src));
      expect(html).toContain("var gsap = 3999;");
      expect(html).not.toContain(BYTES);
    }
    expect(fetch).toHaveBeenCalledTimes(floating.length);
  });

  it("is never replaced for a major or minor version whose tag pins its bytes", async () => {
    _setDownloadFetchForTests(failingFetch());
    for (const src of floating) {
      const html = await inlineExternalScripts(page(src, ' integrity="sha384-AAAA"'));
      expect(html).not.toContain(BYTES);
    }
  });

  it("is never replaced for a tag that only looks like a GSAP 3 version", async () => {
    _setDownloadFetchForTests(failingFetch());
    for (const tag of ["gsap@30", "gsap@4", "gsap@3-beta", "gsap@3.12-beta", "gsap-trial@3"]) {
      const html = await inlineExternalScripts(
        page(`https://cdn.jsdelivr.net/npm/${tag}/dist/gsap.min.js`),
      );
      expect(html).not.toContain(BYTES);
    }
  });

  it("is inlined as the host's own copy of the same plugin file, never as core GSAP", async () => {
    ship(GSAP_CDN_VERSION, "ScrollTrigger.min.js", "var trigger = 1;");
    _setDownloadFetchForTests(failingFetch());
    for (const version of ["3", "3.12", "3.12.5"]) {
      const html = await inlineExternalScripts(
        page(`https://cdn.jsdelivr.net/npm/gsap@${version}/dist/ScrollTrigger.min.js`),
      );
      expect(html).toContain("var trigger = 1;");
      expect(html).not.toContain(BYTES);
    }
  });

  it("downloads when the host's copy fails the tag's integrity metadata", async () => {
    const fresh = "var fresh = 2;";
    const digest = `sha256-${createHash("sha256").update(fresh).digest("base64")}`;
    _setDownloadFetchForTests(mock(async () => new Response(fresh)));
    const result = await inlineExternalScripts(page(URL_, ` integrity="${digest}"`));
    expect(result).toContain(fresh);
    expect(result).not.toContain(BYTES);
  });
});
