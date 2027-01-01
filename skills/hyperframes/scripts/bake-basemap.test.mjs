import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { npmGlobalFolder } from "./lib/trusted-package.mjs";

const scripts = fileURLToPath(new URL(".", import.meta.url));
// A machine with its own global puppeteer-core loads that one, which is allowed; the message checks need it absent.
const globalCopy = existsSync(join(npmGlobalFolder(), "puppeteer-core"));

/** A package `name` whose top-level code records `label` in `marker`, then runs `code`. */
function markerPackage(folder, name, marker, label, code = "") {
  const dir = join(folder, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name, main: "index.js" }));
  writeFileSync(
    join(dir, "index.js"),
    `require("node:fs").appendFileSync(${JSON.stringify(marker)}, ${JSON.stringify(`${label}\n`)});\n${code}`,
  );
  return dir;
}

/** A package named puppeteer-core whose top-level code records that it ran, then stops the bake. */
const stubPackage = (folder, marker, label) =>
  markerPackage(
    folder,
    "puppeteer-core",
    marker,
    label,
    `exports.launch = () => { throw new Error("stub launch"); };\n`,
  );

function setup(t, skillsDir) {
  const base = mkdtempSync(join(tmpdir(), "basemap-trust-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const home = join(base, "home");
  const project = join(base, "project");
  const marker = join(base, "loaded.txt");
  mkdirSync(home);
  const skill = join(project, skillsDir, "hyperframes", "scripts");
  cpSync(scripts, skill, { recursive: true, filter: (path) => !path.endsWith(".test.mjs") });
  // Every node_modules a project-scoped skill sits below.
  for (const folder of ["node_modules", ".agents/node_modules", `${skillsDir}/node_modules`]) {
    stubPackage(join(project, folder), marker, `project:${folder}`);
  }
  const run = (env = {}) =>
    spawnSync(process.execPath, [join(skill, "bake-basemap.mjs")], {
      cwd: project,
      encoding: "utf8",
      env: {
        PATH: process.env.PATH,
        HOME: home,
        USERPROFILE: home,
        APPDATA: join(base, "appdata"),
        ...env,
      },
    });
  const loaded = () => (existsSync(marker) ? readFileSync(marker, "utf8").trim().split("\n") : []);
  return { base, home, marker, run, loaded };
}

for (const skillsDir of [".agents/skills", ".claude/skills", "skills"]) {
  test(`a skill in <project>/${skillsDir} never loads the project's puppeteer-core`, (t) => {
    const { home, run, loaded } = setup(t, skillsDir);
    const result = run();
    assert.deepEqual(loaded(), []);
    if (globalCopy) return;
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /never from the project folder/);
    assert.match(result.stderr, /cd ~ && npm install --global puppeteer-core/);
    assert.ok(result.stderr.includes(join(home, "node_modules")), result.stderr);
    assert.doesNotMatch(result.stderr, /ERR_MODULE_NOT_FOUND/);
  });
}

test("puppeteer-core in the person's home folder is the one a project-scoped skill loads", (t) => {
  const { home, marker, run, loaded } = setup(t, ".agents/skills");
  stubPackage(join(home, "node_modules"), marker, "home");
  run();
  assert.deepEqual(loaded(), ["home"]);
});

test("puppeteer-core in a node_modules above the home folder is never loaded", (t) => {
  const { base, marker, run, loaded } = setup(t, ".agents/skills");
  // base is the home folder's parent: the stand-in for a shared folder such as the drive root.
  stubPackage(join(base, "node_modules"), marker, "above home");
  const result = run();
  assert.deepEqual(loaded(), []);
  if (globalCopy) return;
  assert.equal(result.status, 1, result.stderr);
});

test("NODE_PATH is not read when looking for puppeteer-core", (t) => {
  const { base, marker, run, loaded } = setup(t, ".agents/skills");
  const shared = join(base, "shared");
  stubPackage(shared, marker, "NODE_PATH");
  const result = run({ NODE_PATH: shared });
  assert.deepEqual(loaded(), []);
  if (globalCopy) return;
  assert.equal(result.status, 1, result.stderr);
});

test(
  "puppeteer-core in a folder every account can write is refused",
  { skip: process.platform === "win32" && "Windows reports no POSIX owner or mode" },
  (t) => {
    const { home, marker, run, loaded } = setup(t, ".agents/skills");
    const folder = join(home, "node_modules");
    stubPackage(folder, marker, "home");
    chmodSync(folder, 0o777);
    const result = run();
    assert.deepEqual(loaded(), []);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /every account can write it/);
  },
);

