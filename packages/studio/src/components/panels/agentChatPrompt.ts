const TEXT_ATTACH = /\.(html?|css|json|js|mjs|md|txt)$/i;
const BYTE_UNITS = ["B", "KB", "MB", "GB"] as const;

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
    if (isTextAttachment(file)) {
      parts.push(`Attached ${file.name}:\n${await file.text()}`);
      continue;
    }
    parts.push(`Attached file: ${file.name} (${formatBytes(file.size)}).`);
  }
  return parts.join("\n\n");
}

export function joinPrompt(text: string, attachments: string): string {
  return [text.trim(), attachments.trim()].filter((part) => part.length > 0).join("\n\n");
}
