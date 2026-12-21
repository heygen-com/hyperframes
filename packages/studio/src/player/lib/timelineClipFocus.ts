export function pointerFocusedClip(target: EventTarget | null): boolean {
  return (
    target instanceof HTMLElement &&
    target.matches("[data-timeline-pointer] [data-timeline-focus-id][data-el-id]")
  );
}
