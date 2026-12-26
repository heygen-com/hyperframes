export const TRANSITION_LABEL_PREFIX = "hf:transition:";

type TimelineWithLabels = {
  labels?: Record<string, number>;
  getLabels?: () => Record<string, number>;
};

function transitionParts(label: string): [string, string] | null {
  if (!label.startsWith(TRANSITION_LABEL_PREFIX)) return null;
  const parts = label.slice(TRANSITION_LABEL_PREFIX.length).split(":");
  if (parts.length < 3 || !parts[0] || !parts[1]) return null;
  return [parts[0], parts[1]];
}

function findTimedElementWithin(
  doc: Document,
  scope: Element | null,
  markerId: string,
): Element | null {
  const timed = Array.from((scope ?? doc).querySelectorAll("[data-start]")).filter(
    (element) => !scope || element.parentElement?.closest("[data-composition-id]") === scope,
  );
  return (
    timed.find((element) => element.id === markerId) ??
    timed.find((element) => element.id === `el-${markerId}`) ??
    timed.find(
      (element) =>
        element.getAttribute("data-hf-id") === markerId ||
        element.getAttribute("data-composition-id") === markerId,
    ) ??
    null
  );
}

function compositionRegisteredAs(doc: Document, timelineId: string): Element | null {
  return (
    Array.from(doc.querySelectorAll("[data-composition-id]")).find(
      (element) => element.getAttribute("data-composition-id") === timelineId,
    ) ?? null
  );
}

function labelsOf(timeline: TimelineWithLabels | undefined): Record<string, number> {
  try {
    return timeline?.getLabels?.() ?? timeline?.labels ?? {};
  } catch {
    return {};
  }
}

export function transitionLabelsForDocument(
  doc: Document,
  timelines: Readonly<Record<string, object | undefined>> | undefined,
): ReadonlyMap<Element, string> {
  const labels = new Map<Element, string>();
  if (!timelines) return labels;

  for (const [timelineId, timeline] of Object.entries(timelines) as Array<
    [string, TimelineWithLabels | undefined]
  >) {
    const transitions = Object.keys(labelsOf(timeline)).flatMap((label) => {
      const pair = transitionParts(label);
      return pair ? [{ label, pair }] : [];
    });
    if (transitions.length === 0) continue;
    const scope = compositionRegisteredAs(doc, timelineId);
    for (const { label, pair } of transitions) {
      const outgoing = findTimedElementWithin(doc, scope, pair[0]);
      const incoming = findTimedElementWithin(doc, scope, pair[1]);
      if (outgoing && incoming) {
        labels.set(outgoing, label);
        labels.set(incoming, label);
      }
    }
  }
  return labels;
}
