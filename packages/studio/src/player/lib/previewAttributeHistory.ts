export type DrawOrder = { order: number; previewOnly?: boolean };
type AttributeDraw = DrawOrder & { value: string | null };
type AttributeHistory = { saved: string | null | undefined; pending: AttributeDraw[] };

const histories = new WeakMap<HTMLElement, Map<string, AttributeHistory>>();

export function trackAttributeDraw(
  owner: HTMLElement,
  key: string,
  current: string | null | undefined,
  value: string | null,
  request: DrawOrder,
) {
  const attributes = histories.get(owner) ?? new Map<string, AttributeHistory>();
  histories.set(owner, attributes);
  const prior = attributes.get(key);
  const expected = prior?.pending.at(-1)?.value;
  const history: AttributeHistory =
    prior && (current === undefined || expected === current)
      ? prior
      : { saved: current, pending: [] };
  attributes.set(key, history);
  const draw = { value, ...request };
  // Each move replaces the previous preview. Only a release can advance the saved value.
  // A coupled save may draw late, after a newer gesture has already started.
  history.pending = history.pending.filter((item) => !item.previewOnly || item.order > draw.order);
  history.pending.push(draw);
  history.pending.sort((a, b) => a.order - b.order);
  return {
    latest: history.pending.at(-1) === draw,
    // A sealed frame sends the previous value after the draw. Reserve its place
    // before sending, since an earlier save can fail before the reply arrives.
    capture(before: string | null) {
      if (expected === undefined) history.saved = before;
    },
    settle(saved: boolean) {
      if (draw.previewOnly || attributes.get(key) !== history) return;
      const index = history.pending.indexOf(draw);
      if (index < 0) return;
      const latest = index === history.pending.length - 1;
      if (saved) {
        history.saved = value;
        history.pending.splice(0, index + 1);
      } else {
        history.pending.splice(index, 1);
      }
      if (!history.pending.length) attributes.delete(key);
      if (!saved && latest) {
        const previous = history.pending.at(-1);
        return previous ? previous.value : history.saved;
      }
    },
  };
}
