import { readFileSync } from "node:fs";

// usage: check-cli-auth-suites.mjs <vitest-json-report> <suite path relative to packages/cli>...
const [reportPath, ...suites] = process.argv.slice(2);
if (!reportPath || suites.length === 0) {
  console.error("usage: check-cli-auth-suites.mjs <vitest-json-report> <suite>...");
  process.exit(2);
}

const report = JSON.parse(readFileSync(reportPath, "utf8"));
const passedBySuite = new Map();
for (const file of report.testResults ?? []) {
  const name = String(file.name).replace(/\\/g, "/");
  const passed = (file.assertionResults ?? []).filter((t) => t.status === "passed").length;
  passedBySuite.set(name, passed);
}

const missing = suites.filter((suite) => {
  const entry = [...passedBySuite].find(([name]) => name.endsWith(`/packages/cli/${suite}`));
  return !entry || entry[1] === 0;
});
if (missing.length > 0) {
  for (const suite of missing)
    console.error(`::error::required CLI suite ran no passing tests: ${suite}`);
  process.exit(1);
}
console.log(`All ${suites.length} required CLI suites ran.`);
