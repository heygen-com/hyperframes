import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useStudioShellContext } from "../../contexts/StudioContext";
import { studioApiFetch } from "../../utils/studioApiFetch";
import { readStudioToolSurface, subscribeStudioToolSurface } from "../../webmcp/studioToolSurface";
import { createAgentFileClient } from "./agentFiles";
import { runAgentTurn, type AgentChatMessage, type AgentToolSpec } from "./agentChatLoop";
import { readAgentSse } from "./agentStream";
import { AgentChatComposer, type AgentChatModes } from "./AgentChatComposer";

interface TranscriptLine {
  id: number;
  role: "user" | "assistant" | "tool" | "error";
  text: string;
  think?: boolean;
  deepSearch?: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function bubbleClass(role: TranscriptLine["role"]): string {
  if (role === "user") {
    return "self-end max-w-[82%] rounded-3xl rounded-br-md bg-text-0 px-3.5 py-2.5 text-step-12 text-bg-0";
  }
  if (role === "assistant") {
    return "self-start max-w-[82%] rounded-3xl rounded-bl-md border border-border bg-surface px-3.5 py-2.5 text-step-12 text-text-0";
  }
  if (role === "error") {
    return "self-start max-w-[82%] rounded-3xl border border-danger-ink/40 bg-danger/10 px-3.5 py-2.5 text-step-12 text-danger-ink";
  }
  return "self-start max-w-[82%] px-1 text-step-11 text-text-muted";
}

function ModeBadge({ label }: { label: string }) {
  return (
    <span className="inline-flex items-center rounded-full bg-bg-0/15 px-2 py-0.5 text-step-10">
      {label}
    </span>
  );
}

function AgentTranscript({ lines }: { lines: TranscriptLine[] }) {
  return (
    <div className="hf-agent-thread flex min-h-0 flex-1 flex-col gap-2.5 overflow-y-auto px-1">
      {lines.map((line) => (
        <div key={line.id} className={bubbleClass(line.role)}>
          {line.role === "user" && (line.think || line.deepSearch) ? (
            <div className="mb-1.5 flex flex-wrap gap-1">
              {line.think ? <ModeBadge label="Think" /> : null}
              {line.deepSearch ? <ModeBadge label="Deep Search" /> : null}
            </div>
          ) : null}
          <p className="leading-relaxed wrap-anywhere whitespace-pre-wrap">{line.text}</p>
        </div>
      ))}
    </div>
  );
}

function wroteFile(result: unknown): boolean {
  return isRecord(result) && result.ok === true;
}

function liveController(current: AbortController | null): AbortController {
  return current && !current.signal.aborted ? current : new AbortController();
}

function toolSummary(result: unknown): string {
  if (!isRecord(result)) return "done";
  if (result.ok === false && typeof result.error === "string") return result.error;
  if (typeof result.path === "string") return result.path;
  return "done";
}

function appendAssistantText(
  lines: TranscriptLine[],
  activeId: number | null,
  nextId: number,
  text: string,
): { lines: TranscriptLine[]; activeId: number; nextId: number } {
  if (activeId !== null && lines.some((line) => line.id === activeId)) {
    return {
      lines: lines.map((line) =>
        line.id === activeId ? { ...line, text: line.text + text } : line,
      ),
      activeId,
      nextId,
    };
  }
  return {
    lines: [...lines, { id: nextId, role: "assistant", text }],
    activeId: nextId,
    nextId: nextId + 1,
  };
}

async function deliverTurn(input: {
  projectId: string;
  userText: string;
  history: AgentChatMessage[];
  studioTools: ReturnType<typeof readStudioToolSurface>;
  signal: AbortSignal;
  pushLine: (role: TranscriptLine["role"], text: string) => void;
  setLines: (update: (lines: TranscriptLine[]) => TranscriptLine[]) => void;
  assistantId: { current: number | null };
  nextId: { current: number };
  reloadPreview: () => void;
  modes: AgentChatModes;
  isCurrent: () => boolean;
  keepTurn: () => boolean;
}): Promise<void> {
  const result = await runAgentTurn({
    history: input.history,
    userText: input.userText,
    files: createAgentFileClient(input.projectId),
    studioTools: input.studioTools,
    signal: input.signal,
    modes: input.modes,
    onDelta: (text) => {
      if (!input.isCurrent()) return;
      input.setLines((current) => {
        const appended = appendAssistantText(
          current,
          input.assistantId.current,
          input.nextId.current,
          text,
        );
        input.assistantId.current = appended.activeId;
        input.nextId.current = appended.nextId;
        return appended.lines;
      });
    },
    onTool: (name, toolResult) => {
      // The write token suppresses the file watcher, so a write must refresh even after Stop.
      if (name === "write_project_file" && wroteFile(toolResult)) input.reloadPreview();
      if (!input.isCurrent()) return;
      input.assistantId.current = null;
      input.pushLine("tool", `${name}: ${toolSummary(toolResult)}`);
    },
    complete: async (messages, tools, onDelta) => {
      const completion = await completeChat(messages, tools, onDelta, input.signal);
      if (completion.notice && input.isCurrent()) input.pushLine("tool", completion.notice);
      return completion;
    },
  });
  if (!input.keepTurn()) return;
  input.history.splice(
    0,
    input.history.length,
    ...result.messages.filter((message) => message.role !== "system"),
  );
  if (result.stopped === "limit" && !input.signal.aborted) {
    input.pushLine("error", "Stopped after 8 tool rounds. Send another message to continue.");
  }
}

function completeChat(
  messages: AgentChatMessage[],
  tools: AgentToolSpec[],
  onDelta: (text: string) => void,
  signal: AbortSignal,
) {
  return studioApiFetch("/api/agent/chat", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ messages, tools }),
    signal,
  }).then((response) => readAgentSse(response, onDelta));
}

