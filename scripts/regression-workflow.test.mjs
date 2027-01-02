import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import picomatch from "picomatch";
import { parse } from "yaml";

const root = join(import.meta.dirname, "..");
const workflow = parse(readFileSync(join(root, ".github", "workflows", "regression.yml"), "utf8"));
const buildImage = workflow.jobs["build-image"];
const uploadStep = buildImage.steps.find((step) => step.name === "Upload test Docker image");
const loadStep = workflow.jobs["regression-shards"].steps.find(
  (step) => step.name === "Load test Docker image",
);

const VALID_BODY = Buffer.from("ZSTD:fake-docker-tar-image-payload");
const VALID_DIGEST = createHash("sha256").update(VALID_BODY).digest("hex");

function missingRuntimeTools(required) {
  const missing = required.filter(
    (tool) => spawnSync("sh", ["-c", `command -v ${tool}`], { stdio: "ignore" }).status !== 0,
  );
  return missing.length > 0 ? `requires ${missing.join(", ")}` : false;
}

const runtimeSkip = missingRuntimeTools(["bash", "curl", "sha256sum", "mkfifo"]);

function makeFakeBin(dir) {
  writeFileSync(
    join(dir, "zstd"),
    `#!/bin/sh
data=$(cat)
case "$data" in
  ZSTD:*) printf '%s' "\${data#ZSTD:}" ;;
  *) echo "zstd: corrupt stream" >&2; exit 1 ;;
esac
`,
  );
  chmodSync(join(dir, "zstd"), 0o755);

  writeFileSync(
    join(dir, "docker"),
    `#!/bin/sh
[ "$1" = "load" ] || exit 1
cat > "$DOCKER_LOADED_FILE"
echo "Loaded image: hyperframes-producer:test"
`,
  );
  chmodSync(join(dir, "docker"), 0o755);

  writeFileSync(
    join(dir, "gh"),
    `#!/bin/sh
echo "gh should not be called" >&2
exit 99
`,
  );
  chmodSync(join(dir, "gh"), 0o755);
}

async function runLoadStep(handler, extraEnv = {}) {
  const dir = mkdtempSync(join(tmpdir(), "hf-regression-load-"));
  const loadedFile = join(dir, "loaded.bin");
  makeFakeBin(dir);
  const sockets = new Set();
  const server = createServer(handler);
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const apiUrl = `http://127.0.0.1:${port}`;

  try {
    const result = await new Promise((resolve, reject) => {
      const child = spawn(
        "bash",
        // GitHub's default run shell: pipefail comes only from the step itself.
        ["--noprofile", "--norc", "-e", "-c", loadStep.run],
        {
          detached: true,
          env: {
            ...process.env,
            PATH: `${dir}:${process.env.PATH ?? ""}`,
            GITHUB_API_URL: apiUrl,
            GITHUB_REPOSITORY: "heygen-com/hyperframes",
            GH_TOKEN: "test-token",
            ARTIFACT_ID: "4242",
            ARTIFACT_DIGEST: `sha256:${VALID_DIGEST}`,
            STALL_SECONDS: "1",
            ATTEMPT_SECONDS: "5",
            DOCKER_LOADED_FILE: loadedFile,
            ...extraEnv,
          },
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk) => {
        stdout += chunk;
      });
      child.stderr.on("data", (chunk) => {
        stderr += chunk;
      });
      // The whole group: a stalled curl outlives bash and holds the pipes open.
      const deadline = setTimeout(() => process.kill(-child.pid, "SIGKILL"), 60_000);
      child.on("error", reject);
      child.on("close", (code, signal) => {
        clearTimeout(deadline);
        resolve({ code, signal, stdout, stderr });
      });
    });
    let loaded = "";
    try {
      loaded = readFileSync(loadedFile, "utf8");
    } catch {
      // No payload reached docker load.
    }
    return { ...result, loaded };
  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  }
}

