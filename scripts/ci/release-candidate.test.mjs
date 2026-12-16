import assert from "node:assert/strict";
import test from "node:test";
import { queueCandidates, reviewCandidates } from "./release-candidate.mjs";

const REPO = "heygen-com/hyperframes";
// A merge group recorded on this repository: #10320 then #10324, each on its own queue branch.
const BASE = "30545857db2c7aa7f423e45d57d28b39428b9e11";
const FIRST = "3b8dde4b02aabbf5519a18de1a0e5fedf4eb66d2";
const SECOND = "5cbd5ef030284ca0bcb43fbf746e8427b165b994";
const commits = [
  {
    sha: FIRST,
    parent: BASE,
    subject: "perf(parsers): remove and move many tweens with one parse (#10320)",
  },
  {
    sha: SECOND,
    parent: FIRST,
    subject:
      "test(cli): read the process table without blocking concurrent tests on Windows (#10324)",
  },
];
const refs = [
  { sha: FIRST, name: `refs/heads/gh-readonly-queue/main/pr-10320-${BASE}` },
  { sha: SECOND, name: `refs/heads/gh-readonly-queue/main/pr-10324-${FIRST}` },
];
const pull = (number, ref, repo = REPO) => ({
  number,
  base: { ref: "main" },
  head: { ref, repo: { full_name: repo } },
});
const ordinary = {
  10320: pull(10320, "perf/parsers-span-retime"),
  10324: pull(10324, "fix/warmcheck-impostor-flake"),
};
const reader = (pulls) => (number) => {
  if (!pulls[number]) throw new Error("Not Found");
  return pulls[number];
};
const classify = (overrides = {}) =>
  queueCandidates({ commits, refs, readPull: reader(ordinary), repo: REPO, ...overrides });

test("a release branch is a candidate in review whatever its diff; a fork's or an ordinary branch is not", () => {
  assert.deepEqual(reviewCandidates({ pull: pull(1, "release/v0.10.40"), repo: REPO, head: "m" }), [
    "m",
  ]);
  assert.deepEqual(
    reviewCandidates({
      pull: pull(1, "release/v0.10.40", "someone/hyperframes"),
      repo: REPO,
      head: "m",
    }),
    [],
  );
  assert.deepEqual(reviewCandidates({ pull: pull(1, "fix/thing"), repo: REPO, head: "m" }), []);
});

test("an ordinary group has no candidate", () => {
  assert.deepEqual(classify(), { candidates: [], errors: [] });
});

// fails without the fix: only the group head was classified, by its file diff.
test("a release ahead of an ordinary pull request is checked at its own commit, not the group head", () => {
  const pulls = { ...ordinary, 10320: pull(10320, "release/v0.10.40") };
  assert.deepEqual(classify({ readPull: reader(pulls) }), { candidates: [FIRST], errors: [] });
});

test("a release behind an ordinary pull request is checked at the group head", () => {
  const pulls = { ...ordinary, 10324: pull(10324, "release/v0.10.40") };
  assert.deepEqual(classify({ readPull: reader(pulls) }), { candidates: [SECOND], errors: [] });
});

// fails without the fix: the subject's number alone chose which pull request a commit belonged to.
test("a subject naming another existing pull request than its queue branch fails, naming the commit", () => {
  const relabelled = [commits[0], { ...commits[1], subject: "chore: release v0.10.40 (#10320)" }];
  const { errors } = classify({ commits: relabelled });
  assert.equal(errors.length, 1);
  assert.match(
    errors[0],
    new RegExp(`^${SECOND}'s queue branch is #10324, its subject names #10320`),
  );
});

test("a commit with no queue branch, two of them, or one built on another parent fails, naming it", () => {
  assert.match(
    classify({ refs: [refs[1]] }).errors[0],
    new RegExp(`^${FIRST} has 0 merge queue branches`),
  );
  const twice = [
    ...refs,
    { sha: FIRST, name: `refs/heads/gh-readonly-queue/main/pr-10399-${BASE}` },
  ];
  assert.match(
    classify({ refs: twice }).errors[0],
    new RegExp(`^${FIRST} has 2 merge queue branches`),
  );
  const moved = [
    { sha: FIRST, name: `refs/heads/gh-readonly-queue/main/pr-10320-${SECOND}` },
    refs[1],
  ];
  assert.match(
    classify({ refs: moved }).errors[0],
    new RegExp(`^${FIRST}'s queue branch .* names another parent`),
  );
});

test("a failed pull request lookup, or one not into main, fails naming the commit", () => {
  const { errors } = classify({ readPull: reader({ 10324: ordinary[10324] }) });
  assert.match(errors[0], new RegExp(`^${FIRST}: reading #10320 failed: Not Found`));
  const elsewhere = { ...ordinary, 10324: { ...ordinary[10324], base: { ref: "next" } } };
  assert.match(
    classify({ readPull: reader(elsewhere) }).errors[0],
    new RegExp(`^${SECOND}: #10324 is not`),
  );
  assert.deepEqual(classify({ commits: [] }).errors, ["the merge group has no commits"]);
});
