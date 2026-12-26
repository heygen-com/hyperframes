import { useCallback, useEffect, useMemo, useRef } from "react";
import type { AppToast } from "../utils/studioHelpers";

const SLOT = "history-refusal";

interface HistoryRefusal {
  message: string;
  tone: AppToast["tone"];
}

export interface HistoryRefusalNoticeOptions {
  projectId?: string | null;
  showToast: (message: string, tone?: AppToast["tone"]) => void;
  replaceToast?: (slot: string, message: string | null, tone?: AppToast["tone"]) => void;
  dismissToastsSaying?: (message: string) => void;
}

// The newest step to settle decides the one notice; an older step settling later changes nothing.
export function useHistoryRefusalNotice({
  projectId,
  showToast,
  replaceToast,
  dismissToastsSaying,
}: HistoryRefusalNoticeOptions) {
  const begunRef = useRef(0);
  const settledRef = useRef(0);
  const shownRef = useRef<string | null>(null);
  const projectRef = useRef(projectId);

  const showPlainly = useCallback(
    (refusal: HistoryRefusal | null) => {
      if (shownRef.current) dismissToastsSaying?.(shownRef.current);
      shownRef.current = refusal ? refusal.message : null;
      if (refusal) showToast(refusal.message, refusal.tone);
    },
    [showToast, dismissToastsSaying],
  );
  const show = useCallback(
    (refusal: HistoryRefusal | null) => {
      if (!replaceToast) return showPlainly(refusal);
      if (refusal) replaceToast(SLOT, refusal.message, refusal.tone);
      else replaceToast(SLOT, null);
    },
    [replaceToast, showPlainly],
  );

  const begin = useCallback(() => ++begunRef.current, []);
  const settle = useCallback(
    (step: number, refusal: HistoryRefusal | null) => {
      if (step <= settledRef.current) return;
      settledRef.current = step;
      show(refusal);
    },
    [show],
  );

  useEffect(() => {
    if (projectRef.current === projectId) return;
    projectRef.current = projectId;
    settledRef.current = begunRef.current;
    show(null);
  }, [projectId, show]);

  return useMemo(() => ({ begin, settle }), [begin, settle]);
}
