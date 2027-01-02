import type { CheckDeadline } from "./checkDeadline.js";
import type { CheckProgress } from "./checkProgress.js";
import type { ProjectLintOptions, ProjectLintResult } from "./lintProject.js";
import type { LayoutIssue, LayoutOverflow, LayoutRect } from "./layoutAudit.js";
import type { Canvas, MotionFrame } from "./motionAudit.js";
import type { MotionSpec } from "./motionSpec.js";
import type { ProjectDir } from "./project.js";
import type { ProjectMedia } from "./projectMedia.js";
import type { BrowserGpuMode } from "../browser/gpuPolicy.js";
import type { HdrAutoPromotion } from "@hyperframes/engine";
import type { ComponentReport } from "@hyperframes/inspector/live";
import type { PrelaunchedBrowser } from "../capture/captureCompositionFrame.js";
import type { CheckPhase } from "./checkDeadline.js";
import type { SafeZone } from "./safeZones.js";
import type { PageSceneStarts } from "./checkSceneStart.js";

export interface CheckOptions {
  samples: number;
  range?: [number, number];
  components?: string[];
  at?: number[];
  atTransitions: boolean;
  maxTransitionSamples?: number;
  maxIssues: number;
  collapseStatic: boolean;
  tolerance: number;
  timeout: number;
  budget?: { ms: number; stopAt: number };
  contrast: boolean;
  skipContrastInMotion?: boolean;
  strict: boolean;
  snapshots: boolean;
  findingFrames?: boolean;
  inspect?: boolean;
  captionZone?: CaptionZoneOptions;
  safeZones?: SafeZone[];
  frameCheck?: FrameCheckOptions;
  /** Opt-in layout-audit knobs (`--layout "proseCoverageFloor=0.05"`). Defaults stay in the browser audit. */
  layout?: LayoutOptions;
  /** Explicit --proxy/--no-proxy override; undefined preserves project config. */
  autoProxy?: boolean;
  browserGpuMode?: BrowserGpuMode;
  includeUnmounted?: boolean;
  cache?: boolean;
  craft?: boolean;
  faces?: boolean;
}

export interface CaptionZoneOptions {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  severity?: "error" | "warning";
  seek?: number[];
}

export interface FrameCheckOptions {
  tol?: number;
  severity?: "error" | "warning";
  seek?: number[];
}

/** Layout-audit tuning passed through to `__hyperframesLayoutAudit`. All fields optional. */
export interface LayoutOptions {
  /** Prose `text_occluded` coveredFraction floor (0–1; default 0.15); atomic labels still flag at any hit. */
  proseCoverageFloor?: number;
  faces?: boolean;
}

export type CheckSeverity = "error" | "warning" | "info";

export interface SeekClock {
  id: number;
  time: number;
  done: boolean;
}

export interface CheckBbox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface CheckAnchor {
  selector: string;
  dataAttributes: Record<string, string>;
  sourceFile: string;
  bbox: CheckBbox;
  time: number;
  times?: number[];
  componentMatch?: boolean;
  frame?: string;
  frameTime?: number;
  inspect?: CheckFindingInspect;
}

/** The inspector's own report for the finding's element at `frameTime`, or why it could not run. */
export type CheckFindingInspect = ComponentReport | { error: string };

export type CheckInspectTarget = { hfId: string } | { selector: string };

export interface CheckFinding extends CheckAnchor {
  timeRange?: [number, number];
  code: string;
  severity: CheckSeverity;
  message: string;
  text?: string;
  fixHint?: string;
  url?: string;
  line?: number;
}

export type ComponentFinding = Pick<CheckAnchor, "selector"> & { containerSelector?: string };

export interface AnchoredLayoutIssue extends LayoutIssue, CheckAnchor {}

export interface ContrastAuditEntry extends CheckAnchor {
  text: string;
  ratio: number;
  wcagAA: boolean;
  large: boolean;
  fg: string;
  bg: string;
}

export interface CheckContrastFinding extends CheckFinding {
  fg: string;
  bg: string;
  ratio: number;
  requiredRatio: number;
  suggestedColor: string;
  large: boolean;
}

export interface ContrastCapture {
  entries: ContrastAuditEntry[];
  candidates?: CheckAnchor[];
  pngBase64?: string;
  plainBase64?: string;
}

export interface GeometryCandidateRequest {
  text: boolean;
  media: boolean;
  blocks: boolean;
  tolerance: number;
  painted?: boolean;
  renderFrame?: { prefix: string; suffix: string; idAttribute: string };
}

/** A labeled rectangle drawn on an overview frame's annotation overlay
 * (`check --snapshots`) so one screenshot orients an agent across every
 * error finding at that sample time. */
