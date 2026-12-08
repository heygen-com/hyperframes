import type { ReactNode, RefObject } from "react";
import {
  CloudArrowUp,
  FileText,
  Globe,
  Image,
  Lightbulb,
  Microphone,
  Paperclip,
  PaperPlaneTilt,
  Stop,
  X,
} from "@phosphor-icons/react";
import { cn } from "../ui/cn";
import { Tooltip } from "../ui";
import { AgentChatPlaceholder } from "./AgentChatPlaceholder";
import { formatBytes } from "./agentChatPrompt";

function ModeChip({
  pressed,
  onPressed,
  icon,
  caption,
  wide,
  className,
}: {
  pressed: boolean;
  onPressed: () => void;
  icon: ReactNode;
  caption: string;
  wide?: boolean;
  className?: string;
}) {
  return (
    <button
      type="button"
      aria-pressed={pressed}
      aria-label={caption}
      className={cn(
        "flex items-center gap-1.5 rounded-full py-1.5 text-step-11 font-medium",
        pressed
          ? "bg-on text-text-0 outline outline-1 outline-accent/60"
          : "bg-hover text-text-2 hover:text-text-0",
        className,
      )}
      onClick={(event) => {
        event.stopPropagation();
        onPressed();
      }}
    >
      {icon}
      <span className={wide ? "hf-agent-deep-search-label" : undefined}>{caption}</span>
    </button>
  );
}

export function AttachmentChips({
  files,
  onRemove,
}: {
  files: File[];
  onRemove: (index: number) => void;
}) {
  if (files.length === 0) return null;
  return (
    <div className="flex flex-wrap gap-1.5 px-3 pt-2.5">
      {files.map((file, index) => (
        <span
          key={`${file.name}-${file.size}-${index}`}
          className="flex items-center gap-1.5 rounded-full bg-hover px-2.5 py-1 text-step-10 text-text-1"
        >
          {file.type.startsWith("image/") ? (
            <Image size={14} aria-hidden="true" />
          ) : (
            <FileText size={14} aria-hidden="true" />
          )}
          <span className="max-w-40 truncate font-medium">{file.name}</span>
          <span className="text-text-off">{formatBytes(file.size)}</span>
          <button
            type="button"
            aria-label={`Remove ${file.name}`}
            className="text-text-off hover:text-danger-ink"
            onClick={(event) => {
              event.stopPropagation();
              onRemove(index);
            }}
          >
            <X size={12} weight="bold" />
          </button>
        </span>
      ))}
    </div>
  );
}

export function DropOverlay({ show }: { show: boolean }) {
  if (!show) return null;
  return (
    <div className="hf-agent-drop pointer-events-none absolute inset-0 z-10 flex items-center justify-center rounded-[28px]">
      <span className="flex items-center gap-2 text-step-12 font-medium text-accent-ink">
        <CloudArrowUp size={18} aria-hidden="true" />
        Drop files to attach
      </span>
    </div>
  );
}

export function ComposerBar({
  value,
  onChange,
  running,
  recording,
  showPlaceholder,
  inputRef,
  onAttach,
  onVoice,
  onStop,
  onFocus,
}: {
  value: string;
  onChange: (value: string) => void;
  running: boolean;
  recording: boolean;
  showPlaceholder: boolean;
  inputRef: RefObject<HTMLInputElement | null>;
  onAttach: () => void;
  onVoice: () => void;
  onStop: () => void;
  onFocus: () => void;
}) {
  return (
    <div className="flex items-center gap-0.5 p-1.5">
      <Tooltip label="Attach file">
        <button
          type="button"
          aria-label="Attach file"
          className="flex size-9 items-center justify-center rounded-full text-text-2 hover:bg-hover hover:text-text-0"
          onClick={(event) => {
            event.stopPropagation();
            onAttach();
          }}
        >
          <Paperclip size={18} aria-hidden="true" />
        </button>
      </Tooltip>
      <div className="relative min-w-0 flex-1">
        <input
          ref={inputRef}
          className="relative z-10 w-full bg-transparent px-3 py-2 text-step-12 text-text-0 outline-hidden"
          value={value}
          aria-label="Ask for an edit"
          autoComplete="off"
          onFocus={onFocus}
          onChange={(event) => onChange(event.target.value)}
        />
        <AgentChatPlaceholder visible={showPlaceholder} />
      </div>
      <Tooltip label={recording ? "Stop listening" : "Voice input"}>
        <button
          type="button"
          aria-label={recording ? "Stop listening" : "Voice input"}
          aria-pressed={recording}
          className={cn(
            "flex size-9 items-center justify-center rounded-full text-text-2 hover:bg-hover hover:text-text-0",
            recording && "hf-agent-mic-recording",
          )}
          onClick={(event) => {
            event.stopPropagation();
            onVoice();
          }}
        >
          <Microphone size={18} aria-hidden="true" />
        </button>
      </Tooltip>
      {running ? (
        <Tooltip label="Stop">
          <button
            type="button"
            aria-label="Stop"
            className="flex size-9 items-center justify-center rounded-full bg-text-0 text-bg-0"
            onClick={(event) => {
              event.stopPropagation();
              onStop();
            }}
          >
            <Stop size={16} weight="fill" aria-hidden="true" />
          </button>
        </Tooltip>
      ) : (
        <Tooltip label="Send">
          <button
            type="submit"
            aria-label="Send"
            className="flex size-9 items-center justify-center rounded-full bg-text-0 text-bg-0 enabled:active:scale-95"
          >
            <PaperPlaneTilt size={16} weight="fill" aria-hidden="true" />
          </button>
        </Tooltip>
      )}
    </div>
  );
}

export function ComposerModes({
  think,
  onThink,
  deepSearch,
  onDeepSearch,
  canClear,
  onClear,
}: {
  think: boolean;
  onThink: () => void;
  deepSearch: boolean;
  onDeepSearch: () => void;
  canClear: boolean;
  onClear: () => void;
}) {
  return (
    <div className="hf-agent-expand">
      <div className="hf-agent-expand-inner">
        <div className="flex items-center justify-between gap-2 px-3 pt-0.5 pb-2.5">
          <div className="flex items-center gap-2">
            <ModeChip
              pressed={think}
              onPressed={onThink}
              caption="Think"
              className="px-3"
              icon={<Lightbulb size={16} weight={think ? "fill" : "regular"} aria-hidden="true" />}
            />
            <ModeChip
              pressed={deepSearch}
              onPressed={onDeepSearch}
              caption="Deep Search"
              wide
              className="hf-agent-deep-search justify-start px-0"
              icon={
                <span className="flex size-4 shrink-0 items-center justify-center">
                  <Globe size={16} aria-hidden="true" />
                </span>
              }
            />
          </div>
          {canClear ? (
            <button
              type="button"
              className="rounded-full px-2.5 py-1 text-step-10 text-text-off hover:bg-hover hover:text-text-2"
              onClick={(event) => {
                event.stopPropagation();
                onClear();
              }}
            >
              Clear chat
            </button>
          ) : null}
        </div>
      </div>
    </div>
  );
}
