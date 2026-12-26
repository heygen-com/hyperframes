import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import {
  PREVIEW_NONCE_HEADER,
  previewProof,
  STUDIO_KEY_HEADER,
  studioClientKey,
} from "../packages/core/src/previewProof.ts";

const SCRIPT = join(import.meta.dirname, "../.agents/skills/motion-doctrine/scripts/seam-gate.mjs");
const token = randomBytes(32).toString("hex");
const home = mkdtempSync(join(tmpdir(), "seam-gate-"));
const tokenDir =
  process.platform === "win32"
    ? join(home, "hyperframes")
    : join(home, ".local/state/hyperframes/auth");
mkdirSync(tokenDir, { recursive: true });
writeFileSync(join(tokenDir, "preview-token"), token, { mode: 0o600 });
after(() => rmSync(home, { recursive: true, force: true }));

/** A loopback listener answering 200 to everything; with `own` it proves itself as this user's preview does. */
async function listen(t, own, host = "127.0.0.1", port = 0) {
  const keys = [];
  const server = createServer((req, res) => {
    keys.push([req.url, req.headers[STUDIO_KEY_HEADER]]);
    const config = { isHyperframes: true, projectName: "p" };
    const endpoint = { address: req.socket.localAddress, port: req.socket.localPort };
    const proof = own && previewProof(req.headers[PREVIEW_NONCE_HEADER], endpoint, config, token);
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ ...config, ...(proof && { proof }) }));
  });
  await new Promise((done, fail) => server.once("error", fail).listen(port, host, done));
  t.after(() => server.close());
  return { port: server.address().port, keys, sent: () => keys.filter(([, key]) => key) };
}

function seamGate(...args) {
  const env = { ...process.env, HOME: home, USERPROFILE: home, LOCALAPPDATA: home };
  const child = spawn(process.execPath, [SCRIPT, "probe", "--t", "1", ...args], { env });
  let stderr = "";
  child.stderr.on("data", (chunk) => (stderr += chunk));
  return new Promise((done) => child.on("close", (code) => done({ code, stderr })));
}

test("a server that is not the user's preview never receives the key", async (t) => {
  const other = await listen(t, false);
  const { code, stderr } = await seamGate("--url", `http://localhost:${other.port}`);
  assert.equal(code, 2);
  assert.match(stderr, /is not a preview you started/);
  assert.ok(other.keys.length > 0);
  assert.deepEqual(other.sent(), []);
});

test("the user's own preview receives the key once it has answered the check", async (t) => {
  const own = await listen(t, true);
  const { stderr } = await seamGate("--url", `http://localhost:${own.port}`);
  assert.match(stderr, /could not resolve project id/);
  assert.deepEqual(own.keys, [
    ["/__hyperframes_config", undefined],
    ["/api/projects", studioClientKey(token)],
  ]);
});

test("a --comp-url on another server is checked too", async (t) => {
  const [own, other] = [await listen(t, true), await listen(t, false)];
  const { code, stderr } = await seamGate(
    ...["--url", `http://127.0.0.1:${own.port}`],
    ...["--comp-url", `http://127.0.0.1:${other.port}/index.html`],
  );
  assert.equal(code, 2);
  assert.match(stderr, /is not a preview you started/);
  assert.deepEqual(other.sent(), []);
});

test("--project stops when another server holds the chosen port", async () => {
  const seen = join(home, "seen.json");
  const listener = join(home, "listener.mjs");
  writeFileSync(
    listener,
    `import { createServer } from "node:http";
import { appendFileSync } from "node:fs";
createServer((req, res) => {
  appendFileSync(${JSON.stringify(seen)}, JSON.stringify(req.headers) + "\\n");
  res.end("{}");
}).listen(Number(process.argv[2]), "127.0.0.1");
`,
  );
  const { code, stderr } = await seamGate(
    ...["--project", home, "--server-cmd", `"${process.execPath}" "${listener}" {port}`],
  );
  assert.equal(code, 2);
  assert.match(stderr, /is not a preview you started/);
  assert.ok(!readFileSync(seen, "utf-8").includes(STUDIO_KEY_HEADER));
});
