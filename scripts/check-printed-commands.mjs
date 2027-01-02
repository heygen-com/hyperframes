#!/usr/bin/env node
// A command the CLI prints for someone to paste must read a folder, file or name back exactly, so each value
// in one goes through shellArg, pathArg or wordArg (packages/cli/src/utils/shellArg.ts).
// A skill script cannot import those: it names the file in its message and leaves it out of the command.
// SAFE lists the values that never need it. A command put together across functions or by += is not followed.
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SOURCES = /^(?:packages\/[^/]+\/(?:src|scripts)|skills)\/.*\.(?:ts|tsx|mjs|js)$/;
const NOT_SOURCES = /\.(?:test|generated|d)\.|\/(?:dist|vendor|templates)\//;

const HELPERS = new Set(["shellArg", "pathArg", "wordArg"]);
const HOLE = "\uFFFC";
const PROGRAM = [
  String.raw`hyperframes (?:[a-z][a-z-]*|${HOLE})(?=[\s${HOLE}]|$)`,
  "npx ",
  "npm (?:install|i|run) ",
  "(?:pnpm|yarn|bun|brew) (?:add|install|run) ",
  "aws [a-z]+ ",
  "ffmpeg -",
  "resolve --",
  "chmod [0-7u+]",
  "cd ",
  "export [A-Z_]+=",
].join("|");
const START = new RegExp(String.raw`(?:^|[\s\`"'(:;&|${HOLE}])(?:${PROGRAM})`, "g");
// A piece of a command built on its own (` --dir ${x}`), or a sentence that says which option to pass.
const FLAG = /(?:^ |\b(?:pass|add|with|use) |--[a-z-]+ )--[a-z][a-z-]*[ =]["']?$/i;
const END = /[`\n#]|&&|(?<!\s)[.;:,!?)](?:\s|$)/;

// Our own constants, numbers, versions and fixed choices, text built from shellArg on another line, and prose that only
// reads like a command. A folder, file, name or id from a project or a service belongs here only when a strict pattern
// in the same function already refused everything else.
export const SAFE = {
  "packages/cli/src/help.ts": ["VERSION"],
  "packages/core/src/previewProof.ts": ["purpose"],
  "packages/cli/scripts/gen-skills-manifest.ts": ["MANIFEST_FILE"],
  "packages/producer/src/services/render/captureCost.ts": ["sizing.heapBasedWorkers"],
  "packages/producer/scripts/validate-fast-video.ts": ["a", "b"],
  "packages/parsers/src/outputResolutionCompatibility.ts": ["suggestedResolution"],
  "packages/lint/src/projectNarration.ts": ["line.id"],
  "packages/cli/src/utils/workspaceBuildCheck.ts": ["pkg"],
  "packages/cli/src/utils/studioSelectionClient.ts": ["ports[0]"],
  "packages/cli/src/commands/lambda/warm.ts": ["result.status"],
  "packages/cli/src/commands/lambda/sam.ts": ["opts.repositoryName", "result.status"],
  "packages/cli/src/commands/history.ts": ["again"],
  "packages/aws-lambda/scripts/_chromeHeadlessShell.ts": ["version", "cache"],
  "packages/cli/src/browser/manager.ts": ["Math.round(waitedMs / 1000)", "managedChromeVersion()"],
  "packages/cli/src/commands/catalog.ts": ["tier"],
  "packages/cli/src/commands/cloudrun.ts": ["subcommand"],
  "packages/cli/src/commands/init.ts": ["getHyperframesPackageSpecifier()", "command"],
  "packages/cli/src/commands/lambda.ts": ["subcommand"],
  "packages/cli/src/commands/lambda/prebuiltHandler.ts": ["VERSION"],
  "packages/cli/src/commands/lambda/repoRoot.ts": ["LAMBDA_PACKAGE"],
  "packages/cli/src/commands/open.ts": ["port"],
  "packages/cli/src/commands/reverse/start.ts": ["SKILL", "VERSION"],
  "packages/cli/src/commands/skills.ts": ['args.join(" ")', "code"],
  "packages/cli/src/commands/tts.ts": ["lang"],
  "packages/cli/src/heygen/v3.ts": ["MEDIA_USE_SKILL", "needed"],
  "packages/cli/src/media-use/lib/credit-limit.mjs": ["generateType"],
  "packages/cli/src/utils/autoUpdate.ts": ["terminalText(String(done.version))"],
  "packages/cli/src/utils/desktopApp.ts": ["port"],
  "packages/cli/src/utils/homeCliCommand.ts": ["args"],
  "packages/cli/src/utils/installerDetection.ts": ["version", "spec"],
  "packages/cli/src/utils/missingPackage.ts": ["pkg", "command"],
  "packages/cli/src/utils/optionalPackages.ts": ["name", "version"],
  "packages/cli/src/utils/projectLock.ts": ["breakPath", "breaker.pid"],
  "packages/cli/src/utils/updateCheck.ts": ["pin"],
  "packages/producer/src/regression-harness.ts": ["mode"],
  "packages/producer/src/services/distributed/plan.ts": ["needed"],
  "packages/studio/src/components/panels/renderHandoff.ts": ["compPath", "RENDER_VARIABLES_FILE"],
  "skills/community/agent-wrapped/scripts/cli-spec.mjs": ["spec", "cmd"],
  "skills/hyperframes/scripts/bake-basemap.mjs": ["FPS"],
  "skills/media-use/audio/scripts/lib/heygen.mjs": ["needed"],
  "skills/media-use/scripts/dither.mjs": ["result.type"],
  "skills/media-use/scripts/lib/credit-limit.mjs": ["generateType"],
  "skills/media-use/scripts/transcribe.mjs": ["e.status", "e.code"],
};

const isJoinedList = (node) =>
  ts.isCallExpression(node) &&
  ts.isPropertyAccessExpression(node.expression) &&
  node.expression.name.text === "join" &&
  ts.isArrayLiteralExpression(node.expression.expression);

const isHelperCall = (node) => ts.isCallExpression(node) && HELPERS.has(node.expression.getText());

const isColouredText = (node) =>
  ts.isCallExpression(node) &&
  !isHelperCall(node) &&
  node.arguments.length === 1 &&
  typeof pieces(node.arguments[0])[0] === "string";

const printedSides = {
  [ts.SyntaxKind.PlusToken]: (node) => [node.left, node.right],
  [ts.SyntaxKind.QuestionQuestionToken]: (node) => [node.left, node.right],
  [ts.SyntaxKind.AmpersandAmpersandToken]: (node) => [node.right],
};

// What a compound expression prints, in order; a choice counts with every branch. Undefined for a plain value.
function partsOf(node) {
  if (ts.isParenthesizedExpression(node)) return [node.expression];
  if (ts.isConditionalExpression(node)) return [node.whenTrue, node.whenFalse];
  if (ts.isBinaryExpression(node)) return printedSides[node.operatorToken.kind]?.(node);
  if (isColouredText(node)) return [node.arguments[0]];
}

function pieces(node) {
  if (ts.isStringLiteralLike(node)) return [node.text];
  if (ts.isTemplateExpression(node))
    return [
      node.head.text,
      ...node.templateSpans.flatMap((s) => [...pieces(s.expression), s.literal.text]),
    ];
  if (isJoinedList(node))
    return node.expression.expression.elements.flatMap((one) => [...pieces(one), " "]);
  return partsOf(node)?.flatMap(pieces) ?? [node];
}

function valuesInCommands(parts) {
  const found = [];
  let text = "";
  for (const part of parts) {
    if (typeof part === "string") {
      text += part;
      continue;
    }
    const last = [...text.matchAll(START)].at(-1);
    const inCommand = (last && !END.test(text.slice(last.index + 1))) || FLAG.test(text);
    if (inCommand) found.push({ node: part, quotedAgain: /["']$/.test(text) });
    text += HOLE;
  }
  return found;
}

const binds = (binding, name) =>
  ts.isIdentifier(binding)
    ? binding.text === name
    : binding.elements.some((one) => one.name !== undefined && binds(one.name, name));

function declaredIn(scope) {
  const lists = (scope.statements ?? [])
    .filter(ts.isVariableStatement)
    .map((s) => s.declarationList);
  const loop = scope.initializer && ts.isVariableDeclarationList(scope.initializer);
  if (loop) lists.push(scope.initializer);
  const caught = scope.variableDeclaration ? [scope.variableDeclaration] : [];
  return [
    ...lists.flatMap((list) => [...list.declarations]),
    ...(scope.parameters ?? []),
    ...caught,
  ];
}

function declarationOf(name, from) {
  for (let scope = from.parent; scope; scope = scope.parent) {
    const found = declaredIn(scope).find((one) => binds(one.name, name));
    if (found) return found;
  }
}

const endsInQuote = (one) => typeof one === "string" && /["']$/.test(one);

function holdsHelperResult(value, seen = new Set()) {
  const made = ts.isIdentifier(value) && declarationOf(value.text, value);
  if (!made || !ts.isIdentifier(made.name) || !made.initializer || seen.has(made)) return false;
  if (!(made.parent.flags & ts.NodeFlags.Const)) return false;
  seen.add(made);
  return pieces(made.initializer).every(
    (one, i, all) =>
      typeof one === "string" ||
      (!endsInQuote(all[i - 1]) && (isHelperCall(one) || holdsHelperResult(one, seen))),
  );
}

export function printedCommandValues(path, code) {
  const source = ts.createSourceFile(path, code, ts.ScriptTarget.Latest, true);
  const found = new Map();
  const visit = (node) => {
    if (ts.isTemplateExpression(node) || ts.isBinaryExpression(node) || isJoinedList(node))
      for (const { node: value, quotedAgain } of valuesInCommands(pieces(node))) {
        const text = value.getText().replace(/\s+/g, " ");
        if (quotedAgain || !(isHelperCall(value) || holdsHelperResult(value)))
          found.set(value.getStart(), text);
      }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return [...found].map(([at, value]) => ({
    line: source.getLineAndCharacterOfPosition(at).line + 1,
    value,
  }));
}

export function check(files) {
  return files.flatMap(({ path, code }) =>
    printedCommandValues(path, code)
      .filter(({ value }) => !SAFE[path]?.includes(value))
      .map((one) => ({ path, ...one })),
  );
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const files = execFileSync("git", ["ls-files", "packages", "skills"], {
    cwd: ROOT,
    encoding: "utf8",
    maxBuffer: 1 << 26,
  })
    .split("\n")
    .filter((path) => SOURCES.test(path) && !NOT_SOURCES.test(path))
    .map((path) => ({ path, code: readFileSync(resolve(ROOT, path), "utf8") }));
  const bad = check(files);
  for (const { path, line, value } of bad) console.error(`${path}:${line}  ${value}`);
  if (bad.length) {
    console.error(
      `\n${bad.length} value(s) go into a printed command as they are. Write it with pathArg or wordArg from packages/cli/src/utils/shellArg.ts (a skill script names it outside the command instead), or add it to SAFE in this script when it is a constant, a number or prose.`,
    );
    process.exit(1);
  }
}
