import assert from "node:assert/strict";
import test from "node:test";
import { carriesSignInReturn, inertRefusal } from "../src/signInReturn.mjs";

test("a query that names code or state carries a sign-in return", () => {
  for (const target of [
    "http://127.0.0.1:3002/?code=c&state=s",
    "http://127.0.0.1:3002/api/projects?x=1&state=s",
    "/index.html?state=",
    "/a?%63ode=c",
    "/a?x=1&code",
    "//?code=c",
  ]) {
    assert.equal(carriesSignInReturn(target), true, target);
  }
});

test("other queries, paths and fragments do not", () => {
  for (const target of [
    "http://127.0.0.1:3002/",
    "http://127.0.0.1:3002/code?x=1",
    "/?codec=h264&statement=1",
    "/?CODE=c&State=s",
    "/?x=code",
    "/#?code=c",
    "/a?x=1#code=c",
    "/a?b?code=c",
    "",
  ]) {
    assert.equal(carriesSignInReturn(target), false, target);
  }
});

test("the refusal is a 404 that runs no script and is not framed or cached", async () => {
  const response = inertRefusal();
  assert.equal(response.status, 404);
  assert.equal(await response.text(), "Not found");
  assert.equal(
    response.headers.get("content-security-policy"),
    "sandbox; default-src 'none'; frame-ancestors 'none'",
  );
  assert.equal(response.headers.get("cache-control"), "no-store");
});
