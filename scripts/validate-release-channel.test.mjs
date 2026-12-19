import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  expectedDistTag,
  getPrereleaseId,
  normalizeRemoteBranches,
  validateReleaseChannel,
} from "./validate-release-channel.mjs";

describe("release channel validation", () => {
  it("derives dist-tags from stable and prerelease versions", () => {
    assert.equal(getPrereleaseId("0.4.24"), null);
    assert.equal(getPrereleaseId("0.4.24-alpha.1"), "alpha");
    assert.equal(expectedDistTag("0.4.24"), "latest");
    assert.equal(expectedDistTag("0.4.24-alpha.1"), "alpha");
  });

  it("allows a stable release from a reviewed release PR", () => {
    const errors = validateReleaseChannel({
      version: "0.4.24",
      distTag: "latest",
      source: "release-pr",
      releaseRef: "release/v0.4.24",
      remoteBranches: [],
    });

    assert.deepEqual(errors, []);
  });

  it("blocks stable tag pushes even when reachable from main", () => {
    const errors = validateReleaseChannel({
      version: "0.4.24",
      distTag: "latest",
      source: "tag",
      releaseRef: "",
      remoteBranches: ["origin/main", "origin/next"],
    });

    assert.equal(errors.length, 1);
    assert.match(errors[0], /Stable tag publishing is disabled/);
  });

  it("blocks stable tags that only live on an unmerged release branch", () => {
    const errors = validateReleaseChannel({
      version: "0.4.24",
      distTag: "latest",
      source: "tag",
      releaseRef: "",
      remoteBranches: ["origin/release/v0.4.24"],
    });

    assert.equal(errors.length, 1);
    assert.match(errors[0], /Stable tag publishing is disabled/);
  });

  it("allows alpha tags reachable from next", () => {
    const errors = validateReleaseChannel({
      version: "0.4.24-alpha.1",
      distTag: "alpha",
      source: "tag",
      releaseRef: "",
      remoteBranches: ["origin/next"],
    });

    assert.deepEqual(errors, []);
  });

  // fails without the fix: the documented main source passed the workflow's own check, then failed here.
  it("allows a prerelease tag reachable only from main", () => {
    const errors = validateReleaseChannel({
      version: "0.4.24-alpha.1",
      distTag: "alpha",
      source: "tag",
      releaseRef: "",
      remoteBranches: ["origin/main"],
    });

    assert.deepEqual(errors, []);
  });

  it("blocks a prerelease tag on no allowed branch", () => {
    const errors = validateReleaseChannel({
      version: "0.4.24-alpha.1",
      distTag: "alpha",
      source: "tag",
      releaseRef: "",
      remoteBranches: ["origin/fix/something"],
    });

    assert.equal(errors.length, 1);
    assert.match(errors[0], /alpha releases must be reachable from origin\/main, origin\/next/);
  });

  it("blocks dist-tag mismatches", () => {
    const errors = validateReleaseChannel({
      version: "0.4.24-alpha.1",
      distTag: "latest",
      source: "tag",
      releaseRef: "",
      remoteBranches: ["origin/next"],
    });

    assert.equal(errors.length, 1);
    assert.match(errors[0], /must publish with npm dist-tag "alpha"/);
  });

  it("keeps merged release PRs stable-only", () => {
    const errors = validateReleaseChannel({
      version: "0.4.24-alpha.1",
      distTag: "alpha",
      source: "release-pr",
      releaseRef: "release/v0.4.24-alpha.1",
      remoteBranches: [],
    });

    assert.equal(errors.length, 2);
    assert.match(errors.join("\n"), /release\/vX\.Y\.Z/);
    assert.match(errors.join("\n"), /stable releases only/);
  });

  it("rejects an unknown release source", () => {
    const errors = validateReleaseChannel({
      version: "0.4.24",
      distTag: "latest",
      source: "workflow_dispatch",
      releaseRef: "",
      remoteBranches: ["origin/main"],
    });

    assert.deepEqual(errors, ['Unsupported release source "workflow_dispatch".']);
  });

  it("normalizes git branch output", () => {
    assert.deepEqual(
      normalizeRemoteBranches("  origin/HEAD -> origin/main\n* origin/main\n  origin/next\n"),
      ["origin/main", "origin/next"],
    );
  });
});
