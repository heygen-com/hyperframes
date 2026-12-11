// acorn starts a pattern after a name `of` or a keyword read off `?.`, where a browser divides after anything that
// ends a value: what one reader keeps as text the other runs.
import { type Token, type TokenType, tokTypes as tt, tokenizer } from "acorn";

const ENDS_VALUE = new Set<TokenType>([
  tt.name,
  tt.privateId,
  tt.num,
  tt.string,
  tt.regexp,
  tt.backQuote,
  tt.parenR,
  tt.bracketR,
  tt.braceR,
  tt.incDec,
  tt._this,
  tt._super,
  tt._null,
  tt._true,
  tt._false,
]);
const DOTS = new Set<TokenType>([tt.dot, tt.questionDot]);

const endsValue = (tokens: Token[], at: number): boolean => {
  const before = tokens[at - 1];
  if (!before) return false;
  const property = before.type.keyword !== undefined && DOTS.has(tokens[at - 2]?.type as TokenType);
  return ENDS_VALUE.has(before.type) || property;
};

export const readsTwoWays = (tokens: Token[]): boolean =>
  tokens.some((one, at) => one.type === tt.regexp && endsValue(tokens, at));

const valueOf = (token: Token | undefined) => (token as { value?: unknown } | undefined)?.value;

const CALLEES = new Set<TokenType>([tt.name, tt.parenR, tt.bracketR]);
const OPENS_CALL = new Set<TokenType>([tt.parenL, tt.backQuote, tt.bracketL]);
const MAKES = new Set<TokenType>([tt._new, tt._import]);

function codeAt(tokens: Token[], at: number, named: (name: string) => boolean): boolean {
  const one = tokens[at] as Token;
  const before = tokens[at - 1];
  if (one.type === tt.name && named(String(valueOf(one)))) return true;
  if (MAKES.has(one.type)) return true;
  if (OPENS_CALL.has(one.type) && before && CALLEES.has(before.type)) return true;
  const after = tokens[at + 1];
  return (
    DOTS.has(one.type) &&
    after !== undefined &&
    (after.type === tt.name || after.type.keyword !== undefined)
  );
}

export function readsAsCode(pattern: string, named: (name: string) => boolean): boolean {
  const tokens: Token[] = [];
  try {
    for (const one of tokenizer(pattern, { ecmaVersion: "latest" })) tokens.push(one);
  } catch {
    // The tokens before a character script cannot read still say what a browser would run.
  }
  return tokens.some((_, at) => codeAt(tokens, at, named));
}
