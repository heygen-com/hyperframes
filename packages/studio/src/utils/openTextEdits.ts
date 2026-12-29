const openEdits = new Set<() => unknown>();
const waiting = new Set<() => void>();

export const textEditsOpen = (): boolean => openEdits.size > 0;

export const textEditsToSettle = (leaveOpen: boolean): Array<() => unknown> =>
  leaveOpen ? [] : [...openEdits];

/** Registers an open text edit's close-and-save; the returned function says the edit has ended. */
export function settleOnDrain(settle: () => unknown): () => void {
  openEdits.add(settle);
  return () => {
    openEdits.delete(settle);
    if (openEdits.size) return;
    for (const ended of waiting) ended();
    waiting.clear();
  };
}

/** Resolves once no text edit is open; the words of the last one are by then a pending save. */
export async function textEditsEnded(): Promise<true> {
  while (openEdits.size) await new Promise<void>((resolve) => waiting.add(resolve));
  return true;
}
