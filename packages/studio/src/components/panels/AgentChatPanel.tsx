import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useStudioShellContext } from "../../contexts/StudioContext";
import { studioApiFetch } from "../../utils/studioApiFetch";
import { readStudioToolSurface, subscribeStudioToolSurface } from "../../webmcp/studioToolSurface";
import { createAgentFileClient } from "./agentFiles";
import { runAgentTurn, type AgentChatMessage, type AgentToolSpec } from "./agentChatLoop";
import { readAgentSse } from "./agentStream";

interface TranscriptLine {
  id: number;
  role: "user" | "assistant" | "tool" | "error";
  text: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function lineClass(role: TranscriptLine["role"]): string | undefined {
  if (role === "error") return "text-red-300";
  if (role === "tool") return "text-neutral-500";
  if (role === "user") return "text-neutral-100";
  return undefined;
}

function AgentTranscript({ lines }: { lines: TranscriptLine[] }) {
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto">
      {lines.map((line) => (
        <p key={line.id} className={lineClass(line.role)}>
          {line.text}
        </p>
      ))}
    </div>
  );
}

function wroteFile(result: unknown): boolean {
  return isRecord(result) && result.ok === true;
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
}): Promise<void> {
  const result = await runAgentTurn({
    history: input.history,
    userText: input.userText,
    files: createAgentFileClient(input.projectId),
    studioTools: input.studioTools,
    signal: input.signal,
    onDelta: (text) => {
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
      input.assistantId.current = null;
      input.pushLine("tool", `${name}: ${toolSummary(toolResult)}`);
      // The write token suppresses the file watcher, so the preview needs its own refresh.
      if (name === "write_project_file" && wroteFile(toolResult)) input.reloadPreview();
    },
    complete: (messages, tools, onDelta) => completeChat(messages, tools, onDelta, input.signal),
  });
  input.history.splice(
    0,
    input.history.length,
    ...result.messages.filter((message) => message.role !== "system"),
  );
  if (result.stopped === "limit") {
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
  const { projectId } = useStudioShellContext();
  const studioTools = useSyncExternalStore(
    subscribeStudioToolSurface,
    readStudioToolSurface,
    () => [],
  );
  const [draft, setDraft] = useState("");
  const [lines, setLines] = useState<TranscriptLine[]>([]);
  const [running, setRunning] = useState(false);
  const history = useRef<AgentChatMessage[]>([]);
  const nextId = useRef(1);
  const assistantId = useRef<number | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => () => abortRef.current?.abort(), []);

  const pushLine = (role: TranscriptLine["role"], text: string) => {
    const id = nextId.current;
    nextId.current += 1;
    setLines((current) => [...current, { id, role, text }]);
  };

  const send = () => {
    const userText = draft.trim();
    if (!userText || running) return;
    setDraft("");
    pushLine("user", userText);
    setRunning(true);
    assistantId.current = null;
    const controller = new AbortController();
    abortRef.current = controller;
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
    })
      .catch((error: unknown) => {
        if (!controller.signal.aborted) {
          pushLine("error", error instanceof Error ? error.message : "The chat request failed.");
        }
      })
      .finally(() => {
        setRunning(false);
        abortRef.current = null;
      });
  };

  return {
    draft,
    setDraft,
    lines,
    running,
    send,
    stop: () => abortRef.current?.abort(),
  };
}

export function AgentChatPanel({ reloadPreview }: { reloadPreview: () => void }) {
  const chat = useAgentConversation(reloadPreview);
  return (
    <div className="flex h-full flex-col gap-2 overflow-hidden p-3 text-[11px] text-neutral-300">
      <p className="text-neutral-500">
        Edits this project. The browser agent keeps the same studio tools.
      </p>
      <AgentTranscript lines={chat.lines} />
      <form
        className="flex gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          chat.send();
        }}
      >
        <input
          className="min-w-0 flex-1 rounded bg-black/40 px-2 py-1"
          value={chat.draft}
          placeholder="Ask for an edit"
          onChange={(event) => chat.setDraft(event.target.value)}
        />
        {chat.running ? (
          <button type="button" className="rounded bg-white/10 px-2 py-1" onClick={chat.stop}>
            Stop
          </button>
        ) : (
          <button type="submit" className="rounded bg-white/10 px-2 py-1">
            Send
          </button>
        )}
      </form>
    </div>
  );
}
