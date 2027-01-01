import type { DeckBaseline } from "../../hooks/useSlideshowPersist";
import { useState, useEffect, useCallback, useRef } from "react";
import { parseSlideshowManifest } from "@hyperframes/core/slideshow";
import type { SlideshowManifest, SlideHotspot } from "@hyperframes/core/slideshow";
import { usePlayerStore } from "../../player";
import {
  addStudioPendingEditFlushListener,
  holdStudioPendingEdit,
  inStudioEdit,
} from "../../utils/studioPendingEdits";
import { useDomEditSelectionContext } from "../../contexts/DomEditContext";
import { generateId } from "../../utils/generateId";
import { formatModifiers } from "@hyperframes/core/key-combo";
import { isTypingTarget } from "@hyperframes/core/typing-target";
import {
  SectionHeader,
  SlideList,
  SlideInspector,
  BranchTree,
  HotspotTool,
} from "./SlideshowSubPanels";

// Re-export pure helpers so the test file can import from "./SlideshowPanel".
export {
  toggleMainLineSlide,
  reorderMainLineSlide,
  reorderBranchSlide,
  setSlideNotes,
  addFragment,
  removeFragment,
  createSequence,
  renameSequence,
  deleteSequence,
  assignToBranch,
  addHotspot,
  removeHotspot,
} from "./slideshowPanelHelpers";
export type { SceneInfo } from "./slideshowPanelHelpers";

export function safeParseManifest(html: string): SlideshowManifest {
  try {
    return parseSlideshowManifest(html) ?? { slides: [] };
  } catch {
    return { slides: [] };
  }
}

import {
  toggleMainLineSlide,
  reorderMainLineSlide,
  setSlideNotes,
  addFragment,
  removeFragment,
  createSequence,
  renameSequence,
  deleteSequence,
  assignToBranch,
  addHotspot,
  removeHotspot,
} from "./slideshowPanelHelpers";

// Notes debounce, kept outside React so flush attribution is tested without a renderer.

export interface NotesController {
  /** Record a notes keystroke; returns the timer id. */
  schedule: (
    manifest: SlideshowManifest,
    persist: (m: SlideshowManifest) => Promise<void>,
    delayMs: number,
  ) => ReturnType<typeof setTimeout>;
  /** Start saving any pending notes now (e.g. on comp-switch or unmount). */
  flush: () => Promise<void> | undefined;
  /** Cancel without flushing (used when a discrete action absorbs the notes). */
  cancel: () => void;
  /** Merge any pending notes into an incoming discrete manifest, then clear. */
  mergeIntoDiscrete: (next: SlideshowManifest) => SlideshowManifest;
}

export function makeSlideshowNotesController(): NotesController {
  type Pending = { manifest: SlideshowManifest; persist: (m: SlideshowManifest) => Promise<void> };
  let pending: Pending | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  // Typed notes are a pending edit from the first keystroke until they save.
  let edit: ReturnType<typeof holdStudioPendingEdit> | null = null;
  const endEdit = (saved?: Promise<void>) => {
    edit?.settle(saved);
    edit = null;
  };

  const drainPending = (): Promise<void> | undefined => {
    const p = pending;
    if (p === null) return void endEdit();
    pending = null;
    const held = edit;
    edit = null;
    const persist = () => p.persist(p.manifest);
    const saved = (held ? inStudioEdit(held.editIds, persist) : persist()).catch((err: unknown) => {
      console.error("[slideshow] notes persist failed:", err);
    });
    held?.settle(saved);
    return saved;
  };

  return {
    schedule(manifest, persist, delayMs) {
      if (timer !== null) clearTimeout(timer);
      edit ??= holdStudioPendingEdit();
      pending = { manifest, persist };
      timer = setTimeout(() => {
        timer = null;
        drainPending();
      }, delayMs);
      return timer;
    },

    flush() {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      return drainPending();
    },

    cancel() {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      pending = null;
      endEdit();
    },

    mergeIntoDiscrete(next) {
      const p = pending;
      if (p === null) return next;
      pending = null;
      endEdit();
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      return {
        ...next,
        slides: next.slides.map((slide) => {
          const ps = p.manifest.slides.find((s) => s.sceneId === slide.sceneId);
          if (ps?.notes !== undefined && slide.notes === undefined) {
            return { ...slide, notes: ps.notes };
          }
          return slide;
        }),
      };
    },
  };
}

export function isPanelUndoKey(
  e: Pick<KeyboardEvent, "metaKey" | "ctrlKey" | "shiftKey" | "key" | "target">,
): boolean {
  if (!(e.metaKey || e.ctrlKey) || e.shiftKey || e.key.toLowerCase() !== "z") return false;
  return !isTypingTarget(e.target);
}

// ── Component ─────────────────────────────────────────────────────────────

