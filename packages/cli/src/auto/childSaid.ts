/** What a failed child CLI said, in one line. */
const ERROR_LINE = /^(?:[A-Z][A-Za-z]*)?Error(?: \[[A-Z0-9_]+\])?:\s*\S/;
const WORDS = /[A-Za-z0-9]/;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const parsed = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
};

function jsonError(stdout: string): string | null {
  const lines = stdout.split("\n");
  const first = lines.findIndex((line) => line.startsWith("{"));
  const answer = first < 0 ? null : parsed(lines.slice(first).join("\n").trim());
  if (!isRecord(answer) || answer.ok !== false) return null;
  const { error } = answer;
  const message = isRecord(error) ? (error.message ?? error.code) : error;
  return typeof message === "string" ? message.trim() || null : null;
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
