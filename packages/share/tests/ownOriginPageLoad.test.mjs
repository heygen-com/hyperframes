import assert from "node:assert/strict";
import test from "node:test";
import { isPageType, pageLoadFromAnotherOrigin } from "../src/ownOriginPageLoad.mjs";

const host = "127.0.0.1:4100";
const own = `http://${host}/index.html`;

test("fetch metadata decides when the browser sends it", () => {
  /** @type {[string, string | undefined, string][]} */
  const rows = [
    ["none", "document", "serve"],
    ["same-origin", "document", "serve"],
    ["same-origin", "iframe", "serve"],
    ["cross-site", "document", "refuse"],
    ["same-site", "document", "refuse"],
    ["cross-site", "iframe", "refuse"],
    ["cross-site", "frame", "refuse"],
    ["cross-site", "embed", "refuse"],
    ["cross-site", "object", "refuse"],
    ["cross-site", "fencedframe", "refuse"],
    ["a-value-from-a-later-browser", "document", "refuse"],
    ["cross-site", "image", "serve"],
    ["cross-site", "script", "serve"],
    ["same-site", "empty", "serve"],
    ["cross-site", undefined, "refuse-if-page"],
  ];
  for (const [fetchSite, fetchDest, verdict] of rows) {
    assert.equal(
      pageLoadFromAnotherOrigin({ fetchSite, fetchDest, host }),
      verdict,
      `${fetchSite} ${fetchDest}`,
    );
  }
});

test("fetch metadata wins over a Referer that names this host", () => {
  const headers = { fetchSite: "cross-site", fetchDest: "document", host, referer: own };
  assert.equal(pageLoadFromAnotherOrigin(headers), "refuse");
});

test("a caller can keep its own answer for framed loads", () => {
  const framed = { fetchSite: "cross-site", fetchDest: "iframe", host };
  assert.equal(pageLoadFromAnotherOrigin(framed, ["document"]), "serve");
  const topLevel = { fetchSite: "cross-site", fetchDest: "document", host };
  assert.equal(pageLoadFromAnotherOrigin(topLevel, ["document"]), "refuse");
});

test("without fetch metadata, an Origin or Referer naming another host refuses a page", () => {
  for (const headers of [
    { referer: "http://elsewhere.example/" },
    { referer: `http://127.0.0.1:9/` },
    { referer: `http://localhost:4100/` },
    { referer: "not a url" },
    { origin: "http://elsewhere.example" },
    { origin: "null" },
    { origin: `http://${host}`, referer: "http://elsewhere.example/" },
  ]) {
    assert.equal(
      pageLoadFromAnotherOrigin({ host, ...headers }),
      "refuse-if-page",
      JSON.stringify(headers),
    );
  }
  assert.equal(pageLoadFromAnotherOrigin({ referer: own }), "refuse-if-page");
});

test("without fetch metadata, a request that names no other host is served", () => {
  for (const headers of [
    {},
    { referer: own },
    { origin: `http://${host}` },
    { referer: own.toUpperCase() },
  ]) {
    assert.equal(pageLoadFromAnotherOrigin({ host, ...headers }), "serve", JSON.stringify(headers));
  }
  assert.equal(pageLoadFromAnotherOrigin({ host: "render-box:4100" }), "serve");
});

test("a page is an answer typed text/html", () => {
  for (const type of ["text/html", "text/html; charset=utf-8", " TEXT/HTML"])
    assert.equal(isPageType(type), true);
  for (const type of ["text/plain", "image/png", "application/json", "", null, undefined]) {
    assert.equal(isPageType(type), false);
  }
});