export interface SlideshowPanelProps {
  compHtml?: string;
  baseline?: DeckBaseline;
  /** Scenes from the live clip manifest (passed from StudioRightPanels). */
  scenes: import("./slideshowPanelHelpers").SceneInfo[];
  /** Called with the updated manifest after every discrete edit; notes use onPersistNotes. */
  onPersist: (manifest: SlideshowManifest) => Promise<void>;
  /** Called with the updated manifest after the notes idle delay (~450 ms). */
  onPersistNotes: (manifest: SlideshowManifest) => Promise<void>;
}

type SectionKey = "slides" | "inspector" | "branches" | "hotspot";

export function SlideshowPanel({
  compHtml,
  baseline,
  scenes,
  onPersist,
  onPersistNotes,
}: SlideshowPanelProps) {
  const [manifest, setManifest] = useState<SlideshowManifest>(() => {
    if (baseline?.draft) return baseline.draft.manifest;
    if (!compHtml) return { slides: [] };
    return safeParseManifest(compHtml);
  });

  const [selectedSceneId, setSelectedSceneId] = useState<string | null>(null);
  const [selectedSequenceId, setSelectedSequenceId] = useState<string | null>(null);
  const [expandedSections, setExpandedSections] = useState<Set<SectionKey>>(
    () => new Set<SectionKey>(["slides", "inspector"]),
  );
  // Persist failure surfacing: edits keep working in memory, but the user must
  // know the file write failed (and be able to retry) — never silent data loss.
  const [persistError, setPersistError] = useState(false);
  const [retrying, setRetrying] = useState(false);
  // In-panel undo history of manifest snapshots (discrete edits only).
  const undoStackRef = useRef<SlideshowManifest[]>([]);
  const [undoDepth, setUndoDepth] = useState(0);

  const currentTime = usePlayerStore((s) => s.currentTime);
  const { domEditSelection } = useDomEditSelectionContext();

  // Keep a ref to the latest manifest so discrete handlers always operate on
  // the freshest state, never a stale closure snapshot.
  const manifestRef = useRef<SlideshowManifest>(manifest);

  // Controller pairs each pending notes update with the callback that owns it,
  // so a flush always writes to the composition the notes were typed in.
  const notesCtrlRef = useRef<NotesController>(makeSlideshowNotesController());

  useEffect(() => {
    if (!baseline) return;
    baseline.report = setPersistError;
    setPersistError(baseline.draft?.failed ?? false);
    return () => {
      delete baseline.report;
    };
  }, [baseline]);

  const previousBaseline = useRef(baseline);
  useEffect(() => {
    const acknowledged = previousBaseline.current?.html;
    previousBaseline.current = baseline;
    if (baseline?.draft || (compHtml && acknowledged === compHtml)) return;
    if (!compHtml) {
      // Flush any pending notes for the OLD composition before clearing state.
      notesCtrlRef.current.flush();
      setManifest({ slides: [] });
      manifestRef.current = { slides: [] };
      return;
    }
    const parsed = safeParseManifest(compHtml);
    // Flush pending notes for the OLD composition before switching to the new one.
    notesCtrlRef.current.flush();
    setManifest(parsed);
    manifestRef.current = parsed;
    setSelectedSequenceId(null);
    // History belongs to one composition — a switch starts fresh.
    undoStackRef.current = [];
    setUndoDepth(0);
    setPersistError(false);
  }, [compHtml, baseline]);

  const rememberSlides = useCallback(() => {
    undoStackRef.current.push(manifestRef.current);
    if (undoStackRef.current.length > 50) undoStackRef.current.shift();
    setUndoDepth(undoStackRef.current.length);
  }, []);

  /** Discrete actions (toggle, reorder, add/delete, hotspot): persist immediately. */
  const applyManifest = useCallback(
    async (next: SlideshowManifest, opts?: { skipUndo?: boolean }) => {
      // Fold any in-flight typed notes into the discrete manifest so they are
      // not silently dropped when the debounce timer would have fired later.
      const merged = notesCtrlRef.current.mergeIntoDiscrete(next);
      if (!opts?.skipUndo) rememberSlides();
      setManifest(merged);
      manifestRef.current = merged;
      // Surface persist failures instead of swallowing them at each call site.
      try {
        await onPersist(merged);
        setPersistError(false);
      } catch (err) {
        console.error("[slideshow] failed to persist manifest edit:", err);
        setPersistError(true);
      }
    },
    [onPersist, rememberSlides],
  );

  const handleUndo = useCallback(() => {
    const prev = undoStackRef.current.pop();
    if (!prev) return;
    setUndoDepth(undoStackRef.current.length);
    applyManifest(prev, { skipUndo: true }).catch(() => {});
  }, [applyManifest]);

  const handleRetryPersist = useCallback(async () => {
    setRetrying(true);
    try {
      await onPersist(manifestRef.current);
      setPersistError(false);
    } catch (err) {
      console.error("[slideshow] retry persist failed:", err);
    } finally {
      setRetrying(false);
    }
  }, [onPersist]);

  // Notes show at once and save 450 ms after the last keystroke, to the file they were typed in.
  const applyNotesManifest = useCallback(
    (next: SlideshowManifest) => {
      setManifest(next);
      manifestRef.current = next;
      notesCtrlRef.current.schedule(next, onPersistNotes, 450);
    },
    [onPersistNotes],
  );

  // Pending notes save at a flush, and on unmount so the last keystrokes are kept.
  useEffect(() => {
    const ctrl = notesCtrlRef.current;
    const stopFlushingNotes = addStudioPendingEditFlushListener(() => ctrl.flush());
    return () => {
      stopFlushingNotes();
      ctrl.flush();
    };
  }, []);

  const toggleSection = useCallback((key: SectionKey) => {
    setExpandedSections((prev) => {
      const next = new Set(prev);
      if (next.has(key)) {
        next.delete(key);
      } else {
        next.add(key);
      }
      return next;
    });
  }, []);

  const activeSlides = selectedSequenceId
    ? ((manifest.slideSequences ?? []).find((s) => s.id === selectedSequenceId)?.slides ?? [])
    : manifest.slides;
  const selectedSlide = activeSlides.find((s) => s.sceneId === selectedSceneId);
  const sequences = manifest.slideSequences ?? [];

  const handleSelectBranchSlide = useCallback((sequenceId: string, sceneId: string) => {
    setSelectedSceneId(sceneId);
    setSelectedSequenceId(sequenceId);
  }, []);

  const handleToggleSlide = useCallback(
    (sceneId: string) => {
      applyManifest(toggleMainLineSlide(manifestRef.current, sceneId)).catch(() => {});
    },
    [applyManifest],
  );

  const handleReorder = useCallback(
    (sceneId: string, dir: "up" | "down") => {
      applyManifest(reorderMainLineSlide(manifestRef.current, sceneId, dir)).catch(() => {});
    },
    [applyManifest],
  );

  const handleSetNotes = useCallback(
    (notes: string) => {
      if (!selectedSceneId) return;
      const sequence = selectedSequenceId ?? undefined;
      const includesSlide = (snapshot: SlideshowManifest) => {
        const slides =
          sequence === undefined
            ? snapshot.slides
            : snapshot.slideSequences?.find((s) => s.id === sequence)?.slides;
        return slides?.some((s) => s.sceneId === selectedSceneId);
      };
      const history = undoStackRef.current;
      if (includesSlide(manifestRef.current)) {
        for (let i = history.length - 1; i >= 0; i--) {
          const snapshot = history[i]!;
          if (!includesSlide(snapshot)) break;
          history[i] = setSlideNotes(snapshot, selectedSceneId, notes, sequence);
        }
      } else if (sequence === undefined) {
        rememberSlides();
      }
      applyNotesManifest(
        setSlideNotes(manifestRef.current, selectedSceneId, notes, selectedSequenceId ?? undefined),
      );
    },
    [selectedSceneId, selectedSequenceId, rememberSlides, applyNotesManifest],
  );

  const handleMarkFragment = useCallback(() => {
    if (!selectedSceneId) return;
    applyManifest(
      addFragment(
        manifestRef.current,
        selectedSceneId,
        currentTime,
        selectedSequenceId ?? undefined,
      ),
    ).catch(() => {});
  }, [selectedSceneId, selectedSequenceId, currentTime, applyManifest]);

  const handleRemoveFragment = useCallback(
    (time: number) => {
      if (!selectedSceneId) return;
      applyManifest(
        removeFragment(manifestRef.current, selectedSceneId, time, selectedSequenceId ?? undefined),
      ).catch(() => {});
    },
    [selectedSceneId, selectedSequenceId, applyManifest],
  );

  const handleCreateSequence = useCallback(
    (label: string) => {
      const id = `seq-${generateId()}`;
      applyManifest(createSequence(manifestRef.current, id, label)).catch(() => {});
    },
    [applyManifest],
  );

  const handleRenameSequence = useCallback(
    (id: string, label: string) => {
      applyManifest(renameSequence(manifestRef.current, id, label)).catch(() => {});
    },
    [applyManifest],
  );

  // Confirmation is inline in BranchItem (consistent with the FileTree/assets
  // delete pattern); by the time this fires the user has already confirmed.
  const handleDeleteSequence = useCallback(
    (id: string) => {
      applyManifest(deleteSequence(manifestRef.current, id)).catch(() => {});
    },
    [applyManifest],
  );

  const handleAssign = useCallback(
    (sequenceId: string, sceneId: string, assign: boolean) => {
      applyManifest(assignToBranch(manifestRef.current, sequenceId, sceneId, assign)).catch(
        () => {},
      );
    },
    [applyManifest],
  );

  const handleAddHotspot = useCallback(
    (sceneId: string, hotspot: SlideHotspot) => {
      applyManifest(
        addHotspot(manifestRef.current, sceneId, hotspot, selectedSequenceId ?? undefined),
      ).catch(() => {});
    },
    [selectedSequenceId, applyManifest],
  );

  const handleRemoveHotspot = useCallback(
    (sceneId: string, hotspotId: string) => {
      applyManifest(
        removeHotspot(manifestRef.current, sceneId, hotspotId, selectedSequenceId ?? undefined),
      ).catch(() => {});
    },
    [selectedSequenceId, applyManifest],
  );

  return (
    <div
      className="flex flex-col h-full overflow-y-auto text-text-0"
      onKeyDown={(e) => {
        // In-panel undo — scoped so it never fights the app-level file undo.
        if (!isPanelUndoKey(e)) return;
        e.preventDefault();
        e.stopPropagation();
        handleUndo();
      }}
    >
      {persistError && (
        <div
          role="alert"
          className="flex items-center justify-between gap-2 px-3 py-2 bg-danger/15 border-b border-red-500/40"
        >
          <span className="text-[11px] text-danger-ink">Changes not saved</span>
          <button
            type="button"
            disabled={retrying}
            onClick={handleRetryPersist}
            className="px-2 py-0.5 text-[10px] rounded-sm bg-danger text-on-danger enabled:hover:brightness-95 enabled:active:scale-[0.97] disabled:opacity-50 transition-colors"
          >
            {retrying ? "Retrying…" : "Retry"}
          </button>
        </div>
      )}
      {undoDepth > 0 && (
        <div className="flex items-center justify-end px-3 py-1 border-b border-neutral-800/60">
          <button
            type="button"
            onClick={handleUndo}
            title={`Undo last slideshow edit (${formatModifiers({ mod: true })}Z)`}
            className="px-2 py-0.5 text-[10px] rounded-sm text-neutral-400 hover:text-neutral-200 hover:bg-neutral-800 active:scale-[0.97] transition-colors"
          >
            Undo ({undoDepth})
          </button>
        </div>
      )}
      <SectionHeader
        expanded={expandedSections.has("slides")}
        onToggle={() => toggleSection("slides")}
      >
        Slides ({manifest.slides.length})
      </SectionHeader>
      {expandedSections.has("slides") && (
        <div className="py-1">
          <SlideList
            scenes={scenes}
            slides={manifest.slides}
            selectedSceneId={selectedSceneId}
            onSelect={(id) => {
              setSelectedSceneId(id);
              setSelectedSequenceId(null);
            }}
            onToggle={handleToggleSlide}
            onReorder={handleReorder}
          />
        </div>
      )}

      <SectionHeader
        expanded={expandedSections.has("inspector")}
        onToggle={() => toggleSection("inspector")}
      >
        Slide Inspector
      </SectionHeader>
      {expandedSections.has("inspector") && (
        <>
          {selectedSceneId && (selectedSequenceId === null || selectedSlide) ? (
            <SlideInspector
              sceneId={selectedSceneId}
              slide={selectedSlide}
              currentTime={currentTime}
              onSetNotes={handleSetNotes}
              onMarkFragment={handleMarkFragment}
              onRemoveFragment={handleRemoveFragment}
            />
          ) : (
            <p className="px-3 py-2 text-[11px] text-neutral-500 italic">
              Select a scene above to inspect
            </p>
          )}
        </>
      )}

      <SectionHeader
        expanded={expandedSections.has("branches")}
        onToggle={() => toggleSection("branches")}
      >
        Branches ({sequences.length})
      </SectionHeader>
      {expandedSections.has("branches") && (
        <BranchTree
          sequences={sequences}
          scenes={scenes}
          onCreateSequence={handleCreateSequence}
          onRenameSequence={handleRenameSequence}
          onDeleteSequence={handleDeleteSequence}
          onAssign={handleAssign}
          selectedSceneId={selectedSceneId}
          selectedSequenceId={selectedSequenceId}
          onSelectBranchSlide={handleSelectBranchSlide}
        />
      )}

      <SectionHeader
        expanded={expandedSections.has("hotspot")}
        onToggle={() => toggleSection("hotspot")}
      >
        Hotspot Tool
      </SectionHeader>
      {expandedSections.has("hotspot") && (
        <HotspotTool
          selectedSceneId={selectedSceneId}
          slide={selectedSlide}
          domEditSelection={domEditSelection}
          sequences={sequences}
          onAddHotspot={handleAddHotspot}
          onRemoveHotspot={handleRemoveHotspot}
        />
      )}
    </div>
  );
}
