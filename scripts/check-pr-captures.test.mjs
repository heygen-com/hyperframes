import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parse } from "yaml";

import {
  blocking,
  isFork,
  attachCommand,
  captureSources,
  checkSource,
  downloadAsset,
  duplicateCaptureProblems,
  LimitExceeded,
  evaluate,
  hasMedia,
  parseNumstat,
  rendersSame,
  parseSections,
} from "./check-pr-captures.mjs";

const ASSET = "https://github.com/user-attachments/assets/9173dafa-203a-447a-be3a-1234567890ab";
const studio = (path, binary = false) => ({ path, binary });
const captured = `## Before\n![old](${ASSET})\n\n## After\n${ASSET}\n`;

test("a PR that touches neither package needs nothing", () => {
  assert.equal(evaluate({ body: "", files: [] }).ok, true);
});

test("Before and After each with an attachment pass", () => {
  assert.equal(evaluate({ body: captured, files: [studio("packages/studio/src/A.tsx")] }).ok, true);
});

test("a missing After heading fails and names it", () => {
  const { ok, problems } = evaluate({
    body: `## Before\n![x](${ASSET})`,
    files: [studio("packages/player/src/a.ts")],
  });
  assert.equal(ok, false);
  assert.deepEqual(problems, ['no "After" heading']);
});

test("a heading with no media fails and names the section", () => {
  const body = `## Before\nlooked bad\n\n## After\n![x](${ASSET})`;
  const { problems } = evaluate({ body, files: [studio("packages/studio/src/a.ts")] });
  assert.deepEqual(problems, ['the "Before" section has no image or video']);
});

test("media in the wrong section does not count", () => {
  const body = `## What\n![x](${ASSET})\n## Before\nnone\n## After\nnone`;
  assert.equal(evaluate({ body, files: [studio("packages/studio/src/a.ts")] }).ok, false);
});

test("a local file reference is not an attachment", () => {
  assert.equal(hasMedia("![shot](./before.png)"), false);
});

test("an image link and a video link count", () => {
  assert.equal(hasMedia("[clip](https://example.com/a/b.mp4?raw=1)"), true);
  assert.equal(hasMedia("![alt](https://example.com/shot.png)"), true);
  assert.equal(hasMedia('<video src="https://example.com/x.webm"></video>'), true);
  assert.equal(hasMedia("[docs](https://example.com/page)"), false);
});

test("headings inside a code fence are ignored", () => {
  const sections = parseSections("```\n## Before\n```\n## After\nx");
  assert.deepEqual(
    sections.map((s) => s.title),
    ["After"],
  );
});

test("a nested heading stays inside its section", () => {
  const sections = parseSections(`## Before\n### Wide\n${ASSET}\n## After\nz`);
  assert.equal(hasMedia(sections[0].text), true);
});

test("No visible change passes for a small non-visual diff", () => {
  const body = "## No visible change\nrename of an internal type";
  assert.equal(evaluate({ body, files: [studio("packages/studio/src/types.ts")] }).ok, true);
});

// fails without the fix: a 700-line logic change was refused for its size alone.
test("No visible change passes for a non-visual diff of any size", () => {
  const body = "## No visible change\nx";
  const files = parseNumstat("500\t200\tpackages/studio/src/a.ts\0");
  assert.equal(evaluate({ body, files }).ok, true);
});

test("No visible change fails on a .tsx file even when tiny, and names the file", () => {
  const body = "## No visible change\nx";
  const { problems } = evaluate({ body, files: [studio("packages/studio/src/Button.tsx")] });
  assert.match(problems[0], /touches .*Button\.tsx/);
});

const component = ({
  props = "props: P",
  body = '<div className="t">{props.label}</div>',
  head = "",
} = {}) =>
  `${head}import { memo } from "react";\ninterface P { label?: string }\n` +
  `export const T = memo(function T(${props}) {\n  return ${body};\n});\n`;

// fails without the fix: a .tsx diff that only dropped a props default was refused, and honest captures of it are
// byte-identical, which the duplicate check refuses too.
test("a .tsx change to types, a component's props default or unused imports renders the same", () => {
  assert.equal(rendersSame(component({ props: "props: P = {}" }), component()), true);
  assert.equal(
    rendersSame(
      component(),
      component().replace("label?: string", "label?: string; size?: number"),
    ),
    true,
  );
  assert.equal(
    rendersSame(component(), component({ head: 'import type { X } from "./x";\n' })),
    true,
  );
});

test("a .tsx change to a className, a style, JSX, logic or a used import does not render the same", () => {
  const changes = [
    component({ body: '<div className="u">{props.label}</div>' }),
    component({ body: '<div className="t" style={{ opacity: 0.5 }}>{props.label}</div>' }),
    component({ body: '<div className="t"><b>{props.label}</b></div>' }),
    component().replace("  return ", "  if (props.label) return null;\n  return "),
    component().replace('from "react"', 'from "./reactShim"'),
  ];
  for (const after of changes) assert.equal(rendersSame(component(), after), false, after);
});

