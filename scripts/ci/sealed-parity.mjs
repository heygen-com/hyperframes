#!/usr/bin/env node
// sealed-parity.mjs check | run <mode> <out> [--edit-accuracy <gate.json>] |
// from-reports <reports-dir> <unsealed> <sealed> [--edit-accuracy-unsealed <g>] [--edit-accuracy-sealed <g>] |
// compare <unsealed> <sealed> <out> | gate <parity.json>
// Every behaviour in packages/studio/tests/sealed-parity/manifest.json must pass the same tests with the preview
// sealed and unsealed before the preview can be sealed by default. See manifest.json for the row format.
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = fileURLToPath(new URL("../..", import.meta.url));
const MANIFEST = "packages/studio/tests/sealed-parity/manifest.json";
const BENCH_BASELINE = "packages/studio/tests/e2e/edit-accuracy/baseline.json";
export const MODES = ["unsealed", "sealed"];

// Where the code reads each default. A source that stops matching fails the gate, so no refactor hides a flip.
export const DEFAULT_READERS = [
  {
    surface: "Studio preview",
    file: "packages/studio/src/components/editor/manualEditingAvailability.ts",
    pattern:
      /STUDIO_OPAQUE_PREVIEW_ENABLED = resolveStudioBooleanEnvFlag\(\s*env,\s*\[[^\]]*\],\s*(true|false)\s*,?\s*\)/,
  },
];

export function readManifest(text) {
  const rows = JSON.parse(text).rows ?? [];
  const seen = new Set();
  const problems = rows.flatMap((row) => {
    const repeated = seen.has(row.id) ? [`row ${row.id} is listed twice`] : [];
    seen.add(row.id);
    return [...rowProblems(row), ...repeated];
  });
  return { rows, problems };
}

function rowProblems(row) {
  const own =
    row.id && row.behaviour ? [] : [`a row needs an id and a behaviour: ${JSON.stringify(row)}`];
  return [...own, ...(row.tests ?? []).flatMap((test) => testProblems(row.id, test))];
}

function testProblems(id, test) {
  if (test.kind === EDIT_ACCURACY) return benchCasesProblems(id, test.cases);
  const problems = [];
  if (test.kind !== "vitest") problems.push(`row ${id}: unknown test kind ${test.kind}`);
  if (!test.package || !test.file) problems.push(`row ${id}: a test needs a package and a file`);
  return problems;
}

/** The edit accuracy bench: unsealed against the base branch, sealed against the same head's unsealed runs. */
export const EDIT_ACCURACY = "edit-accuracy";

function benchCasesProblems(id, cases) {
  if (cases === undefined) return [];
  try {
    new RegExp(cases);
    return [];
  } catch {
    return [`row ${id}: bench cases ${JSON.stringify(cases)} is not a pattern`];
  }
}
const isVitest = (test) => test.kind === "vitest";

export function checkFiles(rows, exists) {
  const problems = [];
  for (const row of rows)
    for (const test of (row.tests ?? []).filter(isVitest)) {
      const path = join("packages", test.package, test.file);
      if (!exists(path)) problems.push(`row ${row.id}: ${path} does not exist`);
    }
  return problems;
}

/** One mode's vitest JSON report and bench gate report, reduced to the verdict of each test the manifest names. */
export function verdicts(rows, report, mode, benchGate = null, benchListed = []) {
  const byFile = new Map();
  for (const file of report.testResults ?? [])
    byFile.set(file.name.replace(/\\/g, "/"), file.assertionResults ?? []);
  const out = {};
  for (const row of rows)
    for (const test of row.tests ?? []) {
      if (test.kind === EDIT_ACCURACY) {
        out[testKey(test)] = benchVerdict(benchGate, test.cases, benchListed);
        continue;
      }
      const suffix = `/packages/${test.package}/${test.file}`;
      const results = [...byFile].find(([name]) => name.endsWith(suffix))?.[1];
      const name = mode ? test.name?.replaceAll("%s", mode) : test.name;
      const named = (results ?? []).filter(
        (r) => !name || r.fullName === name || r.fullName.startsWith(`${name} `),
      );
      out[testKey(test)] = verdictOf(named.map((r) => r.status));
    }
  return out;
}

/**
 * No gate report: the bench did not run here (pull requests run it unsealed only). With `cases`, every listed
 * case they match must have run and passed: a case a dead shard left out of the report fails.
 */
function benchVerdict(g, cases, listed) {
  if (g === null) return "not measured";
  if (cases === undefined) return g.ok === true ? "passed" : "failed";
  // A report with no cases (no shard reported) measured nothing it could pass.
  if (!g.results) return "failed";
  // The pull request slice runs only some cases.
  if (g.grid !== "full") return "not measured";
  const pattern = new RegExp(cases);
  const quarantined = new Set((g.quarantined ?? []).map((q) => q.id));
  return verdictOf(
    listed
      .filter((id) => pattern.test(id) && !quarantined.has(id))
      .map((id) => (g.results[id] ? "passed" : "failed")),
  );
}

