import type { ArgDef, ArgsDef, CommandDef } from "citty";
import { terminalText } from "@hyperframes/core/terminal-text";
import { CliUsageError } from "./commandResult.js";
import { c } from "../ui/colors.js";
import { closestMatch } from "./didYouMean.js";

// citty is permissive: an unrecognized flag (e.g. `render --out x` when the flag
// is `--output`/`-o`) is silently ignored instead of rejected, so the value is
// dropped and the command falls back to its default — a silent wrong result. We
// reject unknown flags up front with a clear message.

// Global flags citty / the CLI understand on every command. `--json` is not one: a command
// supports it by declaring a `json` arg, and every other command rejects it.
const ALWAYS_KNOWN = new Set(["help", "h", "version", "v"]);

// A camelCase arg name (`gifLoop`) is passed as `--gif-loop`; a kebab name is
// passed as-is. Accept both spellings so the validator matches citty's parsing.
function kebabCase(name: string): string {
  return name.replace(/[A-Z]/g, (c) => "-" + c.toLowerCase());
}

function nameVariants(name: string): string[] {
  const camel = name.replace(/-([a-z])/g, (_, c: string) => c.toUpperCase());
  return [name, kebabCase(name), camel];
}

function visibleLongFlags(args: ArgsDef | undefined): string[] {
  return Object.entries(args ?? {})
    .filter(([, def]) => def?.type !== "positional" && !(def && "hidden" in def && def.hidden))
    .map(([name]) => kebabCase(name));
}

// Every spelling of one declared arg: name variants plus aliases. `def` may be undefined.
function* spellingsOf(name: string, def: ArgDef | undefined): Generator<string> {
  yield* nameVariants(name);
  const alias = def && "alias" in def ? def.alias : undefined;
  if (typeof alias === "string") yield alias;
  else if (Array.isArray(alias)) yield* alias;
}

function knownFlags(args: ArgsDef | undefined): Set<string> {
  const known = new Set(ALWAYS_KNOWN);
  for (const [name, def] of Object.entries(args ?? {})) {
    for (const s of spellingsOf(name, def)) known.add(s);
  }
  return known;
}

// Spellings that may take citty's `--no-<flag>` negation: boolean args only.
// Negating a string/enum arg makes citty set it to `false`, which downstream
// reads as "unset" — a silent wrong result, so it is an unknown flag instead.
function negatableFlags(args: ArgsDef | undefined): Set<string> {
  const negatable = new Set<string>();
  for (const [name, def] of Object.entries(args ?? {})) {
    if (def?.type !== "boolean") continue;
    for (const s of spellingsOf(name, def)) negatable.add(s);
  }
  return negatable;
}

// A negative number (`-18`, `-0.5`) is a value: no flag is spelled with digits.
function isNegativeNumber(tok: string): boolean {
  return /^-(\d+\.?\d*|\.\d+)$/.test(tok);
}

// Dash-prefixed and not a bare `-` (stdin) or a negative number: the only tokens that can name a flag.
function canNameFlag(tok: string): boolean {
  return tok.startsWith("-") && tok !== "-" && !isNegativeNumber(tok);
}

// The boolean a `--no-<flag>=<value>` token tries to negate, else null. citty negates the
// rest verbatim (`open=false`), so `open` silently stays at its default.
function negatedWithValue(tok: string, negatable: Set<string>): string | null {
  if (!tok.startsWith("--no-")) return null;
  const eq = tok.indexOf("=");
  if (eq === -1) return null;
  const base = tok.slice(5, eq);
  return negatable.has(base) ? base : null;
}

// The boolean a `--<flag>=<value>` token names when the value is not `true`,
// `false` or `1`, else null. citty coerces any string other than `false` to
// true (`--docker=no` turns docker on), so a value may pass only when that
// coercion matches what it says: `1` is on, as `--json=1` has always meant.
// `0` stays rejected — citty would turn it on, the opposite of what it says.
function booleanWithInvalidValue(tok: string, negatable: Set<string>): string | null {
  if (!tok.startsWith("--")) return null;
  const eq = tok.indexOf("=");
  if (eq === -1) return null;
  const name = tok.slice(2, eq);
  if (!negatable.has(name)) return null;
  const value = tok.slice(eq + 1);
  return value === "true" || value === "false" || value === "1" ? null : name;
}

// A bare `--no-<boolean>` (no `=<value>`) is a known flag: citty negates it.
function isBareNegation(tok: string, name: string, negatable: Set<string>): boolean {
  return name.startsWith("no-") && negatable.has(name.slice(3)) && !tok.includes("=");
}

function unknownLongFlag(tok: string, known: Set<string>, negatable: Set<string>): string | null {
  const name = tok.slice(2).split("=")[0] ?? "";
  if (!name || known.has(name) || isBareNegation(tok, name, negatable)) return null;
  return `--${name}`;
}

function unknownShortFlag(tok: string, known: Set<string>): string | null {
  for (const ch of tok.slice(1).split("=")[0] ?? "") {
    if (!known.has(ch)) return `-${ch}`; // combined shorts: check each char
  }
  return null;
}