test("No visible change passes for a .tsx file that renders the same, and fails for one that does not", () => {
  const body = "## No visible change\nx";
  const same = [{ ...studio("packages/studio/src/Timeline.tsx"), rendersSame: true }];
  assert.equal(evaluate({ body, files: same }).ok, true);
  const changed = [{ ...studio("packages/studio/src/Button.tsx"), rendersSame: false }];
  assert.match(evaluate({ body, files: changed }).problems[0], /touches .*Button\.tsx/);
});

test("the gate compares a .tsx file at the merge base and the head: a props default needs no capture", () => {
  const dir = mkdtempSync(join(tmpdir(), "captures-tsx-"));
  const git = (...args) => spawnSync("git", args, { cwd: dir, encoding: "utf8" });
  const file = join(dir, "packages/studio/src/Timeline.tsx");
  const commit = (message) =>
    git("-c", "user.email=a@b", "-c", "user.name=t", "commit", "-q", "-am", message);
  git("init", "-q", "-b", "main");
  mkdirSync(join(dir, "packages/studio/src"), { recursive: true });
  writeFileSync(file, component({ props: "props: P = {}" }));
  git("add", ".");
  commit("base");
  git("switch", "-q", "-c", "change");
  writeFileSync(file, component());
  commit("drop the default");
  const copy = join(dir, "check.mjs");
  copyFileSync(new URL("./check-pr-captures.mjs", import.meta.url), copy);
  // The gate's copy sits outside the repo; CI finds typescript the same way.
  const modules = new URL("../node_modules", import.meta.url).pathname;
  const run = () =>
    spawnSync("node", [copy, "--base", "main", "--head", "HEAD"], {
      cwd: dir,
      encoding: "utf8",
      env: {
        ...process.env,
        NODE_PATH: modules,
        PR_BODY: "## No visible change\nx",
        PR_COMMENTS_FILE: "",
      },
    });
  const result = run();
  assert.equal(result.status, 0, result.stderr);
  writeFileSync(file, component({ body: '<div className="u">{props.label}</div>' }));
  commit("restyle");
  assert.equal(run().status, 1);
});

test("numstat keeps only watched paths and marks none of these text files binary", () => {
  const files = parseNumstat(
    "3\t2\tpackages/studio/src/a.ts\0" + "9\t9\tdocs/x.md\0" + "1\t0\tpackages/player/src/b.ts\0",
  );
  assert.deepEqual(files, [studio("packages/studio/src/a.ts"), studio("packages/player/src/b.ts")]);
});

test("markdown under a watched package needs no capture", () => {
  const files = parseNumstat(
    "60\t4\tpackages/studio/AGENTS.md\0" + "8\t0\tpackages/player/README.md\0",
  );
  assert.deepEqual(files, []);
  assert.equal(evaluate({ body: "", files }).ok, true);
});

test("test files under a watched package need no capture", () => {
  const files = parseNumstat(
    "28\t0\tpackages/studio/tests/e2e/edit-accuracy/server.test.mjs\0" +
      "12\t4\tpackages/studio/tests/e2e/edit-accuracy/case.mjs\0" +
      "6\t1\tpackages/player/src/a.spec.tsx\0" +
      "40\t0\tpackages/studio/src/b.test.ts\0" +
      "39\t0\tpackages/studio/src/c.test-helpers.ts\0",
  );
  assert.deepEqual(files, []);
  assert.equal(evaluate({ body: "", files }).ok, true);
  const mixed = parseNumstat(
    "3\t0\tpackages/studio/src/a.ts\0" + "40\t0\tpackages/studio/src/a.test.ts\0",
  );
  assert.deepEqual(mixed, [studio("packages/studio/src/a.ts")]);
  assert.equal(evaluate({ body: "", files: mixed }).ok, false);
});

test("No visible change fails on a binary file, such as an image, and names it", () => {
  const body = "## No visible change\nx";
  const files = parseNumstat("-\t-\tpackages/studio/public/logo.png\0");
  const { ok, problems } = evaluate({ body, files });
  assert.equal(ok, false);
  assert.match(problems[0], /binary files: packages\/studio\/public\/logo\.png/);
});

test("the failure prints the exact attach command", () => {
  assert.equal(attachCommand(4127), "gh pr edit 4127 --attach ./before.png --attach ./after.png");
});

const changed = [studio("packages/studio/src/a.ts")];

test("an image inside an HTML comment does not count", () => {
  const body = `## Before\n<!-- ![x](${ASSET}) -->\n## After\n${ASSET}`;
  assert.deepEqual(evaluate({ body, files: changed }).problems, [
    'the "Before" section has no image or video',
  ]);
});

test("an image inside a code fence does not count", () => {
  const body = "## Before\n```\n" + ASSET + "\n```\n## After\n" + ASSET;
  assert.equal(evaluate({ body, files: changed }).ok, false);
});

test("one image cannot serve both sections when After is nested under Before", () => {
  const body = `## Before\n### After\n${ASSET}`;
  const { problems } = evaluate({ body, files: changed });
  assert.deepEqual(problems, ['the "Before" section has no image or video']);
});

