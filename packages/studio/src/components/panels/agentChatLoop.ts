const AGENT_SYSTEM_PROMPT = [
  "You edit the open HyperFrames composition in the browser.",
  'A clip is an element with class "clip", data-start, and data-duration in seconds.',
  "Register one paused GSAP timeline on window.__timelines. Timelines added to that root must not be paused.",
  "Do not use Date.now(), Math.random(), or network requests while a frame is rendered.",
  "Use list_project_files, read_project_file, and write_project_file to change project HTML.",
  "The studio_* tools are the same ones a browser agent already has. Use them for the element on the canvas.",
  "A write reloads the preview. If a write reports a version conflict, read the file again and do not overwrite it.",
].join(" ");

export const THINK_INSTRUCTION = "Reason step by step about the edit before calling tools.";
export const DEEP_SEARCH_INSTRUCTION =
  "Search the project thoroughly: list files and read the composition before writing.";

function agentSystemPrompt(modes?: { think?: boolean; deepSearch?: boolean }): string {
  const extra = [
    modes?.think ? THINK_INSTRUCTION : "",
    modes?.deepSearch ? DEEP_SEARCH_INSTRUCTION : "",
  ].filter((part) => part.length > 0);
  if (extra.length === 0) return AGENT_SYSTEM_PROMPT;
  return `${AGENT_SYSTEM_PROMPT} ${extra.join(" ")}`;
}

const AGENT_TOOL_ROUND_LIMIT = 8;
/** `/agent/chat` rejects a payload longer than this, including the system message. */
const AGENT_CHAT_MESSAGE_LIMIT = 80;

const TEXT_FILE = /\.(html?|css|json|js|mjs|md)$/i;

export interface AgentToolCall {
  id: string;
  name: string;
  arguments: string;
}

export interface AgentCompletion {
  content: string;
  toolCalls: AgentToolCall[];
  notice?: string;
}

export interface AgentChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | null;
  tool_calls?: Array<{
    id: string;
    type: "function";
    function: { name: string; arguments: string };
  }>;
  tool_call_id?: string;
}

export interface AgentToolSpec {
  type: "function";
  function: { name: string; description: string; parameters: object };
}

export interface AgentCallableTool {
  name: string;
  description: string;
  inputSchema?: object;
  execute: (input: object) => Promise<unknown>;
}

export interface AgentFileClient {
  list(): Promise<string[]>;
  read(path: string): Promise<{ content: string; missing: boolean }>;
  write(
    path: string,
    content: string,
  ): Promise<{ ok: true } | { ok: false; error: string; currentContent?: string }>;
}

export interface AgentTurnInput {
  history: AgentChatMessage[];
  userText: string;
  complete: (
    messages: AgentChatMessage[],
    tools: AgentToolSpec[],
    onDelta: (text: string) => void,
  ) => Promise<AgentCompletion>;
  files: AgentFileClient;
  studioTools: AgentCallableTool[];
  onDelta?: (text: string) => void;
  onTool?: (name: string, result: unknown) => void;
  signal?: AbortSignal;
  modes?: { think?: boolean; deepSearch?: boolean };
}

