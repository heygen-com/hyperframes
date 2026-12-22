import type { PlanRemoteFile } from "../render/stages/freezePlan.js";

/** What a render reads a file with no stored copy for, as the plan records it. */
export type LinkedFileUse = "video" | "audio" | "unused";

/** The page itself needs a file that exists only at its URL, so without a copy it would draw nothing there. */
class LinkedFileNeededWholeError extends Error {
  readonly code = "LINKED_FILE_NEEDED_WHOLE";
  readonly retryable = false;

  constructor(readonly projectPaths: readonly string[]) {
    super(
      `the page needs its own copy of a linked file, which only extracted video and mixed audio can do without: ` +
        projectPaths.join(", "),
    );
    this.name = "LinkedFileNeededWholeError";
  }
}

/** Collects the page's requests for files that are not there. */
export class MissingFileRequests {
  private readonly paths = new Set<string>();

  readonly note = (projectPath: string): void => {
    this.paths.add(projectPath.normalize("NFC"));
  };

  throwIfAnyOf(projectPaths: readonly string[]): void {
    const needed = projectPaths.filter((path) => this.paths.has(path.normalize("NFC")));
    if (needed.length > 0) throw new LinkedFileNeededWholeError(needed);
  }
}

/** The use of each linked file; fails the plan when the page needs one of them whole. */
export function linkedFileUses(input: {
  linkedPaths: readonly string[];
  videos: readonly { id: string; path: string }[];
  extractedVideoIds: ReadonlySet<string>;
  audioPaths: ReadonlySet<string>;
  requested: MissingFileRequests;
}): Map<string, LinkedFileUse> {
  const linked = new Set(input.linkedPaths);
  const videos = input.videos.filter(({ path }) => linked.has(path));
  const live = videos.filter(({ id }) => !input.extractedVideoIds.has(id));
  if (live.length > 0) throw new LinkedFileNeededWholeError([...new Set(live.map((v) => v.path))]);
  const videoPaths = new Set(videos.map(({ path }) => path));
  const useOf = (path: string): LinkedFileUse => {
    if (videoPaths.has(path)) return "video";
    return input.audioPaths.has(path) ? "audio" : "unused";
  };
  const uses = new Map(input.linkedPaths.map((path) => [path, useOf(path)]));
  input.requested.throwIfAnyOf(input.linkedPaths.filter((path) => uses.get(path) === "unused"));
  return uses;
}

/** Linked files the plan found no use for: a chunk whose page asks for one has met a name built at run time. */
export function unusedLinkedPaths(files: readonly PlanRemoteFile[]): string[] {
  return files
    .filter((file) => file.linkedUse === "unused")
    .map((file) => file.path.slice("compiled/".length));
}
