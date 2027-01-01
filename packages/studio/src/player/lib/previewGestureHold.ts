const gestureListeners = new Set<(held: boolean) => void>();
let gestureHeard = false;

export function tellPreviewGestureHeld(held: boolean): void {
  if (held === gestureHeard) return;
  gestureHeard = held;
  for (const hear of gestureListeners) hear(held);
}

export function onPreviewGestureHeld(hear: (held: boolean) => void): () => void {
  gestureListeners.add(hear);
  if (gestureHeard) hear(true);
  return () => void gestureListeners.delete(hear);
}