function unknownFlagIn(tok: string, known: Set<string>, negatable: Set<string>): string | null {
  if (!canNameFlag(tok)) return null; // positional or flag value
  return tok.startsWith("--")
    ? unknownLongFlag(tok, known, negatable)
    : unknownShortFlag(tok, known);
}

// Flags agents carry over from other commands or tools, and the one that means the same here.
const FLAG_SYNONYMS: Readonly<Record<string, readonly string[]>> = {
  from: ["start"],
  to: ["end"],
  start: ["from"],
  end: ["to"],
  o: ["out", "output"],
  search: ["query"],
};

function unknownFlagError(flag: string, visible: string[], path: string): CliUsageError {
  const command = `hyperframes ${path ? `${path} ` : ""}`.trim();
  if (flag === "--json") {
    return new CliUsageError(`${command} has no JSON output.`, {
      code: "json_unsupported",
      hint: "Run it without --json.",
    });
  }
  const name = flag.replace(/^--?/, "");
  const match =
    FLAG_SYNONYMS[name]?.find((s) => visible.includes(s)) ??
    (flag.startsWith("--") ? closestMatch(name, visible) : undefined);
  const hint = [
    match && `Did you mean --${match}?`,
    visible.length > 0 && `Its flags: ${visible.map((f) => `--${f}`).join(", ")}.`,
    `Run 'hyperframes ${path ? `${path} ` : ""}--help' for what each does.`,
  ]
    .filter(Boolean)
    .join(" ");
  return new CliUsageError(`Unknown flag: ${flag}`, { hint, code: "unknown_flag" });
}

function throwIfNegatedWithValue(tok: string, negatable: Set<string>): void {
  const negated = negatedWithValue(tok, negatable);
  if (!negated) return;
  throw new CliUsageError(`--no-${negated} does not take a value`, {
    code: "unknown_flag",
    hint:
      negated.length > 1
        ? `Use --no-${negated} on its own to turn it off, or --${negated}=true/false/1.`
        : `Use --no-${negated} on its own, without a value.`,
  });
}

function throwIfInvalidBooleanValue(tok: string, negatable: Set<string>): void {
  const name = booleanWithInvalidValue(tok, negatable);
  if (!name) return;
  throw new CliUsageError(`--${name} only takes true, false or 1`, {
    code: "unknown_flag",
    hint: `Use --${name} on its own to turn it on, --no-${name} to turn it off, or --${name}=true/false/1.`,
  });
}

/**
 * Throw on the first flag in `rawArgs` not declared by `cmd` (its args + aliases
 * + the global set). Only dash-prefixed tokens are inspected, so positionals and
 * flag values pass through untouched. Stops at `--`.
 */
export function assertKnownFlags(cmd: CommandDef<ArgsDef>, rawArgs: string[], path = ""): void {
  if (!Array.isArray(rawArgs)) return;
  // citty types `args` as Resolvable<ArgsDef> (it may be a fn/promise); every
  // hyperframes command uses a static object, so treat anything else as "no
  // declared args" and skip validation rather than risk a wrong rejection.
  const rawDef = cmd.args;
  const args = rawDef && typeof rawDef === "object" ? (rawDef as ArgsDef) : undefined;
  const known = knownFlags(args);
  const negatable = negatableFlags(args);
  for (const tok of rawArgs) {
    if (tok === "--") break;
    throwIfNegatedWithValue(tok, negatable);
    throwIfInvalidBooleanValue(tok, negatable);
    const bad = unknownFlagIn(tok, known, negatable);
    if (bad) throw unknownFlagError(bad, visibleLongFlags(args), path);
  }
}

// Spellings of a command's own string/enum args (the types citty lets swallow the next
// token), mapped to the canonical arg name. Args in `ignore` are left out.
function stringValueFlagOwners(
  args: ArgsDef | undefined,
  ignore: ReadonlySet<string> | undefined,
): Map<string, string> {
  const owners = new Map<string, string>();
  for (const [name, def] of Object.entries(args ?? {})) {
    if (def?.type !== "string" && def?.type !== "enum") continue;
    if (ignore?.has(name)) continue;
    for (const s of spellingsOf(name, def)) owners.set(s, name);
  }
  return owners;
}

// `--flag` -> "flag", `-f` -> "f"; null for `--flag=value` or a non-flag token.
function ownableFlagSpelling(tok: string): string | null {
  if (tok.includes("=")) return null;
  if (tok.startsWith("--")) return tok.slice(2);
  if (tok.length === 2 && tok.startsWith("-")) return tok.slice(1);
  return null;
}

// Keyed by command path. "rewrite": bare flag becomes `--flag=` (check's parseFrameCheck reads
// that as defaults). "ignore": the command recovers the swallowed value itself
// (upgrade's resolveProjectArgs).
const SWALLOW_REWRITE_FLAGS: Readonly<Record<string, ReadonlySet<string>>> = {
  check: new Set(["frame-check"]),
};
const SWALLOW_IGNORE_FLAGS: Readonly<Record<string, ReadonlySet<string>>> = {
  upgrade: new Set(["project"]),
};

