import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent,
} from "react";
import { formatTime } from "../lib/time";
import { liveTime, usePlayerStore } from "../store/playerStore";
import {
  activeChapterLabel,
  deriveChapterSegments,
  deriveScrubberMarkers,
  formatPreciseTime,
  keyboardSeekTarget,
  type ChapterSegment,
  type ScrubberMarker,
} from "./scrubberMarkers";

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

function MarkerRow({
  markers,
  duration,
  disabled,
  nearMarkerId,
  onHoverMarker,
  onJump,
}: {
  markers: readonly ScrubberMarker[];
  duration: number;
  disabled: boolean;
  nearMarkerId: string | null;
  onHoverMarker: (marker: ScrubberMarker | null, pct: number) => void;
  onJump: (time: number) => void;
}) {
  if (markers.length === 0) return null;
  return (
    <div className="hf-scrubber-markers" data-testid="preview-seek-markers">
      {markers.map((marker) => {
        const pct = duration > 0 ? clamp((marker.time / duration) * 100, 1, 99) : 0;
        const dotClass =
          marker.kind === "highlight"
            ? "hf-scrubber-dot hf-scrubber-dot-highlight"
            : "hf-scrubber-dot";
        return (
          <button
            key={marker.id}
            type="button"
            disabled={disabled}
            className="hf-scrubber-marker"
            data-testid="preview-seek-marker"
            data-marker-kind={marker.kind}
            data-near={nearMarkerId === marker.id ? "true" : undefined}
            style={{ left: `${pct}%` }}
            aria-label={`Jump to ${marker.label} (${formatPreciseTime(marker.time)})`}
            onMouseEnter={() => onHoverMarker(marker, pct)}
            onMouseLeave={() => onHoverMarker(null, pct)}
            onClick={(event) => {
              event.stopPropagation();
              onJump(marker.time);
            }}
          >
            <span className={dotClass} aria-hidden="true" />
          </button>
        );
      })}
    </div>
  );
}

function ChapterSegmentsTrack({
  segments,
  duration,
  hoveredSegIdx,
  segFillRefs,
}: {
  segments: readonly ChapterSegment[];
  duration: number;
  hoveredSegIdx: number | null;
  segFillRefs: React.RefObject<(HTMLDivElement | null)[]>;
}) {
  const list =
    segments.length > 0
      ? segments
      : [{ id: "full", start: 0, end: Math.max(1, duration), label: "Preview" }];

  return (
    <div className="hf-scrubber-segments" data-testid="preview-seek-segments" aria-hidden="true">
      {list.map((seg, idx) => {
        const weight = Math.max(0.02, (seg.end - seg.start) / Math.max(1, duration));
        return (
          <div
            key={seg.id}
            className="hf-scrubber-seg"
            data-hovered={hoveredSegIdx === idx ? "true" : undefined}
            style={{ flexGrow: weight }}
          >
            <div
              ref={(el) => {
                segFillRefs.current[idx] = el;
              }}
              className="hf-scrubber-seg-fill"
              style={{ width: "0%" }}
            />
          </div>
        );
      })}
    </div>
  );
}

function paintBarState(params: {
  time: number;
  duration: number;
  segments: readonly ChapterSegment[];
  knob: HTMLDivElement | null;
  segFills: (HTMLDivElement | null)[];
}): void {
  const { time, duration, segments, knob, segFills } = params;
  const pct = duration > 0 ? clamp((time / duration) * 100, 0, 100) : 0;
  if (knob) {
    knob.style.left = `${pct}%`;
    knob.style.setProperty("--hf-knob-angle", `${(24 + pct * 5.2).toFixed(1)}deg`);
  }
  const list =
    segments.length > 0
      ? segments
      : [{ id: "full", start: 0, end: Math.max(1, duration), label: "Preview" }];
  list.forEach((seg, idx) => {
    const el = segFills[idx];
    if (!el) return;
    const span = Math.max(0.001, seg.end - seg.start);
    const segPct = duration > 0 ? clamp(((time - seg.start) / span) * 100, 0, 100) : 0;
    el.style.width = `${segPct}%`;
  });
}