export interface CheckAnnotationBox {
  label: string;
  bbox: CheckBbox;
}

/** A single crop to capture for `check --snapshots`'s per-finding evidence
 * PNGs — filename and bbox already resolved by the pipeline. */
export interface CheckFindingCropRequest {
  filename: string;
  time: number;
  bbox: CheckBbox;
  fromOverview?: true;
  frame?: string;
}

export interface CheckFindingFrameRequest {
  time: number;
  filename: string;
  inspect?: CheckInspectTarget[];
  unused?: true;
}

export interface CheckFindingFrames {
  written: string[];
  inspected: CheckFindingInspection[];
}

export interface CheckFindingInspection {
  time: number;
  target: CheckInspectTarget;
  inspect: CheckFindingInspect;
}

export interface CheckGeometryCandidate extends CheckAnchor {
  kind: "text" | "media" | "block";
  tag: string;
  text: string;
  rect: LayoutRect;
  elementRect: LayoutRect;
  overflow?: LayoutOverflow;
}

export interface TextOverVideoCandidate extends CheckAnchor {
  kind: "text" | "graphic";
  card?: string;
  text: string;
  rect: LayoutRect;
  wordRects: CheckBbox[];
  video: {
    selector: string;
    file: string;
    mediaTime: number;
    box: CheckBbox;
    frame: CheckBbox;
    flipX: boolean;
    flipY: boolean;
  };
}

export interface OverlayReader {
  clipEdgesIfVideo(): Promise<number[]>;
  graphicsInFront(): Promise<Array<{ selector: string; middle: number }>>;
  candidates(time: number): Promise<TextOverVideoCandidate[]>;
}

/** `candidates`: text or graphics seen over a video. `faces`: distinct video frames a face was found in. */
export type FaceCheck =
  | { ran: true; candidates: number; faces: number; unreadVideos?: number; unreadTimes?: number }
  | { ran: false; reason: string };

/** One rotatable element's geometry at a single seeked sample, produced by
 * `__hyperframesRotationSample` (layout-audit.browser.js) and accumulated
 * across the grid to detect `rotation_pivot_drift`. */
export interface RotationSample {
  time: number;
  selector: string;
  cx: number;
  cy: number;
  w: number;
  h: number;
  angle: number;
}

/** One elongated rotating SVG figure's material geometry at a single seeked
 * sample, produced by `__hyperframesOffPivotRotationSample`. `(ax,ay)`/`(bx,by)` are
 * two fixed material points on the figure (major-axis endpoints) mapped to
 * screen space, so their cross-frame trajectory recovers the true center of
 * rotation; `(hx,hy)` is the dial's static hub and `hr` its radius. The sample
 * time is hoisted to the enclosing {@link OffPivotFrame}, not repeated here. */
export interface OffPivotRotationSample {
  selector: string;
  ax: number;
  ay: number;
  bx: number;
  by: number;
  len: number;
  angle: number;
  hx: number | null;
  hy: number | null;
  hr: number | null;
  hubCount: number;
}

/** All elongated rotating figures at one seeked sample. Time is hoisted to the
 * frame (matching {@link ConnectorFrame}) so the per-figure samples don't repeat
 * it; frames are accumulated across the grid to detect off_pivot_rotation. */
export interface OffPivotFrame {
  time: number;
  samples: OffPivotRotationSample[];
}

export interface CraftTextPart {
  key: number;
  /** Key of its reading block: the nearest block-level ancestor-or-self, so a split headline is one line. */
  block: number;
  selector: string;
  blockSelector: string;
  sourceFile: string;
  text: string;
  /** The reading block's rendered text, which keeps the author's spacing between its parts. */
  blockText: string;
  opacity: number;
  fontPx: number;
  rect: { left: number; top: number; width: number; height: number };
  captions: boolean;
}

export interface CraftFrame {
  time: number;
  parts: CraftTextPart[];
  /** A data-hold element is on screen: stillness here is deliberate. */
  held: boolean;
  painted: boolean;
  presence: number;
  coveredBy?: string;
  signature: string;
}

export interface CraftFilm {
  soundSources: number;
  blankAllowed: boolean;
}

export type MotionSpecResolution =
  | { kind: "none" }
  | { kind: "valid"; path: string; spec: MotionSpec }
  | { kind: "invalid"; path: string; message: string };