const FILE_TOOLS: AgentToolSpec[] = [
  {
    type: "function",
    function: {
      name: "list_project_files",
      description: "List text files in the open HyperFrames project.",
      parameters: { type: "object", properties: {}, additionalProperties: false },
    },
  },
  {
    type: "function",
    function: {
      name: "read_project_file",
      description: "Read one project text file. path is relative, such as index.html.",
      parameters: {
        type: "object",
        properties: { path: { type: "string" } },
        required: ["path"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "write_project_file",
      description:
        "Replace one project text file with its full contents. A version conflict returns the current file instead of overwriting it.",
      parameters: {
        type: "object",
        properties: { path: { type: "string" }, content: { type: "string" } },
        required: ["path", "content"],
        additionalProperties: false,
      },
    },
  },
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function safeProjectPath(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const path = value.replace(/\\/g, "/").replace(/^\/+/, "").trim();
  if (!path || path.includes("\0")) return null;
  const parts = path.split("/");
  if (parts.some((part) => part === "" || part === "." || part === "..")) return null;
  if (!TEXT_FILE.test(path)) return null;
  return path;
}

function toolSpecs(studioTools: AgentCallableTool[]): AgentToolSpec[] {
  return [
    ...FILE_TOOLS,
    ...studioTools.map((tool) => ({
      type: "function" as const,
      function: {
        name: tool.name,
        description: tool.description,
        parameters: tool.inputSchema ?? { type: "object", properties: {} },
      },
    })),
  ];
}

function argumentsObject(raw: string): { ok: true; value: object } | { ok: false; error: string } {
  if (!raw.trim()) return { ok: true, value: {} };
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) return { ok: false, error: "Tool arguments must be an object." };
    return { ok: true, value: parsed };
  } catch {
    return { ok: false, error: "Tool arguments were not valid JSON." };
  }
}

async function runFileTool(
  name: string,
  args: object,
  files: AgentFileClient,
): Promise<unknown | undefined> {
  if (name === "list_project_files") {
    return { ok: true, files: (await files.list()).filter((path) => TEXT_FILE.test(path)) };
  }
  if (name !== "read_project_file" && name !== "write_project_file") return undefined;
  const record = isRecord(args) ? args : {};
  const path = safeProjectPath(record.path);
  if (!path) return { ok: false, error: "Path must be a project text file." };
  if (name === "read_project_file") {
    const file = await files.read(path);
    return file.missing
      ? { ok: false, error: "File not found.", path }
      : { ok: true, path, content: file.content };
  }
  if (typeof record.content !== "string") return { ok: false, error: "Content must be text." };
  return files.write(path, record.content);
}

async function runTool(
  call: AgentToolCall,
  files: AgentFileClient,
  studioTools: AgentCallableTool[],
): Promise<unknown> {
  const args = argumentsObject(call.arguments);
  if (!args.ok) return { ok: false, error: args.error };
  const fileResult = await runFileTool(call.name, args.value, files);
  if (fileResult !== undefined) return fileResult;
  const studio = studioTools.find((tool) => tool.name === call.name);
  if (!studio) return { ok: false, error: `Unknown tool ${call.name}.` };
  try {
    return await studio.execute(args.value);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Tool failed.";
    return { ok: false, error: message };
  }
}

export async function runAgentTurn(input: AgentTurnInput): Promise<{
  messages: AgentChatMessage[];
  assistantText: string;
  stopped: "done" | "limit";
}> {
  const tools = toolSpecs(input.studioTools);
  const messages: AgentChatMessage[] = [
    { role: "system", content: agentSystemPrompt(input.modes) },
    ...input.history.filter((message) => message.role !== "system"),
    { role: "user", content: input.userText },
  ];
  let assistantText = "";
  for (let round = 0; round < AGENT_TOOL_ROUND_LIMIT; round += 1) {
    if (input.signal?.aborted) break;
    trimChatMessages(messages);
    const completion = await completeOrAbort(input, messages, tools);
    if (completion === "aborted") break;
    assistantText += completion.content;
    const toolCalls = pushAssistant(messages, completion);
    if (toolCalls.length === 0) return { messages, assistantText, stopped: "done" };
    await applyToolCalls(toolCalls, input, messages);
  }
  return { messages, assistantText, stopped: input.signal?.aborted ? "done" : "limit" };
}

async function completeOrAbort(
  input: AgentTurnInput,
  messages: AgentChatMessage[],
  tools: AgentToolSpec[],
): Promise<AgentCompletion | "aborted"> {
  try {
    return await input.complete(messages, tools, (text) => input.onDelta?.(text));
  } catch (error) {
    if (input.signal?.aborted) return "aborted";
    throw error;
  }
}

function pushAssistant(messages: AgentChatMessage[], completion: AgentCompletion): AgentToolCall[] {
  const toolCalls = completion.toolCalls.filter((call) => call.name);
  messages.push({
    role: "assistant",
    content: completion.content || null,
    ...(toolCalls.length > 0
      ? {
          tool_calls: toolCalls.map((call) => ({
            id: call.id || call.name,
            type: "function" as const,
            function: { name: call.name, arguments: call.arguments },
          })),
        }
      : {}),
  });
  return toolCalls;
}

async function applyToolCalls(
  toolCalls: AgentToolCall[],
  input: AgentTurnInput,
  messages: AgentChatMessage[],
): Promise<void> {
  for (const call of toolCalls) {
    const result = await runTool(call, input.files, input.studioTools);
    input.onTool?.(call.name, result);
    messages.push({
      role: "tool",
      tool_call_id: call.id || call.name,
      content: JSON.stringify(result),
    });
  }
}

function dropOldestTurn(rest: AgentChatMessage[]): void {
  if (rest.length === 0) return;
  rest.shift();
  while (rest.length > 0 && rest[0]?.role !== "user") rest.shift();
}

function trimChatMessages(messages: AgentChatMessage[]): void {
  if (messages.length <= AGENT_CHAT_MESSAGE_LIMIT) return;
  const system = messages[0]?.role === "system" ? messages[0] : undefined;
  const rest = system ? messages.slice(1) : messages.slice();
  const room = AGENT_CHAT_MESSAGE_LIMIT - (system ? 1 : 0);
  while (rest.length > room) dropOldestTurn(rest);
  dropLeadingTools(rest);
  messages.splice(0, messages.length, ...(system ? [system, ...rest] : rest));
}

function dropLeadingTools(rest: AgentChatMessage[]): void {
  while (rest[0]?.role === "tool") rest.shift();
}