test("Before and After with a qualifier count, other words do not", () => {
  assert.equal(
    evaluate({ body: `## Before (guides off)\n${ASSET}\n## After: on\n${ASSET}`, files: changed })
      .ok,
    true,
  );
  assert.equal(
    evaluate({
      body: `## Before you merge\n${ASSET}\n## After the merge\n${ASSET}`,
      files: changed,
    }).ok,
    false,
  );
});

test("setext headings are recognised", () => {
  assert.equal(
    evaluate({ body: `Before\n======\n${ASSET}\nAfter\n-----\n${ASSET}`, files: changed }).ok,
    true,
  );
});

test("an embedded image counts without a media extension, a plain link to a page does not", () => {
  assert.equal(hasMedia("![shot](https://example.com/shot)"), true);
  assert.equal(hasMedia('<img src="https://example.com/shot">'), true);
  assert.equal(hasMedia("[shot](https://example.com/shot)"), false);
});

test("the attachment host must be github.com itself", () => {
  assert.equal(
    hasMedia("https://evil.example/https://github.com/user-attachments/assets/abc"),
    false,
  );
  assert.equal(hasMedia("https://github.com.evil.example/user-attachments/assets/abc"), false);
  assert.equal(hasMedia("https://github.com/user-attachments/assets/abc-123"), true);
});

test("comment fragments cannot rebuild a comment or hide a section from the reader", () => {
  const body = `## Before\n<!<!-- -->-- ![x](${ASSET}) -->\n## After\n${ASSET}`;
  assert.equal(evaluate({ body, files: changed }).ok, false);
  assert.equal(
    evaluate({ body: `## Before\n${ASSET}\n## After\n<!-- ${ASSET}`, files: changed }).ok,
    false,
  );
});

test("No visible change does not cover a component change", () => {
  const body = "## No visible change\nx";
  assert.equal(evaluate({ body, files: [studio("packages/studio/src/A.tsx")] }).ok, false);
});

test("a renamed-in file is a plain path with --no-renames -z output", () => {
  const [file] = parseNumstat("5\t0\tpackages/studio/a.tsx\0");
  assert.equal(file.path, "packages/studio/a.tsx");
});

test("the script still runs when its path contains a space", () => {
  const dir = mkdtempSync(join(tmpdir(), "captures sp "));
  const copy = join(dir, "check.mjs");
  copyFileSync(new URL("./check-pr-captures.mjs", import.meta.url), copy);
  const result = spawnSync("node", [copy, "--base", "nonexistent-ref-xyz"], { encoding: "utf8" });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /cannot diff/);
});

test("a line above a horizontal rule is not turned into a heading unless it is a capture title", () => {
  const body = `## Before\n![x](${ASSET})\n---\n## After\n${ASSET}`;
  assert.equal(evaluate({ body, files: changed }).ok, true);
});

test("Before-and-after is not a Before heading", () => {
  assert.equal(
    evaluate({ body: `## Before-and-after\n${ASSET}\n## After\n${ASSET}`, files: changed }).ok,
    false,
  );
});

test("a fence closes only with its own character and at least its length", () => {
  const tilde = `## After\n${ASSET}\n## Before\n~~~\n\`\`\`\n${ASSET}\n~~~`;
  assert.equal(evaluate({ body: tilde, files: changed }).ok, false);
  const long = `## Before\n${ASSET}\n\`\`\`\`\n\`\`\`\n## After\n\`\`\`\`\n## After\n${ASSET}`;
  assert.equal(evaluate({ body: long, files: changed }).ok, true);
});

test("an indented backtick line is code, not a fence", () => {
  const body = `## Before\n${ASSET}\n    \`\`\`\n## After\n${ASSET}`;
  assert.equal(evaluate({ body, files: changed }).ok, true);
});

test("CRLF bodies parse the same as LF bodies", () => {
  const body = `## Before\r\n${ASSET}\r\n## After\r\n${ASSET}\r\n`;
  assert.equal(evaluate({ body, files: changed }).ok, true);
});

test("a heading or media URL must match whole, not as a substring", () => {
  assert.equal(hasMedia("https://example.com/a.png.html"), false);
  assert.equal(hasMedia("https://github.com/user-attachments/assets/"), false);
  assert.equal(
    evaluate({ body: `## Not Before\n${ASSET}\n## Not After\n${ASSET}`, files: changed }).ok,
    false,
  );
});

const OLD = "https://github.com/user-attachments/assets/aaaaaaaa-0000-4000-8000-000000000001";
const NEW = "https://github.com/user-attachments/assets/bbbbbbbb-0000-4000-8000-000000000002";
const sameBytes = "https://github.com/user-attachments/assets/cccccccc-0000-4000-8000-000000000003";
const OLD2 = "https://github.com/user-attachments/assets/eeeeeeee-0000-4000-8000-000000000005";
const bytesByUrl = { [OLD]: "old", [NEW]: "new", [sameBytes]: "old", [OLD2]: "older" };
const fromMap = async (url) => {
  if (!(url in bytesByUrl)) throw new Error("HTTP 404");
  return Buffer.from(bytesByUrl[url]);
};
const bodyWith = (before, after) => `## Before\n${before}\n\n## After\n${after}\n`;
const clean = { unreadable: [], identical: [], refused: [], notices: [] };
const dupes = (body) => duplicateCaptureProblems(body, fromMap);

