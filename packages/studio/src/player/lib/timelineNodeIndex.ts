import type { ClipManifestClip } from "./playbackTypes";

const TIME_TOLERANCE = 0.001;

function numbersNearlyEqual(a: number, b: number): boolean {
  return Math.abs(a - b) < TIME_TOLERANCE;
}

const MANIFEST_CLIP_ATTRS: ReadonlyArray<[string, (clip: ClipManifestClip) => number]> = [
  ["data-start", (clip) => clip.start],
  ["data-duration", (clip) => clip.duration],
  ["data-track-index", (clip) => clip.track],
];

export function nodeMatchesClipTag(node: Element, clip: ClipManifestClip): boolean {
  return !clip.tagName || node.tagName.toLowerCase() === clip.tagName.toLowerCase();
}

function nodeMatchesManifestClip(node: Element, clip: ClipManifestClip): boolean {
  if (!nodeMatchesClipTag(node, clip)) return false;
  // An attribute only constrains the match when it parses to a finite number:
  // missing or garbled reads as "unknown", not "mismatch".
  return MANIFEST_CLIP_ATTRS.every(([attr, expected]) => {
    const actual = Number.parseFloat(node.getAttribute(attr) ?? "");
    return !Number.isFinite(actual) || numbersNearlyEqual(actual, expected(clip));
  });
}

function startKey(start: number): number {
  return Number.isFinite(start) ? Math.floor(start / TIME_TOLERANCE) : NaN;
}

type StartBucket = { indexes: number[]; first: number };

export function indexTimelineNodes(nodes: Element[]) {
  const starts = new Map<number, StartBucket>();
  nodes.forEach((node, index) => {
    const start = Number.parseFloat(node.getAttribute("data-start") ?? "");
    const key = startKey(start);
    let bucket = starts.get(key);
    if (!bucket) {
      bucket = { indexes: [], first: 0 };
      starts.set(key, bucket);
    }
    bucket.indexes.push(index);
  });
  return { nodes, starts };
}

function firstMatchingIndex(
  bucket: StartBucket,
  nodes: Element[],
  used: Set<Element>,
  clip: ClipManifestClip,
): number {
  const { indexes } = bucket;
  for (let i = bucket.first; i < indexes.length; i++) {
    const node = nodes[indexes[i]];
    if (used.has(node)) {
      if (i === bucket.first) bucket.first++;
    } else if (nodeMatchesManifestClip(node, clip)) return indexes[i];
  }
  return Infinity;
}

export function matchTimelineNode(
  { nodes, starts }: ReturnType<typeof indexTimelineNodes>,
  clip: ClipManifestClip,
  used: Set<Element>,
  fallbackIndex: number,
): Element | null {
  // A match within 1 ms can cross a bucket boundary. Unknown starts also compete in DOM order.
  const ms = startKey(clip.start);
  let best = Infinity;
  for (const key of [ms - 1, ms, ms + 1, NaN]) {
    const bucket = starts.get(key);
    if (!bucket) continue;
    best = Math.min(best, firstMatchingIndex(bucket, nodes, used, clip));
  }
  if (best !== Infinity) return nodes[best];

  let position = 0;
  for (const node of nodes) {
    if (used.has(node)) continue;
    if (position++ === fallbackIndex) return nodeMatchesClipTag(node, clip) ? node : null;
  }
  return null;
}
