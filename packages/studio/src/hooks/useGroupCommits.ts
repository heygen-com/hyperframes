import { buildProjectApiPath } from "../utils/projectRouting";
import { useMemo } from "react";
import {
  saveServerRewriteWithHistory,
  type DomEditCommitBaseParams,
} from "../utils/studioFileHistory";
import {
  buildDomEditPatchTarget,
  readHfId,
  type DomEditSelection,
} from "../components/editor/domEditing";
import { previewStandIn } from "../components/editor/previewDrafts";
import { previewGeometry, queryPreviewElements } from "../player/lib/previewElements";
import { studioWriteHeaders } from "../utils/studioFileVersion";
import {
  findMatchingTimelineElementId,
  resolveElementTrack,
  type ElementMatchSelection,
} from "../utils/studioHelpers";
import type { TimelineElement } from "../player";
import { studioApiFetch } from "../utils/studioApiFetch";
import { heldFileWordsOf, withStatus } from "../utils/studioSaveDiagnostics";
import { openTrackedStudioEdit } from "../utils/studioPendingEdits";
import type { StudioEditIds } from "../utils/studioPendingEdits";

interface UseGroupCommitsParams extends DomEditCommitBaseParams {
  /** Resync the SDK session after a server-side write (the wrapper/unwrap changes
   * structure the in-memory doc doesn't know about). */
  forceReloadSdkSession?: () => void;
  timelineElements: TimelineElement[];
}

interface PatchTarget {
  id?: string | null;
  hfId?: string;
  selector?: string;
  selectorIndex?: number;
}

interface GroupGeometry {
  bbox: { left: number; top: number; width: number; height: number };
  targets: PatchTarget[];
  rebases: Array<{ target: PatchTarget; left: number; top: number; track?: number }>;
}

// The member's current resolved track (authored, or the runtime's positional-
// index fallback). Threaded through so the server can stamp it explicitly —
// same hazard and fix as the razor split.
function resolveAuthoredTrack(
  selection: ElementMatchSelection,
  timelineElements: TimelineElement[],
): number | undefined {
  const id = findMatchingTimelineElementId(selection, timelineElements);
  if (!id) return undefined;
  const match = timelineElements.find((el) => (el.key ?? el.id) === id);
  if (!match) return undefined;
  return resolveElementTrack(match);
}

interface LayoutBox {
  left: number;
  top: number;
  width: number;
  height: number;
}

/** Each member's layout box, asked of the frame when Studio only holds stand-ins. */
async function readMemberLayouts(members: DomEditSelection[]): Promise<LayoutBox[]> {
  const standIns = members.flatMap((m) => previewStandIn(m.element) ?? []);
  if (!standIns[0]) {
    return members.map(({ element }) => ({
      left: element.offsetLeft,
      top: element.offsetTop,
      width: element.offsetWidth,
      height: element.offsetHeight,
    }));
  }
  const reply = await previewGeometry(
    standIns[0].iframe,
    standIns.map((standIn) => standIn.handle),
  );
  const layouts = (reply?.elements ?? []).flatMap((read) =>
    read?.offset ? [{ ...read.offset, ...read.layout }] : [],
  );
  if (layouts.length !== members.length)
    throw new Error("Can't group: the preview didn't report where the elements are");
  return layouts;
}

/** How many groups the previewed page has, or 0 when the frame does not answer. */
async function countGroups(element: HTMLElement): Promise<number> {
  const standIn = previewStandIn(element);
  if (!standIn) return element.ownerDocument.querySelectorAll("[data-hf-group]").length;
  const reply = await queryPreviewElements(standIn.iframe, "[data-hf-group]");
  return reply?.matches.length ?? 0;
}

// Wrapper sits at the members' bounding box top-left; each member is rebased so
// its absolute position is unchanged. offsetLeft/Top are layout coordinates in
// composition space (transforms excluded), exactly the space the rebase formula
// `left_new = left_old - W.left` operates in — GSAP x/y and offset vars are
// transform deltas and stay correct without adjustment.
export function computeGroupGeometry(
  members: DomEditSelection[],
  layouts: LayoutBox[],
  timelineElements: TimelineElement[],
): GroupGeometry {
  const boxes = layouts.map(({ left, top, width, height }, index) => {
    const member = members[index]!;
    return {
      target: buildDomEditPatchTarget(member),
      left,
      top,
      right: left + width,
      bottom: top + height,
      track: resolveAuthoredTrack(member, timelineElements),
    };
  });
  const left = Math.min(...boxes.map((b) => b.left));
  const top = Math.min(...boxes.map((b) => b.top));
  const width = Math.max(...boxes.map((b) => b.right)) - left;
  const height = Math.max(...boxes.map((b) => b.bottom)) - top;
  return {
    bbox: { left, top, width, height },
    targets: boxes.map((b) => b.target),
    rebases: boxes.map((b) => ({
      target: b.target,
      left: b.left - left,
      top: b.top - top,
      track: b.track,
    })),
  };
}

