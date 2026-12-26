/**
 * The forward playback loop for the timeline player.
 *
 * Owns the three requestAnimationFrame lifecycle callbacks that drive (and stop)
 * playback:
 *  - startRAFLoop     — the forward tick: advance liveTime, honour in/out loop
 *                       points + loopEnabled, and pause + sync the store at the end.
 *  - stopRAFLoop      — cancel the forward tick.
 *  - stopPlayhead     — put the playhead and the edit time where an adapter is.
 *  - stopReverseLoop  — cancel the reverse-shuttle tick (owned by the parent hook).
 *
 * Called unconditionally at the top level of useTimelinePlayer so its useCallback
 * hooks run in a stable order; every dependency is passed in as an argument.
 */

import { useCallback } from "react";
import { useMountEffect } from "../../hooks/useMountEffect";
import { onFrameStopped } from "../lib/bridgePlayback";
import { setFrameLoopStart } from "../lib/previewChannel";
import { clampToDuration } from "../lib/time";
import { liveTime, usePlayerStore } from "../store/playerStore";
import type { PlaybackAdapter } from "../lib/playbackTypes";

interface UseTimelinePlayerLoopParams {
  rafRef: React.MutableRefObject<number>;
  reverseRafRef: React.MutableRefObject<number>;
  getAdapter: () => PlaybackAdapter | null;
  setCurrentTime: (v: number) => void;
  setIsPlaying: (v: boolean) => void;
  iframeRef: React.RefObject<HTMLIFrameElement | null>;
}

interface UseTimelinePlayerLoopResult {
  startRAFLoop: () => void;
  stopRAFLoop: () => void;
  stopReverseLoop: () => void;
  stopPlayhead: (adapter: PlaybackAdapter) => void;
}

export function useTimelinePlayerLoop({
  rafRef,
  reverseRafRef,
  getAdapter,
  setCurrentTime,
  setIsPlaying,
  iframeRef,
}: UseTimelinePlayerLoopParams): UseTimelinePlayerLoopResult {
  const stopReverseLoop = useCallback(() => {
    cancelAnimationFrame(reverseRafRef.current);
  }, [reverseRafRef]);

  const startRAFLoop = useCallback(() => {
    const startedOn = iframeRef.current;
    // fallow-ignore-next-line complexity
    const tick = () => {
      if (iframeRef.current !== startedOn) return;
      const adapter = getAdapter();
      if (!usePlayerStore.getState().isPlaying)
        return void (adapter?.isPlaying() && adapter.pause());
      if (adapter) {
        const rawTime = adapter.getTime();
        const dur = adapter.getDuration();
        const time = dur > 0 ? Math.min(rawTime, dur) : rawTime;
        liveTime.notify(time); // direct DOM updates, no React re-render
        const { inPoint, outPoint } = usePlayerStore.getState();
        const rawLoopEnd = outPoint !== null ? Math.min(outPoint, dur) : dur;
        const rawLoopStart = inPoint !== null ? inPoint : 0;
        const loopEnd = rawLoopStart < rawLoopEnd ? rawLoopEnd : dur;
        const loopStart = rawLoopStart < rawLoopEnd ? rawLoopStart : 0;
        const looping = usePlayerStore.getState().loopEnabled && dur > 0;
        if (iframeRef.current) setFrameLoopStart(iframeRef.current, looping ? loopStart : null);
        if (time >= loopEnd) {
          if (looping && !usePlayerStore.getState().playLocked) {
            // keepPlaying skips the adapter's implicit pause; play() below is then a no-op.
            adapter.seek(loopStart, { keepPlaying: true });
            liveTime.notify(loopStart);
            adapter.play();
            setIsPlaying(true);
            rafRef.current = requestAnimationFrame(tick);
            return;
          }
          if (adapter.isPlaying()) adapter.pause();
          setCurrentTime(time); // sync Zustand once at end
          setIsPlaying(false);
          cancelAnimationFrame(rafRef.current);
          return;
        }
      }
      rafRef.current = requestAnimationFrame(tick);
    };
    rafRef.current = requestAnimationFrame(tick);
  }, [rafRef, getAdapter, setCurrentTime, setIsPlaying, iframeRef]);

  const stopRAFLoop = useCallback(() => {
    cancelAnimationFrame(rafRef.current);
  }, [rafRef]);

  const stopPlayhead = useCallback(
    (adapter: PlaybackAdapter) => {
      const time = clampToDuration(adapter.getTime(), adapter.getDuration());
      liveTime.notify(time);
      setCurrentTime(time); // sync store so Split/Delete have accurate time
    },
    [setCurrentTime],
  );
  useMountEffect(() =>
    onFrameStopped((iframe) => {
      const stopped = iframe === iframeRef.current && !usePlayerStore.getState().isPlaying;
      const adapter = stopped ? getAdapter() : null;
      if (adapter) stopPlayhead(adapter);
    }),
  );

  return { startRAFLoop, stopRAFLoop, stopReverseLoop, stopPlayhead };
}