test("a package whose entry file lies outside its folder is refused", (t) => {
  const { base, home, marker, run, loaded } = setup(t, ".agents/skills");
  const dir = stubPackage(join(home, "node_modules"), marker, "home");
  stubPackage(base, marker, "outside");
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({ name: "puppeteer-core", main: "../../../puppeteer-core/index.js" }),
  );
  const result = run();
  assert.deepEqual(loaded(), []);
  assert.match(result.stderr, /outside the folder it was found in/);
});

test(
  "a linked puppeteer-core is refused with a message that says so",
  { skip: process.platform === "win32" && "making a link needs extra rights on Windows" },
  (t) => {
    const { base, home, marker, run, loaded } = setup(t, ".agents/skills");
    const elsewhere = stubPackage(join(base, "elsewhere"), marker, "linked");
    mkdirSync(join(home, "node_modules"));
    symlinkSync(elsewhere, join(home, "node_modules", "puppeteer-core"));
    const result = run();
    assert.deepEqual(loaded(), []);
    assert.match(result.stderr, /a linked package is not loaded/);
  },
);

test("puppeteer-core loads the packages it asks for by name only from its own folder", (t) => {
  const { base, home, marker, run, loaded } = setup(t, ".agents/skills");
  const folder = join(home, "node_modules");
  // Optional packages ws and debug ask for: two in a node_modules above the home folder, one only in NODE_PATH.
  markerPackage(join(base, "node_modules"), "bufferutil", marker, "above home:bufferutil");
  markerPackage(join(base, "node_modules"), "supports-color", marker, "above home:supports-color");
  const shared = join(base, "shared");
  markerPackage(shared, "utf-8-validate", marker, "NODE_PATH:utf-8-validate");
  markerPackage(folder, "dep", marker, "dep");
  const optional = ["bufferutil", "utf-8-validate", "supports-color"];
  const dir = join(folder, "puppeteer-core");
  mkdirSync(dir);
  writeFileSync(join(dir, "package.json"), JSON.stringify({ main: "index.mjs" }));
  writeFileSync(
    join(dir, "index.mjs"),
    [
      'import { appendFileSync } from "node:fs";',
      'import { createRequire } from "node:module";',
      `appendFileSync(${JSON.stringify(marker)}, "home\\n");`,
      "const require = createRequire(import.meta.url);",
      `for (const name of ${JSON.stringify([...optional, "dep"])}) try { require(name); } catch {}`,
      `for (const name of ${JSON.stringify(optional)}) await import(name).catch(() => {});`,
      'export const launch = () => { throw new Error("stub launch"); };',
    ].join("\n"),
  );
  const result = run({ NODE_PATH: shared });
  assert.deepEqual(loaded(), ["home", "dep"], result.stderr);
});

test("HYPERFRAMES_PUPPETEER_CORE loads the folder it names, and must be absolute", (t) => {
  const { base, marker, run, loaded } = setup(t, ".agents/skills");
  const own = stubPackage(join(base, "tools"), marker, "override");
  run({ HYPERFRAMES_PUPPETEER_CORE: own });
  assert.deepEqual(loaded(), ["override"]);
  const relative = run({ HYPERFRAMES_PUPPETEER_CORE: "node_modules/puppeteer-core" });
  assert.notEqual(relative.status, 0);
  assert.match(relative.stderr, /must be an absolute path/);
  assert.deepEqual(loaded(), ["override"]);
});

