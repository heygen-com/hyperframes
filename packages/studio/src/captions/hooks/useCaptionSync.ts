import { useCallback, useRef } from "react";
import { useCaptionStore } from "../store";
import { useMountEffect } from "../../hooks/useMountEffect";
import { trackEvent } from "../../telemetry/client";
import type { CaptionModel, CaptionStyle } from "../types";
import type { useProjectFileWriter } from "../../hooks/useProjectFileWriter";
import { StudioSaveHttpError } from "../../utils/studioSaveDiagnostics";

const OVERRIDES_FILE = "caption-overrides.json";
type CaptionFiles = Pick<
  ReturnType<typeof useProjectFileWriter>,
  "readOptionalProjectFile" | "writeProjectFile"
>;

interface CaptionOverrideEntry {
  wordId?: string;
  wordIndex: number;
  x?: number;
  y?: number;
  scale?: number;
  rotation?: number;
  activeColor?: string;
  dimColor?: string;
  opacity?: number;
  fontSize?: number;
  fontWeight?: number;
  fontFamily?: string;
}

function buildOverrides(model: {
  groupOrder: string[];
  groups: Map<string, { segmentIds: string[] }>;
  segments: Map<string, { wordId?: string; style: Partial<CaptionStyle> }>;
}): CaptionOverrideEntry[] {
  const entries: CaptionOverrideEntry[] = [];
  let globalWordIndex = 0;

  for (const groupId of model.groupOrder) {
    const group = model.groups.get(groupId);
    if (!group) continue;
    for (const segId of group.segmentIds) {
      const seg = model.segments.get(segId);
      if (seg && Object.keys(seg.style).length > 0) {
        const entry: CaptionOverrideEntry = { wordIndex: globalWordIndex };
        if (seg.wordId) entry.wordId = seg.wordId;
        const s = seg.style;
        if (s.x !== undefined) entry.x = s.x;
        if (s.y !== undefined) entry.y = s.y;
        if (s.scaleX !== undefined) entry.scale = s.scaleX;
        if (s.rotation !== undefined) entry.rotation = s.rotation;
        if (s.activeColor !== undefined) entry.activeColor = s.activeColor;
        if (s.dimColor !== undefined) entry.dimColor = s.dimColor;
        if (s.opacity !== undefined) entry.opacity = s.opacity;
        if (s.fontSize !== undefined) entry.fontSize = s.fontSize;
        if (s.fontWeight !== undefined) entry.fontWeight = s.fontWeight as number;
        if (s.fontFamily !== undefined) entry.fontFamily = s.fontFamily;
        entries.push(entry);
      }
      globalWordIndex++;
    }
  }

  return entries;
}

function restoreStyle(
  saved: CaptionOverrideEntry,
  initial: Partial<CaptionStyle>,
  current: Partial<CaptionStyle>,
) {
  const style = { ...current };
  // The read can finish mid-drag. Only restore fields the edit left alone.
  function restore<K extends keyof CaptionStyle>(key: K, value: CaptionStyle[K] | undefined) {
    if (value !== undefined && current[key] === initial[key]) style[key] = value;
  }
  restore("x", saved.x);
  restore("y", saved.y);
  restore("scaleX", saved.scale);
  restore("scaleY", saved.scale);
  restore("rotation", saved.rotation);
  restore("activeColor", saved.activeColor);
  restore("dimColor", saved.dimColor);
  restore("opacity", saved.opacity);
  restore("fontSize", saved.fontSize);
  restore("fontWeight", saved.fontWeight);
  restore("fontFamily", saved.fontFamily);
  return style;
}

function restoreModels(initial: CaptionModel, overrides: CaptionOverrideEntry[]) {
  const allSegIds: string[] = [];
  const segIdByWordId = new Map<string, string>();
  for (const groupId of initial.groupOrder) {
    const group = initial.groups.get(groupId);
    if (!group) continue;
    for (const segId of group.segmentIds) {
      allSegIds.push(segId);
      const seg = initial.segments.get(segId);
      if (seg?.wordId) segIdByWordId.set(seg.wordId, segId);
    }
  }

  // Undo and Redo must start from the same saved positions as the live edit.
  return (model: CaptionModel) => {
    const newSegments = new Map(model.segments);
    for (const override of overrides) {
      const segId =
        (override.wordId ? segIdByWordId.get(override.wordId) : undefined) ??
        allSegIds[override.wordIndex];
      if (!segId) continue;
      const seg = newSegments.get(segId);
      if (!seg) continue;

      const original = initial.segments.get(segId);
      if (!original) continue;
      const style = restoreStyle(override, original.style, seg.style);
      newSegments.set(segId, { ...seg, style });
    }

    return { ...model, segments: newSegments };
  };
}

interface PendingRestore {
  retry?: () => Promise<void>;
  flush?: (restore: (model: CaptionModel) => CaptionModel) => void;
}

/**
 * Auto-saves caption overrides to caption-overrides.json on every model change.
 * Also provides loadOverrides for reading existing overrides on edit mode entry.
 */
