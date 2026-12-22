#!/usr/bin/env node
// A command the CLI prints for someone to paste must read a folder, file or name back exactly, so each value
// in one goes through shellArg, pathArg or wordArg (packages/cli/src/utils/shellArg.ts).
// SAFE lists the values that never need it.
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SOURCES = /^packages\/[^/]+\/(?:src|scripts)\/.*\.(?:ts|tsx|mjs|js)$/;
const NOT_SOURCES = /\.test\.|\.generated\.|\/(?:dist|vendor|templates)\/|\.d\.ts$/;

const QUOTED = /\b(?:shellArg|pathArg|wordArg)\(/;
const QUOTED_CALL = /^(?:shellArg|pathArg|wordArg)\(/;
const HOLE = "\uFFFC";
const START =
  /(?:^|[\s`"'(:;&|\uFFFC])(?:hyperframes [a-z][a-z-]*(?=[\s\uFFFC])|(?:npx|npm (?:install|i|run)|(?:pnpm|yarn|bun|brew) (?:add|install|run)) |cd )/g;
// A piece of a command built on its own (` --dir ${x}`), or a sentence that says which option to pass.
const FLAG = /(?:^ |\b(?:pass|add|with) )--[a-z][a-z-]*[ =]["']?$/i;
const END = /[`\n#]|&&|[.;:,!?)](?:\s|$)/;

// Our own constants, numbers, versions and fixed choices, text built from shellArg on another line, and prose that only
// reads like a command. A folder, file, name or id from a project or a service never belongs here.
export const SAFE = {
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
  "packages/cli/src/utils/desktopApp.ts": ["shown", "port"],
  "packages/cli/src/utils/homeCliCommand.ts": ["args"],
  "packages/cli/src/utils/installerDetection.ts": ["version", "spec"],
  "packages/cli/src/utils/missingPackage.ts": ["pkg", "command"],
  "packages/cli/src/utils/optionalPackages.ts": ["name", "version"],
  "packages/cli/src/utils/project.ts": ["at"],
  "packages/cli/src/utils/projectLock.ts": ["breakPath", "breaker.pid"],
  "packages/cli/src/utils/updateCheck.ts": ["pin"],
  "packages/producer/src/regression-harness.ts": ["mode"],
  "packages/producer/src/services/distributed/plan.ts": ["needed"],
  "packages/studio/src/components/panels/renderHandoff.ts": ["compPath", "RENDER_VARIABLES_FILE"],
};

// The texts and values an expression prints, in order; a choice counts with every branch.
function pieces(node) {
  if (ts.isParenthesizedExpression(node)) return pieces(node.expression);
  if (ts.isStringLiteralLike(node)) return [node.text];
  if (ts.isTemplateExpression(node))
    return [
      node.head.text,
      ...node.templateSpans.flatMap((s) => [...pieces(s.expression), s.literal.text]),
    ];
  if (ts.isConditionalExpression(node)) return [node.whenTrue, node.whenFalse].flatMap(pieces);
  if (ts.isBinaryExpression(node)) {
    const kind = node.operatorToken.kind;
    if (kind === ts.SyntaxKind.AmpersandAmpersandToken) return pieces(node.right);
    if ([ts.SyntaxKind.PlusToken, ts.SyntaxKind.QuestionQuestionToken].includes(kind))
      return [node.left, node.right].flatMap(pieces);
  }
  return [node];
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
    if ((last && !END.test(text.slice(last.index + 1))) || FLAG.test(text)) found.push(part);
    text += HOLE;
  }
  return found;
}

export function printedCommandValues(path, code) {
  const source = ts.createSourceFile(path, code, ts.ScriptTarget.Latest, true);
  const quoted = new Set();
  const found = new Map();
  const visit = (node) => {
    if (
      ts.isVariableDeclaration(node) &&
      node.initializer &&
      QUOTED.test(node.initializer.getText())
    )
      quoted.add(node.name.getText());
    if (ts.isTemplateExpression(node) || ts.isBinaryExpression(node))
      for (const value of valuesInCommands(pieces(node)))
        found.set(value.getStart(), value.getText().replace(/\s+/g, " "));
    ts.forEachChild(node, visit);
  };
  visit(source);
  return [...found]
    .filter(([, value]) => !QUOTED_CALL.test(value) && !quoted.has(value))
    .map(([at, value]) => ({ line: source.getLineAndCharacterOfPosition(at).line + 1, value }));
}

export function check(files) {
  return files.flatMap(({ path, code }) =>
    printedCommandValues(path, code)
      .filter(({ value }) => !SAFE[path]?.includes(value))
      .map((one) => ({ path, ...one })),
  );
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const files = execFileSync("git", ["ls-files", "packages"], {
    cwd: ROOT,
    encoding: "utf8",
    maxBuffer: 1 << 26,
  })
    .split("\n")
    .filter((path) => SOURCES.test(path) && !NOT_SOURCES.test(path))
    .map((path) => ({ path, code: readFileSync(resolve(ROOT, path), "utf8") }))
    .filter(({ code }) => /hyperframes |npx |\bcd /.test(code));
  const bad = check(files);
  for (const { path, line, value } of bad) console.error(`${path}:${line}  ${value}`);
  if (bad.length) {
    console.error(
      `\n${bad.length} value(s) go into a printed command as they are. Use shellArg, and leave the value out when it returns null.`,
    );
    process.exit(1);
  }
}