// Ungroup re-derives each child's track from the raw DOM (no DomEditSelection
// exists per child); matches by id, falling back to hfId for a child with no
// authored id. A child with neither keeps its current track, unstamped.
export function resolveGroupChildTracks(
  group: DomEditSelection,
  timelineElements: TimelineElement[],
): Array<{ target: PatchTarget; track?: number }> {
  const sourceFile = group.sourceFile || "index.html";
  const result: Array<{ target: PatchTarget; track?: number }> = [];
  for (const child of Array.from(group.element.children)) {
    const id = (child as HTMLElement).id || undefined;
    const hfId = readHfId(child);
    if (!id && !hfId) continue;
    const track = resolveAuthoredTrack(
      { id, hfId, sourceFile, isCompositionHost: false },
      timelineElements,
    );
    result.push({ target: buildDomEditPatchTarget({ id, hfId }), track });
  }
  return result;
}

// Shared read → mutate-route → save-with-history → reload pipeline for both
// wrap (group) and unwrap (ungroup). Mirrors the structural-mutation pattern in
// useElementLifecycleOps (delete). Returns the route's JSON, or throws.
async function commitStructuralMutation(
  pid: string,
  targetPath: string,
  route: "wrap-elements" | "unwrap-elements",
  body: unknown,
  label: string,
  editIds: StudioEditIds,
  deps: Pick<
    UseGroupCommitsParams,
    | "writeProjectFile"
    | "editHistory"
    | "clearDomSelection"
    | "forceReloadSdkSession"
    | "reloadPreview"
  >,
): Promise<{ content?: string; groupId?: string }> {
  let result: { content?: string; groupId?: string } = {};
  await saveServerRewriteWithHistory({
    projectId: pid,
    path: targetPath,
    label,
    writeFile: deps.writeProjectFile,
    recordEdit: deps.editHistory.recordEdit,
    editIds,
    rewrite: async (originalContent) => {
      const mutateResponse = await studioApiFetch(
        buildProjectApiPath(pid, `/file-mutations/${route}/${encodeURIComponent(targetPath)}`),
        {
          method: "POST",
          headers: { "Content-Type": "application/json", ...studioWriteHeaders() },
          body: JSON.stringify(body),
        },
      );
      if (!mutateResponse.ok) {
        const held = await heldFileWordsOf(mutateResponse, targetPath);
        if (held) throw new Error(held);
        const errBody = (await mutateResponse.json().catch(() => null)) as {
          error?: string;
        } | null;
        throw new Error(
          withStatus(
            errBody?.error ?? `Failed to ${label.toLowerCase()} in ${targetPath}`,
            mutateResponse,
          ),
        );
      }
      result = (await mutateResponse.json()) as { content?: string; groupId?: string };
      return { disk: typeof result.content === "string" ? result.content : originalContent };
    },
  });
  deps.clearDomSelection();
  deps.forceReloadSdkSession?.();
  deps.reloadPreview();
  return result;
}

export function useGroupCommits(params: UseGroupCommitsParams) {
  const { activeCompPath, showToast, projectIdRef, timelineElements } = params;

  const groupSelection = useMemo(
    () =>
      (members: DomEditSelection[]): Promise<string | null> =>
        openTrackedStudioEdit(async (editIds) => {
          const pid = projectIdRef.current;
          if (!pid || members.length === 0) return null;

          const targetPath = members[0].sourceFile || activeCompPath || "index.html";
          if (
            members.some((m) => (m.sourceFile || activeCompPath || "index.html") !== targetPath)
          ) {
            showToast("Can't group elements from different files", "error");
            return null;
          }

          try {
            const [layouts, groupCount] = await Promise.all([
              readMemberLayouts(members),
              countGroups(members[0].element),
            ]);
            const groupId = `Group ${groupCount + 1}`;
            const { bbox, targets, rebases } = computeGroupGeometry(
              members,
              layouts,
              timelineElements,
            );
            const data = await commitStructuralMutation(
              pid,
              targetPath,
              "wrap-elements",
              { targets, groupId, bbox, rebases },
              "Group elements",
              editIds,
              params,
            );
            return data.groupId ?? groupId;
          } catch (error) {
            showToast(error instanceof Error ? error.message : "Failed to group elements", "error");
            return null;
          }
        }),
    [activeCompPath, projectIdRef, showToast, params, timelineElements],
  );

  const ungroupSelection = useMemo(
    () =>
      (group: DomEditSelection): Promise<void> =>
        openTrackedStudioEdit(async (editIds) => {
          const pid = projectIdRef.current;
          if (!pid) return;
          const targetPath = group.sourceFile || activeCompPath || "index.html";
          const childTracks = resolveGroupChildTracks(group, timelineElements);

          try {
            await commitStructuralMutation(
              pid,
              targetPath,
              "unwrap-elements",
              { target: buildDomEditPatchTarget(group), childTracks },
              "Ungroup elements",
              editIds,
              params,
            );
          } catch (error) {
            showToast(
              error instanceof Error ? error.message : "Failed to ungroup elements",
              "error",
            );
          }
        }),
    [activeCompPath, projectIdRef, showToast, params, timelineElements],
  );

  return { groupSelection, ungroupSelection };
}