function useAgentConversation(reloadPreview: () => void) {
  const { projectId, showToast } = useStudioShellContext();
  const studioTools = useSyncExternalStore(
    subscribeStudioToolSurface,
    readStudioToolSurface,
    () => [],
  );
  const [draft, setDraft] = useState("");
  const [lines, setLines] = useState<TranscriptLine[]>([]);
  const [running, setRunning] = useState(false);
  const [think, setThink] = useState(false);
  const [deepSearch, setDeepSearch] = useState(false);
  const history = useRef<AgentChatMessage[]>([]);
  const nextId = useRef(1);
  const assistantId = useRef<number | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const generation = useRef(0);
  const inFlight = useRef(false);

  useEffect(() => () => abortRef.current?.abort(), []);

  const armTurn = () => {
    abortRef.current = liveController(abortRef.current);
    setRunning(true);
  };

  const pushLine = (
    role: TranscriptLine["role"],
    text: string,
    extra?: Pick<TranscriptLine, "think" | "deepSearch">,
  ) => {
    const id = nextId.current;
    nextId.current += 1;
    setLines((current) => [...current, { id, role, text, ...extra }]);
  };

  const send = (userText: string, modes: AgentChatModes) => {
    if (!userText || inFlight.current) return;
    inFlight.current = true;
    const id = generation.current + 1;
    generation.current = id;
    pushLine("user", userText, modes);
    assistantId.current = null;
    const controller = liveController(abortRef.current);
    abortRef.current = controller;
    setRunning(true);
    const isCurrent = () => generation.current === id && !controller.signal.aborted;
    void deliverTurn({
      projectId,
      userText,
      history: history.current,
      studioTools,
      signal: controller.signal,
      pushLine,
      setLines,
      assistantId,
      nextId,
      reloadPreview,
      modes,
      isCurrent,
      keepTurn: () => generation.current === id,
    })
      .catch((error: unknown) => {
        if (!isCurrent()) return;
        if (error instanceof DOMException && error.name === "AbortError") return;
        pushLine("error", error instanceof Error ? error.message : "The chat request failed.");
      })
      .finally(() => {
        if (generation.current !== id) return;
        inFlight.current = false;
        setRunning(false);
        abortRef.current = null;
      });
  };

  const clear = () => {
    generation.current += 1;
    inFlight.current = false;
    abortRef.current?.abort();
    abortRef.current = null;
    history.current = [];
    assistantId.current = null;
    nextId.current = 1;
    setLines([]);
    setRunning(false);
  };

  const idle = () => {
    if (inFlight.current) return;
    setRunning(false);
    abortRef.current = null;
  };

  return {
    draft,
    setDraft,
    lines,
    running,
    send,
    stop: () => abortRef.current?.abort(),
    armTurn,
    idle,
    think,
    toggleThink: () => setThink((value) => !value),
    deepSearch,
    toggleDeepSearch: () => setDeepSearch((value) => !value),
    clear,
    showToast,
  };
}

export function AgentChatPanel({ reloadPreview }: { reloadPreview: () => void }) {
  const chat = useAgentConversation(reloadPreview);
  return (
    <div className="flex h-full flex-col gap-3 overflow-hidden p-3">
      {chat.lines.length === 0 ? (
        <p className="text-step-11 text-text-muted">
          Edits this project. The browser agent keeps the same studio tools.
        </p>
      ) : (
        <AgentTranscript lines={chat.lines} />
      )}
      {chat.lines.length === 0 ? <div className="min-h-0 flex-1" /> : null}
      <AgentChatComposer
        value={chat.draft}
        onChange={chat.setDraft}
        onSubmit={chat.send}
        onStop={chat.stop}
        onBusy={chat.armTurn}
        onCancelled={chat.idle}
        running={chat.running}
        think={chat.think}
        onThink={chat.toggleThink}
        deepSearch={chat.deepSearch}
        onDeepSearch={chat.toggleDeepSearch}
        canClear={chat.lines.length > 0}
        onClear={chat.clear}
        onNotice={chat.showToast}
      />
    </div>
  );
}
