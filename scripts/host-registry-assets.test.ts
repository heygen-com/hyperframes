import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

const repoRoot = resolve(import.meta.dirname, "..");

async function fixture() {
  const root = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "hf-host-assets-")));
  const item = join(root, "registry/blocks/test-item");
  fs.mkdirSync(item, { recursive: true });
  fs.mkdirSync(join(root, "scripts"));
  for (const name of ["host-registry-assets.ts", "entrypoint.ts"]) {
    fs.copyFileSync(join(repoRoot, "scripts", name), join(root, "scripts", name));
  }
  for (const name of ["packages", "node_modules"]) {
    fs.symlinkSync(join(repoRoot, name), join(root, name), "junction");
  }
  const source = join(item, "asset.png");
  const manifestPath = join(item, "registry-item.json");
  const bytes = Buffer.from("original asset bytes");
  fs.writeFileSync(source, bytes);
  const manifest = JSON.stringify({ name: "test-item", files: [{ path: "asset.png" }] });
  fs.writeFileSync(manifestPath, manifest);
  const { main } = await import(pathToFileURL(join(root, "scripts/host-registry-assets.ts")).href);
  return { root, source, manifestPath, manifest, bytes, main };
}

type Mocker = { mock: { method: typeof import("node:test").mock.method } };

/** The CDN as the script sees it: 403 for a name it does not hold, the stored bytes otherwise. */
function cdnHolding(t: Mocker, stored: Record<string, string> = {}) {
  const asked: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: Parameters<typeof fetch>[0]) => {
    asked.push(String(url));
    const body = stored[String(url).split("/").at(-1) ?? ""];
    return body === undefined ? new Response(null, { status: 403 }) : new Response(body);
  });
  return asked;
}

const sha256 = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");

