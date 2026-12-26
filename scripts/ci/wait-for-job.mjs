import { execFileSync } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";

/** "go" once the named job of this run succeeded, "wait" while it is queued or running; any other end throws. */
export function jobVerdict(jobs, name) {
  const job = jobs.find((candidate) => candidate.name === name);
  if (!job) throw new Error(`This run has no job named "${name}".`);
  if (job.status !== "completed") return "wait";
  if (job.conclusion === "success") return "go";
  throw new Error(`"${name}" ended ${job.conclusion}, so this job cannot use what it makes.`);
}

// 15 s: up to a dozen lanes per run share the repository token's hourly API budget.
export async function waitForJob(
  name,
  readJobs,
  { intervalMs = 15_000, timeoutMs = 600_000 } = {},
) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const { jobs, cause } = readOrCause(readJobs);
    if (jobs && jobVerdict(jobs, name) === "go") return;
    if (Date.now() >= deadline)
      throw new Error(`"${name}" did not finish in ${timeoutMs / 1000} s.`, { cause });
    await sleep(intervalMs);
  }
}

// GitHub can answer 404 or 502 here for a moment; that says nothing about the job.
function readOrCause(readJobs) {
  try {
    return { jobs: readJobs() };
  } catch (cause) {
    console.warn(`Could not read this run's jobs, asking again: ${cause.message}`);
    return { cause };
  }
}

const runJobs = () =>
  JSON.parse(
    execFileSync(
      "gh",
      [
        "api",
        "--paginate",
        "--slurp",
        `repos/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}/jobs?filter=latest&per_page=100`,
      ],
      { encoding: "utf8", timeout: 60_000 },
    ),
  ).flatMap((page) => page.jobs);

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const name = process.argv[2];
  if (!name) throw new Error("usage: wait-for-job.mjs <job name>");
  await waitForJob(name, runJobs);
  console.log(`"${name}" succeeded.`);
}
