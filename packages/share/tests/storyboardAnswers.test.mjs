import { test } from "node:test";
import assert from "node:assert/strict";
import { bindShareHost } from "../src/host.mjs";
import { ReviewFailed, reviewClient } from "../src/reviewClient.mjs";
import { signedInRequest } from "../src/signedInRequest.mjs";

// fails without the fix: the storyboard read named no answers, so a host's API tracing counted "no storyboard" (404)
// as a failed request.
test("a project with no storyboard is an answer to the storyboard read, not a failed request", async (t) => {
  const answers = [];
  bindShareHost({
    signedInRequest: (deps) =>
      signedInRequest({ ...deps, trace: (init, own) => (answers.push(own), init) }),
  });
  t.after(() => bindShareHost({ signedInRequest }));
  const client = reviewClient({
    access: async () => ({
      token: "t",
      owner: "owner",
      heygen: "https://api.example.test",
      heygenApi: "",
    }),
    fetchImpl: async () =>
      Response.json({ code: 404, message: "Storyboard is unavailable" }, { status: 404 }),
  });
  await assert.rejects(client.storyboard("p1"), (error) => {
    assert.ok(error instanceof ReviewFailed);
    assert.equal(error.status, 404);
    return true;
  });
  assert.deepEqual(answers, [[404]]);
});
