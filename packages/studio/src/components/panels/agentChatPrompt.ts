const TEXT_ATTACH = /\.(html?|css|json|js|mjs|md|txt)$/i;
const BYTE_UNITS = ["B", "KB", "MB", "GB"] as const;
const ATTACH_MAX_BYTES = 100_000;
const ATTACH_MAX_CHARS = 80_000;
const PROMPT_MAX_CHARS = 100_000;

export const AGENT_PLACEHOLDERS = [
  "Ask for an edit",
  "Rewrite the title card",
  "Add a fade-in on the headline",
  "Make a 6-second intro",
  "Change the background color",
  "Animate the logo in",
] as const;

export function formatBytes(bytes: number): string {
  if (bytes <= 0) return "0 B";
  const exp = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), BYTE_UNITS.length - 1);
  const value = bytes / 1024 ** exp;
  const digits = exp === 0 || value >= 10 ? 0 : 1;
  return `${value.toFixed(digits)} ${BYTE_UNITS[exp]}`;
}

function isTextAttachment(file: File): boolean {
  return file.type.startsWith("text/") || TEXT_ATTACH.test(file.name);
}

export async function attachmentPrompt(files: File[]): Promise<string> {
  const parts: string[] = [];
  for (const file of files) {
    if (!isTextAttachment(file)) {
      parts.push(`Attached file: ${file.name} (${formatBytes(file.size)}).`);
      continue;
    }
    if (file.size > ATTACH_MAX_BYTES) {
      parts.push(
        `Attached ${file.name} (${formatBytes(file.size)}; too large to inline, summarize from the filename).`,
      );
      continue;
    }
    const text = await file.text();
    const body =
      text.length > ATTACH_MAX_CHARS ? `${text.slice(0, ATTACH_MAX_CHARS)}\n[truncated]` : text;
    parts.push(`Attached ${file.name}:\n${body}`);
  }
  return parts.join("\n\n");
}

export function joinPrompt(text: string, attachments: string): string {
  const joined = [text.trim(), attachments.trim()].filter((part) => part.length > 0).join("\n\n");
  if (joined.length <= PROMPT_MAX_CHARS) return joined;
  return `${joined.slice(0, PROMPT_MAX_CHARS)}\n\n[truncated]`;
}
