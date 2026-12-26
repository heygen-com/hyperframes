import { SourceFilesError } from "@hyperframes/engine";
import type { PlanRemoteFile } from "../render/stages/freezePlan.js";

/** What a render reads a file with no stored copy for, as the plan records it. A "not-shown" file belongs to a clip no frame shows and no mix plays. */
export type LinkedFileUse = "video" | "audio" | "not-shown" | "unused";

/** The page itself needs a file that exists only at its URL, so without a copy it would draw nothing there. */
class LinkedFileNeededWholeError extends SourceFilesError {
  readonly code = "LINKED_FILE_NEEDED_WHOLE";
  readonly retryable = false;

  constructor(projectPaths: readonly string[]) {
    super(
      "the page needs its own copy of a linked file, which only extracted video and mixed audio can do without",
      projectPaths,
    );
    this.name = "LinkedFileNeededWholeError";
  }
}

/** Collects the page's requests for files that are not there. */
export class MissingFileRequests {
  private readonly byPlayer = new Set<string>();
  private readonly byPage = new Set<string>();

  /** `destination` is the browser's Sec-Fetch-Dest: a player asks in every normal render; any other part of a page, or a request that does not say, wants the bytes. */
  readonly note = (projectPath: string, destination: string | undefined): void => {
    const player = destination === "video" || destination === "audio";
    (player ? this.byPlayer : this.byPage).add(projectPath.normalize("NFC"));
  };

  /** Fails when a linked file was asked for by the page itself, or by a player the plan does not know. */
  throwIfNeeded(uses: Iterable<readonly [path: string, use: LinkedFileUse]>): void {
    const needed = [...uses].flatMap(([path, use]) => {
      const asked = path.normalize("NFC");
      return this.byPage.has(asked) || (use === "unused" && this.byPlayer.has(asked)) ? [path] : [];
    });
    if (needed.length > 0) throw new LinkedFileNeededWholeError(needed);
  }
}

/** The use of each linked file; fails the plan when the page needs one of them whole. */
export function linkedFileUses(input: {
  linkedPaths: readonly string[];
  videos: readonly { id: string; path: string }[];
  extractedVideoIds: ReadonlySet<string>;
  audioPaths: ReadonlySet<string>;
  /** Every video and audio file the page declares, the ones the plan dropped included. */
  declaredPaths: ReadonlySet<string>;
  requested: MissingFileRequests;
}): Map<string, LinkedFileUse> {
  const linked = new Set(input.linkedPaths);
  const videos = input.videos.filter(({ path }) => linked.has(path));
  const live = videos.filter(({ id }) => !input.extractedVideoIds.has(id));
  if (live.length > 0) throw new LinkedFileNeededWholeError([...new Set(live.map((v) => v.path))]);
  const videoPaths = new Set(videos.map(({ path }) => path));
  const useOf = (path: string): LinkedFileUse => {
    if (videoPaths.has(path)) return "video";
    if (input.audioPaths.has(path)) return "audio";
    return input.declaredPaths.has(path) ? "not-shown" : "unused";
  };
  const uses = new Map(input.linkedPaths.map((path) => [path, useOf(path)]));
  input.requested.throwIfNeeded(uses);
  return uses;
}

/** The use the plan recorded for each linked file. */
export function plannedLinkedUses(files: readonly PlanRemoteFile[]): [string, LinkedFileUse][] {
  return files.flatMap(({ path, linkedUse }) =>
    linkedUse ? [[path.slice("compiled/".length), linkedUse]] : [],
  );
}
