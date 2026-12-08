import { useEffect, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { X } from "@phosphor-icons/react";
import { studioApiFetch } from "../utils/studioApiFetch";
import { Button, IconButton, Select, cn, fieldBase, fieldText } from "./ui";
import type { SelectOption } from "./ui";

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

const PROVIDER_OPTIONS: SelectOption[] = PROVIDERS.map((provider) => ({
  value: provider.id,
  label: provider.label,
}));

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

function payloadError(payload: unknown, fallback: string): string {
  if (isRecord(payload) && typeof payload.error === "string") return payload.error;
  return fallback;
}

interface ModelChoice {
  id: string;
  name: string;
}

function providerLabel(provider: ProviderId): string {
  return PROVIDERS.find((item) => item.id === provider)?.label ?? provider;
}

function filterModels(models: ModelChoice[], query: string): ModelChoice[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return models;
  return models.filter(
    (choice) =>
      choice.name.toLowerCase().includes(needle) || choice.id.toLowerCase().includes(needle),
  );
}

/** OpenRouter's catalog is hundreds of rows; a plain Select cannot scroll or search that list. */
function ModelPicker({
  models,
  model,
  onModelCommit,
}: {
  models: ModelChoice[];
  model: string;
  onModelCommit: (model: string) => void;
}) {
  const [query, setQuery] = useState("");
  const filtered = filterModels(models, query);
  const selected = models.find((choice) => choice.id === model);
  const hint = selected
    ? `Selected: ${selected.name}`
    : `${models.length} models. Type a name or id to filter.`;

  return (
    <SettingsField label="Model" hint={hint} htmlFor="agent-settings-model-search">
      <BoxedTextInput
        id="agent-settings-model-search"
        value={query}
        placeholder="Search models"
        spellCheck={false}
        onChange={setQuery}
      />
      <div
        role="listbox"
        aria-label="Models"
        className="mt-1.5 max-h-56 overflow-y-auto rounded-md border border-border-input bg-surface"
      >
        {filtered.map((choice) => {
          const active = choice.id === model;
          return (
            <button
              key={choice.id}
              type="button"
              role="option"
              aria-selected={active}
              className={cn(
                "flex w-full flex-col items-start gap-0.5 px-2.5 py-1.5 text-left",
                "text-step-11 text-text-2 outline-hidden",
                "hover:bg-hover hover:text-text-0",
                "focus-visible:bg-hover focus-visible:text-text-0",
                active && "bg-hover text-text-0",
              )}
              onClick={() => onModelCommit(choice.id)}
            >
              <span className="w-full truncate font-medium">{choice.name}</span>
              <span className="w-full truncate text-step-10 text-text-4">{choice.id}</span>
            </button>
          );
        })}
        {filtered.length === 0 ? (
          <p className="px-2.5 py-2 text-step-11 text-text-3">No models match.</p>
        ) : null}
      </div>
    </SettingsField>
  );
}

function SettingsField({
  label,
  hint,
  htmlFor,
  children,
}: {
  label: string;
  hint?: string;
  htmlFor?: string;
  children: ReactNode;
}) {
  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex flex-col gap-0.5">
        <label htmlFor={htmlFor} className="text-step-11 font-medium text-text-2">
          {label}
        </label>
        {hint ? <p className="text-step-10 text-text-4">{hint}</p> : null}
      </div>
      {children}
    </div>
  );
}

function BoxedTextInput({
  id,
  value,
  placeholder,
  type = "text",
  spellCheck,
  onChange,
}: {
  id: string;
  value: string;
  placeholder: string;
  type?: "text" | "password";
  spellCheck?: boolean;
  onChange: (value: string) => void;
}) {
  return (
    <div className={fieldBase}>
      <input
        id={id}
        className={fieldText}
        type={type}
        value={value}
        placeholder={placeholder}
        autoComplete="off"
        spellCheck={spellCheck}
        onChange={(event) => onChange(event.target.value)}
      />
    </div>
  );
}

function KeyAcceptedBanner({ provider }: { provider: ProviderId }) {
  return (
    <div className="flex items-center gap-2 rounded-lg border border-border bg-bg-1 px-3 py-2 text-step-11 text-text-2">
      <span className="size-1.5 shrink-0 rounded-full bg-accent" aria-hidden="true" />
      Key accepted for {providerLabel(provider)}.
    </div>
  );
}

