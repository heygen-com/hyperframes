import type { CheckAuditDriver } from "../utils/checkTypes.js";

export function checkAuditDriver(): CheckAuditDriver {
  let state = 0;
  return {
    initialize: async () => undefined,
    getDuration: async () => 5,
    hasNoTimelineDeclaration: async () => false,
    getTransitionBoundaries: async () => [],
    getClipEdges: async () => [],
    getCanvas: async () => ({ width: 1920, height: 1080 }),
    findAmbiguousSelectors: async () => [],
    seek: async () => undefined,
    seekGeometry: async () => undefined,
    collectLayout: async () => [],
    collectOverlap: async () => [],
    collectOverlapGrid: async (times) => times.map(() => []),
    collectLayoutGeometry: async () => `state-${state++}`,
    captureFrame: async () => "frame",
    framesDiffer: async () => true,
    collectSeekClock: async () => [{ id: 1, time: 0, done: false }],
    collectRotationSample: async () => [],
    collectOffPivotRotationSample: async (time) => ({ time, samples: [] }),
    collectGeometryCandidates: async () => [],
    collectMotionFrame: async (time) => ({ time, data: {}, liveness: {} }),
    anchorMotionIssues: async () => [],
    collectContrast: async () => ({ entries: [] }),
  };
}
