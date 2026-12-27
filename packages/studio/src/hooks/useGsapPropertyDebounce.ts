import { useCallback, useEffect, useRef } from "react";
import type { Composition } from "@hyperframes/sdk";
import { parseGsapScriptAcorn } from "@hyperframes/core/gsap-parser-acorn";
import type { DomEditSelection } from "../components/editor/domEditingTypes";
import {
  sdkGsapTweenPersist,
  sdkGsapRemovePropertyPersist,
  cutoverCommittedOrThrow,
  type CutoverDeps,
  type CutoverOptions,
} from "../utils/sdkCutover";
import { findGsapScriptElements } from "../utils/gsapSoftReload";
import { PROPERTY_DEFAULTS } from "./gsapScriptCommitHelpers";
import {
  addStudioPendingEditFlushListener,
  beginStudioPendingEdit,
  inCapturedStudioEdit,
} from "../utils/studioPendingEdits";
import { gsapWriteFile, type SafeGsapCommitMutation } from "./gsapScriptCommitTypes";

interface PendingPropertyEdit {
  selection: DomEditSelection;
  animationId: string;
  properties: Record<string, number | string>;
  edit: ReturnType<typeof beginStudioPendingEdit>;
}

const DEBOUNCE_MS = 150;

// setGsapTween replaces the whole property set, so the edit merges into the tween's current props.
export function mergeTweenProperties(
  sdkSession: Composition,
  animationId: string,
  edited: Record<string, number | string>,
  kind: "to" | "from",
): Record<string, number | string> | null {
  const doc = new DOMParser().parseFromString(sdkSession.serialize(), "text/html");
  const matches = findGsapScriptElements(doc)
    .flatMap((script) => parseGsapScriptAcorn(script.textContent ?? "").animations)
    .filter((animation) => animation.id === animationId);
  if (matches.length !== 1) return null;
  const anim = matches[0]!;
  const existing = kind === "from" ? anim.fromProperties : anim.properties;
  return { ...existing, ...edited };
}

interface SdkPropertyDeps {
  sdkSession?: Composition | null;
  sdkDeps?: CutoverDeps | null;
  activeCompPath?: string | null;
  commitMutation?: SafeGsapCommitMutation;
  onFlushError?: (
    error: unknown,
    selection: DomEditSelection,
    mutation: Record<string, unknown>,
    label: string,
  ) => void;
}

function sdkSetTween(
  sdk: SdkPropertyDeps | undefined,
  selection: DomEditSelection,
  animationId: string,
  kind: "to" | "from",
  edited: Record<string, number | string>,
  options: CutoverOptions,
): Promise<boolean> | null {
  const { sdkSession, sdkDeps, activeCompPath } = sdk ?? {};
  if (!sdkSession || !sdkDeps) return null;
  return sdkGsapTweenPersist(
    gsapWriteFile(selection, activeCompPath),
    {
      kind: "set",
      animationId,
      properties: (candidate) => {
        const merged = mergeTweenProperties(candidate, animationId, edited, kind);
        if (!merged) return null;
        return kind === "to" ? { properties: merged } : { fromProperties: merged };
      },
    },
    sdkSession,
    sdkDeps,
    options,
  ).then(cutoverCommittedOrThrow);
}

