import { useEffect, useRef, useState, type DragEvent, type FormEvent, type RefObject } from "react";
import { attachmentPrompt, joinPrompt } from "./agentChatPrompt";
import { useAgentSpeech } from "./useAgentSpeech";

export interface AgentChatModes {
  think: boolean;
  deepSearch: boolean;
}

export interface AgentChatComposerProps {
  value: string;
  onChange: (value: string) => void;
  onSubmit: (text: string, modes: AgentChatModes) => void;
  onStop: () => void;
  running: boolean;
  think: boolean;
  onThink: () => void;
  deepSearch: boolean;
  onDeepSearch: () => void;
  canClear: boolean;
  onClear: () => void;
  onNotice: (message: string, tone?: "error" | "info") => void;
  onBusy?: () => void;
  onCancelled?: () => void;
}

function addFiles(current: File[], incoming: FileList | File[]): File[] {
  return [...current, ...Array.from(incoming)];
}

function useClickAway(root: RefObject<HTMLElement | null>, onAway: () => void) {
  const away = useRef(onAway);
  away.current = onAway;
  useEffect(() => {
    const close = (event: MouseEvent) => {
      if (root.current?.contains(event.target as Node)) return;
      away.current();
    };
    document.addEventListener("mousedown", close);
    return () => document.removeEventListener("mousedown", close);
  }, [root]);
}

export function sendTurn(input: {
  running: boolean;
  recording: boolean;
  stopVoice: () => void;
  value: string;
  files: File[];
  think: boolean;
  deepSearch: boolean;
  onSubmit: (text: string, modes: AgentChatModes) => void;
  onChange: (value: string) => void;
  clearFiles: () => void;
  onEmpty: () => void;
  locked: { current: boolean };
  cancelled: { current: boolean };
  onBusy?: () => void;
  onCancelled?: () => void;
}): void {
  if (input.running || input.locked.current) return;
  if (input.files.length === 0 && !joinPrompt(input.value, "")) {
    input.onEmpty();
    return;
  }
  input.locked.current = true;
  input.cancelled.current = false;
  input.onBusy?.();
  if (input.recording) input.stopVoice();
  let submitted = false;
  void attachmentPrompt(input.files)
    .then((attached) => {
      if (input.cancelled.current) {
        input.onCancelled?.();
        return;
      }
      const text = joinPrompt(input.value, attached);
      if (!text) {
        input.onEmpty();
        input.onCancelled?.();
        return;
      }
      input.onSubmit(text, { think: input.think, deepSearch: input.deepSearch });
      input.onChange("");
      input.clearFiles();
      submitted = true;
    })
    .catch(() => {
      input.onCancelled?.();
    })
    .finally(() => {
      if (!submitted) input.locked.current = false;
    });
}

export function useAgentComposer(props: AgentChatComposerProps) {
  const root = useRef<HTMLFormElement>(null);
  const field = useRef<HTMLInputElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const [focused, setFocused] = useState(false);
  const [files, setFiles] = useState<File[]>([]);
  const [dropping, setDropping] = useState(false);
  const sendLock = useRef(false);
  const sendCancelled = useRef(false);
  const speech = useAgentSpeech({ onTranscript: props.onChange, onNotice: props.onNotice });
  const busy =
    props.value.length > 0 ||
    files.length > 0 ||
    props.think ||
    props.deepSearch ||
    speech.recording;
  useClickAway(root, () => setFocused(false));
  useEffect(() => {
    if (!props.running) sendLock.current = false;
  }, [props.running]);

  const takeFiles = (list: FileList | File[] | null) => {
    if (!list || list.length === 0) return;
    setFiles((current) => addFiles(current, list));
    setFocused(true);
    props.onNotice(`${list.length === 1 ? "1 file" : `${list.length} files`} attached`);
  };

  const cancelSend = () => {
    sendCancelled.current = true;
  };

  const onSubmit = (event: FormEvent) => {
    event.preventDefault();
    sendTurn({
      running: props.running,
      recording: speech.recording,
      stopVoice: () => speech.toggle(),
      value: props.value,
      files,
      think: props.think,
      deepSearch: props.deepSearch,
      onSubmit: props.onSubmit,
      onChange: props.onChange,
      clearFiles: () => setFiles([]),
      onEmpty: () => {
        setFocused(true);
        field.current?.focus();
      },
      locked: sendLock,
      cancelled: sendCancelled,
      onBusy: props.onBusy,
      onCancelled: props.onCancelled,
    });
  };

  const onDragOver = (event: DragEvent<HTMLFormElement>) => {
    event.preventDefault();
    setDropping(true);
  };

  const onDragLeave = (event: DragEvent<HTMLFormElement>) => {
    if (root.current?.contains(event.relatedTarget as Node)) return;
    setDropping(false);
  };

  const onDrop = (event: DragEvent<HTMLFormElement>) => {
    event.preventDefault();
    setDropping(false);
    takeFiles(event.dataTransfer.files);
  };

  return {
    root,
    field,
    picker,
    focused,
    setFocused,
    files,
    setFiles,
    dropping,
    speech,
    busy,
    takeFiles,
    onSubmit,
    cancelSend,
    onDragOver,
    onDragLeave,
    onDrop,
  };
}