function ModelGate({
  hasKey,
  models,
  modelsLoading,
  model,
  onModelChange,
  onModelCommit,
}: {
  hasKey: boolean;
  models: ModelChoice[] | null;
  modelsLoading: boolean;
  model: string;
  onModelChange: (model: string) => void;
  onModelCommit: (model: string) => void;
}) {
  if (models && models.length > 0) {
    return <ModelPicker models={models} model={model} onModelCommit={onModelCommit} />;
  }
  // An empty catalog still means the key was accepted; keep a typed id so chat can run.
  if (models) {
    return (
      <SettingsField
        label="Model"
        hint="This provider returned no list. Type a model id, then Save."
        htmlFor="agent-settings-model"
      >
        <BoxedTextInput
          id="agent-settings-model"
          value={model}
          placeholder="provider/model-id"
          spellCheck={false}
          onChange={onModelChange}
        />
      </SettingsField>
    );
  }
  if (modelsLoading) {
    return <p className="text-step-11 text-text-3">Checking the key and loading models…</p>;
  }
  if (!hasKey) {
    return <p className="text-step-11 text-text-3">Save a valid key to unlock the model menu.</p>;
  }
  return null;
}

function SettingsError({ error }: { error: string }) {
  if (!error) return null;
  return (
    <p
      role="alert"
      className="rounded-lg border border-danger-ink/30 bg-danger/10 px-3 py-2 text-step-11 text-danger-ink"
    >
      {error}
    </p>
  );
}

interface AgentSettingsFormProps {
  settings: PublicSettings;
  models: ModelChoice[] | null;
  modelsLoading: boolean;
  apiKey: string;
  error: string;
  saving: boolean;
  savedNotice: string;
  onProvider: (provider: ProviderId) => void;
  onBaseUrl: (baseUrl: string) => void;
  onModelChange: (model: string) => void;
  onModelCommit: (model: string) => void;
  onApiKey: (apiKey: string) => void;
  onSave: () => void;
}