test("an After asset with different bytes than every Before asset passes", async () => {
  assert.deepEqual(await dupes(bodyWith(`[a](${OLD})`, `[b](${NEW})`)), clean);
});

test("an After asset with the same bytes as a Before asset fails, even under another URL", async () => {
  const { identical } = await dupes(bodyWith(`[a](${OLD})`, `[b](${sameBytes})`));
  assert.deepEqual(identical, [
    `After asset ${sameBytes} is byte-identical to Before asset ${OLD}`,
  ]);
});

test("the same URL under both headings fails", async () => {
  const { identical } = await dupes(bodyWith(`[a](${OLD})`, `[b](${OLD})`));
  assert.equal(identical.length, 1);
});

test("a duplicate of the second Before asset is found, not only of the first", async () => {
  const { identical } = await dupes(bodyWith(`[a](${OLD2})\n[b](${OLD})`, `[c](${sameBytes})`));
  assert.deepEqual(identical, [
    `After asset ${sameBytes} is byte-identical to Before asset ${OLD}`,
  ]);
});

test("one duplicate among several After assets is still found", async () => {
  const { identical } = await dupes(bodyWith(`[a](${OLD})`, `[b](${NEW})\n[c](${sameBytes})`));
  assert.deepEqual(identical, [
    `After asset ${sameBytes} is byte-identical to Before asset ${OLD}`,
  ]);
});

test("an asset that cannot be downloaded is a problem, not a pass", async () => {
  const missing = "https://github.com/user-attachments/assets/dddddddd-0000-4000-8000-000000000004";
  const { unreadable } = await dupes(bodyWith(`[a](${OLD})`, `[b](${missing})`));
  assert.deepEqual(unreadable, [`could not download After asset ${missing}: HTTP 404`]);
});

test("a body without both headings has nothing to compare", async () => {
  assert.deepEqual(await dupes(`## Before\n[a](${OLD})`), clean);
});

test("a URL that is not a GitHub attachment is never fetched", async () => {
  const fetched = [];
  const spy = async (url) => (fetched.push(url), Buffer.from("x"));
  const other = "http://169.254.169.254/latest/x.png";
  await duplicateCaptureProblems(bodyWith(`![a](${other})`, `![b](${other})`), spy);
  assert.deepEqual(fetched, []);
});

const ok = () => ({
  ok: true,
  status: 200,
  arrayBuffer: async () => new TextEncoder().encode("x").buffer,
});
const noSleep = async () => {};

test("downloadAsset retries a 5xx or a network error with backoff and stops after five attempts", async () => {
  const outcomes = [{ ok: false, status: 502 }, new Error("socket hang up"), ok()];
  let calls = 0;
  const sleeps = [];
  const flaky = async () => {
    const next = outcomes[calls++];
    if (next instanceof Error) throw next;
    return next;
  };
  assert.equal((await downloadAsset(OLD, flaky, async (ms) => sleeps.push(ms))).toString(), "x");
  assert.equal(calls, 3);
  assert.deepEqual(sleeps, [5000, 15000]);
  calls = 0;
  await assert.rejects(
    downloadAsset(OLD, async () => (calls++, { ok: false, status: 500 }), noSleep),
    /HTTP 500/,
  );
  assert.equal(calls, 5);
});

test("downloadAsset does not retry a 403, even on an attachment host", async () => {
  let calls = 0;
  await assert.rejects(
    downloadAsset(OLD, async () => (calls++, { ok: false, status: 403 }), noSleep),
    /HTTP 403/,
  );
  assert.equal(calls, 1);
});

// Reproduced this week: the same attachment URL 404'd, then 200'd minutes
// later with no edit to the PR in between — a fresh upload lagging GitHub's
// own read-path, not a missing asset.
test("downloadAsset retries a 404 on a GitHub attachment host", async () => {
  const outcomes = [{ ok: false, status: 404 }, { ok: false, status: 404 }, ok()];
  let calls = 0;
  const sleeps = [];
  await downloadAsset(
    OLD,
    async () => outcomes[calls++],
    async (ms) => sleeps.push(ms),
  );
  assert.equal(calls, 3);
  assert.deepEqual(sleeps, [5000, 15000]);
});

// The retry is scoped to the attachment host: a 404 anywhere else (a typo'd
// link, a deleted gist) still means "does not exist," not "not replicated yet."
test("downloadAsset does not retry a 404 on a non-attachment host", async () => {
  const other = "https://example.com/not-an-attachment.png";
  let calls = 0;
  await assert.rejects(
    downloadAsset(other, async () => (calls++, { ok: false, status: 404 }), noSleep),
    /HTTP 404/,
  );
  assert.equal(calls, 1);
});

const redirect = (location) => ({ ok: false, status: 302, headers: new Headers({ location }) });

