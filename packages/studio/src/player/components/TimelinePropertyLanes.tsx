import { useMemo, type CSSProperties } from "react";
import {
  classifyPropertyGroup,
  type GsapAnimation,
  type PropertyGroupName,
} from "@hyperframes/core/gsap-parser";
import { clipTimingStart, toClipKeyframes } from "../../hooks/gsapShared";
import type { TimelineElement } from "../store/playerStore";
import { rowsAcrossTrack } from "./trackRows";
import { synthesizeFlatTweenKeyframes } from "../../hooks/gsapTweenSynth";
import { TimelineDiamondLane, type TimelineDiamondKeyframe } from "./TimelineClipDiamonds";
import type { TimelineDiamondLaneProps } from "./timelineDiamondTypes";
import type { TimelineLanesProps } from "./timelineLaneProps";
import { LANE_H, getTimelineLaneTop } from "./timelineLayout";
import { timelineLogicalRowCellId, timelinePropertyRowId } from "./timelineNavigationIdentity";

export interface TimelinePropertyLanesProps {
  /**
   * Id of the wrapper below, so the layer's disclosure caret can point
   * `aria-controls` at the lanes a sighted user sees it reveal. Minted by
   * TimelineLanes, which owns both this subtree and the caret's.
   */
  id?: string;
  /** The track's property rows, {@link trackPropertyGroups}: each lane is drawn in its group's row. Alone, its own. */
  rows?: readonly PropertyGroupName[];
  animations: readonly GsapAnimation[];
  clipStart: number;
  clipDuration: number;
  clipLeftPx: number;
  clipWidthPx: number;
  passengerStyle?: CSSProperties;
  accentColor: string;
  isSelected: boolean;
  currentPercentage: number;
  elementId: string;
  selectedKeyframes: ReadonlySet<string>;
  rovingTargetId?: string | null;
  handlers: TimelineKeyframeHandlers;
}

type KeyframeHandlerName =
  | "onSelectSegment"
  | "onClickKeyframe"
  | "onShiftClickKeyframe"
  | "onContextMenuKeyframe"
  | "onMoveKeyframe"
  | "suppressClickRef";
export type TimelineKeyframeHandlers = Pick<TimelineDiamondLaneProps, KeyframeHandlerName>;

export function propertyLaneHandlers(
  element: TimelineElement,
  elementKey: string,
  from: Pick<TimelineLanesProps, KeyframeHandlerName>,
): TimelineKeyframeHandlers {
  return {
    onSelectSegment: (target) => from.onSelectSegment?.(elementKey, target),
    onClickKeyframe: (target) => from.onClickKeyframe?.(element, target),
    onShiftClickKeyframe: (target) => from.onShiftClickKeyframe?.(elementKey, target),
    onContextMenuKeyframe: (e, target) => from.onContextMenuKeyframe?.(e, elementKey, target),
    onMoveKeyframe: (target, toClipPercentage) =>
      from.onMoveKeyframe?.(elementKey, target, toClipPercentage) ?? Promise.resolve(false),
    suppressClickRef: from.suppressClickRef,
  };
}

/**
 * Keys that ride along in a tween's property bag without being animated: a
 * transform modifier, Studio's internal endpoint marker, and GSAP's reserved
 * `data`. Same exclusion list the parser's classifyTweenPropertyGroup applies —
 * without it `{ x, transformOrigin }` would draw a spurious "Other" lane.
 */
const NON_ANIMATED_PROPERTIES = new Set(["transformOrigin", "_auto", "data"]);

function isAnimatedProperty(property: string): boolean {
  return !NON_ANIMATED_PROPERTIES.has(property);
}

function hasGroupProperty(
  properties: Record<string, number | string>,
  group: PropertyGroupName,
): boolean {
  return Object.keys(properties).some(
    (property) => isAnimatedProperty(property) && classifyPropertyGroup(property) === group,
  );
}

/** The tween's editable keyframes: its real keyframes, or the start→end pair
 *  synthesized for a flat tween. Empty for a tween that animates nothing. */
function animationKeyframes(animation: GsapAnimation) {
  return animation.keyframes?.keyframes ?? synthesizeFlatTweenKeyframes(animation)?.keyframes ?? [];
}

/**
 * Every property group a tween draws a lane for, classified PER PROPERTY.
 * `animation.propertyGroup` is the parser's whole-tween verdict and is
 * `undefined` for anything spanning more than one group — but `{ x, opacity }`
 * is the canonical HyperFrames entrance tween, and reading that verdict gave it
 * no caret, no reserved row and no diamonds. classifyPropertyGroup is total, so
 * an unrecognised property still lands in "other" rather than vanishing.
 *
 * Single owner: the rendered lanes (sourceGroups) and the reserved row heights
 * (computeLaneCounts) both count groups through here, or they drift.
 */