function checkFixtureArchive(pack, extract) {
  const dir = mkdtempSync(join(tmpdir(), "hf-regression-fixtures-"));
  const cwd = join(dir, "workspace");
  const temp = join(dir, "runner-temp");
  const output = join(dir, "output");
  const fixtures = join(cwd, "packages/producer/tests");
  const link = join(fixtures, "example/link");
  const run = (step, digest = "") =>
    spawnSync("bash", ["-e", "-c", step.run], {
      cwd,
      encoding: "utf8",
      env: { ...process.env, RUNNER_TEMP: temp, GITHUB_OUTPUT: output, FIXTURES_SHA256: digest },
    });
  try {
    mkdirSync(temp);
    mkdirSync(join(fixtures, "example"), { recursive: true });
    writeFileSync(join(fixtures, ".hidden"), "fixture");
    symlinkSync("../.hidden", link);
    const packed = run(pack);
    assert.equal(packed.status, 0, packed.stderr);
    const archive = readFileSync(join(temp, "regression-fixtures.tar"));
    const digest = createHash("sha256").update(archive).digest("hex");
    assert.equal(readFileSync(output, "utf8").trim(), `sha256=${digest}`);
    rmSync(join(cwd, "packages"), { recursive: true });

    for (const invalid of ["", "0".repeat(64)]) {
      assert.notEqual(run(extract, invalid).status, 0);
      assert.equal(existsSync(fixtures), false);
    }
    const restored = run(extract, digest);
    assert.equal(restored.status, 0, restored.stderr);
    assert.equal(readlinkSync(link), "../.hidden");
    assert.equal(readFileSync(link, "utf8"), "fixture");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("shards share verified fixtures and a bounded Docker image load", (t) => {
  const prepare = workflow.jobs["prepare-fixtures"];
  const shards = workflow.jobs["regression-shards"];
  assert.ok(prepare);
  assert.equal(prepare.needs, "changes");
  assert.equal(prepare.if, buildImage.if);
  assert.ok(shards.needs.includes("prepare-fixtures"));
  assert.ok(!shards.steps.some((step) => step.uses?.startsWith("actions/checkout@")));
  const [checkout, pack, upload] = prepare.steps;
  assert.match(checkout.uses, /^actions\/checkout@/);
  assert.equal(checkout.with.lfs, true);
  assert.equal(prepare.outputs.attempt, "${{ github.run_attempt }}");
  assert.equal(pack.id, "pack");
  assert.equal(prepare.outputs.sha256, "${{ steps.pack.outputs.sha256 }}");
  assert.match(upload.uses, /^actions\/upload-artifact@/);
  assert.equal(upload.with.name, "regression-fixtures-${{ github.run_attempt }}");
  assert.equal(upload.with.path, "${{ runner.temp }}/regression-fixtures.tar");
  const [download, extract, validate] = shards.steps;
  assert.match(download.uses, /^actions\/download-artifact@/);
  assert.equal(
    download.with.name,
    "regression-fixtures-${{ needs.prepare-fixtures.outputs.attempt }}",
  );
  assert.equal(download.with.path, "${{ runner.temp }}");
  assert.equal(extract.env.FIXTURES_SHA256, "${{ needs.prepare-fixtures.outputs.sha256 }}");
  assert.equal(validate.name, "Validate LFS files");
  const fixtureSkip =
    process.platform === "linux" && process.env.CI
      ? false
      : missingRuntimeTools(["bash", "tar", "sha256sum"]);
  if (fixtureSkip) t.diagnostic(`Skipping fixture archive round trip, ${fixtureSkip}`);
  else checkFixtureArchive(pack, extract);

  assert.equal(uploadStep.id, "upload-image");
  assert.equal(
    buildImage.outputs?.["artifact-id"],
    "${{ steps.upload-image.outputs.artifact-id }}",
  );
  assert.equal(
    buildImage.outputs?.["artifact-digest"],
    "${{ steps.upload-image.outputs.artifact-digest }}",
  );
  assert.equal(loadStep.env?.ARTIFACT_ID, "${{ needs.build-image.outputs.artifact-id }}");
  assert.equal(loadStep.env?.ARTIFACT_DIGEST, "${{ needs.build-image.outputs.artifact-digest }}");
  // All three attempts of 420 s have to fit.
  assert.ok(loadStep["timeout-minutes"] >= 22);
  assert.match(loadStep.run, /ATTEMPT_SECONDS:-420/);
  assert.doesNotMatch(loadStep.run, /\bgh api\b/);
});

test(
  "streams the uploaded artifact into docker load without sending the API token to blob storage",
  { skip: runtimeSkip },
  async () => {
    const res = await runLoadStep((req, reply) => {
      if (req.url === "/repos/heygen-com/hyperframes/actions/artifacts/4242/zip") {
        assert.equal(req.headers.authorization, "Bearer test-token");
        reply.writeHead(302, { Location: `http://${req.headers.host}/blob` });
        reply.end();
        return;
      }
      if (req.url === "/blob") {
        assert.equal(req.headers.authorization, undefined);
        reply.writeHead(200);
        reply.end(VALID_BODY);
        return;
      }
      reply.writeHead(404);
      reply.end();
    });

    assert.equal(res.code, 0, `stderr:\n${res.stderr}\nstdout:\n${res.stdout}`);
    assert.equal(res.loaded, "fake-docker-tar-image-payload");
  },
);

test(
  "a download that trickles above the stall limit is stopped and loaded again from a fresh link",
  { skip: runtimeSkip },
  async () => {
    let links = 0;
    const res = await runLoadStep((req, reply) => {
      if (req.url === "/repos/heygen-com/hyperframes/actions/artifacts/4242/zip") {
        links += 1;
        reply.writeHead(302, { Location: `http://${req.headers.host}/blob${links}` });
        reply.end();
        return;
      }
      reply.writeHead(200);
      if (req.url !== "/blob1") {
        reply.end(VALID_BODY);
        return;
      }
      reply.write("ZSTD:");
      const trickle = setInterval(() => reply.write("x".repeat(4096)), 200);
      reply.on("close", () => clearInterval(trickle));
    });

    assert.equal(res.code, 0, `stderr:\n${res.stderr}\nstdout:\n${res.stdout}`);
    assert.equal(links, 2);
    assert.match(res.stdout, /::warning::.*attempt 1 of 3/);
    assert.equal(res.loaded, "fake-docker-tar-image-payload");
  },
);

test(
  "an answer without a download link fails each attempt at once",
  { skip: runtimeSkip },
  async () => {
    const res = await runLoadStep((_req, reply) => {
      reply.writeHead(200);
      reply.end();
    });

    assert.notEqual(res.code, 0);
    assert.equal(res.signal, null);
    // 124 is timeout's own code: the attempt hung.
    assert.doesNotMatch(res.stdout, /exit 124/);
    assert.match(res.stdout, /attempt 3 of 3/);
  },
);

test(
  "stalled stream aborts with curl low-speed timeout (exit 28)",
  { skip: runtimeSkip },
  async () => {
    const res = await runLoadStep((req, reply) => {
      if (req.url === "/repos/heygen-com/hyperframes/actions/artifacts/4242/zip") {
        reply.writeHead(302, { Location: `http://${req.headers.host}/blob` });
        reply.end();
        return;
      }
      if (req.url === "/blob") {
        reply.writeHead(200);
        reply.write("ZSTD:part");
        // Hold the socket open with no further bytes until curl aborts on stall.
        return;
      }
      reply.writeHead(404);
      reply.end();
    });

    assert.equal(res.code, 28, `expected curl exit 28; stderr:\n${res.stderr}`);
    assert.match(res.stderr, /Operation too slow/i);
  },
);

test(
  "streamed bytes that do not match artifact-digest fail the step at once, without another attempt",
  { skip: runtimeSkip },
  async () => {
    let links = 0;
    const res = await runLoadStep((req, reply) => {
      if (req.url === "/repos/heygen-com/hyperframes/actions/artifacts/4242/zip") {
        links += 1;
        reply.writeHead(302, { Location: `http://${req.headers.host}/blob` });
        reply.end();
        return;
      }
      if (req.url === "/blob") {
        reply.writeHead(200);
        reply.end(Buffer.from("ZSTD:wrong-image-bytes"));
        return;
      }
      reply.writeHead(404);
      reply.end();
    });

    assert.notEqual(res.code, 0);
    assert.match(res.stdout, /digest mismatch/i);
    assert.equal(links, 1);
    assert.doesNotMatch(res.stdout, /attempt 1 of 3/);
  },
);

test("the regression filter covers Dockerfile.test inputs and skips unrelated docs", () => {
  const filter = workflow.jobs.changes.steps.find((step) => step.id === "filter");
  const matches = picomatch(parse(filter.with.filters).code, { dot: true });
  const sources = [];
  for (const line of readFileSync(join(root, "Dockerfile.test"), "utf8").split("\n")) {
    const [instruction, ...paths] = line.trim().split(/\s+/);
    if (instruction.toUpperCase() !== "COPY") continue;
    assert.ok(
      paths.length >= 2 && paths.every((path) => /^[\w.][\w./-]*$/.test(path)),
      `Unsupported Dockerfile.test COPY syntax: ${line}`,
    );
    sources.push(...paths.slice(0, -1));
  }
  assert.ok(sources.length > 0, "No Dockerfile.test COPY sources found");
  const files = execFileSync("git", ["ls-files", "-z", "--error-unmatch", "--", ...sources], {
    cwd: root,
    encoding: "utf8",
  })
    .split("\0")
    .filter(Boolean);
  for (const path of ["Dockerfile.test", "Dockerfile.test.dockerignore", ...files]) {
    assert.ok(matches(path), path);
  }
  assert.equal(matches("docs/catalog/blocks/bar-chart-race.mdx"), false);
});
