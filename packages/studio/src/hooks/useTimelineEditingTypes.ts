import type { DomEditSelection } from "../components/editor/domEditingTypes";
import type { MutableRefObject, RefObject } from "react";
import type { Composition } from "@hyperframes/sdk";
import type { TimelineElement } from "../player";
import type { PublishSdkSession } from "../utils/sdkCutover";
import type { CanEditTimelineElement } from "./timelineEditPermission";
import type { StudioToastFailure } from "../utils/studioSaveDiagnostics";

interface RecordEditInput {
  label: string;
  coalesceKey?: string;
  files: Record<string, { before: string; after: string }>;
}

// Resolves once the z-index patches are persisted, so a caller that also writes
// the same file (e.g. a timing move) can order its write after this one.

export type ApplyMarqueeSelection = (selections: DomEditSelection[], mode: "subtract") => unknown;
export type TimelineZIndexReorderCommit = (
  entries: Array<{
    element: HTMLElement;
    zIndex: number;
    id?: string;
    selector?: string;
    selectorIndex?: number;
    sourceFile: string;
    key?: string;
  }>,
  coalesceKey?: string,
) => Promise<import("./domEditCommitTypes").DomEditPatchBatchesResult | undefined | void>;

export interface UseTimelineEditingOptions {
  projectId: string | null;
  activeCompPath: string | null;
  timelineElements: TimelineElement[];
  showToast: (message: string, tone?: "error" | "info", failure?: StudioToastFailure) => void;
  writeProjectFile: (path: string, content: string, expectedContent?: string) => Promise<void>;
  observeProjectFileVersion?: (path: string, version: string | null) => void;
  recordEdit: (input: RecordEditInput) => Promise<void>;
  reloadPreview: () => void;
  previewIframeRef: RefObject<HTMLIFrameElement | null>;
  canvasSelectionsRef?: RefObject<readonly DomEditSelection[]>;
  applyMarqueeSelectionRef?: RefObject<ApplyMarqueeSelection>;
  pendingTimelineEditPathRef: MutableRefObject<Set<string>>;
  uploadProjectFiles: (files: Iterable<File>, dir?: string) => Promise<string[]>;
  isRecordingRef?: RefObject<boolean>;
  /** Stage 7 §3.2: SDK session for routing timing ops through setTiming. */
  sdkSession?: Composition | null;
  /** Publish a fully persisted candidate SDK session. */
  publishSdkSession?: PublishSdkSession;
  /** Resync the SDK session after a server-authoritative timeline write. */
  forceReloadSdkSession?: () => void;
  /** Reparse authored animations after a timing rewrite changes their positions. */
  invalidateGsapCache?: () => void;
  /** @deprecated Ignored: a lane drag restacks through the timeline's own stacking sync. */
  handleDomZIndexReorderCommitRef?: MutableRefObject<TimelineZIndexReorderCommit | null>;
  /** Refuses a hand edit at the persist boundary when set; absent = Studio unchanged. */
  canEdit?: CanEditTimelineElement;
}

export type TimelineFileDropHandler = (
  files: File[],
  placement?: { start: number; track: number },
) => Promise<void>;

export type TimelineMoveUpdates = Pick<TimelineElement, "start" | "track"> & {
  /** @deprecated Ignored: a lane drag restacks through the timeline's own stacking sync. */
  stackingReorder?: unknown;
};