test("downloadAsset follows a redirect to signed storage but not to another host", async () => {
  const signed = "https://github-production-user-asset-6210df.s3.amazonaws.com/1/clip.mp4?X-Amz=1";
  const seen = [];
  const viaS3 = async (url) => (seen.push(url), url === OLD ? redirect(signed) : ok());
  assert.equal((await downloadAsset(OLD, viaS3, noSleep)).toString(), "x");
  assert.deepEqual(seen, [OLD, signed]);

  const internal = "https://metadata.internal.example/latest/x.png";
  const toInternal = async (url) => (seen.push(url), redirect(internal));
  seen.length = 0;
  await assert.rejects(downloadAsset(OLD, toInternal, noSleep), /not a GitHub asset host/);
  assert.deepEqual(seen, [OLD]);
});

test("downloadAsset asks for manual redirects so every hop is checked", async () => {
  let asked;
  await downloadAsset(OLD, async (_url, init) => ((asked = init.redirect), ok()), noSleep);
  assert.equal(asked, "manual");
});

test("a redirect over plain http is refused even to a trusted host", async () => {
  const insecure = "http://github.com/user-attachments/assets/x";
  await assert.rejects(
    downloadAsset(OLD, async () => redirect(insecure), noSleep),
    /not a GitHub asset host/,
  );
});

test("the duplicate check is skipped when the PR touches neither package", () => {
  const dir = mkdtempSync(join(tmpdir(), "captures-gate-"));
  const git = (...args) => spawnSync("git", args, { cwd: dir, encoding: "utf8" });
  git("init", "-q", "-b", "main");
  git("-c", "user.email=a@b", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "base");
  const copy = join(dir, "check.mjs");
  copyFileSync(new URL("./check-pr-captures.mjs", import.meta.url), copy);
  const body = bodyWith(`[a](${OLD})`, `[b](${OLD})`);
  const result = spawnSync("node", [copy, "--base", "main", "--head", "HEAD"], {
    cwd: dir,
    encoding: "utf8",
    env: { ...process.env, PR_BODY: body },
  });
  assert.equal(result.status, 0, result.stderr);
});

test("a redirect to another S3 bucket is refused, GitHub's asset bucket is not", async () => {
  const other = "https://attacker-bucket.s3.amazonaws.com/x.mp4";
  await assert.rejects(
    downloadAsset(OLD, async () => redirect(other), noSleep),
    /not a GitHub asset host/,
  );
  const lookalike = "https://github-production-user-asset-1.s3.amazonaws.com.evil.example/x";
  await assert.rejects(
    downloadAsset(OLD, async () => redirect(lookalike), noSleep),
    /not a GitHub asset host/,
  );
});

const streamOf = (...sizes) => ({
  ok: true,
  status: 200,
  body: new ReadableStream({
    start(controller) {
      for (const size of sizes) controller.enqueue(new Uint8Array(size));
      controller.close();
    },
  }),
});
const MB = 1024 * 1024;

test("downloadAsset refuses one asset over the per-asset cap", async () => {
  await assert.rejects(
    downloadAsset(OLD, async () => streamOf(60 * MB, 60 * MB), noSleep),
    /larger than/,
  );
});

test("downloadAsset refuses once the shared budget is spent, across assets", async () => {
  const budget = { left: 150 * MB };
  const get = async () => streamOf(90 * MB);
  await downloadAsset(OLD, get, noSleep, budget);
  await assert.rejects(downloadAsset(NEW, get, noSleep, budget), /together exceed/);
});

test("an unreadable capture blocks a same-repo PR but is skipped on a fork", () => {
  const same = { HEAD_REPO: "a/r", BASE_REPO: "a/r" };
  const fork = { HEAD_REPO: "someone/r", BASE_REPO: "a/r" };
  assert.equal(isFork(same), false);
  assert.equal(isFork(fork), true);
  assert.equal(isFork({}), false);
  assert.equal(isFork({ BASE_REPO: "a/r" }), false);
  assert.equal(blocking(["x"], [], same), true);
  assert.equal(blocking(["x"], [], fork), false);
  assert.equal(blocking([], ["dup"], fork), true);
});

test("the same link under both headings is caught without any download", async () => {
  let fetched = 0;
  const { identical } = await duplicateCaptureProblems(bodyWith(OLD, OLD), async () => {
    fetched++;
    return Buffer.from("x");
  });
  assert.equal(identical.length, 1);
  assert.equal(fetched, 0);
});

test("a plain http attachment link is never fetched", async () => {
  const insecure = OLD.replace("https:", "http:");
  const seen = [];
  await duplicateCaptureProblems(
    bodyWith(insecure, NEW),
    async (url) => (seen.push(url), Buffer.from(url)),
  );
  assert.deepEqual(seen, [NEW]);
});

test("a lookalike of a trusted host is refused as a redirect", async () => {
  for (const host of ["evilgithub.com", "github.com.evil.example", "notgithubusercontent.com"]) {
    await assert.rejects(
      downloadAsset(OLD, async () => redirect(`https://${host}/x`), noSleep),
      /not a GitHub asset host/,
    );
  }
});

