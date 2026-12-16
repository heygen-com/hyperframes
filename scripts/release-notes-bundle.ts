#!/usr/bin/env tsx
// release-notes-bundle.ts <version> <out>: the notes a release publishes, run on the release commit.
// releases/v<version>.md as reviewed, then every commit since the last release that it does not link.
import { readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import {
  alsoInThisRelease,
  lateCommits,
  renderCommitBullet,
  type RawCommit,
} from "./draft-changelog.ts";

export function completeNotes(notes: string, late: RawCommit[]): string {
  if (late.length === 0) return notes;
  return `${notes.trimEnd()}\n\n${alsoInThisRelease(late, renderCommitBullet)}\n`;
}

function main([version, out]: string[]) {
  if (!version || !out) throw new Error("usage: release-notes-bundle.ts <version> <out>");
  const notes = readFileSync(`releases/v${version}.md`, "utf8");
  writeFileSync(out, completeNotes(notes, lateCommits("HEAD", notes)));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2));
}
