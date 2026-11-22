/**
 * Tooltip: Base UI's tooltip in Studio tokens. The trigger is a box-less
 * `display: contents` wrapper so a disabled control still gets hover.
 */

import { Tooltip as BaseTooltip } from "@base-ui/react/tooltip";
import {
  cloneElement,
  useId,
  useRef,
  useState,
  type CSSProperties,
  type ReactElement,
} from "react";
import { cn } from "./cn";
import { floatingMotion, POPUP_LAYER } from "./Menu";

/** Default hover delay in ms before opening a tooltip. */
export const TOOLTIP_HOVER_DELAY_MS = 400;

interface TooltipProps {
  label: string;
  /** A single element, wrapped in a box-less span so a disabled one still gets hover. */
  children: ReactElement<{ "aria-describedby"?: string }>;
  /** Hover delay in ms. */
  delay?: number;
  disabled?: boolean;
  side?: "top" | "bottom" | "left" | "right";
  /** Wraps a long label at a reading width and cuts it at this many lines with an ellipsis. Unset, one line. */
  lines?: number;
  /** A shortcut such as `keyHint(...)` returns, drawn as key chips after the label and read after it. */
  shortcut?: string;
  /** Controlled open state. When passed without `onOpenChange`, skips the Trigger wrapper span. */
  open?: boolean;
  /** Controlled open-change handler; keeps Trigger-driven hover/focus when provided with `open`. */
  onOpenChange?: (open: boolean) => void;
  /** Positioning anchor when using controlled `open` without a Trigger wrapper. */
  anchor?: Element | null | (() => Element | null);
}

/** Matches the old bubble's gap from its trigger, and its viewport margin. */
const SIDE_OFFSET = 6;
const VIEWPORT_MARGIN = 8;

const MODIFIER = /^(?:([⌃⌥⌘⇧])|(Ctrl|Cmd|Meta|Alt|Option|Shift)\+)(?=.)/;

/** "⌘⇧Z" or "Ctrl+Shift+Z" to one entry per key; text without a known modifier stays one key. */
function shortcutKeys(shortcut: string): string[] {
  const keys: string[] = [];
  let rest = shortcut;
  for (let m = MODIFIER.exec(rest); m; m = MODIFIER.exec(rest)) {
    keys.push(m[1] ?? m[2]);
    rest = rest.slice(m[0].length);
  }
  return [...keys, rest];
}

function ShortcutChips({ shortcut }: { shortcut: string }) {
  return (
    <span aria-hidden="true" className="flex shrink-0 items-center gap-0.5">
      {shortcutKeys(shortcut).map((key, i) => (
        <kbd
          key={i}
          className="min-w-[1.4em] rounded-sm border border-border-input bg-input px-1 text-center font-mono text-step-10 font-normal tabular-nums text-text-3"
        >
          {key}
        </kbd>
      ))}
    </span>
  );
}

export function Tooltip({
  label,
  children,
  delay = TOOLTIP_HOVER_DELAY_MS,
  side = "top",
  disabled = false,
  lines,
  shortcut,
  open: controlledOpen,
  onOpenChange: controlledOnOpenChange,
  anchor,
}: TooltipProps) {
  const [internalOpen, setInternalOpen] = useState(false);
  const boxRef = useRef<HTMLSpanElement>(null);
  const tooltipId = useId();
  const text = lines ? (
    <span
      className="line-clamp-(--tooltip-lines)"
      style={{ "--tooltip-lines": lines } as CSSProperties}
    >
      {label}
    </span>
  ) : (
    label
  );
  const useTrigger = controlledOpen === undefined || controlledOnOpenChange !== undefined;
  const open = controlledOpen ?? internalOpen;
  const onOpenChange = controlledOnOpenChange ?? setInternalOpen;
  const describedChild = cloneElement(children, {
    "aria-describedby": open && !disabled ? tooltipId : children.props["aria-describedby"],
  });

  return (
    <BaseTooltip.Root open={open} onOpenChange={onOpenChange} disabled={disabled}>
      {useTrigger ? (
        <BaseTooltip.Trigger delay={delay} render={<span ref={boxRef} className="contents" />}>
          {describedChild}
        </BaseTooltip.Trigger>
      ) : (
        describedChild
      )}
      <BaseTooltip.Portal>
        <BaseTooltip.Positioner
          anchor={anchor ?? (() => boxRef.current?.firstElementChild ?? null)}
          side={side}
          sideOffset={SIDE_OFFSET}
          collisionPadding={VIEWPORT_MARGIN}
          className={POPUP_LAYER}
        >
          <BaseTooltip.Popup
            id={tooltipId}
            role="tooltip"
            aria-label={shortcut ? `${label}, ${shortcut}` : undefined}
            className={cn(
              "pointer-events-none rounded-md border border-border-input bg-surface px-2 py-1 text-step-10 font-medium text-text-1 shadow-menu",
              lines ? "max-w-[300px] whitespace-normal break-words" : "whitespace-nowrap",
              floatingMotion("duration-tooltip"),
            )}
          >
            {shortcut ? (
              <span className="flex items-center gap-1.5">
                {text}
                <ShortcutChips shortcut={shortcut} />
              </span>
            ) : (
              text
            )}
          </BaseTooltip.Popup>
        </BaseTooltip.Positioner>
      </BaseTooltip.Portal>
    </BaseTooltip.Root>
  );
}