/** Vitest marks a test that did not run as skipped, pending or todo; all three count as skipped. */
function verdictOf(statuses) {
  if (statuses.length === 0) return "missing";
  if (statuses.every((status) => status === "passed")) return "passed";
  if (statuses.includes("failed")) return "failed";
  return "skipped";
}

export function testKey(test) {
  if (test.kind === EDIT_ACCURACY)
    return `edit accuracy bench${test.cases ? ` > ${test.cases}` : ""}`;
  return `${test.package}/${test.file}${test.name ? ` > ${test.name}` : ""}`;
}

/** A row passes only when it has a test and every test passed in both modes. */
export function compare(rows, unsealed, sealed) {
  return rows.map((row) => {
    const tests = (row.tests ?? []).map((test) => {
      const key = testKey(test);
      return { test: key, unsealed: unsealed[key] ?? "missing", sealed: sealed[key] ?? "missing" };
    });
    return { id: row.id, behaviour: row.behaviour, verdict: rowVerdict(tests), tests };
  });
}

function rowVerdict(tests) {
  if (tests.length === 0) return "no test";
  const verdicts = tests.flatMap((t) => [t.unsealed, t.sealed]);
  if (verdicts.every((v) => v === "passed")) return "parity";
  return verdicts.every((v) => v === "passed" || v === "not measured") ? "not measured" : "differs";
}

/** Problems that fail CI whatever the default: a listed test that did not run, or was skipped, in either mode. */
export function unranTests(parity) {
  return parity.flatMap((row) =>
    row.tests
      .filter((t) => [t.unsealed, t.sealed].some((v) => v === "missing" || v === "skipped"))
      .map(
        (t) => `row ${row.id}: ${t.test} was ${t.unsealed === "passed" ? t.sealed : t.unsealed}`,
      ),
  );
}

export function sealedDefaults(read) {
  return DEFAULT_READERS.map(({ surface, file, pattern }) => {
    const match = pattern.exec(read(file));
    return { surface, file, sealed: match ? match[1] === "true" : null };
  });
}

/** Whether any default is sealed; one that can no longer be read counts as sealed, so a check fails closed. */
export function sealedDefault(defaults) {
  const sealed = defaults.filter((d) => d.sealed !== false);
  return {
    sealed: sealed.length > 0,
    lines: sealed.length
      ? sealed.map(
          (d) =>
            `${d.surface} ${d.sealed ? "is sealed by default" : `default unreadable in ${d.file}`}`,
        )
      : ["every default is unsealed"],
  };
}

export function gate(parity, defaults) {
  const unreadable = defaults.filter((d) => d.sealed === null);
  if (unreadable.length > 0)
    return {
      ok: false,
      lines: unreadable.map((d) => `cannot read the ${d.surface} default in ${d.file}`),
    };
  const sealed = defaults.filter((d) => d.sealed);
  const failing = parity.filter((row) => row.verdict !== "parity");
  // The merge queue's required edit accuracy gate refuses a sealed drop there while a default is sealed.
  const refusing = failing.filter((row) => row.verdict !== "not measured");
  const lines = [`${parity.length - failing.length} of ${parity.length} behaviours at parity`];
  for (const row of failing) {
    lines.push(`  ${row.verdict}: ${row.id} (${row.behaviour})`);
    if (row.verdict !== "differs") continue;
    for (const t of row.tests)
      if (t.unsealed !== "passed" || t.sealed !== "passed")
        lines.push(`    ${t.test}: unsealed ${t.unsealed}, sealed ${t.sealed}`);
  }
  if (sealed.length === 0)
    return { ok: true, lines: [...lines, "every default is unsealed: nothing to refuse"] };
  const names = sealed.map((d) => d.surface).join(", ");
  if (refusing.length === 0)
    return { ok: true, lines: [...lines, `${names} sealed by default, every behaviour at parity`] };
  return {
    ok: false,
    lines: [...lines, `refused: ${names} sealed by default before every behaviour is at parity`],
  };
}

function readRepo(path) {
  return readFileSync(join(REPO, path), "utf8");
}

/** Each package's listed test files, once each: one test runner call per package. */
export function filesByPackage(rows) {
  const byPackage = new Map();
  for (const test of rows.flatMap((row) => row.tests ?? []).filter(isVitest))
    byPackage.set(test.package, new Set([...(byPackage.get(test.package) ?? []), test.file]));
  return byPackage;
}

