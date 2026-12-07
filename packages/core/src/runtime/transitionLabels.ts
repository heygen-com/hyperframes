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
  const own = (element: Element) =>
    element.hasAttribute("data-start") &&
    (!scope || element.parentElement?.closest("[data-composition-id]") === scope);
  for (const candidate of [markerId, `el-${markerId}`]) {
    const byId = doc.getElementById(candidate);
    if (byId && own(byId)) return byId;
  }
  return (
    Array.from((scope ?? doc).querySelectorAll("[data-start]")).find(
      (element) =>
        own(element) &&
        (element.getAttribute("data-hf-id") === markerId ||
          element.getAttribute("data-composition-id") === markerId),
    ) ?? null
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
    const scope = compositionRegisteredAs(doc, timelineId);
    for (const label of Object.keys(labelsOf(timeline))) {
      const pair = transitionParts(label);
      if (!pair) continue;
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
