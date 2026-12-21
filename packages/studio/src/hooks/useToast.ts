import { useState, useCallback, useRef } from "react";
import { useMountEffect } from "./useMountEffect";
import type { AppToast } from "../utils/studioHelpers";

interface ToastItem extends AppToast {
  id: number;
  persists: boolean;
  slot: string | null;
}

const AUTO_DISMISS_MS = 4000;
const MAX_TOASTS = 3;

let nextToastId = 1;

// Stacked (max 3 unslotted). Info toasts leave after 4s; errors and slotted toasts stay until
// dismissed, and a slotted toast is outside the cap so later toasts cannot push it off.
export function useToast() {
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const timersRef = useRef<Map<number, ReturnType<typeof setTimeout>>>(new Map());

  const clearTimer = useCallback((id: number) => {
    const timer = timersRef.current.get(id);
    if (timer) {
      clearTimeout(timer);
      timersRef.current.delete(id);
    }
  }, []);

  const dismissToast = useCallback(
    (id: number) => {
      clearTimer(id);
      setToasts((prev) => prev.filter((t) => t.id !== id));
    },
    [clearTimer],
  );

  const dismissToastsSaying = useCallback(
    (message: string) => {
      setToasts((prev) => {
        for (const shown of prev) if (shown.message === message) clearTimer(shown.id);
        return prev.filter((shown) => shown.message !== message);
      });
    },
    [clearTimer],
  );

  const push = useCallback(
    (toast: Omit<ToastItem, "id">, replaces: (shown: ToastItem) => boolean): number => {
      const id = nextToastId++;
      setToasts((prev) => {
        for (const shown of prev) if (replaces(shown)) clearTimer(shown.id);
        const next = [...prev.filter((shown) => !replaces(shown)), { ...toast, id }];
        while (next.filter((shown) => shown.slot === null).length > MAX_TOASTS) {
          const at = next.findIndex((shown) => shown.slot === null);
          const [dropped] = next.splice(at, 1);
          if (dropped) clearTimer(dropped.id);
        }
        return next;
      });
      if (!toast.persists) {
        const timer = setTimeout(() => dismissToast(id), AUTO_DISMISS_MS);
        timersRef.current.set(id, timer);
      }
      return id;
    },
    [clearTimer, dismissToast],
  );

  const showToast = useCallback(
    (message: string, tone: AppToast["tone"] = "error"): number => {
      const persists = tone === "error";
      return push({ message, tone, persists, slot: null }, (shown) => {
        return persists && shown.tone === tone && shown.message === message;
      });
    },
    [push],
  );

  const replaceToast = useCallback(
    (slot: string, message: string, tone: AppToast["tone"] = "info"): number =>
      push({ message, tone, persists: true, slot }, (shown) => shown.slot === slot),
    [push],
  );

  const dismissToastSlot = useCallback((slot: string) => {
    setToasts((prev) => prev.filter((shown) => shown.slot !== slot));
  }, []);

  useMountEffect(() => () => {
    for (const timer of timersRef.current.values()) clearTimeout(timer);
    timersRef.current.clear();
  });

  return { toasts, showToast, replaceToast, dismissToastSlot, dismissToast, dismissToastsSaying };
}