test("a redirect loop stops after the redirect limit", async () => {
  let calls = 0;
  const loop = async () => (calls++, redirect("https://github.com/user-attachments/assets/loop"));
  await assert.rejects(downloadAsset(OLD, loop, noSleep), /too many redirects/);
  assert.equal(calls, 6);
});

test("a 429 is retried", async () => {
  let calls = 0;
  const limited = async () => (++calls < 2 ? { ok: false, status: 429 } : ok());
  assert.equal((await downloadAsset(OLD, limited, noSleep)).toString(), "x");
});

test("the body reader is cancelled when the cap stops a download", async () => {
  let cancelled = false;
  const body = new ReadableStream({
    pull: (controller) => controller.enqueue(new Uint8Array(60 * MB)),
    cancel: () => (cancelled = true),
  });
  await assert.rejects(
    downloadAsset(OLD, async () => ({ ok: true, status: 200, body }), noSleep),
    /larger than/,
  );
  assert.equal(cancelled, true);
});

test("the deadline covers every attempt, so a slow asset is not retried past it", async () => {
  const deadline = new AbortController();
  let calls = 0;
  const failsAfterDeadline = async () => {
    calls++;
    deadline.abort();
    throw new Error("network");
  };
  const realTimeout = AbortSignal.timeout;
  AbortSignal.timeout = () => deadline.signal;
  try {
    await assert.rejects(downloadAsset(OLD, failsAfterDeadline, noSleep), /not finished within/);
  } finally {
    AbortSignal.timeout = realTimeout;
  }
  assert.equal(calls, 1);
});

function runCli(env, body = bodyWith(`[a](${OLD})`, `[b](${NEW})`)) {
  const dir = mkdtempSync(join(tmpdir(), "captures-cli-"));
  const git = (...args) => spawnSync("git", args, { cwd: dir, encoding: "utf8" });
  git("init", "-q", "-b", "main");
  git("-c", "user.email=a@b", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "base");
  git("checkout", "-q", "-b", "pr");
  mkdirSync(join(dir, "packages/studio/src"), { recursive: true });
  writeFileSync(join(dir, "packages/studio/src/a.ts"), "x\n".repeat(50));
  git("add", "-A");
  git("-c", "user.email=a@b", "-c", "user.name=t", "commit", "-q", "-m", "change");
  const copy = join(dir, "check.mjs");
  copyFileSync(new URL("./check-pr-captures.mjs", import.meta.url), copy);
  const preload = join(dir, "no-network.mjs");
  writeFileSync(
    preload,
    [
      "globalThis.fetch = async () => ({ ok: false, status: 404 });",
      // The gate's retry backoff (up to 110s per asset) is real production
      // behavior we want covered end to end, but a test shouldn't sit through
      // it: collapse every delay to fire on the next tick.
      "const realSetTimeout = globalThis.setTimeout;",
      "globalThis.setTimeout = (fn, _ms, ...args) => realSetTimeout(fn, 0, ...args);",
      "",
    ].join("\n"),
  );
  return spawnSync("node", ["--import", preload, copy, "--base", "main", "--head", "HEAD"], {
    cwd: dir,
    encoding: "utf8",
    env: { ...process.env, PR_BODY: body, ...env },
  });
}

test("the CLI fails a same-repo PR whose capture cannot be downloaded", () => {
  const result = runCli({ HEAD_REPO: "a/r", BASE_REPO: "a/r" });
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stderr, /could not be downloaded/);
});

test("the CLI skips, and says why, for a fork PR whose capture cannot be downloaded", () => {
  const result = runCli({ HEAD_REPO: "someone/r", BASE_REPO: "a/r" });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /from a fork/);
});

const forkEnv = { HEAD_REPO: "someone/r", BASE_REPO: "a/r" };

test("our own cap tripping is refused, not counted as an unreadable download", async () => {
  const capped = async (url) => {
    if (url === NEW) throw new LimitExceeded("captures together exceed the budget");
    return Buffer.from("old");
  };
  const result = await duplicateCaptureProblems(bodyWith(`[a](${OLD})`, `[b](${NEW})`), capped);
  assert.equal(result.unreadable.length, 0);
  assert.equal(result.refused.length, 1);
  assert.equal(
    blocking(result.unreadable, [...result.identical, ...result.refused], forkEnv),
    true,
  );
});

test("a failed attempt gives its bytes back to the shared budget", async () => {
  const budget = { left: 150 * MB };
  let attempt = 0;
  let sent = 0;
  const flaky = async () => {
    if (++attempt > 1) return streamOf(1);
    return {
      ok: true,
      status: 200,
      body: new ReadableStream({
        pull(controller) {
          if (sent++ === 0) controller.enqueue(new Uint8Array(50 * MB));
          else controller.error(new Error("connection reset"));
        },
      }),
    };
  };
  await downloadAsset(OLD, flaky, noSleep, budget);
  assert.equal(budget.left, 150 * MB - 1);
});

