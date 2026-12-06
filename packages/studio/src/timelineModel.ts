// Studio's timeline data and the two ways it is read from a composition, without Studio's interface.
export type { TimelineElement, TimelineText } from "./player/store/timelineElement";
export {
  createTimelineElementFromManifestClip,
  parseTimelineFromDOM,
} from "./player/lib/timelineDOM";
