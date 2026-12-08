import { useState, type ReactNode } from "react";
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
    ? `Selected: ${selected.name}`
    : `${models.length} models from this connector. Free models are listed first.`;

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
        <ModelBand label="Free" models={free} selected={model} onModelCommit={onModelCommit} />
        <ModelBand
          label="Other"
          models={rest}
          selected={model}
          onModelCommit={onModelCommit}
          showLabel={free.length > 0}
        />
        {filtered.length === 0 ? (
          <p className="px-2.5 py-2 text-step-11 text-text-3">No models match.</p>
        ) : null}
      </div>
    </SettingsField>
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
