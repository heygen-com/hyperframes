#!/usr/bin/env tsx
// release-notes-bundle.ts <version> <out>: the notes a release publishes, run on the release commit.
// releases/v<version>.md as reviewed, then every commit since the last release that it does not link.
import { readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { commitsSinceLastRelease, unlistedCommits } from "./ci/release-only-diff.mjs";
import { parseCommit, renderCommitBullet } from "./draft-changelog.ts";

interface Commit {
  sha: string;
  subject: string;
}

export function completeNotes(notes: string, unlisted: Commit[]): string {
  if (unlisted.length === 0) return notes;
  const bullets = unlisted.map(({ sha, subject }) =>
    renderCommitBullet(parseCommit({ sha, shortSha: sha.slice(0, 10), author: "", subject })),
  );
  return `${notes.trimEnd()}\n\n## Also in this release\n\n${bullets.join("\n")}\n`;
}

function main([version, out]: string[]) {
  if (!version || !out) throw new Error("usage: release-notes-bundle.ts <version> <out>");
  const notes = readFileSync(`releases/v${version}.md`, "utf8");
  const unlisted: Commit[] = unlistedCommits(commitsSinceLastRelease("HEAD^1"), notes).reverse();
  writeFileSync(out, completeNotes(notes, unlisted));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2));
}