export interface CheckAuditDriver {
  initialize(contrast: boolean): Promise<void>;
  planPictures?(times: readonly number[]): void;
  markSamples?(phase: "start" | "end" | "drop"): void;
  matchComponents?(components: string[], findings: ComponentFinding[]): Promise<boolean[]>;
  getDuration(): Promise<number>;
  /** True when the root composition explicitly declares that it is intentionally timeline-free. */
  hasNoTimelineDeclaration(): Promise<boolean>;
  getTransitionBoundaries(): Promise<number[]>;
  getClipEdges(): Promise<number[]>;
  getCanvas(): Promise<Canvas>;
  findAmbiguousSelectors(selectors: string[]): Promise<AnchoredLayoutIssue[]>;
  seek(time: number, screenshotFollows?: boolean): Promise<void>;
  /** Settle-free seek for the dense passes; WebGL draws are skipped unless `draws` (a pass reading canvas pixels). */
  seekGeometry(time: number, options?: { draws?: boolean }): Promise<void>;
  collectLayout(
    time: number,
    tolerance: number,
    layout?: LayoutOptions,
  ): Promise<AnchoredLayoutIssue[]>;
  /** content_overlap only, for the dense re-sampling grid — catches transient text collisions the sparse grid seeks past. */
  collectOverlap(time: number): Promise<AnchoredLayoutIssue[]>;
  collectOverlapGrid(times: number[]): Promise<AnchoredLayoutIssue[][]>;
  /** Frozen-sweep guard (#U10): an opaque fingerprint of the seeked visual state, from
   * motion-signature.browser.js (shared with motion-sample's liveness). Legacy name kept. */
  collectLayoutGeometry(): Promise<string>;
  captureFrame(scope?: string): Promise<string>;
  restoredFrame?(time: number): Promise<string | undefined>;
  stillFrame?(times: number[], mustChangeAt: number[]): Promise<string | undefined>;
  framesDiffer(first: string, second: string): Promise<boolean>;
  collectSeekClock(): Promise<SeekClock[]>;
  readSceneStarts?(visitUnseen: boolean): Promise<PageSceneStarts>;
  /** rotation_pivot_drift: every rotatable element's bbox center/size/angle at
   * the current seeked state. Accumulated across the grid — see checkPipeline. */
  collectRotationSample(time: number): Promise<RotationSample[]>;
  /** off_pivot_rotation: every elongated rotating SVG figure's material-point
   * geometry + resolved dial hub at the current seeked state, as a time-hoisted
   * frame envelope. */
  collectOffPivotRotationSample(time: number): Promise<OffPivotFrame>;
  collectTextOverVideo?(time: number): Promise<TextOverVideoCandidate[]>;
  overlays?: OverlayReader;
  collectGeometryCandidates(
    time: number,
    request: GeometryCandidateRequest,
  ): Promise<CheckGeometryCandidate[]>;
  collectMotionFrame(
    time: number,
    selectors: string[],
    livenessScopes: string[],
  ): Promise<MotionFrame>;
  anchorMotionIssues(issues: LayoutIssue[]): Promise<AnchoredLayoutIssue[]>;
  collectContrast(
    time: number,
    snapshotAnnotations?: CheckAnnotationBox[],
    skipInMotion?: boolean,
    occludedSelectors?: string[],
  ): Promise<ContrastCapture>;
  /** Craft section: text, stillness and paint at the current seek. A driver without it skips the section. */
  collectCraftFrame?(time: number): Promise<CraftFrame>;
  collectLeadingCraftFrames?(times: number[]): Promise<CraftFrame[]>;
  collectCraftFilm?(): Promise<CraftFilm>;
  stageLook?(
    captureOnceColourIsRead: () => Promise<string>,
    onlyStage?: boolean,
  ): Promise<StageLook>;
}

export type StageLook = "stage" | "plain" | "content" | "unavailable";

export interface CheckScreenshot {
  time: number;
  pngBase64: string;
  plainBase64?: string;
}

export interface CheckTimings {
  launchSettleMs: number;
  seekLoopMs: number;
  contrastMs: number;
  gridMs: number;
  craftMs: number;
  overlapMs: number;
}

export interface MediaCopyFacts {
  total: number;
  waitedMs: number;
  unfinished: number;
}

export interface CheckBrowserResult {
  loadedCompositions?: string[];
  mediaCopies?: MediaCopyFacts;
  duration: number;
  layoutSamples: number[];
  overlapSamples?: number[];
  finalFrameTime?: number;
  finalFrameSettledKeys?: string[];
  transitionSamples: number[];
  transitionSamplesDropped: number;
  runtimeFindings: CheckFinding[];
  layoutIssues: AnchoredLayoutIssue[];
  faceCheck?: FaceCheck;
  motionIssues: AnchoredLayoutIssue[];
  motionSampleCount: number;
  contrastSamples: number[];
  contrastFindings: CheckContrastFinding[];
  contrastCandidates: CheckAnchor[];
  contrastChecked: number;
  contrastPassed: number;
  craft: CraftResult;
  screenshots: CheckScreenshot[];
  timings: CheckTimings;
  renderReadyTimedOut: boolean;
  skipped: boolean;
}