export function useCaptionSync(files: CaptionFiles) {
  const filesRef = useRef(files);
  filesRef.current = files;
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const loading = useRef<PendingRestore | null>(null);
  const waitingSave = useRef<PendingRestore | null>(null);
  // Flag to suppress auto-save during loadOverrides
  const suppressSaveRef = useRef(false);

  // True while an edit is debounced or a PUT is in flight — guards tab close.
  const pendingRef = useRef(false);
  const save = useCallback(() => {
    if (debounceRef.current) clearTimeout(debounceRef.current);
    debounceRef.current = null;
    if (waitingSave.current) {
      void waitingSave.current.retry?.();
      return;
    }
    const state = useCaptionStore.getState();
    // Note: deliberately no isEditMode guard — exiting caption mode (or any
    // path that fires the flush) must still write the last edits; the model
    // survives exit, and after a store reset it is null anyway.
    if (!state.model || !state.sourceFilePath) {
      pendingRef.current = false;
      return;
    }
    const load = loading.current ?? {};
    waitingSave.current = load;
    const { model } = state;
    const writer = filesRef.current;
    const write = async (merged: CaptionModel) => {
      delete load.retry;
      await writer
        .writeProjectFile(OVERRIDES_FILE, JSON.stringify(buildOverrides(merged), null, 2))
        .then(() => {
          if (waitingSave.current !== load) return;
          waitingSave.current = null;
          pendingRef.current = false;
          const s = useCaptionStore.getState();
          if (s.syncError && !loading.current?.retry) s.setSyncError(null);
        })
        .catch((error: unknown) => {
          if (waitingSave.current !== load) return;
          load.retry = () => write(merged);
          trackEvent("studio_caption_autosave_failed", {
            error_name: error instanceof Error ? error.name : typeof error,
            error: String(error),
          });
          const held =
            error instanceof StudioSaveHttpError && error.heldFile ? error.message : null;
          useCaptionStore.getState().setSyncError(held ?? "Caption changes couldn't be saved");
        });
    };
    if (!loading.current) {
      void write(model);
      return;
    }
    load.flush = (restore) => {
      if (waitingSave.current === load) void write(restore(model));
    };
    void load.retry?.();
  }, []);

  // Auto-save on model changes with 800ms debounce
  useMountEffect(() => {
    const unsub = useCaptionStore.subscribe((state, prev) => {
      if (!state.model || state.sourceFilePath !== prev.sourceFilePath) {
        loading.current = null;
        if (debounceRef.current) clearTimeout(debounceRef.current);
        debounceRef.current = null;
        return;
      }
      if (!state.isEditMode || state.model === prev.model || suppressSaveRef.current) return;

      if (debounceRef.current) clearTimeout(debounceRef.current);
      waitingSave.current = null;
      pendingRef.current = true;
      debounceRef.current = setTimeout(save, 800);
    });

    // Warn before the tab closes while an edit is unsaved.
    const handleBeforeUnload = (e: BeforeUnloadEvent) => {
      if (!pendingRef.current) return;
      // Flush best-effort, then let the browser show its confirm.
      if (debounceRef.current) {
        clearTimeout(debounceRef.current);
        debounceRef.current = null;
        save();
      }
      e.preventDefault();
    };
    window.addEventListener("beforeunload", handleBeforeUnload);

    // Let the caption error banner retry the save directly.
    useCaptionStore.getState().setRetrySave(() => {
      const load = loading.current;
      if (load && !load.flush && !debounceRef.current) void load.retry?.();
      else save();
    });

    return () => {
      unsub();
      window.removeEventListener("beforeunload", handleBeforeUnload);
      // Flush instead of discarding — clearTimeout alone drops the final edits.
      if (debounceRef.current) {
        clearTimeout(debounceRef.current);
        debounceRef.current = null;
        if (pendingRef.current) save();
      }
      loading.current = null;
      useCaptionStore.getState().setRetrySave(null);
    };
  });

  const loadOverrides = useCallback(async () => {
    const state = useCaptionStore.getState();
    if (!state.model || !state.sourceFilePath) return;
    const load: PendingRestore = {};
    loading.current = load;
    const initial = state.model;
    const reader = filesRef.current;
    async function read() {
      delete load.retry;
      let content: string;
      try {
        content = await reader.readOptionalProjectFile(OVERRIDES_FILE);
      } catch {
        load.retry = read;
        if (loading.current === load || waitingSave.current === load)
          useCaptionStore.getState().setSyncError("Caption changes couldn't be saved");
        return;
      }
      const active = loading.current === load;
      if (!active && waitingSave.current !== load) return;
      try {
        const overrides: CaptionOverrideEntry[] = content ? JSON.parse(content) : [];
        if (!Array.isArray(overrides)) throw new Error("not an array");
        const restore = overrides.length
          ? restoreModels(initial, overrides)
          : (m: CaptionModel) => m;
        const { model, past, future } = useCaptionStore.getState();
        if (active && model && overrides.length) {
          suppressSaveRef.current = true;
          useCaptionStore.setState({
            model: restore(model),
            past: past.map(restore),
            future: future.map(restore),
          });
        }
        if (active) {
          loading.current = null;
          if (!waitingSave.current?.retry) useCaptionStore.getState().setSyncError(null);
        }
        load.flush?.(restore);
      } catch {
        load.retry = read;
        if (active || waitingSave.current === load)
          useCaptionStore
            .getState()
            .setSyncError(
              "caption-overrides.json is corrupt, so earlier caption edits didn't load",
            );
      } finally {
        suppressSaveRef.current = false;
      }
    }
    await read();
  }, []);

  return { save, loadOverrides };
}
