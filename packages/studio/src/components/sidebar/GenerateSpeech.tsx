import { useState } from "react";
import { useFileManagerContextOptional } from "../../contexts/FileManagerContext";
import { studioApiFetch } from "../../utils/studioApiFetch";
import { buildProjectApiPath } from "../../utils/projectRouting";

export function GenerateSpeech({ projectId }: { projectId: string }) {
  const files = useFileManagerContextOptional();
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  if (!files) return null;

  async function generate() {
    if (!text.trim() || !files) return;
    setBusy(true);
    setMessage("");
    try {
      const response = await studioApiFetch(buildProjectApiPath(projectId, "/tts"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text }),
      });
      if (!response.ok) {
        const data = await response.json().catch(() => null);
        throw new Error(data?.error || `Speech generation failed (${response.status})`);
      }
      const audio = await response.blob();
      if (files.projectIdRef.current !== projectId)
        throw new Error("Project changed; speech was not added.");
      const added = await files.uploadProjectFiles(
        [new File([audio], `speech-${crypto.randomUUID()}.wav`, { type: "audio/wav" })],
        "assets",
      );
      if (!added.length) throw new Error("Could not add speech to project assets.");
      setMessage(`Added ${added[0]}`);
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Speech generation failed");
    } finally {
      setBusy(false);
    }
  }

  return (
    <details className="mb-2 text-[11px] text-panel-text-3">
      <summary className="cursor-pointer">Generate speech</summary>
      <label className="block mt-2">
        Text to speak
        <textarea
          className="w-full mt-1 rounded bg-panel-input p-2 text-panel-text-1"
          rows={3}
          value={text}
          onChange={(e) => setText(e.target.value)}
          disabled={busy}
        />
      </label>
      <button
        type="button"
        className="rounded bg-panel-input px-3 py-1 disabled:opacity-60"
        disabled={busy || !text.trim()}
        onClick={() => void generate()}
      >
        {busy ? "Generating…" : "Generate and add"}
      </button>
      {message && (
        <p role="status" className="mt-1 break-words">
          {message}
        </p>
      )}
    </details>
  );
}
