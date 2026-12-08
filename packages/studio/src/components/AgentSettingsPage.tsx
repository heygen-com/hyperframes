import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { studioApiFetch } from "../utils/studioApiFetch";
import { Button } from "./ui";

type ProviderId = "openrouter" | "nvidia" | "custom";

interface PublicSettings {
  provider: ProviderId;
  model: string;
  baseUrl: string;
  hasKey: boolean;
}

const PROVIDERS: Array<{ id: ProviderId; label: string }> = [
  { id: "openrouter", label: "OpenRouter" },
  { id: "nvidia", label: "NVIDIA" },
  { id: "custom", label: "OpenAI-compatible" },
];

const headerButtonClass =
  "h-7 px-2.5 rounded-md text-[11px] font-medium text-neutral-400 hover:text-neutral-200 hover:bg-neutral-800 transition-colors";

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

interface ModelChoice {
  id: string;
  name: string;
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
}: {
  settings: PublicSettings;
  models: ModelChoice[];
  apiKey: string;
  error: string;
  onProvider: (provider: ProviderId) => void;
  onBaseUrl: (baseUrl: string) => void;
  onModel: (model: string) => void;
  onApiKey: (apiKey: string) => void;
  onSave: () => void;
}) {
  return (
    <div className="flex max-w-sm flex-col gap-3 text-step-12 text-text-1">
      <label className="flex flex-col gap-1">
        Provider
        <select
          className="rounded border border-border-strong bg-bg-2 px-2 py-1"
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
            className="rounded border border-border-strong bg-bg-2 px-2 py-1"
            value={settings.baseUrl}
            placeholder="https://api.example.com/v1"
            onChange={(event) => onBaseUrl(event.target.value)}
          />
        </label>
      ) : null}
      <ModelField model={settings.model} models={models} onModel={onModel} />
      <label className="flex flex-col gap-1">
        API key
        <input
          className="rounded border border-border-strong bg-bg-2 px-2 py-1"
          type="password"
          value={apiKey}
          placeholder={settings.hasKey ? "Saved on this machine" : "Paste a key"}
          autoComplete="off"
          onChange={(event) => onApiKey(event.target.value)}
        />
      </label>
      <div className="flex gap-2">
        <Button type="button" variant="primary" onClick={onSave}>
          Save
        </Button>
      </div>
      {error ? <p className="text-red-500">{error}</p> : null}
    </div>
  );
}

function ModelField({
  model,
  models,
  onModel,
}: {
  model: string;
  models: ModelChoice[];
  onModel: (model: string) => void;
}) {
  const known = models.some((choice) => choice.id === model);
  if (models.length === 0) {
    return (
      <label className="flex flex-col gap-1">
        Model
        <input
          className="rounded border border-border-strong bg-bg-2 px-2 py-1"
          value={model}
          placeholder="Choose a model"
          onChange={(event) => onModel(event.target.value)}
        />
      </label>
    );
  }
  return (
    <label className="flex flex-col gap-1">
      Model
      <select
        className="rounded border border-border-strong bg-bg-2 px-2 py-1"
        value={model}
        onChange={(event) => onModel(event.target.value)}
      >
        <option value="">Choose a model</option>
        {model && !known ? <option value={model}>{model}</option> : null}
        {models.map((choice) => (
          <option key={choice.id} value={choice.id}>
            {choice.name}
          </option>
        ))}
      </select>
    </label>
  );
}

function readModelChoices(payload: unknown): ModelChoice[] | null {
  if (!isRecord(payload) || !Array.isArray(payload.models)) return null;
  const models: ModelChoice[] = [];
  for (const item of payload.models) {
    if (!isRecord(item) || typeof item.id !== "string" || item.id === "") continue;
    models.push({
      id: item.id,
      name: typeof item.name === "string" && item.name !== "" ? item.name : item.id,
    });
  }
  return models;
}

function useAgentSettings() {
  const [settings, setSettings] = useState<PublicSettings>({
    provider: "openrouter",
    model: "",
    baseUrl: "",
    hasKey: false,
  });
  const [apiKey, setApiKey] = useState("");
  const [models, setModels] = useState<ModelChoice[]>([]);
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

  const loadModels = async (signal?: AbortSignal) => {
    const response = await studioApiFetch("/api/agent/models", { signal });
    const payload: unknown = await response.json().catch(() => null);
    const choices = readModelChoices(payload);
    if (!response.ok || !choices) {
      const message =
        isRecord(payload) && typeof payload.error === "string"
          ? payload.error
          : "Could not load models. Type a model id instead.";
      setSettingsError(message);
      return;
    }
    setModels(choices);
  };

  useEffect(() => {
    if (settings.provider !== "openrouter" && !settings.hasKey) return;
    if (settings.provider === "custom" && settings.baseUrl.trim() === "") return;
    const controller = new AbortController();
    void loadModels(controller.signal).catch(() => undefined);
    return () => controller.abort();
  }, [settings.provider, settings.hasKey, settings.baseUrl]);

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

function SettingsPage({ onClose }: { onClose: () => void }) {
  const settingsApi = useAgentSettings();
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose]);

  return (
    <div className="fixed inset-0 z-200 flex flex-col bg-bg-0 text-text-1">
      <div className="flex h-10 shrink-0 items-center justify-between border-b border-border-strong px-3">
        <h1 className="text-step-13 font-medium">Settings</h1>
        <Button type="button" variant="ghost" onClick={onClose}>
          Close
        </Button>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto p-6">
        <p className="mb-4 max-w-sm text-step-12 text-text-3">
          The Agent chat uses this provider. The key stays on this machine.
        </p>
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
        />
      </div>
    </div>
  );
}

/** Header control. Opens the settings page beside Share; the chat has no settings of its own. */
export function AgentSettingsButton() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" className={headerButtonClass} onClick={() => setOpen(true)}>
        Settings
      </button>
      {open ? createPortal(<SettingsPage onClose={() => setOpen(false)} />, document.body) : null}
    </>
  );
}
