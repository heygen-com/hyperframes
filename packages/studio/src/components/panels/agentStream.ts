import type { AgentCompletion, AgentToolCall } from "./agentChatLoop";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export async function readAgentSse(
  response: Response,
  onDelta: (text: string) => void,
): Promise<AgentCompletion> {
  if (!response.ok) {
    const payload: unknown = await response.json().catch(() => null);
    const message =
      isRecord(payload) && typeof payload.error === "string"
        ? payload.error
        : "The provider rejected the chat request.";
    throw new Error(message);
  }
  if (!response.body) throw new Error("The provider returned an empty chat stream.");
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let pending = "";
  let content = "";
  let toolCalls: AgentToolCall[] = [];
  let failed: string | null = null;
  let notice: string | undefined;
  const take = (line: string) => {
    const event = parseEvent(line);
    if (!event) return;
    if (event.kind === "delta") {
      content += event.text;
      onDelta(event.text);
    } else if (event.kind === "done") {
      content = event.content;
      toolCalls = event.toolCalls;
    } else if (event.kind === "notice") {
      notice = event.message;
    } else {
      failed = event.message;
    }
  };
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) break;
    pending += decoder.decode(chunk.value, { stream: true });
    const lines = pending.split("\n");
    pending = lines.pop() ?? "";
    for (const line of lines) take(line);
  }
  if (pending.trim()) take(pending);
  if (failed) throw new Error(failed);
  return { content, toolCalls, ...(notice ? { notice } : {}) };
}

type AgentEvent =
  | { kind: "delta"; text: string }
  | { kind: "done"; content: string; toolCalls: AgentToolCall[] }
  | { kind: "error"; message: string }
  | { kind: "notice"; message: string };

function parseEvent(line: string): AgentEvent | null {
  const payload = eventPayload(line);
  if (!payload) return null;
  return deltaEvent(payload) ?? errorEvent(payload) ?? noticeEvent(payload) ?? doneEvent(payload);
}

function eventPayload(line: string): Record<string, unknown> | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith("data:")) return null;
  try {
    const payload: unknown = JSON.parse(trimmed.slice(5).trim());
    return isRecord(payload) ? payload : null;
  } catch {
    return null;
  }
}

function deltaEvent(payload: Record<string, unknown>): AgentEvent | null {
  if (payload.kind !== "delta" || typeof payload.text !== "string") return null;
  return { kind: "delta", text: payload.text };
}

function errorEvent(payload: Record<string, unknown>): AgentEvent | null {
  if (payload.kind !== "error" || typeof payload.message !== "string") return null;
  return { kind: "error", message: payload.message };
}

function noticeEvent(payload: Record<string, unknown>): AgentEvent | null {
  if (payload.kind !== "notice" || typeof payload.message !== "string") return null;
  return { kind: "notice", message: payload.message };
}

function doneEvent(payload: Record<string, unknown>): AgentEvent | null {
  if (payload.kind !== "done" || typeof payload.content !== "string") return null;
  if (!Array.isArray(payload.toolCalls)) return null;
  return { kind: "done", content: payload.content, toolCalls: toolCallsFrom(payload.toolCalls) };
}

function toolCallsFrom(value: unknown[]): AgentToolCall[] {
  const calls: AgentToolCall[] = [];
  for (const item of value) {
    if (!isRecord(item) || typeof item.name !== "string") continue;
    calls.push({
      id: typeof item.id === "string" ? item.id : item.name,
      name: item.name,
      arguments: typeof item.arguments === "string" ? item.arguments : "",
    });
  }
  return calls;
}
