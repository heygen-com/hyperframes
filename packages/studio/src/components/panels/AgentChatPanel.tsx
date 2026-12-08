import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useStudioShellContext } from "../../contexts/StudioContext";
import { Settings } from "../../icons/SystemIcons";
import { studioApiFetch } from "../../utils/studioApiFetch";
import { Popover } from "../ui/Popover";
import { readStudioToolSurface, subscribeStudioToolSurface } from "../../webmcp/studioToolSurface";
import { createAgentFileClient } from "./agentFiles";
import { runAgentTurn, type AgentChatMessage, type AgentToolSpec } from "./agentChatLoop";
import { readAgentSse } from "./agentStream";

type ProviderId = "openrouter" | "nvidia" | "custom";

interface PublicSettings {
  provider: ProviderId;
  model: string;
  baseUrl: string;
  hasKey: boolean;
}

interface TranscriptLine {
  id: number;
  role: "user" | "assistant" | "tool" | "error";
  text: string;
}

const PROVIDERS: Array<{ id: ProviderId; label: string }> = [
  { id: "openrouter", label: "OpenRouter" },
  { id: "nvidia", label: "NVIDIA" },
  { id: "custom", label: "OpenAI-compatible" },
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isProvider(value: unknown): value is ProviderId {
  return value === "openrouter" || value === "nvidia" || value === "custom";
}

function readSettings(value: unknown): PublicSettings | null {
  if (!isRecord(value) || !isProvider(value.provider)) return null;
  return {
    provider: value.provider,
    model: typeof value.model === "string" ? value.model : "",
    baseUrl: typeof value.baseUrl === "string" ? value.baseUrl : "",
    hasKey: value.hasKey === true,
  };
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

function AgentSettingsForm({
  settings,
  models,
  apiKey,
  error,
  onProvider,
  onBaseUrl,
  onModel,
  onApiKey,
  onSave,
  onLoadModels,
}: {
  settings: PublicSettings;
  models: string[];
  apiKey: string;
  error: string;
  onProvider: (provider: ProviderId) => void;
  onBaseUrl: (baseUrl: string) => void;
  onModel: (model: string) => void;
  onApiKey: (apiKey: string) => void;
  onSave: () => void;
  onLoadModels: () => void;
}) {
  return (
    <div className="flex flex-col gap-1.5 rounded border border-white/10 p-2">
      <label className="flex flex-col gap-1">
        Provider
        <select
          className="rounded bg-black/40 px-2 py-1"
          value={settings.provider}
          onChange={(event) => {
            const provider = event.target.value;
            if (isProvider(provider)) onProvider(provider);
          }}
        >
          {PROVIDERS.map((provider) => (
            <option key={provider.id} value={provider.id}>
              {provider.label}
            </option>
          ))}
        </select>
      </label>
      {settings.provider === "custom" ? (
        <label className="flex flex-col gap-1">
          Base URL
          <input
            className="rounded bg-black/40 px-2 py-1"
            value={settings.baseUrl}
            placeholder="https://api.example.com/v1"
            onChange={(event) => onBaseUrl(event.target.value)}
          />
        </label>
      ) : null}
      <label className="flex flex-col gap-1">
        Model
        <input
          className="rounded bg-black/40 px-2 py-1"
          list="agent-models"
          value={settings.model}
          onChange={(event) => onModel(event.target.value)}
        />
        <datalist id="agent-models">
          {models.map((model) => (
            <option key={model} value={model} />
          ))}
        </datalist>
      </label>
      <label className="flex flex-col gap-1">
        API key
        <input
          className="rounded bg-black/40 px-2 py-1"
          type="password"
          value={apiKey}
          placeholder={settings.hasKey ? "Saved on this machine" : "Paste a key"}
          autoComplete="off"
          onChange={(event) => onApiKey(event.target.value)}
        />
      </label>
      <div className="flex gap-2">
        <button type="button" className="rounded bg-white/10 px-2 py-1" onClick={onSave}>
          Save
        </button>
        <button type="button" className="rounded bg-white/10 px-2 py-1" onClick={onLoadModels}>
          Load models
        </button>
      </div>
      {error ? <p className="text-red-300">{error}</p> : null}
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

function useAgentSettings() {
  const [settings, setSettings] = useState<PublicSettings>({
    provider: "openrouter",
    model: "",
    baseUrl: "",
    hasKey: false,
  });
  const [apiKey, setApiKey] = useState("");
  const [models, setModels] = useState<string[]>([]);
  const [settingsError, setSettingsError] = useState("");

  useEffect(() => {
    const controller = new AbortController();
    void studioApiFetch("/api/agent/settings", { signal: controller.signal })
      .then(async (response) => readSettings(await response.json().catch(() => null)))
      .then((loaded) => {
        if (loaded) setSettings(loaded);
      })
      .catch(() => undefined);
    return () => controller.abort();
  }, []);

  const saveSettings = async () => {
    setSettingsError("");
    const body: Record<string, string> = {
      provider: settings.provider,
      model: settings.model,
      baseUrl: settings.baseUrl,
    };
    if (apiKey.trim()) body.apiKey = apiKey.trim();
    const response = await studioApiFetch("/api/agent/settings", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const payload: unknown = await response.json().catch(() => null);
    const loaded = readSettings(payload);
    if (!response.ok || !loaded) {
      const message =
        isRecord(payload) && typeof payload.error === "string" ? payload.error : "Could not save.";
      setSettingsError(message);
      return;
    }
    setSettings(loaded);
    setApiKey("");
  };

  const loadModels = async () => {
    setSettingsError("");
    const response = await studioApiFetch("/api/agent/models");
    const payload: unknown = await response.json().catch(() => null);
    if (!response.ok || !isRecord(payload) || !Array.isArray(payload.models)) {
      const message =
        isRecord(payload) && typeof payload.error === "string"
          ? payload.error
          : "Could not load models. Type a model id instead.";
      setSettingsError(message);
      return;
    }
    setModels(payload.models.filter((model): model is string => typeof model === "string"));
  };

  return {
    settings,
    setSettings,
    apiKey,
    setApiKey,
    models,
    settingsError,
    saveSettings,
    loadModels,
  };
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
  const settingsApi = useAgentSettings();
  const chat = useAgentConversation(reloadPreview);
  return (
    <div className="flex h-full flex-col gap-2 overflow-hidden p-3 text-[11px] text-neutral-300">
      <div className="flex items-start justify-between gap-2">
        <div className="flex min-w-0 flex-col gap-1">
          <p className="text-neutral-500">
            Edits this project. The browser agent keeps the same studio tools.
          </p>
          {settingsApi.settings.hasKey ? null : (
            <p className="text-neutral-500">Open settings to add an API key.</p>
          )}
        </div>
        <Popover
          side="bottom"
          align="end"
          aria-label="Agent settings"
          className="w-64"
          trigger={
            <button
              type="button"
              className="rounded p-1 hover:bg-white/10"
              aria-label="Agent settings"
            >
              <Settings size={14} />
            </button>
          }
        >
          <AgentSettingsForm
            settings={settingsApi.settings}
            models={settingsApi.models}
            apiKey={settingsApi.apiKey}
            error={settingsApi.settingsError}
            onProvider={(provider) =>
              settingsApi.setSettings((current) => ({ ...current, provider }))
            }
            onBaseUrl={(baseUrl) => settingsApi.setSettings((current) => ({ ...current, baseUrl }))}
            onModel={(model) => settingsApi.setSettings((current) => ({ ...current, model }))}
            onApiKey={settingsApi.setApiKey}
            onSave={() => void settingsApi.saveSettings()}
            onLoadModels={() => void settingsApi.loadModels()}
          />
        </Popover>
      </div>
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
