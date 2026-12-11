import { memo, useEffect, useRef, type PointerEvent } from "react";
import { formatTime } from "../lib/time";
import { liveTime, usePlayerStore } from "../store/playerStore";

export const PreviewSeekBar = memo(function PreviewSeekBar({
  duration,
  disabled,
  onSeek,
}: {
  duration: number;
  disabled: boolean;
  onSeek: (time: number, options?: { settled?: boolean }) => void;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  const settledRef = useRef(true);

  const finishPointerSeek = (event: PointerEvent<HTMLInputElement>) => {
    if (settledRef.current) return;
    settledRef.current = true;
    onSeek(event.currentTarget.valueAsNumber, { settled: true });
  };

  useEffect(() => {
    const input = inputRef.current;
    if (!input) return;
    const formattedDuration = formatTime(duration);
    let lastAriaText = "";
    const updateTime = (time: number) => {
      input.value = String(time);
      const text = `${formatTime(time)} of ${formattedDuration}`;
      if (lastAriaText !== text) {
        lastAriaText = text;
        input.setAttribute("aria-valuetext", text);
      }
    };
    updateTime(usePlayerStore.getState().currentTime);
    const unsubscribe = liveTime.subscribe(updateTime);
    return () => {
      unsubscribe();
    };
  }, [duration]);

  return (
    <div className="flex h-3 items-center px-3">
      <input
        ref={inputRef}
        type="range"
        min="0"
        max={duration}
        step="any"
        defaultValue={0}
        disabled={disabled || duration <= 0}
        aria-label="Seek preview"
        onPointerDown={() => {
          settledRef.current = false;
        }}
        onPointerUp={finishPointerSeek}
        onPointerCancel={finishPointerSeek}
        onKeyDown={() => {
          settledRef.current = true;
        }}
        onChange={(event) =>
          onSeek(event.currentTarget.valueAsNumber, { settled: settledRef.current })
        }
        className="h-6 w-full cursor-pointer accent-neutral-300 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-ink disabled:cursor-default disabled:opacity-30"
      />
    </div>
  );
});
