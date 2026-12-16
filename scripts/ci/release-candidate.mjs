#!/usr/bin/env node
// Names the commits of this run that would publish as releases, by the publisher's own rule.
//   node scripts/ci/release-candidate.mjs; writes release_candidate= and release_candidates= to $GITHUB_OUTPUT
import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { isReleasePullRequest } from "../validate-release-channel.mjs";

const QUEUE_REF = /^refs\/heads\/gh-readonly-queue\/main\/pr-(\d+)-([0-9a-f]{40})$/;
const SUBJECT_PR = /\(#(\d+)\)$/;

export function reviewCandidates({ pull, repo, head }) {
  return isReleasePullRequest(pull, repo) ? [head] : [];
}

function queueEntry(commit, refs) {
  const entries = refs.filter((ref) => ref.sha === commit.sha);
  if (entries.length !== 1) {
    return { error: `${commit.sha} has ${entries.length} merge queue branches, not one` };
  }
  const [, number, parent] = QUEUE_REF.exec(entries[0].name) ?? [];
  if (!number)
    return { error: `${commit.sha} is the tip of ${entries[0].name}, not a queue entry` };
  if (parent !== commit.parent) {
    return { error: `${commit.sha}'s queue branch ${entries[0].name} names another parent` };
  }
  const named = SUBJECT_PR.exec(commit.subject)?.[1];
  if (named !== number) {
    return {
      error: `${commit.sha}'s queue branch is #${number}, its subject names #${named ?? "none"}`,
    };
  }
  return { number: Number(number) };
}

/** Each queue commit's pull request comes from GitHub's queue branch for it; any doubt fails. */
export function queueCandidates({ commits, refs, readPull, repo }) {
  if (commits.length === 0) return { candidates: [], errors: ["the merge group has no commits"] };
  const candidates = [];
  const errors = [];
  for (const commit of commits) {
    const entry = queueEntry(commit, refs);
    if (entry.error) {
      errors.push(entry.error);
      continue;
    }
    let pull;
    try {
      pull = readPull(entry.number);
    } catch (error) {
      errors.push(`${commit.sha}: reading #${entry.number} failed: ${error.message}`);
      continue;
    }
    if (pull?.number !== entry.number || pull?.base?.ref !== "main") {
      errors.push(`${commit.sha}: #${entry.number} is not a pull request into main`);
    } else if (isReleasePullRequest(pull, repo)) {
      candidates.push(commit.sha);
    }
  }
  return { candidates, errors };
}

function run(command, ...args) {
  return execFileSync(command, args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }).trim();
}

function groupCommits({ base_sha: base, head_sha: head }) {
  const log = run(
    "git",
    "log",
    "--first-parent",
    "--reverse",
    "--format=%H%x09%P%x09%s",
    `${base}..${head}`,
  );
  return log
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [sha, parents, subject] = line.split("\t");
      return { sha, parent: parents.split(" ")[0], subject };
    });
}

function queueRefs() {
  return run("git", "ls-remote", "origin", "refs/heads/gh-readonly-queue/main/*")
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [sha, name] = line.split("\t");
      return { sha, name };
    });
}

function main() {
  const event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, "utf8"));
  const repo = process.env.GITHUB_REPOSITORY;
  let result = { candidates: [], errors: [] };
  if (process.env.GITHUB_EVENT_NAME === "pull_request") {
    result.candidates = reviewCandidates({
      pull: event.pull_request,
      repo,
      head: run("git", "rev-parse", "HEAD"),
    });
  } else if (process.env.GITHUB_EVENT_NAME === "merge_group") {
    const readPull = (number) => JSON.parse(run("gh", "api", `repos/${repo}/pulls/${number}`));
    result = queueCandidates({
      commits: groupCommits(event.merge_group),
      refs: queueRefs(),
      readPull,
      repo,
    });
  }
  for (const error of result.errors) console.error(`::error::${error}`);
  if (result.errors.length > 0) process.exit(1);
  console.log(`release candidates: ${result.candidates.join(" ") || "none"}`);
  appendFileSync(
    process.env.GITHUB_OUTPUT,
    `release_candidate=${result.candidates.length > 0}\nrelease_candidates=${result.candidates.join(" ")}\n`,
  );
}

if (import.meta.url === `file://${process.argv[1]}`) main();