function readJson(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

function report(lines, stream, ok) {
  for (const line of lines) stream(line);
  return ok ? 0 : 1;
}

function check(rows, problems) {
  const all = [...problems, ...checkFiles(rows, (p) => existsSync(join(REPO, p)))];
  console.log(
    `${rows.length} behaviours, ${rows.filter((r) => !r.tests?.length).length} without a test yet`,
  );
  return report(all, console.error, all.length === 0);
}

function readBenchGate(path) {
  return path && existsSync(path) ? readJson(path) : null;
}

/** Merges multiple Vitest JSON reports (e.g. sharded runs) into one combined report. */
export function mergeReports(reports) {
  return { testResults: reports.flatMap((report) => report.testResults ?? []) };
}

function collectReportFiles(dir) {
  if (!dir || !existsSync(dir)) return [];
  const files = [];
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name),
  )) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...collectReportFiles(full));
    else if (entry.isFile() && entry.name.endsWith(".json")) files.push(full);
  }
  return files;
}

function runMode(rows, [mode, out, flag, benchGatePath]) {
  if (!MODES.includes(mode)) throw new Error(`mode must be one of ${MODES.join(", ")}`);
  if (flag !== undefined && flag !== "--edit-accuracy") throw new Error(`unknown option ${flag}`);
  const benchGate = readBenchGate(benchGatePath);
  const benchListed = Object.keys(JSON.parse(readRepo(BENCH_BASELINE)).cases);
  const results = { testResults: [] };
  for (const [pkg, files] of filesByPackage(rows)) {
    const json = join(tmpdir(), `sealed-parity-${pkg}-${mode}.json`);
    rmSync(json, { force: true });
    spawnSync(
      "bunx",
      [
        "vitest",
        "run",
        ...files,
        "--reporter=default",
        "--reporter=json",
        `--outputFile.json=${json}`,
      ],
      {
        cwd: join(REPO, "packages", pkg),
        env: { ...process.env, HF_PARITY_MODE: mode },
        stdio: "inherit",
      },
    );
    if (existsSync(json)) results.testResults.push(...readJson(json).testResults);
  }
  writeFileSync(
    out,
    JSON.stringify(verdicts(rows, results, mode, benchGate, benchListed), null, 2),
  );
  return 0;
}

function fromReports(rows, [reportsDir, unsealedOut, sealedOut, ...rest]) {
  if (!reportsDir || !unsealedOut || !sealedOut)
    throw new Error("from-reports requires <reports-dir> <unsealed-out> <sealed-out>");
  let unsealedGatePath;
  let sealedGatePath;
  for (let i = 0; i < rest.length; i += 2) {
    const [flag, value] = [rest[i], rest[i + 1]];
    if (flag === "--edit-accuracy-unsealed") unsealedGatePath = value;
    else if (flag === "--edit-accuracy-sealed") sealedGatePath = value;
    else throw new Error(`unknown option ${flag}`);
  }
  const merged = mergeReports(collectReportFiles(reportsDir).map(readJson));
  const benchListed = Object.keys(JSON.parse(readRepo(BENCH_BASELINE)).cases);
  writeFileSync(
    unsealedOut,
    JSON.stringify(
      verdicts(rows, merged, "unsealed", readBenchGate(unsealedGatePath), benchListed),
      null,
      2,
    ),
  );
  writeFileSync(
    sealedOut,
    JSON.stringify(
      verdicts(rows, merged, "sealed", readBenchGate(sealedGatePath), benchListed),
      null,
      2,
    ),
  );
  return 0;
}

function compareModes(rows, [unsealed, sealed, out]) {
  const parity = compare(rows, readJson(unsealed), readJson(sealed));
  writeFileSync(out, JSON.stringify(parity, null, 2));
  const unran = unranTests(parity);
  return report(unran, console.error, unran.length === 0);
}

function gateDefaults(_rows, [parityFile]) {
  const result = gate(readJson(parityFile), sealedDefaults(readRepo));
  return report(result.lines, console.log, result.ok);
}

// Exits UNSEALED_DEFAULT only when every default was read as unsealed, so any other exit fails a check closed.
export const UNSEALED_DEFAULT = 3;
function isSealedDefault() {
  const result = sealedDefault(sealedDefaults(readRepo));
  for (const line of result.lines) console.log(line);
  return result.sealed ? 0 : UNSEALED_DEFAULT;
}

const COMMANDS = {
  run: runMode,
  "from-reports": fromReports,
  compare: compareModes,
  gate: gateDefaults,
  "sealed-default": isSealedDefault,
};

function main([command, ...args]) {
  const { rows, problems } = readManifest(readRepo(MANIFEST));
  if (command === "check") return check(rows, problems);
  if (Object.hasOwn(COMMANDS, command)) return COMMANDS[command](rows, args);
  console.error(
    "usage: sealed-parity.mjs check | run <mode> <out> [--edit-accuracy <gate.json>] | from-reports <reports-dir> <unsealed-out> <sealed-out> [--edit-accuracy-unsealed <gate.json>] [--edit-accuracy-sealed <gate.json>] | compare <unsealed> <sealed> <out> | gate <parity> | sealed-default",
  );
  return 2;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) process.exit(main(process.argv.slice(2)));