test("trailing punctuation and a query string do not change which asset a link names", async () => {
  const seen = [];
  const record = async (url) => (seen.push(url), Buffer.from(url));
  await duplicateCaptureProblems(bodyWith(`see ${OLD}.`, `${NEW}?raw=1, done`), record);
  assert.deepEqual(seen, [OLD, NEW]);
  const same = await duplicateCaptureProblems(bodyWith(OLD, `${OLD}?raw=1`), record);
  assert.equal(same.identical.length, 1);
});

test("more capture links than the limit is refused", async () => {
  const links = Array.from(
    { length: 13 },
    (_, i) =>
      `https://github.com/user-attachments/assets/${String(i).padStart(8, "0")}-0000-4000-8000-000000000000`,
  );
  const result = await duplicateCaptureProblems(bodyWith(links.join("\n"), NEW), fromMap);
  assert.equal(result.refused.length, 1);
});

test("the CLI still fails a fork PR whose After link is a Before link", () => {
  const result = runCli({ HEAD_REPO: "someone/r", BASE_REPO: "a/r" }, bodyWith(OLD, OLD));
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stderr, /same link/);
});

test("the CLI fails a fork PR that hits a limit of the check", () => {
  const links = Array.from(
    { length: 13 },
    (_, i) =>
      `https://github.com/user-attachments/assets/${String(i).padStart(8, "0")}-0000-4000-8000-000000000000`,
  );
  const result = runCli(
    { HEAD_REPO: "someone/r", BASE_REPO: "a/r" },
    bodyWith(links.join("\n"), NEW),
  );
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stderr, /cannot pass as it stands/);
});

test("exactly twelve capture links are accepted, shared links count once, markdown wrappers are stripped", async () => {
  const link = (i) =>
    `https://github.com/user-attachments/assets/${String(i).padStart(8, "0")}-0000-4000-8000-000000000000`;
  const twelve = Array.from({ length: 12 }, (_, i) => link(i));
  const ok = await duplicateCaptureProblems(bodyWith(twelve.join("\n"), link(99)), async (u) =>
    Buffer.from(u),
  );
  assert.equal(ok.refused.length, 1);
  const atCap = await duplicateCaptureProblems(
    bodyWith(twelve.slice(0, 11).join("\n"), link(99)),
    async (u) => Buffer.from(u),
  );
  assert.equal(atCap.refused.length, 0);
  const shared = await duplicateCaptureProblems(
    bodyWith(twelve.join("\n"), twelve.join("\n")),
    async (u) => Buffer.from(u),
  );
  assert.equal(shared.refused.length, 0);
  const seen = [];
  await duplicateCaptureProblems(
    bodyWith(`**${OLD}**`, `_${NEW}_ and \`${sameBytes}\``),
    async (u) => (seen.push(u), Buffer.from(u)),
  );
  assert.deepEqual(seen, [OLD, NEW, sameBytes]);
});

test("an http attachment link is refused, an external media link is only noted", async () => {
  const insecure = OLD.replace("https:", "http:");
  const external = "https://example.com/clip.mp4";
  const both = await duplicateCaptureProblems(bodyWith(insecure, `${NEW} ${external}`), fromMap);
  assert.equal(both.refused.length, 1);
  assert.match(both.refused[0], /use the https link/);
  assert.deepEqual(both.notices, [`not compared, not a GitHub attachment: ${external}`]);
  const sameExternal = await duplicateCaptureProblems(bodyWith(external, external), fromMap);
  assert.equal(sameExternal.refused.length, 0);
  assert.equal(sameExternal.notices.length, 2);
});

test("a link with an explicit port or upper-case host is compared, not reported as skipped", async () => {
  const odd = NEW.replace("https://github.com", "https://GitHub.com:443");
  const result = await duplicateCaptureProblems(bodyWith(OLD, odd), fromMap);
  assert.deepEqual(result.notices, []);
});

test("a cap trip does not give its bytes back to the budget", async () => {
  const budget = { left: 300 * MB };
  await assert.rejects(downloadAsset(OLD, async () => streamOf(60 * MB, 60 * MB), noSleep, budget));
  assert.ok(budget.left < 300 * MB - 100 * MB);
});

test("the CLI passes on notices alone", () => {
  const result = runCli(
    { HEAD_REPO: "a/r", BASE_REPO: "a/r" },
    bodyWith("https://example.com/a.mp4", "https://example.com/b.mp4"),
  );
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /not compared/);
});

const NO_VISIBLE = "## No visible change\nOnly a helper moved.\n";
function commentsFile(pages) {
  const path = join(mkdtempSync(join(tmpdir(), "captures-comments-")), "comments.json");
  writeFileSync(path, JSON.stringify(pages));
  return path;
}
const comment = (login, body, id = 1) => ({
  user: { login },
  body,
  html_url: `https://github.com/a/r/pull/1#issuecomment-${id}`,
});
const withComments = (pages, author = "author") => ({
  HEAD_REPO: "a/r",
  BASE_REPO: "a/r",
  PR_AUTHOR: author,
  PR_COMMENTS_FILE: commentsFile(pages),
});