test("staged bytes match their key, dry-run is unchanged, and no-upload preserves sources", async (t) => {
  const f = await fixture();
  cdnHolding(t);
  try {
    await f.main(["test-item", "--dry-run"]);
    assert.equal(fs.readFileSync(f.manifestPath, "utf8"), f.manifest);
    assert.equal(fs.existsSync(join(f.root, ".registry-assets-staging")), false);
    await f.main(["test-item", "--no-upload"]);
    const key = `${sha256(f.bytes)}.png`;
    assert.deepEqual(fs.readFileSync(join(f.root, ".registry-assets-staging", key)), f.bytes);
    assert.deepEqual(fs.readFileSync(f.source), f.bytes);
    const manifest = JSON.parse(fs.readFileSync(f.manifestPath, "utf8"));
    assert.equal(
      manifest.files[0].url,
      `https://static.heygen.ai/hyperframes-oss/registry-assets/${key}`,
    );
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

test("source replacement between planning and staging aborts before manifest publication", async (t) => {
  const f = await fixture();
  cdnHolding(t);
  const copy = fs.copyFileSync;
  t.mock.method(fs, "copyFileSync", (...args: Parameters<typeof copy>) => {
    if (args[0] === f.source) fs.writeFileSync(f.source, "replacement bytes");
    return copy(...args);
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(f.main(["test-item", "--no-upload"]), /Asset changed while staging/);
    assert.equal(fs.readFileSync(f.manifestPath, "utf8"), f.manifest);
    assert.equal(fs.readFileSync(f.source, "utf8"), "replacement bytes");
    assert.deepEqual(fs.readdirSync(join(f.root, ".registry-assets-staging")), []);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

test("a manifest path outside the item is refused before anything is staged or removed", async () => {
  const f = await fixture();
  try {
    const outside = join(f.root, "registry/blocks/secret.png");
    fs.writeFileSync(outside, "outside bytes");
    fs.writeFileSync(
      f.manifestPath,
      JSON.stringify({ name: "test-item", files: [{ path: "../secret.png" }] }),
    );
    await assert.rejects(f.main(["test-item", "--no-upload"]), /outside the item/);
    assert.equal(fs.readFileSync(outside, "utf8"), "outside bytes");
    assert.equal(fs.existsSync(join(f.root, ".registry-assets-staging")), false);
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

test("an asset that is a symlink is refused before its target is read", async () => {
  const f = await fixture();
  try {
    const outside = join(f.root, "secret.txt");
    fs.writeFileSync(outside, "outside bytes");
    fs.rmSync(f.source);
    fs.symlinkSync(outside, f.source);
    const manifest = fs.readFileSync(f.manifestPath, "utf8");
    await assert.rejects(f.main(["test-item", "--no-upload"]), /symlink/);
    assert.equal(fs.readFileSync(f.manifestPath, "utf8"), manifest);
    assert.equal(fs.readFileSync(outside, "utf8"), "outside bytes");
    assert.equal(fs.existsSync(join(f.root, ".registry-assets-staging")), false);
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

test("two files that differ get two names, and one that is already hosted is not staged again", async (t) => {
  const f = await fixture();
  const other = "other asset bytes";
  fs.writeFileSync(join(dirname(f.source), "other.png"), other);
  fs.writeFileSync(
    f.manifestPath,
    JSON.stringify({ name: "test-item", files: [{ path: "asset.png" }, { path: "other.png" }] }),
  );
  const asked = cdnHolding(t, { [`${sha256(other)}.png`]: other });
  try {
    await f.main(["test-item", "--no-upload"]);
    const base = "https://static.heygen.ai/hyperframes-oss/registry-assets";
    const names = [`${sha256(f.bytes)}.png`, `${sha256(other)}.png`];
    const manifest = JSON.parse(fs.readFileSync(f.manifestPath, "utf8"));
    assert.deepEqual(
      manifest.files.map((file: { url: string }) => file.url),
      names.map((name) => `${base}/${name}`),
    );
    assert.deepEqual(asked.sort(), names.map((name) => `${base}/${name}`).sort());
    assert.deepEqual(fs.readdirSync(join(f.root, ".registry-assets-staging")), [names[0]]);
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

test("a name the CDN already holds with other bytes stops the run before any manifest changes", async (t) => {
  const f = await fixture();
  cdnHolding(t, { [`${sha256(f.bytes)}.png`]: "bytes somebody else stored" });
  try {
    await assert.rejects(f.main(["test-item", "--no-upload"]), /already hosted with other bytes/);
    assert.equal(fs.readFileSync(f.manifestPath, "utf8"), f.manifest);
    assert.deepEqual(fs.readFileSync(f.source), f.bytes);
    assert.equal(fs.existsSync(join(f.root, ".registry-assets-staging")), false);
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

test("an answer that does not say whether the name is taken stops the run", async (t) => {
  const f = await fixture();
  t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 503 }));
  try {
    await assert.rejects(f.main(["test-item", "--no-upload"]), /HTTP 503/);
    assert.equal(fs.readFileSync(f.manifestPath, "utf8"), f.manifest);
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

test("the registry tracks no symlinks and every manifest path stays inside its item", () => {
  const listing = execFileSync("git", ["ls-files", "-s", "-z", "registry"], {
    cwd: repoRoot,
    encoding: "utf-8",
    maxBuffer: 64 * 1024 * 1024,
  });
  const entries = listing.split("\0").filter(Boolean);
  const symlinks = entries.filter((entry) => entry.startsWith("120000 "));
  assert.deepEqual(symlinks, []);
  const escaping = entries
    .map((entry) => entry.slice(entry.indexOf("\t") + 1))
    .filter((file) => file.endsWith("/registry-item.json") && fs.existsSync(join(repoRoot, file)))
    .flatMap((file) => {
      const itemDir = join(repoRoot, dirname(file));
      const manifest = JSON.parse(fs.readFileSync(join(repoRoot, file), "utf8")) as {
        files?: Array<{ path: string }>;
      };
      return (manifest.files ?? [])
        .filter(({ path }) => {
          const rel = relative(itemDir, resolve(itemDir, path));
          return rel === "" || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel);
        })
        .map(({ path }) => `${file}: ${path}`);
    });
  assert.deepEqual(escaping, []);
});
