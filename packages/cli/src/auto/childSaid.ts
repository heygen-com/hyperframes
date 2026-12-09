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

export const FAILURE_PREFIX = "hyperframes auto: cut-out failed ";
const URL_QUERY = /(https?:\/\/[^\s"'\\?]+)\?[^\s"'\\]*/g;
const REDACTED = "<redacted>";

/** `text` with every given secret and every URL's query string (a presigned upload's signature) replaced. */
export function redacted(text: string, secrets: readonly (string | undefined)[]): string {
  const hidden = secrets.reduce<string>(
    (kept, secret) => (secret && secret.length >= 8 ? kept.split(secret).join(REDACTED) : kept),
    text,
  );
  return hidden.replace(URL_QUERY, `$1?${REDACTED}`);
}

/**
 * One stderr line for the server's log about a failed cut-out child: its id, how it ended, what it said, and the end of
 * its stdout (a `--json` child's whole answer) and stderr, with the round's key and any URL query hidden. One line, so a
 * reader can pick it out of the run's stderr.
 */
export function failureLine(
  id: string,
  stdout: string,
  stderr: string,
  how: string,
  secrets: readonly (string | undefined)[] = [
    process.env.HEYGEN_API_KEY,
    process.env.HYPERFRAMES_API_KEY,
  ],
  chars = 2000,
): string {
  const hide = (text: string) => redacted(text, secrets);
  return (
    FAILURE_PREFIX +
    JSON.stringify({
      id,
      how,
      said: hide(childSaid(stdout, stderr) ?? ""),
      stdout: hide(stdout.trim().slice(-chars)),
      stderr: hide(stderrTail(stderr, 20, chars)),
    })
  );
}