export function useGsapPropertyDebounce(
  commitMutationSafely: SafeGsapCommitMutation,
  sdk?: SdkPropertyDeps,
) {
  const pendingPropertyEditRef = useRef<PendingPropertyEdit | null>(null);
  const debounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // `sdk` is a fresh literal every render; a ref keeps callbacks stable.
  const sdkRef = useRef(sdk);
  sdkRef.current = sdk;

  // fallow-ignore-next-line complexity
  const persistPendingPropertyEdit = useCallback(
    (pending: PendingPropertyEdit) => {
      const { selection, animationId, properties } = pending;
      const names = Object.keys(properties).sort();
      const property = names[0]!;
      const mutation =
        names.length === 1
          ? { type: "update-property", animationId, property, value: properties[property] }
          : { type: "update-properties", animationId, properties };
      const label = `Edit GSAP ${names.join(", ")}`;
      const options = {
        label,
        coalesceKey: `gsap:${JSON.stringify([selection.sourceFile, animationId, ...names])}`,
      };
      const save = async () => {
        const commit = inCapturedStudioEdit(sdkRef.current?.commitMutation ?? commitMutationSafely);
        const sdkWrite = sdkSetTween(
          sdkRef.current,
          selection,
          animationId,
          "to",
          properties,
          options,
        );
        if (sdkWrite && (await sdkWrite)) return;
        await commit(selection, mutation, { ...options, softReload: true });
      };
      return pending.edit.save(save, {
        onRefused: (error) => {
          sdkRef.current?.onFlushError?.(error, selection, mutation, label);
          return false;
        },
      });
    },
    [commitMutationSafely],
  );

  const flushPendingPropertyEdit = useCallback(() => {
    const pending = pendingPropertyEditRef.current;
    if (!pending) return undefined;
    pendingPropertyEditRef.current = null;
    if (debounceTimerRef.current) clearTimeout(debounceTimerRef.current);
    debounceTimerRef.current = null;
    return persistPendingPropertyEdit(pending);
  }, [persistPendingPropertyEdit]);
  const flushRef = useRef(flushPendingPropertyEdit);
  flushRef.current = flushPendingPropertyEdit;

  const updateGsapProperty = useCallback(
    (
      selection: DomEditSelection,
      animationId: string,
      property: string,
      value: number | string,
    ) => {
      const file = gsapWriteFile(selection, sdkRef.current?.activeCompPath);
      const pending = pendingPropertyEditRef.current;
      if (pending?.animationId === animationId && pending.selection.sourceFile === file) {
        pending.properties = { ...pending.properties, [property]: value };
      } else {
        const edit = beginStudioPendingEdit(null);
        pendingPropertyEditRef.current = {
          selection: selection.sourceFile ? selection : { ...selection, sourceFile: file },
          animationId,
          properties: { [property]: value },
          edit,
        };
      }
      if (debounceTimerRef.current) clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = setTimeout(() => void flushRef.current(), DEBOUNCE_MS);
    },
    [],
  );

  useEffect(() => {
    const stopCommitOnFlush = addStudioPendingEditFlushListener(() => flushRef.current());
    return () => {
      stopCommitOnFlush();
      void flushRef.current();
    };
  }, []);

  // fallow-ignore-next-line complexity
  const addGsapProperty = useCallback(
    // fallow-ignore-next-line complexity
    async (selection: DomEditSelection, animationId: string, property: string) => {
      const commit = inCapturedStudioEdit(commitMutationSafely);
      let defaultValue = PROPERTY_DEFAULTS[property] ?? 0;
      const el = selection.element;
      if (property === "width" || property === "height") {
        const rect = el.getBoundingClientRect();
        defaultValue = Math.round(property === "width" ? rect.width : rect.height);
      } else if (property === "opacity" || property === "autoAlpha") {
        const cs = el.ownerDocument.defaultView?.getComputedStyle(el);
        // Use `|| 1` only as a non-finite fallback, not a falsy fallback: an
        // element currently at opacity 0 must seed 0, not 1.
        const current = cs ? Number.parseFloat(cs.opacity) : Number.NaN;
        defaultValue = Number.isFinite(current) ? current : 1;
      }
      const edited = { [property]: defaultValue };
      const sdkOptions = { label: `Add GSAP ${property}` };
      const sdkWrite = sdkSetTween(
        sdkRef.current,
        selection,
        animationId,
        "to",
        edited,
        sdkOptions,
      );
      if (sdkWrite && (await sdkWrite)) return;
      return commit(
        selection,
        { type: "add-property", animationId, property, defaultValue },
        { label: `Add GSAP ${property}` },
      );
    },
    [commitMutationSafely],
  );

  const removeProperty = useCallback(
    async (selection: DomEditSelection, animationId: string, property: string, from: boolean) => {
      const commit = inCapturedStudioEdit(commitMutationSafely);
      const { sdkSession, sdkDeps, activeCompPath } = sdkRef.current ?? {};
      if (sdkSession && sdkDeps) {
        const targetPath = selection.sourceFile || activeCompPath || "index.html";
        const handled = await sdkGsapRemovePropertyPersist(
          targetPath,
          animationId,
          property,
          from,
          sdkSession,
          sdkDeps,
          { label: `Remove GSAP ${from ? `from-${property}` : property}` },
        );
        if (cutoverCommittedOrThrow(handled)) return;
      }
      if (from) {
        return commit(
          selection,
          { type: "remove-from-property", animationId, property },
          {
            label: `Remove GSAP from-${property}`,
          },
        );
      } else {
        return commit(
          selection,
          { type: "remove-property", animationId, property },
          {
            label: `Remove GSAP ${property}`,
          },
        );
      }
    },
    [commitMutationSafely],
  );

  const removeGsapProperty = useCallback(
    (selection: DomEditSelection, animationId: string, property: string) =>
      removeProperty(selection, animationId, property, false),
    [removeProperty],
  );

  const updateGsapFromProperty = useCallback(
    async (
      selection: DomEditSelection,
      animationId: string,
      property: string,
      value: number | string,
    ) => {
      const commit = inCapturedStudioEdit(commitMutationSafely);
      const edited = { [property]: value };
      const sdkOptions = {
        label: `Edit GSAP from-${property}`,
        coalesceKey: `gsap:${animationId}:from:${property}`,
      };
      const sdkWrite = sdkSetTween(
        sdkRef.current,
        selection,
        animationId,
        "from",
        edited,
        sdkOptions,
      );
      if (sdkWrite && (await sdkWrite)) return;
      return commit(
        selection,
        { type: "update-from-property", animationId, property, value },
        {
          label: `Edit GSAP from-${property}`,
          coalesceKey: `gsap:${animationId}:from:${property}`,
        },
      );
    },
    [commitMutationSafely],
  );

  const addGsapFromProperty = useCallback(
    async (selection: DomEditSelection, animationId: string, property: string) => {
      const commit = inCapturedStudioEdit(commitMutationSafely);
      const defaultValue = PROPERTY_DEFAULTS[property] ?? 0;
      const edited = { [property]: defaultValue };
      const sdkOptions = { label: `Add GSAP from-${property}` };
      const sdkWrite = sdkSetTween(
        sdkRef.current,
        selection,
        animationId,
        "from",
        edited,
        sdkOptions,
      );
      if (sdkWrite && (await sdkWrite)) return;
      return commit(
        selection,
        { type: "add-from-property", animationId, property, defaultValue },
        { label: `Add GSAP from-${property}` },
      );
    },
    [commitMutationSafely],
  );

  const removeGsapFromProperty = useCallback(
    (selection: DomEditSelection, animationId: string, property: string) =>
      removeProperty(selection, animationId, property, true),
    [removeProperty],
  );

  return {
    updateGsapProperty,
    addGsapProperty,
    removeGsapProperty,
    updateGsapFromProperty,
    addGsapFromProperty,
    removeGsapFromProperty,
  };
}
