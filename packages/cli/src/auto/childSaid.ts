/**
 * What a failed child CLI said, in one line. A `--json` child answers `{"ok": false, "error": ...}` on stdout; a child that
 * crashed prints a stack, often with an object dump, whose last line is a bare `}`. So: the JSON error first, then the
 * last error line of stderr, then its last line with words in it, then stdout's.
 */
const ERROR_LINE = /^(?:[A-Z][A-Za-z]*)?Error(?: \[[A-Z0-9_]+\])?:\s*\S/;
const WORDS = /[A-Za-z0-9]/;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function jsonError(stdout: string): string | null {
  const text = stdout.trim();
  if (!text.startsWith("{")) return null;
  try {
    const answer: unknown = JSON.parse(text);
    if (!isRecord(answer) || answer.ok !== false) return null;
    const error = answer.error;
    if (typeof error === "string") return error.trim() || null;
    if (isRecord(error) && typeof error.message === "string") return error.message.trim() || null;
    return null;
  } catch {
    return null;
  }
}

const linesOf = (text: string) =>
  text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => WORDS.test(line));

export function childSaid(stdout: string, stderr: string): string | null {
  const fromJson = jsonError(stdout);
  if (fromJson) return fromJson;
  const errLines = linesOf(stderr);
  const errorLine = errLines.filter((line) => ERROR_LINE.test(line)).at(-1);
  return errorLine ?? errLines.at(-1) ?? linesOf(stdout).at(-1) ?? null;
}

/** The end of a child's stderr, for the log: at most `lines` lines and `chars` characters. */
export function stderrTail(stderr: string, lines = 20, chars = 2000): string {
  return stderr.trimEnd().split("\n").slice(-lines).join("\n").slice(-chars);
}
