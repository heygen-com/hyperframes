import { terminalText } from "@hyperframes/core/terminal-text";

const PLAIN = /^[\p{L}\p{M}\p{N}_./@:+,=-]+$/u;
const PLAIN_WINDOWS_WORD_WITHOUT_BACKSLASH_COMMA_OR_SPLAT = /^(?!@)[\p{L}\p{M}\p{N}_./@:+=-]+$/u;
const SPECIAL_IN_DOUBLE_QUOTES = /["$`\\!]/;
const SPECIAL_IN_POWERSHELL_OR_BASH_DOUBLE_QUOTES = /["$`!\u201C-\u201E\p{Cc}]/u;
const CMD_VARIABLE = /%[^%]+%/;
const TRAILING_BACKSLASHES = /\\+$/;

/** `text` as one word of a pasteable command, or null when no word a terminal shows would be typed back as `text`; on Windows literal in PowerShell, cmd.exe and Git Bash alike. */
export function shellArg(
  text: string,
  platform: NodeJS.Platform = process.platform,
): string | null {
  if (/\p{Cc}/u.test(text) || terminalText(text) !== text) return null;
  if (platform === "win32") return windowsShellArg(text);
  if (PLAIN.test(text)) return text;
  if (!SPECIAL_IN_DOUBLE_QUOTES.test(text)) return `"${text}"`;
  return `'${text.replaceAll("'", "'\\''")}'`;
}

function windowsShellArg(text: string): string | null {
  if (PLAIN_WINDOWS_WORD_WITHOUT_BACKSLASH_COMMA_OR_SPLAT.test(text)) return text;
  if (SPECIAL_IN_POWERSHELL_OR_BASH_DOUBLE_QUOTES.test(text) || CMD_VARIABLE.test(text))
    return null;
  return `"${text.replace(TRAILING_BACKSLASHES, "$&$&")}"`;
}

/** `path` as shellArg writes it, with `./` before a leading dash so no command takes it for an option. */
export function pathArg(path: string, platform?: NodeJS.Platform): string | null {
  return shellArg(path.startsWith("-") ? `./${path}` : path, platform);
}

/** A name or id as one word of a pasteable command, or `placeholder` when it cannot be typed or reads as an option. */
export function wordArg(text: string, placeholder: string, platform?: NodeJS.Platform): string {
  return (text.startsWith("-") ? null : shellArg(text, platform)) ?? placeholder;
}
