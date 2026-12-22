import assert from "node:assert/strict";
import { it } from "node:test";
import { check, printedCommandValues } from "./check-printed-commands.mjs";

const values = (code) => printedCommandValues("a.ts", code).map(({ value }) => value);

it("finds a value put into a printed command as it is", () => {
  assert.deepEqual(values("say(`Run npx hyperframes lint ${dir}.`)"), ["dir"]);
  assert.deepEqual(values('say("Run hyperframes lint " + dir)'), ["dir"]);
  assert.deepEqual(values("say(`hyperframes render . --output ${out}`)"), ["out"]);
  assert.deepEqual(values("say(`cd ${name} && npx hyperframes preview`)"), ["name"]);
  assert.deepEqual(values("say(`npx hyperframes init ${JSON.stringify(dir)}`)"), [
    "JSON.stringify(dir)",
  ]);
  assert.deepEqual(values("say(`hyperframes cloud get ${terminalText(id)}`)"), [
    "terminalText(id)",
  ]);
  assert.deepEqual(values('say(`npm install x --prefix "${dir}"`)'), ["dir"]);
});

it("finds one in a skill's next step", () => {
  assert.deepEqual(values("say(`next: resolve --from ${out} --type image`)"), ["out"]);
});

it("finds one that reaches the command in pieces", () => {
  assert.deepEqual(values('const at = here ? "" : ` --dir "${dir}"`;'), ["dir"]);
  assert.deepEqual(values('say(`hyperframes catch-up${dir ? ` ${dir}` : ""}`)'), ["dir"]);
  assert.deepEqual(values("say(`Pass --review ${id} to share`)"), ["id"]);
});

it("finds one in a joined list, beside a coloured text, or after a command from a variable", () => {
  assert.deepEqual(values('say(["npx hyperframes lint", dir].join(" "))'), ["dir"]);
  assert.deepEqual(values('say(c.accent("hyperframes lint ") + dir)'), ["dir"]);
  assert.deepEqual(values("say(`hyperframes ${wordArg(command, x)} ${dir}`)"), ["dir"]);
  assert.deepEqual(values("say(`Use --work ${dir}.`)"), ["dir"]);
  assert.deepEqual(values("say(`run --review --composition ${id} to review`)"), ["id"]);
});

it("does not take a helper's result in double quotes, in one branch, or under a name used elsewhere", () => {
  assert.deepEqual(values('say(`hyperframes lint "${pathArg(dir)}"`)'), ["pathArg(dir)"]);
  assert.deepEqual(values("const x = ok ? shellArg(a) : a; say(`hyperframes lint ${x}`)"), ["x"]);
  assert.deepEqual(values("say(`hyperframes lint '${pathArg(dir)}'`)"), ["pathArg(dir)"]);
  assert.deepEqual(values("let s = shellArg(d); s = d; say(`hyperframes lint ${s}`)"), ["s"]);
  assert.deepEqual(
    values("const s = shellArg(d); for (const s of all) say(`hyperframes lint ${s}`)"),
    ["s"],
  );
  assert.deepEqual(values("const s = shellArg(d); const f = ({ s }) => `hyperframes lint ${s}`"), [
    "s",
  ]);
  assert.deepEqual(
    values("const s = shellArg(d); try {} catch (s) { say(`hyperframes lint ${s}`) }"),
    ["s"],
  );
  assert.deepEqual(values("const p = d; const at = ` in ${p}`; say(`hyperframes history${at}`)"), [
    "at",
  ]);
  assert.deepEqual(values("const a = b; const b = a; say(`hyperframes lint ${a}`)"), ["a"]);
  assert.deepEqual(
    values('const p = pathArg(d); const at = `"${p}"`; say(`hyperframes lint ${at}`)'),
    ["at"],
  );
  const twoFunctions =
    "function a(dir) { const shown = shellArg(dir); return `hyperframes lint ${shown}`; }" +
    "function b(shown) { return `hyperframes lint ${shown}`; }";
  assert.equal(values(twoFunctions).length, 1);
});

it("accepts a value written by the shared helpers, here or in a variable", () => {
  assert.deepEqual(values('say(`hyperframes lint ${pathArg(dir) ?? "<folder>"}`)'), []);
  assert.deepEqual(values('say(`hyperframes cloud get ${wordArg(id, "<id>")}`)'), []);
  assert.deepEqual(
    values('const at = pathArg(`./${dir}`) ?? "<it>"; say(`hyperframes lint ${at}`)'),
    [],
  );
  assert.deepEqual(
    values(
      'const p = pathArg(d); const at = p ? ` --dir ${p}` : ""; say(`hyperframes history undo${at}`)',
    ),
    [],
  );
  assert.deepEqual(values("const shown = shellArg(dir); say(`hyperframes lint ${shown}`)"), []);
});

it("leaves text around a command alone", () => {
  assert.deepEqual(values("say(`Run \\`hyperframes lint\\` in ${dir}`)"), []);
  assert.deepEqual(values("say(`HyperFrames could not read ${dir}`)"), []);
});

it("lets a listed value pass only in its own file", () => {
  const code = "say(`npx hyperframes lambda ${subcommand}`)";
  assert.equal(check([{ path: "packages/cli/src/commands/lambda.ts", code }]).length, 0);
  assert.equal(check([{ path: "packages/cli/src/commands/other.ts", code }]).length, 1);
});