export function animationLaneGroups(animation: GsapAnimation): PropertyGroupName[] {
  const groups = new Set<PropertyGroupName>();
  for (const keyframe of animationKeyframes(animation)) {
    for (const property of Object.keys(keyframe.properties)) {
      if (isAnimatedProperty(property)) groups.add(classifyPropertyGroup(property));
    }
  }
  return Array.from(groups);
}

/**
 * Which tween a panel edit to `prop` belongs to.
 *
 * Matches on the groups the tween's KEYFRAMES animate, not on the parser's
 * whole-tween `propertyGroup` verdict: that field is undefined for a legacy
 * mixed tween such as `{ x, opacity }`, so matching it dropped every such
 * tween and sent the edit to the selection's default animation instead, which
 * is a different tween than the lane the user is looking at.
 * {@link animationLaneGroups} is the single owner the rendered lanes count
 * groups through, so resolving here through the same helper keeps the panel
 * and the lanes on one answer.
 */
export function resolveAnimIdForProperty(
  prop: string,
  animations: readonly GsapAnimation[] | undefined,
  fallbackAnimId: string | undefined,
): string {
  const group = classifyPropertyGroup(prop);
  const groupAnim = animations?.find((a) => animationLaneGroups(a).includes(group));
  return groupAnim?.id ?? fallbackAnimId ?? "";
}

/** A tween contributes a property lane when it animates at least one property
 *  on at least one editable keyframe (real or synthesized). */
export function animationContributesLane(animation: GsapAnimation): boolean {
  return animationLaneGroups(animation).length > 0;
}

function sourceGroups(animations: readonly GsapAnimation[]) {
  const groups = new Map<PropertyGroupName, GsapAnimation[]>();
  for (const animation of animations) {
    for (const group of animationLaneGroups(animation)) {
      const groupAnimations = groups.get(group) ?? [];
      groupAnimations.push(animation);
      groups.set(group, groupAnimations);
    }
  }
  return groups;
}

/** Resolve the ease from THIS keyframe's own source tween. A lane can merge
 *  several tweens, so a shared lane-level fallback would label a segment with a
 *  different animation's ease than the one the ease editor targets (it routes
 *  by animationId). */
function keyframeEase(keyframe: { ease?: string }, animation: GsapAnimation): string | undefined {
  return keyframe.ease ?? animation.keyframes?.easeEach ?? animation.ease;
}

/**
 * One lane row per keyframe of `group`. The clip-% re-basing goes through the
 * shared toClipKeyframes so lane rows land on the exact same percentage the
 * keyframe cache writes: this file used to derive it inline and skipped that
 * helper's rounding, which is the one precision every keyframe-cache writer has
 * to agree on (selection keys embed the number).
 */
function groupKeyframes(
  animations: readonly GsapAnimation[],
  group: PropertyGroupName,
  clipStart: number,
  clipDuration: number,
): TimelineDiamondKeyframe[] {
  const keyframes: TimelineDiamondKeyframe[] = [];
  for (const animation of animations) {
    const inGroup = animationKeyframes(animation).filter((keyframe) =>
      hasGroupProperty(keyframe.properties, group),
    );
    for (const keyframe of toClipKeyframes(inGroup, animation, clipStart, clipDuration)) {
      keyframes.push({
        ...keyframe,
        // The LANE's group, not the tween's own classification: a mixed-property
        // tween classifies to undefined yet still feeds every group it touches.
        propertyGroup: group,
        ease: keyframeEase(keyframe, animation),
      });
    }
  }
  return keyframes;
}

export function getTimelinePropertyLanes(
  animations: readonly GsapAnimation[],
  clipStart: number,
  clipDuration: number,
) {
  if (clipDuration <= 0) return [];
  return Array.from(sourceGroups(animations), ([group, groupAnimations]) => ({
    group,
    animations: groupAnimations,
    elementAnimations: animations,
    keyframes: groupKeyframes(groupAnimations, group, clipStart, clipDuration),
  })).filter((lane) => lane.keyframes.length > 0);
}

export type TimelinePropertyLane = ReturnType<typeof getTimelinePropertyLanes>[number];

/** The property rows an expanded track shows: one per group across all its clips, so a group's tweens sit in the same
 *  row on every clip and the header names the row each is drawn in. */
export function trackPropertyGroups(
  elements: readonly TimelineElement[],
  animationsOf: (element: TimelineElement) => readonly GsapAnimation[],
): PropertyGroupName[] {
  const rows = rowsAcrossTrack(elements, (element) =>
    getTimelinePropertyLanes(animationsOf(element), clipTimingStart(element), element.duration).map(
      (lane) => [lane.group, lane] as const,
    ),
  );
  return [...rows.keys()];
}