function useSeekBarClock(duration: number, segments: readonly ChapterSegment[]) {
  const inputRef = useRef<HTMLInputElement>(null);
  const knobRef = useRef<HTMLDivElement>(null);
  const segFillRefs = useRef<(HTMLDivElement | null)[]>([]);
  const tipRef = useRef<HTMLDivElement>(null);
  const tipTimeRef = useRef<HTMLSpanElement>(null);
  const draggingRef = useRef(false);
  const [tipLabel, setTipLabel] = useState("");

  const paintVisuals = useCallback(
    (time: number) => {
      paintBarState({
        time,
        duration,
        segments,
        knob: knobRef.current,
        segFills: segFillRefs.current,
      });
    },
    [duration, segments],
  );

  const updateTip = useCallback(
    (pct: number, time: number, labelOverride?: string | null) => {
      if (tipRef.current) tipRef.current.style.left = `${clamp(pct, 8, 92)}%`;
      if (tipTimeRef.current) tipTimeRef.current.textContent = formatPreciseTime(time);
      setTipLabel(labelOverride ?? activeChapterLabel(time, segments) ?? "");
    },
    [segments],
  );

  useEffect(() => {
    const input = inputRef.current;
    if (!input) return;
    const formattedDuration = formatTime(duration);
    let lastAriaText = "";
    const syncTime = (time: number) => {
      input.value = String(time);
      const text = `${formatTime(time)} of ${formattedDuration}`;
      if (lastAriaText !== text) {
        lastAriaText = text;
        input.setAttribute("aria-valuetext", text);
      }
      paintVisuals(time);
      if (draggingRef.current && duration > 0) {
        updateTip(clamp((time / duration) * 100, 0, 100), time);
      }
    };
    syncTime(usePlayerStore.getState().currentTime);
    const unsubscribe = liveTime.subscribe(syncTime);
    return () => {
      unsubscribe();
    };
  }, [duration, paintVisuals, updateTip]);

  return {
    inputRef,
    knobRef,
    segFillRefs,
    tipRef,
    tipTimeRef,
    draggingRef,
    tipLabel,
    paintVisuals,
    updateTip,
  };
}

function SeekTooltip({
  tipRef,
  tipTimeRef,
  visible,
  label,
}: {
  tipRef: React.RefObject<HTMLDivElement | null>;
  tipTimeRef: React.RefObject<HTMLSpanElement | null>;
  visible: boolean;
  label: string;
}) {
  return (
    <div
      ref={tipRef}
      className="hf-scrubber-tip"
      data-testid="preview-seek-tip"
      data-visible={visible ? "true" : "false"}
    >
      <span ref={tipTimeRef}>00:00.0</span>
      {label && (
        <>
          <span className="hf-scrubber-tip-sep" aria-hidden="true">
            ·
          </span>
          <span className="hf-scrubber-tip-label">{label}</span>
        </>
      )}
    </div>
  );
}

function locateTrackHover(
  clientX: number,
  rect: DOMRect,
  duration: number,
  markers: readonly ScrubberMarker[],
  segments: readonly ChapterSegment[],
) {
  if (rect.width <= 0) return null;
  const ratio = clamp((clientX - rect.left) / rect.width, 0, 1);
  const time = ratio * duration;
  const near = markers.find((m) => Math.abs(m.time - time) <= Math.max(0.35, duration * 0.025));
  const segIdx = segments.findIndex((s) => time >= s.start && time <= s.end);
  return {
    pct: ratio * 100,
    time,
    nearId: near?.id ?? null,
    nearLabel: near?.label,
    segIdx: segIdx >= 0 ? segIdx : null,
  };
}

function SeekRangeInput({
  inputRef,
  duration,
  disabled,
  markers,
  segments,
  hoveredMarker,
  draggingRef,
  paintVisuals,
  updateTip,
  onSeek,
  onDraggingChange,
  onHoverChange,
  onTrackHover,
}: {
  inputRef: React.RefObject<HTMLInputElement | null>;
  duration: number;
  disabled: boolean;
  markers: readonly ScrubberMarker[];
  segments: readonly ChapterSegment[];
  hoveredMarker: ScrubberMarker | null;
  draggingRef: React.RefObject<boolean>;
  paintVisuals: (time: number) => void;
  updateTip: (pct: number, time: number, labelOverride?: string | null) => void;
  onSeek: (time: number, options?: { settled?: boolean }) => void;
  onDraggingChange: (dragging: boolean) => void;
  onHoverChange: (hovered: boolean) => void;
  onTrackHover: (nearId: string | null, segIdx: number | null) => void;
}) {
  const settledRef = useRef(true);

  const finishPointerSeek = (event: PointerEvent<HTMLInputElement>) => {
    draggingRef.current = false;
    onDraggingChange(false);
    if (settledRef.current) return;
    settledRef.current = true;
    const val = event.currentTarget.valueAsNumber;
    if (!Number.isFinite(val)) return;
    paintVisuals(val);
    onSeek(val, { settled: true });
  };

  const handlePointerMove = (event: PointerEvent<HTMLInputElement>) => {
    if (disabled) return;
    const hit = locateTrackHover(
      event.clientX,
      event.currentTarget.getBoundingClientRect(),
      duration,
      markers,
      segments,
    );
    if (!hit) return;
    onTrackHover(hit.nearId, hit.segIdx);
    if (!hoveredMarker) updateTip(hit.pct, hit.time, hit.nearLabel);
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    settledRef.current = true;
    if (disabled) return;
    const raw = event.currentTarget.valueAsNumber;
    const next = keyboardSeekTarget(
      event.key,
      event.shiftKey,
      Number.isFinite(raw) ? raw : 0,
      duration,
    );
    if (next === null) return;
    event.preventDefault();
    event.currentTarget.value = String(next);
    paintVisuals(next);
    onSeek(next, { settled: true });
  };

  const handleChange = (event: React.ChangeEvent<HTMLInputElement>) => {
    const val = event.currentTarget.valueAsNumber;
    if (!Number.isFinite(val)) return;
    paintVisuals(val);
    if (duration > 0) updateTip(clamp((val / duration) * 100, 0, 100), val);
    onSeek(val, { settled: settledRef.current });
  };

  return (
    <input
      ref={inputRef}
      type="range"
      min="0"
      max={duration}
      step="any"
      defaultValue={0}
      disabled={disabled}
      aria-label="Seek preview"
      onPointerEnter={() => onHoverChange(true)}
      onPointerLeave={() => {
        onHoverChange(false);
        onTrackHover(null, null);
      }}
      onPointerMove={handlePointerMove}
      onPointerDown={() => {
        settledRef.current = false;
        draggingRef.current = true;
        onDraggingChange(true);
      }}
      onPointerUp={finishPointerSeek}
      onPointerCancel={finishPointerSeek}
      onKeyDown={handleKeyDown}
      onChange={handleChange}
      className="hf-scrubber-input"
    />
  );
}