function swallowedValueMessage(flagName: string, next: string, hint: string): string {
  if (next === "--")
    return `Missing value for --${flagName}: "--" ends option parsing here; ${hint}`;
  return `Missing value for --${flagName}: value "${next}" appears to have swallowed the next option; ${hint}`;
}

/** For a caller whose own try/catch prints the error (check.ts's run()). */
export function swallowedFlagUsageError(flagName: string, next: string): CliUsageError {
  const hint = `use --${flagName}= or move --${flagName} to the end`;
  return new CliUsageError(swallowedValueMessage(flagName, next, hint));
}

// Prints and marks `presented`: otherwise executeCli dumps usage to stdout, breaking `--json`.
function throwSwallowedFlagError(flagName: string, next: string): never {
  const hint = `pass one: --${flagName} <value> or --${flagName}=<value>`;
  const message = swallowedValueMessage(flagName, next, hint);
  console.error(c.error(terminalText(message)));
  throw new CliUsageError(message, { presented: true });
}

export interface SwallowGuardResult {
  rawArgs: string[];
  rewritten: boolean;
}

// End of argv and a bare `-` (stdin) are never a swallow; `--` or a known flag spelling is.
function looksLikeSwallowedFlag(
  next: string | undefined,
  known: Set<string>,
  negatable: Set<string>,
): boolean {
  if (next === undefined || next === "-" || isNegativeNumber(next)) return false;
  return next === "--" || (next.startsWith("-") && unknownFlagIn(next, known, negatable) === null);
}

// The arg `tok` spells when citty would swallow `next` as its value, else undefined.
function swallowingArgName(
  tok: string,
  next: string | undefined,
  owners: Map<string, string>,
  known: Set<string>,
  negatable: Set<string>,
): string | undefined {
  const spelling = ownableFlagSpelling(tok);
  const ownerArgName = spelling ? owners.get(spelling) : undefined;
  return ownerArgName && looksLikeSwallowedFlag(next, known, negatable) ? ownerArgName : undefined;
}

// A rewrite flag directly followed by `--no-x` is bare too (check's `--frame-check --no-browser-gpu`).
function rewriteArgName(
  tok: string,
  after: string | undefined,
  owners: Map<string, string>,
  rewriteFlags: ReadonlySet<string> | undefined,
): string | undefined {
  if (!after?.startsWith("--no-")) return undefined;
  const spelling = ownableFlagSpelling(tok);
  const name = spelling ? owners.get(spelling) : undefined;
  return name && rewriteFlags?.has(name) ? name : undefined;
}

// Reject a string/enum flag whose value citty swallowed from the next flag (`catalog --query --json`).
// Scans rawArgs: parsed args cannot tell `--query --json` from the legitimate `--query=--json`.
export function guardSwallowedFlagValues(
  // `CommandDef<any>`: citty's CommandContext is invariant in its args type.
  cmd: CommandDef<any> | undefined,
  path: string,
  rawArgs: string[],
): SwallowGuardResult {
  if (!Array.isArray(rawArgs)) return { rawArgs, rewritten: false };
  const rawDef = cmd?.args;
  const argsDef = rawDef && typeof rawDef === "object" ? (rawDef as ArgsDef) : undefined;
  const known = knownFlags(argsDef);
  const negatable = negatableFlags(argsDef);
  const owners = stringValueFlagOwners(argsDef, SWALLOW_IGNORE_FLAGS[path]);
  const rewriteFlags = SWALLOW_REWRITE_FLAGS[path];

  let out: string[] | undefined;
  for (const [i, tok] of rawArgs.entries()) {
    if (tok === "--") break;
    // citty drops every `--no-x` before parsing, so the token after them is what gets swallowed.
    const next = rawArgs.slice(i + 1).find((t) => !t.startsWith("--no-"));
    const ownerArgName = swallowingArgName(tok, next, owners, known, negatable);
    const rewrite = rewriteArgName(tok, rawArgs[i + 1], owners, rewriteFlags) ?? ownerArgName;
    if (!rewrite) continue;
    if (!rewriteFlags?.has(rewrite)) throwSwallowedFlagError(rewrite, next as string);
    out ??= rawArgs.slice();
    out[i] = `${tok}=`;
  }
  return { rawArgs: out ?? rawArgs, rewritten: out !== undefined };
}

/**
 * Both flag checks, in the order their errors should surface. The swallow
 * guard runs first: in `catalog --query --json=no` the `--json=no` token was
 * swallowed as --query's value, never a flag of its own, so "Missing value
 * for --query" is the error to show — not the boolean-value one
 * assertKnownFlags would raise for that same token. The guard only fires on
 * known flag spellings, so unknown flags (and --json on a command with no
 * JSON output) still reach assertKnownFlags unchanged. Every caller that
 * checks flags goes through here so the precedence cannot drift by site.
 */
export function guardFlagValuesAndAssertKnown(
  cmd: CommandDef<any>,
  path: string,
  rawArgs: string[],
): SwallowGuardResult {
  const guarded = guardSwallowedFlagValues(cmd, path, rawArgs);
  assertKnownFlags(cmd, guarded.rawArgs, path);
  return guarded;
}
