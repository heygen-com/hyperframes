import { createHash } from "node:crypto";
import { tokenizer } from "acorn";

const VLQ_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

function encodeVlq(value: number): string {
  let vlq = value < 0 ? (-value << 1) | 1 : value << 1;
  let encoded = "";
  do {
    let digit = vlq & 31;
    vlq >>>= 5;
    if (vlq > 0) digit |= 32;
    encoded += VLQ_CHARS[digit]!;
  } while (vlq > 0);
  return encoded;
}

interface TokenPosition {
  line: number;
  col: number;
}

// Identity v3 source map: space-filling comments keeps every token at its original (line, col).
function buildIdentityTokenSourceMap(source: string, tokens: TokenPosition[]): string {
  const lines: string[][] = [];
  let prevOrigLine = 0;
  let prevOrigCol = 0;
  for (const { line, col } of tokens) {
    const lineIndex = line - 1;
    while (lines.length <= lineIndex) lines.push([]);
    const row = lines[lineIndex]!;
    const prevGenCol = row.length === 0 ? 0 : prevOrigCol;
    row.push(
      encodeVlq(col - prevGenCol) +
        "A" +
        encodeVlq(lineIndex - prevOrigLine) +
        encodeVlq(col - prevOrigCol),
    );
    prevOrigLine = lineIndex;
    prevOrigCol = col;
  }
  return JSON.stringify({
    version: 3,
    sources: ["hf-authored-bundle.js"],
    sourcesContent: [source],
    mappings: lines.map((row) => row.join(",")).join(";"),
    names: [],
  });
}

function replaceCommentSpansWithSpaces(source: string, comments: [number, number][]): string {
  if (comments.length === 0) return source.trimEnd();
  let out = "";
  let cursor = 0;
  for (const [start, end] of comments) {
    out += source.slice(cursor, start);
    out += source.slice(start, end).replace(/[^\r\n\u2028\u2029]/g, " ");
    cursor = end;
  }
  out += source.slice(cursor);
  return out.trimEnd();
}

export interface StrippedScriptProvenance {
  input: string;
  output: string;
  sourceMap: string;
  sourceURL: string;
}

const TOKENIZER_OPTIONS = {
  ecmaVersion: "latest" as const,
  sourceType: "script" as const,
  allowHashBang: true,
  allowReturnOutsideFunction: true,
  allowAwaitOutsideFunction: true,
  allowImportExportEverywhere: true,
};

function lastLineStartIndex(source: string): number {
  for (let i = source.length - 1; i >= 0; i--) {
    const code = source.charCodeAt(i);
    if (code === 10 || code === 13 || code === 0x2028 || code === 0x2029) {
      return i + 1;
    }
  }
  return 0;
}

/**
 * Whether `source` ends with an unterminated single-line comment (so appending `;`
 * on the same line would be swallowed by the comment).
 */
export function endsWithLineComment(source: string): boolean {
  if (!source) return false;
  const lineStart = lastLineStartIndex(source);
  if (
    source.indexOf("//", lineStart) === -1 &&
    source.indexOf("<!--", lineStart) === -1 &&
    source.indexOf("-->", lineStart) === -1 &&
    !(lineStart === 0 && source.startsWith("#!"))
  ) {
    return false;
  }
  let lastLineCommentEnd = -1;
  try {
    const stream = tokenizer(source, {
      ...TOKENIZER_OPTIONS,
      onComment: (block, _text, _start, end) => {
        if (!block) lastLineCommentEnd = end;
      },
    });
    for (const _token of stream) {
      // Drain tokenizer so trailing comments are reported.
    }
    return lastLineCommentEnd === source.length;
  } catch {
    return /\/\/[^\r\n\u2028\u2029]*$/.test(source);
  }
}

// Replace comments with same-length spaces (keeping line breaks) in-process via acorn's tokenizer.
export function stripJsCommentsInProcess(
  source: string,
  provenance?: (script: StrippedScriptProvenance) => void,
): string {
  if (!source) return source;
  if (
    !provenance &&
    !source.includes("//") &&
    !source.includes("/*") &&
    !source.includes("<!--") &&
    !source.includes("-->") &&
    !source.startsWith("#!")
  ) {
    return source.trimEnd();
  }
  const comments: [number, number][] = [];
  const tokens: TokenPosition[] = [];
  try {
    const stream = tokenizer(source, {
      ...TOKENIZER_OPTIONS,
      locations: Boolean(provenance),
      onComment: (_block, _text, start, end) => {
        comments.push([start, end]);
      },
    });
    for (const token of stream) {
      if (provenance && token.loc) {
        tokens.push({ line: token.loc.start.line, col: token.loc.start.column });
      }
    }
  } catch {
    return source;
  }
  const output = replaceCommentSpansWithSpaces(source, comments);
  if (provenance) {
    const sourceURL = `hf-inspect-${createHash("sha256").update(source).digest("hex")}.js`;
    const sourceMap = buildIdentityTokenSourceMap(source, tokens);
    provenance({ input: source, output, sourceMap, sourceURL });
    return `${output}\n//# sourceURL=${sourceURL}`;
  }
  return output;
}
