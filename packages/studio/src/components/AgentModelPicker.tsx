import { useState, type ReactNode } from "react";
import { Check } from "@phosphor-icons/react";
import { cn, fieldBase, fieldText } from "./ui";

export interface ModelChoice {
  id: string;
  name: string;
  free: boolean;
}

function filterModels(models: ModelChoice[], query: string): ModelChoice[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return models;
  return models.filter(
    (choice) =>
      choice.name.toLowerCase().includes(needle) || choice.id.toLowerCase().includes(needle),
  );
}

/** The connector catalog can be hundreds of rows; free models stay at the top of the capped list. */
export function ModelPicker({
  models,
  model,
  onModelCommit,
}: {
  models: ModelChoice[];
  model: string;
  onModelCommit: (model: string) => void;
}) {
  const [query, setQuery] = useState("");
  const listed =
    model !== "" && !models.some((choice) => choice.id === model)
      ? [{ id: model, name: model, free: false }, ...models]
      : models;
  const filtered = filterModels(listed, query);
  const free = filtered.filter((choice) => choice.free);
  const rest = filtered.filter((choice) => !choice.free);
  const selected = listed.find((choice) => choice.id === model);
  const hint = selected
    ? "Search filters the catalog. The row above is the model the chat uses."
    : `${models.length} models from this connector. Free models are listed first.`;

  const choose = (id: string) => {
    setQuery("");
    onModelCommit(id);
  };

  return (
    <SettingsField label="Model" hint={hint} htmlFor="agent-settings-model-search">
      {selected ? <SelectedModel choice={selected} /> : null}
      <BoxedTextInput
        id="agent-settings-model-search"
        value={query}
        placeholder="Search by name or id"
        spellCheck={false}
        onChange={setQuery}
      />
      <div
        role="listbox"
        aria-label="Models"
        className="mt-1.5 max-h-72 overflow-y-auto rounded-md border border-border-input bg-bg-0"
      >
        <ModelBand
          label={`Free · ${free.length}`}
          models={free}
          selected={model}
          onModelCommit={choose}
        />
        <ModelBand
          label={`Other · ${rest.length}`}
          models={rest}
          selected={model}
          onModelCommit={choose}
          showLabel={free.length > 0}
        />
        {filtered.length === 0 ? (
          <p className="px-2.5 py-2 text-step-11 text-text-3">No models match.</p>
        ) : null}
      </div>
    </SettingsField>
  );
}

function SelectedModel({ choice }: { choice: ModelChoice }) {
  return (
    <div className="mb-2 flex items-center gap-2 rounded-md border border-accent bg-hover px-2.5 py-2">
      <Check size={14} weight="bold" className="shrink-0 text-accent" aria-hidden="true" />
      <span className="min-w-0">
        <span className="block truncate text-step-12 font-medium text-text-0">{choice.name}</span>
        <span className="block truncate text-step-10 text-text-3">{choice.id}</span>
      </span>
    </div>
  );
}

function ModelBand({
  label,
  models,
  selected,
  onModelCommit,
  showLabel = true,
}: {
  label: string;
  models: ModelChoice[];
  selected: string;
  onModelCommit: (model: string) => void;
  showLabel?: boolean;
}) {
  if (models.length === 0) return null;
  return (
    <>
      {showLabel ? (
        <p className="sticky top-0 bg-surface px-2.5 py-1 text-step-10 font-medium text-text-4">
          {label}
        </p>
      ) : null}
      {models.map((choice) => {
        const active = choice.id === selected;
        return (
          <button
            key={choice.id}
            type="button"
            role="option"
            aria-selected={active}
            className={cn(
              "flex w-full items-center gap-2 px-2.5 py-1.5 text-left",
              "text-step-11 text-text-2 outline-hidden",
              "hover:bg-hover hover:text-text-0",
              "focus-visible:bg-hover focus-visible:text-text-0",
              active && "border-l-2 border-accent bg-hover text-text-0",
            )}
            onClick={() => onModelCommit(choice.id)}
          >
            <span className="min-w-0 flex-1">
              <span className="block w-full truncate font-medium">{choice.name}</span>
              <span className="block w-full truncate text-step-10 text-text-4">{choice.id}</span>
            </span>
            {active ? (
              <Check size={12} weight="bold" className="shrink-0 text-accent" aria-hidden="true" />
            ) : null}
          </button>
        );
      })}
    </>
  );
}

export function SettingsField({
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

export function BoxedTextInput({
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
