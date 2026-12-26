import test from "node:test";
import assert from "node:assert/strict";
import { access, titleOf } from "../app/access.mjs";

const member = { userId: "u", orgId: "a", orgRole: "org:member" };
test("reject anonymous, absent and mismatched organizations", () => {
  assert.equal(access({}, "a", false), 401);
  assert.equal(access({ ...member, orgId: null }, "a", true), 403);
  assert.equal(access(member, "b", true), 403);
  assert.equal(access(member, "b", false), 403);
});
test("allow members and admins, restrict viewers, deny unknown roles", () => {
  assert.equal(access(member, "a", true), 200);
  assert.equal(access({ ...member, orgRole: "org:admin" }, "a", true), 200);
  const viewer = { ...member, orgRole: "org:viewer" };
  assert.equal(access(viewer, "a", false), 200);
  assert.equal(access(viewer, "a", true), 403);
  assert.equal(access({ ...member, orgRole: "unknown" }, "a", false), 403);
});
test("validate project names", () => {
  assert.equal(titleOf({ title: "  Demo " }), "Demo");
  for (const title of ["  ", null, 42, "x".repeat(101)]) assert.equal(titleOf({ title }), null);
});