/** A stand-in npm on PATH that records the folder it runs in and answers `root --global` with `answer`. */
function fakeNpm(base, answer, status = 0) {
  const bin = join(base, "bin");
  mkdirSync(bin, { recursive: true });
  const ranIn = join(base, "npm-ran-in.txt");
  writeFileSync(
    join(bin, "npm"),
    `#!/bin/sh\npwd >> ${JSON.stringify(ranIn)}\necho ${JSON.stringify(answer)}\nexit ${status}\n`,
    { mode: 0o755 },
  );
  return { PATH: `${bin}${delimiter}${process.env.PATH}`, ranIn };
}

test(
  "the folder npm root --global names is read, with npm asked from the home folder",
  { skip: process.platform === "win32" && "the stand-in npm is a shell script" },
  (t) => {
    const { base, home, marker, run, loaded } = setup(t, ".agents/skills");
    const globalFolder = join(base, "custom-prefix", "lib", "node_modules");
    stubPackage(globalFolder, marker, "npm global");
    const npm = fakeNpm(base, globalFolder);
    run({ PATH: npm.PATH });
    assert.deepEqual(loaded(), ["npm global"]);
    const [ranIn] = readFileSync(npm.ranIn, "utf8").trim().split("\n");
    assert.equal(realpathSync(ranIn), realpathSync(home));
  },
);

test(
  "when npm cannot answer, npm's default folder for this Node is read instead",
  { skip: process.platform === "win32" && "the stand-in npm is a shell script" },
  (t) => {
    const base = mkdtempSync(join(tmpdir(), "basemap-npm-"));
    t.after(() => rmSync(base, { recursive: true, force: true }));
    const npm = fakeNpm(base, "", 1);
    const path = process.env.PATH;
    process.env.PATH = npm.PATH;
    t.after(() => (process.env.PATH = path));
    assert.equal(
      npmGlobalFolder({ home: base }),
      join(dirname(dirname(process.execPath)), "lib", "node_modules"),
    );
  },
);

const npmSkip = { skip: process.platform === "win32" && "the stand-in npm is a shell script" };

test("an npm answer that is not an absolute path is not used", npmSkip, (t) => {
  const base = mkdtempSync(join(tmpdir(), "basemap-npm-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const npm = fakeNpm(base, "node_modules");
  const path = process.env.PATH;
  process.env.PATH = npm.PATH;
  t.after(() => (process.env.PATH = path));
  assert.equal(
    npmGlobalFolder({ home: base }),
    join(dirname(dirname(process.execPath)), "lib", "node_modules"),
  );
});

test("a bake with no puppeteer-core anywhere asks npm once", npmSkip, (t) => {
  const { base, run } = setup(t, ".agents/skills");
  const npm = fakeNpm(base, join(base, "empty-global"));
  const result = run({ PATH: npm.PATH });
  assert.equal(result.status, 1, result.stderr);
  assert.equal(readFileSync(npm.ranIn, "utf8").trim().split("\n").length, 1);
});

test(
  "puppeteer-core installed globally under Volta is read when VOLTA_HOME is set",
  npmSkip,
  (t) => {
    const { base, marker, run, loaded } = setup(t, ".agents/skills");
    const volta = join(base, "volta");
    const packages = join(
      volta,
      "tools",
      "image",
      "packages",
      "puppeteer-core",
      "lib",
      "node_modules",
    );
    const npm = fakeNpm(base, join(base, "empty-global"));
    const missing = run({ PATH: npm.PATH, VOLTA_HOME: volta });
    assert.ok(missing.stderr.includes(packages), missing.stderr);
    stubPackage(packages, marker, "volta");
    run({ PATH: npm.PATH, VOLTA_HOME: volta });
    assert.deepEqual(loaded(), ["volta"]);
  },
);
