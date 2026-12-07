// What a page can load, call or run beyond what it shows. An edit may change what is shown, never add to this.
import { tokenizer } from "acorn";

const SCRIPT = /<script\b([^>]*)>([\s\S]*?)<\/script\b[^>]*>/gi;
const SOURCE =
  /<(script|i?frame|embed|object|portal)\b[^>]*?\s(?:src|data)\s*=\s*["']?([^"'\s>]+)/gi;

const IN_PAGE: [string, RegExp][] = [
  ["a script element", /<script\b/gi],
  ["a frame or embedded document", /<(?:i?frame|frameset|object|embed|portal)\b/gi],
  ["a link, base, meta or form element", /<(?:link|base|meta|form)\b/gi],
  [
    "an address with a scheme",
    /\b(?:https?|wss?|ftp|file|data|blob):(?!\s|\/\/www\.w3\.org\/)|\b(?:javascript|vbscript)\s*:/gi,
  ],
  [
    "an address on another host",
    /(?:\b(?:src|href|action|formaction|poster|data|srcset|background|ping)\s*=\s*["']?|url\(\s*["']?|@import\s+["']?)\s*(?:\/\/|\\\\)/gi,
  ],
  ["an escaped address", /url\(\s*["']?[^)]*\\/gi],
  ["a character reference in a tag", /<[^>]*&(?:#|colon;|tab;|newline;)[^>]*>/gi],
  ["an @import", /@import\b/gi],
];

const IN_MARKUP: [string, RegExp][] = [["an event-handler attribute", /[\s"'/]on[a-z]+\s*=/gi]];

const IN_CODE: [string, RegExp][] = [
  [
    "a network call",
    /\b(?:fetch|XMLHttpRequest|WebSocket|EventSource|sendBeacon|RTCPeerConnection|Worker|SharedWorker|serviceWorker|importScripts|postMessage)\b|\bopen\s*\(/g,
  ],
  [
    "a dynamic-code call",
    /\b(?:eval|Function|constructor|setTimeout|setInterval|import|require|Reflect|Proxy)\b/g,
  ],
  [
    "new markup or a new address",
    /\b(?:innerHTML|outerHTML|insertAdjacentHTML|createContextualFragment|DOMParser|srcdoc|createElement|createElementNS|setAttribute|setAttributeNS|location)\b|\.(?:write|writeln|src|href|srcset|poster|action|formAction)\b/g,
  ],
  ["a handler set in code", /\.on[a-z]+\s*=/g],
  [
    "a name built from text",
    /\b(?:fromCharCode|fromCodePoint|atob|unescape|decodeURI|decodeURIComponent)\b|\bString\s*\.\s*raw\b|\\u|\\x/g,
  ],
  [
    "a global looked up by name",
    /(?<![.\w$])(?:window|globalThis|self|top|parent|frames)\b(?!\s*:)|\b(?:document|this)\s*(?:\?\.)?\s*\[/g,
  ],
];

const isText = (type: string) => type === "string" || type === "template";

/** The script with strings and comments blanked: what a person says is never read as a call. */
function codeOf(script: string): string {
  const out = script.split("");
  const blank = (start: number, end: number) => out.fill(" ", start, end);
  try {
    const tokens = tokenizer(script, {
      ecmaVersion: "latest",
      allowHashBang: true,
      onComment: (_block, _text, start, end) => blank(start, end),
    });
    for (const token of tokens) if (isText(token.type.label)) blank(token.start, token.end);
  } catch {
    return script;
  }
  return out.join("");
}

function counted(into: Map<string, number>, text: string, rules: [string, RegExp][]): void {
  for (const [kind, rule] of rules)
    into.set(kind, (into.get(kind) ?? 0) + (text.match(rule)?.length ?? 0));
}

function reachOf(page: string): Map<string, number> {
  const out = new Map<string, number>();
  counted(out, page, IN_PAGE);
  counted(out, page.replace(SCRIPT, "<script$1></script>"), IN_MARKUP);
  for (const m of page.matchAll(SCRIPT)) counted(out, codeOf(m[2] ?? ""), IN_CODE);
  for (const m of page.matchAll(SOURCE)) {
    const kind = `the source of a ${m[1]?.toLowerCase()} (${m[2]})`;
    out.set(kind, (out.get(kind) ?? 0) + 1);
  }
  return out;
}

/** What `after` can do that `before` could not, or null. */
export function reachAdded(before: string, after: string): string | null {
  const had = reachOf(before);
  for (const [kind, count] of reachOf(after)) if (count > (had.get(kind) ?? 0)) return kind;
  return null;
}
