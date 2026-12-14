import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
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

function missingRuntimeTools() {
  const required = ["bash", "curl", "timeout", "sha256sum", "mkfifo"];
  const missing = required.filter(
    (tool) => spawnSync("sh", ["-c", `command -v ${tool}`], { stdio: "ignore" }).status !== 0,
  );
  return missing.length > 0 ? `requires ${missing.join(", ")}` : false;
}

const runtimeSkip = missingRuntimeTools();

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
if [ -n "$DOCKER_TERM_IGNORE_PID_FILE" ]; then
  if [ ! -f "$DOCKER_TERM_IGNORE_PID_FILE" ]; then
    trap '' TERM
    echo "$$" > "$DOCKER_TERM_IGNORE_PID_FILE"
    exec sleep 30
  fi
  prev_pid=$(cat "$DOCKER_TERM_IGNORE_PID_FILE")
  if kill -0 "$prev_pid" 2>/dev/null; then
    echo "OVERLAP: prior loader $prev_pid still alive" >&2
    kill -9 "$prev_pid" 2>/dev/null || true
    exit 91
  fi
fi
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
        ["--noprofile", "--norc", "-eo", "pipefail", "-c", loadStep.run],
        {
          env: {
            ...process.env,
            PATH: `${dir}:${process.env.PATH ?? ""}`,
            GITHUB_API_URL: apiUrl,
            GITHUB_REPOSITORY: "heygen-com/hyperframes",
            GH_TOKEN: "test-token",
            ARTIFACT_ID: "4242",
            ARTIFACT_DIGEST: `sha256:${VALID_DIGEST}`,
            RETRY_DELAY_SECONDS: "0",
            STALL_SECONDS: "1",
            ATTEMPT_SECONDS: "5",
            KILL_GRACE_SECONDS: "1",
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
      child.on("error", reject);
      child.on("close", (code, signal) => resolve({ code, signal, stdout, stderr }));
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

test("build-image passes artifact id and digest straight to shards within a bounded two-attempt budget", () => {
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
  assert.doesNotMatch(loadStep.run, /\bgh api\b/);

  const attemptMatch = loadStep.run.match(/attempt_seconds="\$\{ATTEMPT_SECONDS:-(\d+)\}"/);
  const graceMatch = loadStep.run.match(/kill_grace_seconds="\$\{KILL_GRACE_SECONDS:-(\d+)\}"/);
  const delayMatch = loadStep.run.match(/retry_delay="\$\{RETRY_DELAY_SECONDS:-(\d+)\}"/);
  const loopMatch = loadStep.run.match(/for try in ([\d ]+);/);
  assert.ok(attemptMatch && graceMatch && delayMatch && loopMatch);
  const attempts = loopMatch[1].trim().split(/\s+/).length;
  assert.equal(attempts, 2);
  const worstCaseSeconds =
    attempts * (30 + Number(attemptMatch[1]) + Number(graceMatch[1])) + Number(delayMatch[1]);
  assert.equal(typeof loadStep["timeout-minutes"], "number");
  assert.ok(
    loadStep["timeout-minutes"] * 60 >= worstCaseSeconds + 120,
    `step timeout (${loadStep["timeout-minutes"] * 60}s) must fit worst-case retries (${worstCaseSeconds}s) with headroom`,
  );
});

test(
  "transient signed-URL lookup error retries inside the same loop and loads the image",
  { skip: runtimeSkip },
  async () => {
    let zipCalls = 0;
    let blobCalls = 0;
    const res = await runLoadStep((req, reply) => {
      if (req.url === "/repos/heygen-com/hyperframes/actions/artifacts/4242/zip") {
        zipCalls += 1;
        if (zipCalls === 1) {
          reply.writeHead(503);
          reply.end("transient upstream error");
          return;
        }
        reply.writeHead(302, { Location: `http://${req.headers.host}/blob` });
        reply.end();
        return;
      }
      if (req.url === "/blob") {
        blobCalls += 1;
        assert.equal(req.headers.authorization, undefined);
        reply.writeHead(200);
        reply.end(VALID_BODY);
        return;
      }
      reply.writeHead(404);
      reply.end();
    });

    assert.equal(res.code, 0, `stderr:\n${res.stderr}\nstdout:\n${res.stdout}`);
    assert.equal(zipCalls, 2);
    assert.equal(blobCalls, 1);
    assert.equal(res.loaded, "fake-docker-tar-image-payload");
  },
);

test(
  "stalled stream aborts within the stall bound and recovers on retry",
  { skip: runtimeSkip },
  async () => {
    let blobCalls = 0;
    const res = await runLoadStep((req, reply) => {
      if (req.url === "/repos/heygen-com/hyperframes/actions/artifacts/4242/zip") {
        reply.writeHead(302, { Location: `http://${req.headers.host}/blob` });
        reply.end();
        return;
      }
      if (req.url === "/blob") {
        blobCalls += 1;
        if (blobCalls === 1) {
          reply.writeHead(200);
          reply.write("ZSTD:part");
          // Hold the socket open with no further bytes until curl aborts on stall.
          return;
        }
        reply.writeHead(200);
        reply.end(VALID_BODY);
        return;
      }
      reply.writeHead(404);
      reply.end();
    });

    assert.equal(res.code, 0, `stderr:\n${res.stderr}\nstdout:\n${res.stdout}`);
    assert.equal(blobCalls, 2);
    assert.equal(res.loaded, "fake-docker-tar-image-payload");
  },
);

test(
  "digest mismatch warns and retries until a matching payload arrives",
  { skip: runtimeSkip },
  async () => {
    let blobCalls = 0;
    const res = await runLoadStep((req, reply) => {
      if (req.url === "/repos/heygen-com/hyperframes/actions/artifacts/4242/zip") {
        reply.writeHead(302, { Location: `http://${req.headers.host}/blob` });
        reply.end();
        return;
      }
      if (req.url === "/blob") {
        blobCalls += 1;
        reply.writeHead(200);
        reply.end(blobCalls === 1 ? Buffer.from("ZSTD:wrong-image-bytes") : VALID_BODY);
        return;
      }
      reply.writeHead(404);
      reply.end();
    });

    assert.equal(res.code, 0, `stderr:\n${res.stderr}\nstdout:\n${res.stdout}`);
    assert.equal(blobCalls, 2);
    assert.match(res.stdout, /digest mismatch/i);
    assert.equal(res.loaded, "fake-docker-tar-image-payload");
  },
);

test("digest mismatch on every attempt fails the step", { skip: runtimeSkip }, async () => {
  let blobCalls = 0;
  const res = await runLoadStep((req, reply) => {
    if (req.url === "/repos/heygen-com/hyperframes/actions/artifacts/4242/zip") {
      reply.writeHead(302, { Location: `http://${req.headers.host}/blob` });
      reply.end();
      return;
    }
    if (req.url === "/blob") {
      blobCalls += 1;
      reply.writeHead(200);
      reply.end(Buffer.from("ZSTD:wrong-image-bytes"));
      return;
    }
    reply.writeHead(404);
    reply.end();
  });

  assert.notEqual(res.code, 0);
  assert.equal(blobCalls, 2);
  assert.match(res.stdout, /digest mismatch/i);
});

test(
  "a SIGTERM-ignoring loader is killed before the retry starts",
  { skip: runtimeSkip },
  async () => {
    const markerDir = mkdtempSync(join(tmpdir(), "hf-regression-hang-"));
    try {
      let blobCalls = 0;
      const res = await runLoadStep(
        (req, reply) => {
          if (req.url === "/repos/heygen-com/hyperframes/actions/artifacts/4242/zip") {
            reply.writeHead(302, { Location: `http://${req.headers.host}/blob` });
            reply.end();
            return;
          }
          if (req.url === "/blob") {
            blobCalls += 1;
            reply.writeHead(200);
            reply.end(VALID_BODY);
            return;
          }
          reply.writeHead(404);
          reply.end();
        },
        {
          ATTEMPT_SECONDS: "1",
          KILL_GRACE_SECONDS: "1",
          DOCKER_TERM_IGNORE_PID_FILE: join(markerDir, "loader.pid"),
        },
      );

      assert.equal(res.code, 0, `stderr:\n${res.stderr}\nstdout:\n${res.stdout}`);
      assert.equal(blobCalls, 2);
      assert.equal(res.loaded, "fake-docker-tar-image-payload");
    } finally {
      rmSync(markerDir, { recursive: true, force: true });
    }
  },
);

test("loads cleanly when upload artifact-digest is empty", { skip: runtimeSkip }, async () => {
  const res = await runLoadStep(
    (req, reply) => {
      if (req.url === "/repos/heygen-com/hyperframes/actions/artifacts/4242/zip") {
        reply.writeHead(302, { Location: `http://${req.headers.host}/blob` });
        reply.end();
        return;
      }
      if (req.url === "/blob") {
        reply.writeHead(200);
        reply.end(VALID_BODY);
        return;
      }
      reply.writeHead(404);
      reply.end();
    },
    { ARTIFACT_DIGEST: "" },
  );

  assert.equal(res.code, 0, `stderr:\n${res.stderr}\nstdout:\n${res.stdout}`);
  assert.equal(res.loaded, "fake-docker-tar-image-payload");
});
