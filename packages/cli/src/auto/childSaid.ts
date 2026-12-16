/** What a failed child said in one line: its JSON error, else stderr's last error line, else the last line with words. */
const ERROR_LINE = /^(?:[A-Z][A-Za-z]*)?Error(?: \[[A-Z0-9_]+\])?:\s*\S/;
const WORDS = /[A-Za-z0-9]/;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const messageOf = (error: unknown): string | null => {
  const text = isRecord(error) ? error.message : error;
  return typeof text === "string" ? text.trim() || null : null;
};

function jsonError(stdout: string): string | null {
  const start = stdout.search(/^\{/m);
  if (start < 0) return null;
  const text = stdout.slice(start).trim();
  try {
    const answer: unknown = JSON.parse(text);
    return isRecord(answer) && answer.ok === false ? messageOf(answer.error) : null;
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

export function stderrTail(stderr: string, lines = 20, chars = 2000): string {
  return stderr.trimEnd().split("\n").slice(-lines).join("\n").slice(-chars);
}