interface ScrubberInteractionState {
  dragging: boolean;
  hovered: boolean;
  hoveredMarker: ScrubberMarker | null;
  nearMarkerId: string | null;
  hoveredSegIdx: number | null;
}

const INITIAL_INTERACTION: ScrubberInteractionState = {
  dragging: false,
  hovered: false,
  hoveredMarker: null,
  nearMarkerId: null,
  hoveredSegIdx: null,
};

export const PreviewSeekBar = memo(function PreviewSeekBar({
  duration,
  disabled,
  onSeek,
}: {
  duration: number;
  disabled: boolean;
  onSeek: (time: number, options?: { settled?: boolean }) => void;
}) {
  const elements = usePlayerStore((s) => s.elements);
  const markers = useMemo(() => deriveScrubberMarkers(elements, duration), [elements, duration]);
  const segments = useMemo(() => deriveChapterSegments(markers, duration), [markers, duration]);
  const [ui, setUi] = useState<ScrubberInteractionState>(INITIAL_INTERACTION);
  const clock = useSeekBarClock(duration, segments);

  const isDisabled = disabled || duration <= 0;
  const tipVisible = !isDisabled && (ui.dragging || ui.hovered || ui.hoveredMarker !== null);

  const handleJump = (time: number) => {
    if (isDisabled) return;
    if (clock.inputRef.current) clock.inputRef.current.value = String(time);
    clock.paintVisuals(time);
    onSeek(time, { settled: true });
  };

  const handleHoverMarker = (marker: ScrubberMarker | null, pct: number) => {
    setUi((prev) => ({ ...prev, hoveredMarker: marker }));
    if (marker) clock.updateTip(pct, marker.time, marker.label);
  };

  return (
    <div className="hf-scrubber-seek">
      <MarkerRow
        markers={markers}
        duration={duration}
        disabled={isDisabled}
        nearMarkerId={ui.nearMarkerId}
        onHoverMarker={handleHoverMarker}
        onJump={handleJump}
      />

      <SeekTooltip
        tipRef={clock.tipRef}
        tipTimeRef={clock.tipTimeRef}
        visible={tipVisible}
        label={clock.tipLabel}
      />

      <div
        className="hf-scrubber-track"
        data-dragging={ui.dragging ? "true" : "false"}
        data-disabled={isDisabled ? "true" : undefined}
      >
        <ChapterSegmentsTrack
          segments={segments}
          duration={duration}
          hoveredSegIdx={ui.hoveredSegIdx}
          segFillRefs={clock.segFillRefs}
        />
        <div
          ref={clock.knobRef}
          className="hf-scrubber-knob"
          data-testid="preview-seek-knob"
          aria-hidden="true"
        />
        <SeekRangeInput
          inputRef={clock.inputRef}
          duration={duration}
          disabled={isDisabled}
          markers={markers}
          segments={segments}
          hoveredMarker={ui.hoveredMarker}
          draggingRef={clock.draggingRef}
          paintVisuals={clock.paintVisuals}
          updateTip={clock.updateTip}
          onSeek={onSeek}
          onDraggingChange={(dragging) => setUi((prev) => ({ ...prev, dragging }))}
          onHoverChange={(hovered) => setUi((prev) => ({ ...prev, hovered }))}
          onTrackHover={(nearMarkerId, hoveredSegIdx) =>
            setUi((prev) => ({ ...prev, nearMarkerId, hoveredSegIdx }))
          }
        />
      </div>
    </div>
  );
});