/** Taste warnings measured on the dense grid: never errors, so they gate only under --strict. */
export interface CraftFinding extends CheckFinding {
  words?: number;
  seconds?: number;
  floorSeconds?: number;
  fontPx?: number;
  floorPx?: number;
  until?: number;
  measured?: { time: number; opacity: number | null; heightPx: number | null }[];
  elements?: {
    selector: string;
    text: string;
    fontPx?: number;
    time: number;
    seconds: number;
    words?: number;
    sourceFile?: string;
  }[];
}

export interface CraftResult {
  enabled: boolean;
  step: number;
  samples: number;
  findings: CraftFinding[];
}

/** The seek-grid audit loop, injected into checkBrowser so it never imports checkPipeline back. */
export type RunAuditGrid = (
  driver: CheckAuditDriver,
  options: CheckOptions,
  motion: MotionSpecResolution,
  helpers?: Promise<CheckAuditDriver[]>,
  enter?: (phase: CheckPhase) => void,
  report?: CheckProgress,
  keep?: (read: () => Partial<CheckBrowserResult>) => void,
  stop?: AbortSignal,
) => Promise<CheckBrowserResult>;

export interface CheckSection<T extends CheckFinding = CheckFinding> {
  ok: boolean;
  errorCount: number;
  warningCount: number;
  infoCount: number;
  findings: T[];
}

export interface CheckReport {
  entryFile?: string;
  scope?: {
    range?: [number, number];
    components?: string[];
    hiddenFindings: number;
    notes: string[];
  };
  ok: boolean;
  cached?: { at: string };
  strict: boolean;
  browserSkipped: boolean;
  lint: CheckSection & { filesScanned: number };
  runtime: CheckSection;
  layout: CheckSection<AnchoredLayoutIssue> & {
    duration: number;
    samples: number[];
    transitionSamples: number[];
    transitionSamplesDropped: number;
    tolerance: number;
    totalIssueCount: number;
    truncated: boolean;
    faceCheck: FaceCheck;
  };
  motion: CheckSection & { enabled: boolean; specPath?: string; samples: number };
  contrast: CheckSection<CheckContrastFinding> & {
    enabled: boolean;
    samples: number[];
    checked: number;
    passed: number;
  };
  craft: CheckSection<CraftFinding> & { enabled: boolean; step: number; samples: number };
  audio: CheckSection;
  hdr: {
    autoPromotion: HdrAutoPromotion | null;
    inspection: "available" | "unavailable";
    remoteNotInspected?: string[];
  };
  snapshots: { enabled: boolean; files: string[]; times: number[]; findingFiles: string[] };
}

export interface CheckDependencies {
  lintProject(
    projectDir: string,
    options?: ProjectLintOptions,
    entryFile?: string,
  ): Promise<ProjectLintResult>;
  resolveMotionSpec(project: ProjectDir): MotionSpecResolution;
  runBrowserCheck(
    project: ProjectDir,
    options: CheckOptions,
    motion: MotionSpecResolution,
    deadline?: CheckDeadline,
    prelaunched?: PrelaunchedBrowser,
  ): Promise<CheckBrowserResult>;
  prelaunchBrowser?(
    project: ProjectDir,
    options: CheckOptions,
  ): Promise<PrelaunchedBrowser | undefined>;
  writeSnapshot(
    projectDir: string,
    index: number,
    time: number,
    pngBase64: string,
  ): Promise<string>;
  captureFindingCrops(
    project: ProjectDir,
    options: CheckOptions,
    requests: CheckFindingCropRequest[],
    deadline?: CheckDeadline,
  ): Promise<string[]>;
  captureFindingFrames?(
    project: ProjectDir,
    options: CheckOptions,
    requests: CheckFindingFrameRequest[],
    deadline?: CheckDeadline,
  ): Promise<CheckFindingFrames>;
  collectMedia?(project: ProjectDir): Promise<ProjectMedia>;
  inspectHdrAutoPromotion?(
    project: ProjectDir,
    media: ProjectMedia,
  ): Promise<CheckReport["hdr"]["autoPromotion"]>;
  inspectAudio?(project: ProjectDir, media: ProjectMedia): Promise<CheckFinding[]>;
}

export function rectToBbox(rect: {
  left: number;
  top: number;
  width: number;
  height: number;
}): CheckBbox {
  return { x: rect.left, y: rect.top, width: rect.width, height: rect.height };
}