/** {@link trackPropertyGroups} for every track, keyed by its track number. */
export function trackPropertyRowsByTrack(
  tracks: readonly (readonly [number, readonly TimelineElement[]])[],
  animationsOf: (element: TimelineElement) => readonly GsapAnimation[],
): Map<number, PropertyGroupName[]> {
  return new Map(
    tracks.map(([track, elements]) => [track, trackPropertyGroups(elements, animationsOf)]),
  );
}

/** The caret's `aria-controls` names the active clip's lanes; a sibling's carry no id. */
export const propertyLanesIdFor = (
  lanesId: string,
  elementKey: string,
  ownerKey: string | undefined,
) => (elementKey === ownerKey ? lanesId : undefined);

const rowIndexOf = (
  rows: readonly PropertyGroupName[] | undefined,
  own: readonly { group: PropertyGroupName }[],
  group: PropertyGroupName,
) => (rows ?? own.map((lane) => lane.group)).indexOf(group);

const laneCellId = (id: string | undefined, elementId: string, group: PropertyGroupName) =>
  id ? timelineLogicalRowCellId(id, timelinePropertyRowId(elementId, group), "content") : undefined;

/** One clip's lanes on the track's rows: a row it has no tween in gets an empty lane. */
export function lanesOnTrackRows(
  groups: readonly PropertyGroupName[],
  lanes: readonly TimelinePropertyLane[],
  elementAnimations: readonly GsapAnimation[],
): TimelinePropertyLane[] {
  const own = new Map(lanes.map((lane) => [lane.group, lane]));
  return groups.map(
    (group) => own.get(group) ?? { group, animations: [], elementAnimations, keyframes: [] },
  );
}

/** A clip too narrow to hold a diamond, or with no length, draws no lanes. */
const drawnLanes = (
  animations: readonly GsapAnimation[],
  clipStart: number,
  clipDuration: number,
  clipWidthPx: number,
) =>
  clipWidthPx < 20 || clipDuration <= 0
    ? []
    : getTimelinePropertyLanes(animations, clipStart, clipDuration);

export function TimelinePropertyLanes({
  id,
  rows,
  animations,
  clipStart,
  clipDuration,
  clipLeftPx,
  clipWidthPx,
  passengerStyle,
  accentColor,
  isSelected,
  currentPercentage,
  elementId,
  selectedKeyframes,
  rovingTargetId = null,
  handlers,
}: TimelinePropertyLanesProps) {
  // Memoized: TimelineDiamondLane is React.memo'd, and rebuilding the lanes (and
  // a fresh keyframesData literal per lane) on every render would re-render every
  // diamond in every expanded clip on each playhead tick.
  const lanes = useMemo(
    () => drawnLanes(animations, clipStart, clipDuration, clipWidthPx),
    [animations, clipStart, clipDuration, clipWidthPx],
  );
  const laneData = useMemo(
    () =>
      lanes.map((lane) => ({
        ...lane,
        keyframesData: { format: "percentage" as const, keyframes: lane.keyframes },
        laneIndex: rowIndexOf(rows, lanes, lane.group),
      })),
    [lanes, rows],
  );

  // One STATIC wrapper, never `relative`: a static box establishes no containing
  // block, so every absolutely-positioned lane below still resolves against the
  // track-content div and the rendered geometry is byte-identical to the bare
  // fragment this replaced. It is also rendered when there are no lanes at all
  // (collapsed layer), so `id` stays resolvable in both disclosure states.
  return (
    <div id={id}>
      {laneData.map(({ group, keyframesData, laneIndex }) => (
        <div
          key={group}
          id={laneCellId(id, elementId, group)}
          role="group"
          aria-label={`${group} keyframes`}
          data-property-group={group}
          data-timeline-element-id={elementId}
          data-timeline-property-lane=""
          data-timeline-lane-top={getTimelineLaneTop(laneIndex)}
          className="absolute"
          style={{
            left: clipLeftPx,
            top: getTimelineLaneTop(laneIndex),
            width: clipWidthPx,
            height: LANE_H,
            ...passengerStyle,
          }}
        >
          <TimelineDiamondLane
            keyframesData={keyframesData}
            clipWidthPx={clipWidthPx}
            clipHeightPx={LANE_H}
            accentColor={accentColor}
            isSelected={isSelected}
            currentPercentage={currentPercentage}
            elementId={elementId}
            clipStart={clipStart}
            clipDuration={clipDuration}
            selectedKeyframes={selectedKeyframes}
            rovingTargetId={rovingTargetId}
            {...handlers}
            groupAware
          />
        </div>
      ))}
    </div>
  );
}
