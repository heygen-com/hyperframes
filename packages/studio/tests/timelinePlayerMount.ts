// Studio's timeline player mounted in the test page over a preview frame, as the editor drives its playhead.
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { useTimelinePlayer } from "../src/player/hooks/useTimelinePlayer";
import { usePlayerStore } from "../src/player/store/playerStore";
import { liveTime } from "../src/player/store/liveTime";

export interface MountedTimeline {
  ready(): boolean;
  play(): void;
  pause(): void;
  seek(time: number): void;
  /** Where the playhead is drawn. */
  playhead(): number;
  /** The time an edit at the playhead, such as a split, is made at. */
  editTime(): number;
}

export function mountTimelinePlayer(iframe: HTMLIFrameElement): MountedTimeline {
  let api!: ReturnType<typeof useTimelinePlayer>;
  const Harness = () => {
    api = useTimelinePlayer();
    return null;
  };
  const host = document.createElement("div");
  document.body.append(host);
  flushSync(() => createRoot(host).render(createElement(Harness)));
  api.iframeRef.current = iframe;
  api.onIframeLoad();
  return {
    ready: () => usePlayerStore.getState().timelineReady,
    play: () => api.play(),
    pause: () => api.pause(),
    seek: (time) => api.seek(time),
    playhead: () => liveTime.latest(),
    editTime: () => usePlayerStore.getState().currentTime,
  };
}