test("the section in a comment by the PR's author passes, read across pages", () => {
  const pages = [[comment("someone", "thanks", 1)], [comment("author", NO_VISIBLE, 2)]];
  const result = runCli(withComments(pages), "Moves a helper.");
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /issuecomment-2/);
});

test("the same section in anyone else's comment fails", () => {
  const result = runCli(withComments([[comment("reviewer", NO_VISIBLE)]]), "Moves a helper.");
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stderr, /nobody else's comment counts/);
});

test("the body alone still passes with an empty comment list", () => {
  const result = runCli(withComments([[]]), NO_VISIBLE);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /the PR description/);
});

test("a comment counts on its own: Before in the body and After in a comment is no section", async () => {
  const sources = captureSources(
    `## Before\n[a](${OLD})\n`,
    [comment("author", `## After\n[b](${NEW})\n`)],
    "author",
  );
  const files = [studio("packages/studio/src/a.tsx")];
  for (const { text } of sources)
    assert.equal((await checkSource(text, files, fromMap, {})).ok, false);
});

test("an author comment with good captures passes over a body whose captures are duplicates", async () => {
  const sources = captureSources(
    bodyWith(`[a](${OLD})`, `[b](${sameBytes})`),
    [comment("author", bodyWith(`[a](${OLD})`, `[b](${NEW})`))],
    "author",
  );
  const files = [studio("packages/studio/src/a.tsx")];
  const verdicts = [];
  for (const { text } of sources) verdicts.push((await checkSource(text, files, fromMap, {})).ok);
  assert.deepEqual(verdicts, [false, true]);
});

test("no author means no comment counts", () => {
  assert.deepEqual(
    captureSources("b", [comment("x", NO_VISIBLE)], undefined).map((source) => source.label),
    ["the PR description"],
  );
});

test("an unreadable comments file fails closed", () => {
  const result = runCli(
    { PR_COMMENTS_FILE: join(tmpdir(), "no-such-dir-xyz", "c.json") },
    NO_VISIBLE,
  );
  assert.equal(result.status, 2, result.stdout + result.stderr);
  assert.match(result.stderr, /cannot read the PR comments/);
});

test("a comment event never runs the PR's code and re-checks only for the PR's own author", () => {
  const { jobs, on } = parse(
    readFileSync(new URL("../.github/workflows/pr-captures.yml", import.meta.url), "utf8"),
  );
  assert.deepEqual(on.issue_comment.types, ["created", "edited", "deleted"]);
  assert.match(jobs.captures.if, /github\.event_name != 'issue_comment'/);
  assert.match(jobs.recheck.if, /github\.event\.issue\.pull_request/);
  assert.match(
    jobs.recheck.if,
    /github\.event\.comment\.user\.login == github\.event\.issue\.user\.login/,
  );
  assert.ok(
    jobs.recheck.steps.every((step) => !step.uses),
    "recheck checks nothing out",
  );
  assert.deepEqual(jobs.recheck.permissions, { actions: "write", "pull-requests": "read" });
});

const capturesWorkflow = () =>
  parse(readFileSync(new URL("../.github/workflows/pr-captures.yml", import.meta.url), "utf8"));

test("a comment run whose job is skipped joins no shared group, so it cannot cancel the author's re-check", () => {
  const { concurrency, jobs } = capturesWorkflow();
  assert.match(concurrency.group, /github\.event_name == 'issue_comment' && github\.run_id/);
  assert.doesNotMatch(concurrency.group, /format\('comment-\{0\}', github\.event\.issue\.number\)/);
  assert.equal(
    jobs.recheck.concurrency.group,
    "pr-captures-recheck-${{ github.event.issue.number }}",
  );
  assert.equal(jobs.recheck.concurrency["cancel-in-progress"], true);
});

// Shapes as the runs API reports them; a fork PR's run waiting for approval is completed + action_required.
const RUNS = {
  awaitingApproval: { id: 1, status: "completed", conclusion: "action_required" },
  running: { id: 2, status: "in_progress", conclusion: null },
  queued: { id: 3, status: "queued", conclusion: null },
  skipped: { id: 4, status: "completed", conclusion: "skipped" },
  success: { id: 5, status: "completed", conclusion: "success" },
  failure: { id: 6, status: "completed", conclusion: "failure" },
  cancelled: { id: 7, status: "completed", conclusion: "cancelled" },
};

test("the re-check re-runs only a finished run that ran, never one waiting for approval", () => {
  const step = capturesWorkflow().jobs.recheck.steps.find((s) => s.run?.includes("gh run rerun"));
  assert.ok(step.env?.RERUNNABLE, "the re-run goes through the RERUNNABLE filter");
  assert.match(step.run, /--jq "\$RERUNNABLE"\)/);
  const picked = Object.entries(RUNS).flatMap(([name, run]) => {
    const out = spawnSync("jq", ["-r", step.env.RERUNNABLE], {
      input: JSON.stringify(run),
      encoding: "utf8",
    });
    assert.equal(out.status, 0, out.stderr);
    return out.stdout.trim() ? [name] : [];
  });
  assert.deepEqual(picked, ["success", "failure", "cancelled"]);
});