function AgentSettingsForm({
  settings,
  models,
  modelsLoading,
  apiKey,
  error,
  saving,
  savedNotice,
  onProvider,
  onBaseUrl,
  onModelChange,
  onModelCommit,
  onApiKey,
  onSave,
}: AgentSettingsFormProps) {
  const keyHint = settings.hasKey
    ? "A key is saved on this machine. Paste another to replace it."
    : "Stays on this machine. Never sent to the browser after Save.";

  return (
    <div className="flex flex-col gap-5">
      <SettingsField label="Provider" hint="Where the Agent chat sends requests.">
        <Select
          label="Provider"
          value={settings.provider}
          options={PROVIDER_OPTIONS}
          onCommit={(next) => {
            if (isProvider(next)) onProvider(next);
          }}
        />
      </SettingsField>

      {settings.provider === "custom" ? (
        <SettingsField
          label="Base URL"
          hint="Public HTTPS OpenAI-compatible endpoint, ending in /v1."
          htmlFor="agent-settings-base-url"
        >
          <BoxedTextInput
            id="agent-settings-base-url"
            value={settings.baseUrl}
            placeholder="https://api.example.com/v1"
            spellCheck={false}
            onChange={onBaseUrl}
          />
        </SettingsField>
      ) : null}

      <SettingsField label="API key" hint={keyHint} htmlFor="agent-settings-api-key">
        <BoxedTextInput
          id="agent-settings-api-key"
          type="password"
          value={apiKey}
          placeholder={settings.hasKey ? "••••••••••••" : "Paste a key"}
          onChange={onApiKey}
        />
      </SettingsField>

      {settings.hasKey ? <KeyAcceptedBanner provider={settings.provider} /> : null}

      <ModelGate
        hasKey={settings.hasKey}
        models={models}
        modelsLoading={modelsLoading}
        model={settings.model}
        onModelChange={onModelChange}
        onModelCommit={onModelCommit}
      />

      <div className="flex flex-wrap items-center gap-2 pt-1">
        <Button type="button" variant="primary" loading={saving} onClick={onSave}>
          Save
        </Button>
        {savedNotice ? <p className="text-step-11 text-text-3">{savedNotice}</p> : null}
      </div>

      <SettingsError error={error} />
    </div>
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

async function putAgentSettings(
  body: Record<string, string>,
): Promise<{ ok: true; settings: PublicSettings } | { ok: false; error: string }> {
  const response = await studioApiFetch("/api/agent/settings", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const payload: unknown = await response.json().catch(() => null);
  const loaded = readSettings(payload);
  if (!response.ok || !loaded) {
    return { ok: false, error: payloadError(payload, "Could not save.") };
  }
  return { ok: true, settings: loaded };
}

function settingsBody(
  settings: PublicSettings,
  next: Partial<PublicSettings> | undefined,
  apiKey: string,
): { body: Record<string, string>; replacedKey: boolean } {
  const trimmed = apiKey.trim();
  const body: Record<string, string> = {
    provider: next?.provider ?? settings.provider,
    model: next?.model ?? settings.model,
    baseUrl: next?.baseUrl ?? settings.baseUrl,
  };
  if (trimmed) body.apiKey = trimmed;
  return { body, replacedKey: trimmed !== "" };
}

async function fetchModelChoices(
  signal?: AbortSignal,
): Promise<{ ok: true; models: ModelChoice[] } | { ok: false; error: string }> {
  const response = await studioApiFetch("/api/agent/models", { signal });
  const payload: unknown = await response.json().catch(() => null);
  const choices = readModelChoices(payload);
  if (!response.ok || !choices) {
    return { ok: false, error: payloadError(payload, "Could not load models.") };
  }
  return { ok: true, models: choices };
}

function useAgentSettings() {
  const [settings, setSettings] = useState<PublicSettings>({
    provider: "openrouter",
    model: "",
    baseUrl: "",
    hasKey: false,
  });
  const [apiKey, setApiKey] = useState("");
  const [models, setModels] = useState<ModelChoice[] | null>(null);
  const [modelsLoading, setModelsLoading] = useState(false);
  const [settingsError, setSettingsError] = useState("");
  const [saving, setSaving] = useState(false);
  const [savedNotice, setSavedNotice] = useState("");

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

  useEffect(() => {
    if (!savedNotice) return;
    const timer = window.setTimeout(() => setSavedNotice(""), 2400);
    return () => window.clearTimeout(timer);
  }, [savedNotice]);

  const loadModels = async (signal?: AbortSignal) => {
    setModelsLoading(true);
    try {
      const result = await fetchModelChoices(signal);
      if (!result.ok) {
        setModels(null);
        setSettingsError(result.error);
        return;
      }
      setModels(result.models);
      setSettingsError("");
    } finally {
      if (!signal?.aborted) setModelsLoading(false);
    }
  };

  const saveSettings = async (next?: Partial<PublicSettings>) => {
    setSaving(true);
    setSettingsError("");
    setSavedNotice("");
    const { body, replacedKey } = settingsBody(settings, next, apiKey);
    try {
      const result = await putAgentSettings(body);
      if (!result.ok) {
        if (replacedKey) setModels(null);
        setSettingsError(result.error);
        return;
      }
      setSettings(result.settings);
      setApiKey("");
      setSavedNotice("Saved.");
      // A new key must be revalidated; a model-only save keeps the open list.
      if (!result.settings.hasKey) setModels(null);
      else if (replacedKey) await loadModels();
    } finally {
      setSaving(false);
    }
  };

  useEffect(() => {
    if (!settings.hasKey) {
      setModels(null);
      setModelsLoading(false);
      return;
    }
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
    modelsLoading,
    settingsError,
    saving,
    savedNotice,
    saveSettings,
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
    <div
      className="fixed inset-0 z-200 flex flex-col bg-bg-0 text-text-1"
      role="dialog"
      aria-modal="true"
      aria-labelledby="agent-settings-title"
    >
      <div className="flex h-10 shrink-0 items-center justify-between border-b border-border-strong bg-surface px-3">
        <h1 id="agent-settings-title" className="text-step-13 font-medium text-text-0">
          Settings
        </h1>
        <IconButton
          type="button"
          variant="ghost"
          size="sm"
          aria-label="Close"
          icon={<X size={14} weight="bold" />}
          onClick={onClose}
        />
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto flex w-full max-w-lg flex-col gap-6 px-6 py-10">
          <div className="flex flex-col gap-1.5">
            <h2 className="text-step-16 font-medium text-text-0">Agent</h2>
            <p className="text-step-12 text-text-3">
              Choose the provider the chat uses. The API key stays on this machine and is never
              returned to the page.
            </p>
          </div>
          <div className="rounded-xl border border-border bg-surface p-5 shadow-menu">
            <AgentSettingsForm
              settings={settingsApi.settings}
              models={settingsApi.models}
              modelsLoading={settingsApi.modelsLoading}
              apiKey={settingsApi.apiKey}
              error={settingsApi.settingsError}
              saving={settingsApi.saving}
              savedNotice={settingsApi.savedNotice}
              onProvider={(provider) =>
                settingsApi.setSettings((current) => ({ ...current, provider }))
              }
              onBaseUrl={(baseUrl) =>
                settingsApi.setSettings((current) => ({ ...current, baseUrl }))
              }
              onModelChange={(model) =>
                settingsApi.setSettings((current) => ({ ...current, model }))
              }
              onModelCommit={(model) => {
                settingsApi.setSettings((current) => ({ ...current, model }));
                if (settingsApi.settings.hasKey) void settingsApi.saveSettings({ model });
              }}
              onApiKey={settingsApi.setApiKey}
              onSave={() => void settingsApi.saveSettings()}
            />
          </div>
        </div>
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
