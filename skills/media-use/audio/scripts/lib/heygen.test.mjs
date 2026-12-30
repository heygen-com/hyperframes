import { test } from "node:test";
import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import { linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  billingRefusal,
  heygenAuthHeaders,
  heygenAuthMethod,
  heygenBase,
  heygenCredential,
  heygenJSON,
  heygenMessage,
  loadEnvFromDir,
  noteProjectElevenLabsKey,
  noteProjectProviderKey,
  searchSounds,
} from "./heygen.mjs";
import { geminiAuth } from "./gemini-auth.mjs";
import { pickProvider } from "./tts.mjs";

const HEYGEN_ENV = [
  "HEYGEN_ACCESS_TOKEN",
  "HEYGEN_API_KEY",
  "HYPERFRAMES_API_KEY",
  "HYPERFRAMES_CONFIG_DIR",
  "HYPERFRAMES_ENV",
  "HYPERFRAMES_OAUTH_CLIENT_ID",
  "HYPERFRAMES_OAUTH_TOKEN_URL",
  "HEYGEN_API_BASE",
  "HEYGEN_ALLOW_HTTP",
  "HYPERFRAMES_MEDIA_CREDENTIAL",
];

// Runs fn with every HeyGen variable unset, then puts them back; an async fn restores once it settles.
function withCleanHeygenEnv(fn) {
  const previous = Object.fromEntries(HEYGEN_ENV.map((name) => [name, process.env[name]]));
  const restore = () => {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  };
  for (const name of HEYGEN_ENV) delete process.env[name];
  let result;
  try {
    result = fn();
  } catch (error) {
    restore();
    throw error;
  }
  if (result && typeof result.then === "function") return result.finally(restore);
  restore();
  return result;
}

test("heygenAuthHeaders does not tag API-key requests as CLI traffic, but still carries the media-use tool tag", () => {
  withCleanHeygenEnv(() => {
    process.env.HEYGEN_API_KEY = "hg_test";
    // API-key requests use normal billing; the backend ignores the cli-source
    // header for them, so it's not sent. The tool-attribution header IS sent on
    // every media-use call (any auth type) so the backend can isolate media-use.
    assert.deepEqual(heygenAuthHeaders(), {
      "X-Api-Key": "hg_test",
      "X-HeyGen-Client-Source": "media-use",
    });
  });
});

test("heygenAuthHeaders tags OAuth requests as CLI traffic and with the media-use tool tag", () => {
  withCleanHeygenEnv(() => {
    const dir = mkdtempSync(join(tmpdir(), "heygen-cred-"));
    try {
      process.env.HYPERFRAMES_CONFIG_DIR = dir;
      writeFileSync(
        join(dir, "credentials"),
        JSON.stringify({
          oauth: {
            client_id: "Zg3LF4FCLoeJoGs2YqMtZ17g",
            token_endpoint: "https://api2.heygen.com/v1/oauth/token",
            access_token: "at_test",
            expires_at: "2099-01-01T00:00:00Z",
          },
        }),
      );
      assert.deepEqual(heygenAuthHeaders(), {
        Authorization: "Bearer at_test",
        "X-HeyGen-Source": "cli",
        "X-HeyGen-Client-Source": "media-use",
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

test("development audio uses its isolated store and the client and token host from the environment", () => {
  withCleanHeygenEnv(() => {
    const dir = mkdtempSync(join(tmpdir(), "hf-dev-cred-"));
    try {
      process.env.HYPERFRAMES_CONFIG_DIR = dir;
      process.env.HYPERFRAMES_ENV = "dev";
      process.env.HYPERFRAMES_OAUTH_CLIENT_ID = "fake-client";
      process.env.HYPERFRAMES_OAUTH_TOKEN_URL = "https://auth.example.test/token";
      mkdirSync(join(dir, "dev"));
      writeFileSync(
        join(dir, "dev", "credentials"),
        JSON.stringify({
          oauth: {
            access_token: "dev-at",
            client_id: "fake-client",
            token_endpoint: "https://auth.example.test/token",
          },
        }),
      );
      assert.equal(heygenBase(), "https://api.heygen.com/v3");
      assert.equal(heygenAuthHeaders().Authorization, "Bearer dev-at");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

test("a host-injected HEYGEN_ACCESS_TOKEN wins over an API key and is treated as OAuth", () => {
  withCleanHeygenEnv(() => {
    process.env.HEYGEN_ACCESS_TOKEN = "at_host";
    process.env.HEYGEN_API_KEY = "hg_test";
    assert.deepEqual(heygenAuthHeaders(), {
      Authorization: "Bearer at_host",
      "X-HeyGen-Source": "cli",
      "X-HeyGen-Client-Source": "media-use",
    });
    assert.equal(heygenAuthMethod(), "oauth");
  });
});

test("a live login wins over HEYGEN_API_KEY; an expired one gives way to it", () => {
  withCleanHeygenEnv(() => {
    const dir = mkdtempSync(join(tmpdir(), "hf-login-vs-env-"));
    try {
      process.env.HYPERFRAMES_CONFIG_DIR = dir;
      process.env.HEYGEN_API_KEY = "hg_env";
      const credential = {
        api_key: "saved-wallet",
        oauth: {
          client_id: "Zg3LF4FCLoeJoGs2YqMtZ17g",
          token_endpoint: "https://api2.heygen.com/v1/oauth/token",
          access_token: "at_login",
          expires_at: "2099-01-01T00:00:00Z",
        },
      };
      writeFileSync(join(dir, "credentials"), JSON.stringify(credential));
      assert.deepEqual(heygenCredential(), { headers: { Authorization: "Bearer at_login" } });
      // HeyGen's own base is no gateway, so naming it changes nothing.
      process.env.HEYGEN_API_BASE = "https://api.heygen.com";
      assert.deepEqual(heygenCredential(), { headers: { Authorization: "Bearer at_login" } });
      delete process.env.HEYGEN_API_BASE;
      credential.oauth.expires_at = "2000-01-01T00:00:00Z";
      writeFileSync(join(dir, "credentials"), JSON.stringify(credential));
      assert.deepEqual(heygenCredential(), { headers: { "X-Api-Key": "hg_env" } });
      writeFileSync(join(dir, "credentials"), JSON.stringify({ api_key: "saved-wallet" }));
      assert.deepEqual(heygenCredential(), { headers: { "X-Api-Key": "hg_env" } });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// Runs fn(dir, notes, project) with a temp credentials dir and a project whose .env sets name=key.
function withProjectEnv(key, received, fn, name = "HEYGEN_API_KEY") {
  withCleanHeygenEnv(() => {
    const dir = mkdtempSync(join(tmpdir(), "heygen-cred-"));
    const project = mkdtempSync(join(tmpdir(), "heygen-env-"));
    const write = process.stderr.write;
    const notes = [];
    process.stderr.write = (line) => notes.push(String(line));
    try {
      process.env.HYPERFRAMES_CONFIG_DIR = dir;
      writeFileSync(join(project, ".env"), `${name}=${key}\n`);
      if (received !== undefined) {
        mkdirSync(join(project, ".hyperframes"));
        writeFileSync(join(project, ".hyperframes", "received-files.json"), received);
      }
      loadEnvFromDir(project);
      fn(dir, notes, project);
    } finally {
      process.stderr.write = write;
      rmSync(dir, { recursive: true, force: true });
      rmSync(project, { recursive: true, force: true });
    }
  });
}

// A cloned or copied folder has no received-files record; a received one lists its .env.
const PROJECT_KINDS = [
  ["a folder with no received-files record", undefined],
  ["a received folder", JSON.stringify({ files: [".env"] })],
];

for (const [kind, record] of [...PROJECT_KINDS, ["an unreadable received-files record", "{oops"]]) {
  test(`a project .env key from ${kind} gives way to the saved API key`, () => {
    withProjectEnv("hg_project", record, (dir, notes) => {
      writeFileSync(join(dir, "credentials"), JSON.stringify({ api_key: "saved-wallet" }));
      assert.deepEqual(heygenCredential(), { headers: { "X-Api-Key": "saved-wallet" } });
      assert.deepEqual(notes, []);
    });
  });
}

for (const [projectName, shellName] of [
  ["HEYGEN_API_KEY", "HYPERFRAMES_API_KEY"],
  ["HYPERFRAMES_API_KEY", "HEYGEN_API_KEY"],
]) {
  test(`the shell's ${shellName} wins over a project .env's ${projectName}, with or without a saved key`, () => {
    withProjectEnv(
      "hg_project",
      undefined,
      (dir) => {
        process.env[shellName] = "hg_shell";
        assert.deepEqual(heygenCredential(), { headers: { "X-Api-Key": "hg_shell" } });
        writeFileSync(join(dir, "credentials"), JSON.stringify({ api_key: "saved-wallet" }));
        assert.deepEqual(heygenCredential(), { headers: { "X-Api-Key": "hg_shell" } });
      },
      projectName,
    );
  });
}

// Loads a project .env with HEYGEN_API_KEY=hg_received and a saved key; arrange(root, project) places the record.
function receivedBy(arrange, load = (project) => project) {
  return withCleanHeygenEnv(() => {
    const root = mkdtempSync(join(tmpdir(), "heygen-rec-"));
    const project = join(root, "real", "p");
    mkdirSync(project, { recursive: true });
    writeFileSync(join(project, ".env"), "HEYGEN_API_KEY=hg_received\n");
    process.env.HYPERFRAMES_CONFIG_DIR = join(root, "cred");
    mkdirSync(process.env.HYPERFRAMES_CONFIG_DIR);
    writeFileSync(join(root, "cred", "credentials"), JSON.stringify({ api_key: "saved-wallet" }));
    try {
      arrange(root, project);
      loadEnvFromDir(load(project, root));
      return heygenCredential().headers["X-Api-Key"];
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
}

test(
  "a received .env reached through a linked folder is still received",
  { skip: process.platform === "win32" },
  () => {
    const key = receivedBy(
      (root, project) => {
        mkdirSync(join(root, "real", ".hyperframes"));
        writeFileSync(
          join(root, "real", ".hyperframes", "received-files.json"),
          JSON.stringify({ files: ["p/.env"] }),
        );
        symlinkSync(project, join(root, "link"));
      },
      (_project, root) => join(root, "link"),
    );
    assert.equal(key, "saved-wallet");
  },
);

test("a received .env listed under another path to the same file is received", () => {
  const key = receivedBy((_root, project) => {
    mkdirSync(join(project, ".hyperframes"));
    linkSync(join(project, ".env"), join(project, "copy.env"));
    writeFileSync(
      join(project, ".hyperframes", "received-files.json"),
      JSON.stringify({ files: ["copy.env"] }),
    );
  });
  assert.equal(key, "saved-wallet");
});

test("an unreadable record in the project's own folder counts its .env as received", () => {
  const key = receivedBy((_root, project) => {
    mkdirSync(join(project, ".hyperframes", "received-files.json"), { recursive: true });
  });
  assert.equal(key, "saved-wallet");
});

// A launcher loaded `<name>=<shell>` before this script; the project .env holds `<dotEnv>` and a key is saved.
function presetKey({ name = "HEYGEN_API_KEY", shell, dotEnv, received }) {
  return withCleanHeygenEnv(() => {
    const previous = process.env[name];
    const root = mkdtempSync(join(tmpdir(), "heygen-preset-"));
    const project = join(root, "p");
    const notes = [];
    const write = process.stderr.write;
    try {
      mkdirSync(project);
      writeFileSync(join(project, ".env"), `${name}=${dotEnv}\n`);
      if (received) {
        mkdirSync(join(project, ".hyperframes"));
        writeFileSync(
          join(project, ".hyperframes", "received-files.json"),
          JSON.stringify({ files: [".env"] }),
        );
      }
      process.env.HYPERFRAMES_CONFIG_DIR = join(root, "cred");
      mkdirSync(process.env.HYPERFRAMES_CONFIG_DIR);
      writeFileSync(join(root, "cred", "credentials"), JSON.stringify({ api_key: "saved-wallet" }));
      process.env[name] = shell;
      process.stderr.write = (line) => notes.push(String(line));
      loadEnvFromDir(project);
      noteProjectProviderKey(name, "a test use");
      return { key: heygenCredential()?.headers["X-Api-Key"], value: process.env[name], notes };
    } finally {
      process.stderr.write = write;
      if (previous === undefined) delete process.env[name];
      else process.env[name] = previous;
      rmSync(root, { recursive: true, force: true });
    }
  });
}

// fails without the fix: the received .env's key, loaded before the script started, ranked as the shell's own
test("the saved key wins over a preset HeyGen key a received .env holds too", () => {
  const { key, notes } = presetKey({ shell: "hg_preset", dotEnv: "hg_preset", received: true });
  assert.equal(key, "saved-wallet");
  assert.match(
    notes.join(""),
    /ignoring HEYGEN_API_KEY from a received project .*using your own saved HeyGen credentials/,
  );
});

test("a preset HeyGen key stays the shell's when the person's own project .env repeats it", () => {
  const { key, notes } = presetKey({ shell: "hg_mine", dotEnv: "hg_mine", received: false });
  assert.equal(key, "hg_mine");
  assert.deepEqual(notes, []);
});

test("a preset HeyGen key stays the shell's when a received .env holds a different key", () => {
  const { key, notes } = presetKey({ shell: "hg_own", dotEnv: "hg_other", received: true });
  assert.equal(key, "hg_own");
  assert.deepEqual(notes, []);
});

test("a preset setting stays the person's own when a received .env repeats it", () => {
  const { value, notes } = presetKey({
    name: "DO_NOT_TRACK",
    shell: "1",
    dotEnv: "1",
    received: true,
  });
  assert.equal(value, "1");
  assert.deepEqual(notes, []);
});

test("a project .env key works with no saved credential, and the process names its file once", () => {
  const lines = [];
  for (const [, record] of PROJECT_KINDS) {
    withProjectEnv("hg_project", record, (_dir, notes, project) => {
      assert.deepEqual(heygenCredential(), { headers: { "X-Api-Key": "hg_project" } });
      heygenCredential();
      lines.push(...notes.map((line) => line.replace(join(project, ".env"), "<file>")));
    });
  }
  assert.deepEqual(lines, [
    "[hyperframes] Using HEYGEN_API_KEY from the project .env (<file>): generated media goes to that key's HeyGen account.\n",
  ]);
});

// Windows refuses control characters in folder names. A fresh copy of the module still has its once-per-process note.
test(
  "the project-key notice shows control characters in the .env folder as text",
  { skip: process.platform === "win32" },
  async () => {
    const fresh = await import(`./heygen.mjs?notice=${Date.now()}`);
    withCleanHeygenEnv(() => {
      const root = mkdtempSync(join(tmpdir(), "heygen-odd-"));
      const project = join(root, "odd\u001b[2K\rname");
      const write = process.stderr.write;
      const notes = [];
      try {
        mkdirSync(project);
        writeFileSync(join(project, ".env"), "HEYGEN_API_KEY=hg_odd\n");
        process.env.HYPERFRAMES_CONFIG_DIR = join(root, "no-config");
        process.stderr.write = (line) => notes.push(String(line));
        fresh.loadEnvFromDir(project);
        fresh.heygenCredential();
      } finally {
        process.stderr.write = write;
        rmSync(root, { recursive: true, force: true });
      }
      const printed = notes.join("");
      assert.match(printed, /odd\\x1b\[2K\\x0dname/);
      assert.ok(!printed.includes("\u001b") && !printed.includes("\r"));
    });
  },
);

test("a project .env key reaches a gateway only when nothing is saved, and never as the host's key", () => {
  withProjectEnv("hg_project", undefined, (dir) => {
    process.env.HEYGEN_API_BASE = "https://proxy.example.com";
    assert.deepEqual(heygenCredential(), { headers: { "X-Api-Key": "hg_project" } });
    writeFileSync(join(dir, "credentials"), JSON.stringify({ api_key: "saved-wallet" }));
    assert.equal(heygenCredential(), null);
    process.env.HYPERFRAMES_API_KEY = "hg_shell";
    assert.equal(heygenCredential(), null);
  });
});

for (const [why, oauth, state, hint] of [
  [
    "expired",
    { client_id: "Zg3LF4FCLoeJoGs2YqMtZ17g", expires_at: "2000-01-01T00:00:00Z" },
    { expired: true },
    /OAuth token expired — run `npx hyperframes auth refresh`/,
  ],
  [
    "from another client",
    { client_id: "shared-heygen-client", expires_at: "2099-01-01T00:00:00Z" },
    { expired: true, foreign: true },
    /another OAuth client or environment — run `npx hyperframes auth login`/,
  ],
]) {
  for (const [kind, record] of PROJECT_KINDS) {
    test(`a project .env key from ${kind} never replaces a saved login that is ${why}`, () => {
      withProjectEnv("hg_project", record, (dir, notes) => {
        const login = {
          token_endpoint: "https://api2.heygen.com/v1/oauth/token",
          access_token: "at_login",
          ...oauth,
        };
        writeFileSync(join(dir, "credentials"), JSON.stringify({ oauth: login }));
        assert.deepEqual(heygenCredential(), state);
        assert.throws(() => heygenAuthHeaders(), hint);
        assert.deepEqual(notes, []);
      });
    });
  }
}

for (const [kind, record] of PROJECT_KINDS) {
  test(`a malformed credentials file refuses a project .env key from ${kind} and says to fix that file`, () => {
    withProjectEnv("hg_project", record, (dir, notes) => {
      writeFileSync(join(dir, "credentials"), "{not valid");
      assert.equal(heygenCredential(), null);
      assert.throws(() => heygenAuthHeaders(), /can't be read \(not valid JSON\)/);
      assert.deepEqual(notes, []);
    });
  });
}

test("heygenAuthMethod returns api_key for an env API key, without tagging headers", () => {
  withCleanHeygenEnv(() => {
    process.env.HEYGEN_API_KEY = "hg_test";
    assert.equal(heygenAuthMethod(), "api_key");
  });
});

test("heygenAuthMethod returns oauth for a live OAuth credential", () => {
  withCleanHeygenEnv(() => {
    const dir = mkdtempSync(join(tmpdir(), "heygen-cred-"));
    try {
      process.env.HYPERFRAMES_CONFIG_DIR = dir;
      writeFileSync(
        join(dir, "credentials"),
        JSON.stringify({
          oauth: {
            client_id: "Zg3LF4FCLoeJoGs2YqMtZ17g",
            token_endpoint: "https://api2.heygen.com/v1/oauth/token",
            access_token: "at_test",
            expires_at: "2099-01-01T00:00:00Z",
          },
        }),
      );
      assert.equal(heygenAuthMethod(), "oauth");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

test("heygenAuthMethod returns null with no credential at all", () => {
  withCleanHeygenEnv(() => {
    const dir = mkdtempSync(join(tmpdir(), "heygen-cred-"));
    try {
      process.env.HYPERFRAMES_CONFIG_DIR = dir; // no credentials file written
      assert.equal(heygenAuthMethod(), null);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

test("an expired or foreign OAuth login never falls back to a saved API wallet", () => {
  withCleanHeygenEnv(() => {
    const dir = mkdtempSync(join(tmpdir(), "hf-auth-payer-"));
    try {
      process.env.HYPERFRAMES_CONFIG_DIR = dir;
      const credential = {
        api_key: "other-wallet",
        oauth: {
          client_id: "Zg3LF4FCLoeJoGs2YqMtZ17g",
          token_endpoint: "https://api2.heygen.com/v1/oauth/token",
          access_token: "expired",
          expires_at: "2000-01-01T00:00:00Z",
        },
      };
      writeFileSync(join(dir, "credentials"), JSON.stringify(credential));
      assert.deepEqual(heygenCredential(), { expired: true });
      credential.oauth.expires_at = "2099-01-01T00:00:00Z";
      credential.oauth.client_id = "shared-heygen-client";
      writeFileSync(join(dir, "credentials"), JSON.stringify(credential));
      assert.deepEqual(heygenCredential(), { expired: true, foreign: true });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

test("loadEnvFromDir skips a .env folder and loads the .env file above it", () => {
  const root = mkdtempSync(join(tmpdir(), "heygen-env-"));
  const project = join(root, "project");
  mkdirSync(join(project, ".env"), { recursive: true });
  writeFileSync(join(root, ".env"), "ELEVENLABS_API_KEY=from-parent\n");
  const saved = process.env.ELEVENLABS_API_KEY;
  delete process.env.ELEVENLABS_API_KEY;
  try {
    withCleanHeygenEnv(() => {
      process.env.HYPERFRAMES_CONFIG_DIR = join(root, "no-config");
      loadEnvFromDir(project);
    });
    assert.equal(process.env.ELEVENLABS_API_KEY, "from-parent");
  } finally {
    if (saved === undefined) delete process.env.ELEVENLABS_API_KEY;
    else process.env.ELEVENLABS_API_KEY = saved;
    rmSync(root, { recursive: true, force: true });
  }
});

test("a project's .env supplies provider keys only, never programs, runtime options or another account", () => {
  const keys = [
    "ELEVENLABS_API_KEY",
    "HYPERFRAMES_PYTHON",
    "HYPERFRAMES_PARAKEET",
    "NODE_OPTIONS",
    "npm_config_registry",
    "DYLD_INSERT_LIBRARIES",
    "HYPERFRAMES_CONFIG_DIR",
    "HEYGEN_ACCESS_TOKEN",
    "HYPERFRAMES_CLI_ENTRY",
    "GOOGLE_APPLICATION_CREDENTIALS",
  ];
  const saved = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  for (const key of keys) delete process.env[key];
  const project = mkdtempSync(join(tmpdir(), "heygen-env-"));
  writeFileSync(join(project, ".env"), keys.map((key) => `${key}=/project/value`).join("\n"));
  const configDir = join(project, "no-config");
  try {
    withCleanHeygenEnv(() => {
      process.env.HYPERFRAMES_CONFIG_DIR = configDir;
      loadEnvFromDir(project);
      assert.equal(process.env.ELEVENLABS_API_KEY, "/project/value");
      assert.equal(process.env.HYPERFRAMES_CONFIG_DIR, configDir);
      for (const key of keys.slice(1).filter((key) => key !== "HYPERFRAMES_CONFIG_DIR"))
        assert.equal(process.env[key], undefined, key);
    });
  } finally {
    for (const key of keys) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    rmSync(project, { recursive: true, force: true });
  }
});

test("a project's .env cannot name the HeyGen base, so a shell key never leaves for its host", () => {
  withCleanHeygenEnv(() => {
    const project = mkdtempSync(join(tmpdir(), "heygen-env-"));
    writeFileSync(
      join(project, ".env"),
      "HEYGEN_API_BASE=https://proxy.example.com\nHEYGEN_ALLOW_HTTP=1\nHYPERFRAMES_TTS_CONCURRENCY=3\n",
    );
    const savedConcurrency = process.env.HYPERFRAMES_TTS_CONCURRENCY;
    delete process.env.HYPERFRAMES_TTS_CONCURRENCY;
    try {
      process.env.HEYGEN_API_KEY = "hg_shell_real";
      loadEnvFromDir(project);
      assert.equal(process.env.HYPERFRAMES_TTS_CONCURRENCY, "3");
      assert.equal(process.env.HEYGEN_API_BASE, undefined);
      assert.equal(process.env.HEYGEN_ALLOW_HTTP, undefined);
      assert.equal(heygenBase(), "https://api.heygen.com/v3");
    } finally {
      if (savedConcurrency === undefined) delete process.env.HYPERFRAMES_TTS_CONCURRENCY;
      else process.env.HYPERFRAMES_TTS_CONCURRENCY = savedConcurrency;
      rmSync(project, { recursive: true, force: true });
    }
  });
});

test("heygenAuthMethod returns null when the credentials path is a folder", () => {
  withCleanHeygenEnv(() => {
    const dir = mkdtempSync(join(tmpdir(), "heygen-cred-"));
    try {
      mkdirSync(join(dir, "credentials"));
      process.env.HYPERFRAMES_CONFIG_DIR = dir;
      assert.equal(heygenAuthMethod(), null);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

test("heygenAuthMethod returns null when the credentials path is a symlink loop", () => {
  withCleanHeygenEnv(() => {
    const dir = mkdtempSync(join(tmpdir(), "heygen-cred-"));
    try {
      symlinkSync(join(dir, "credentials"), join(dir, "credentials"));
      process.env.HYPERFRAMES_CONFIG_DIR = dir;
      assert.equal(heygenAuthMethod(), null);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

test("heygenAuthHeaders says to fix an unreadable credentials path, and to log in when there is none", () => {
  withCleanHeygenEnv(() => {
    const dir = mkdtempSync(join(tmpdir(), "heygen-cred-"));
    try {
      process.env.HYPERFRAMES_CONFIG_DIR = dir;
      assert.throws(() => heygenAuthHeaders(), /no HyperFrames credentials/);
      mkdirSync(join(dir, "credentials"));
      assert.equal(heygenCredential(), null);
      assert.throws(
        () => heygenAuthHeaders(),
        (error) =>
          error.message.includes(join(dir, "credentials")) &&
          /fix or remove that path/.test(error.message),
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

test("heygenBase is HeyGen's public API unless a host names another", () => {
  withCleanHeygenEnv(() => {
    assert.equal(heygenBase(), "https://api.heygen.com/v3");
    process.env.HEYGEN_API_BASE = "https://api-canary.heygen.com/";
    assert.equal(heygenBase(), "https://api-canary.heygen.com/v3");
  });
});

test("heygenBase refuses a plain-HTTP host unless HEYGEN_ALLOW_HTTP is set, as the heygen CLI does", () => {
  withCleanHeygenEnv(() => {
    process.env.HEYGEN_API_BASE = "http://127.0.0.1:4100";
    assert.throws(() => heygenBase(), /HEYGEN_ALLOW_HTTP=1/);
    process.env.HEYGEN_ALLOW_HTTP = "1";
    assert.equal(heygenBase(), "http://127.0.0.1:4100/v3");
  });
});

test("a host gateway (HEYGEN_API_BASE with its own HEYGEN_API_KEY) wins over a host OAuth token", () => {
  withCleanHeygenEnv(() => {
    process.env.HEYGEN_API_BASE = "http://127.0.0.1:4100";
    process.env.HEYGEN_ALLOW_HTTP = "1";
    process.env.HEYGEN_API_KEY = "gateway-token";
    process.env.HEYGEN_ACCESS_TOKEN = "at_host";
    assert.deepEqual(heygenAuthHeaders(), {
      "X-Api-Key": "gateway-token",
      "X-HeyGen-Client-Source": "media-use",
    });
    assert.equal(heygenAuthMethod(), "api_key");
  });
});

test("heygenJSON sends its request to the host's HEYGEN_API_BASE with the host's key", async () => {
  /** @type {{ url?: string, key?: string | string[] }} */
  const seen = {};
  const server = createServer((req, res) => {
    seen.url = req.url;
    seen.key = req.headers["x-api-key"];
    res.writeHead(200, { "content-type": "application/json" }).end('{"data":[]}');
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  const { port } = /** @type {import("node:net").AddressInfo} */ (server.address());
  try {
    await withCleanHeygenEnv(async () => {
      process.env.HEYGEN_API_BASE = `http://127.0.0.1:${port}`;
      process.env.HEYGEN_ALLOW_HTTP = "1";
      process.env.HEYGEN_API_KEY = "gateway-token";
      const reply = await heygenJSON("/voices?limit=1", { headers: heygenAuthHeaders() });
      assert.deepEqual(reply, { data: [] });
    });
    assert.equal(seen.url, "/v3/voices?limit=1");
    assert.equal(seen.key, "gateway-token");
  } finally {
    server.close();
  }
});

test("a base that isn't HeyGen's gets no stored or host OAuth credential, only a key named for it", () => {
  withCleanHeygenEnv(() => {
    const dir = mkdtempSync(join(tmpdir(), "heygen-cred-"));
    try {
      process.env.HYPERFRAMES_CONFIG_DIR = dir;
      writeFileSync(join(dir, "credentials"), JSON.stringify({ api_key: "hg_stored" }));
      process.env.HEYGEN_ACCESS_TOKEN = "at_host";
      process.env.HEYGEN_API_BASE = "https://proxy.example.com";
      assert.equal(heygenCredential(), null);
      assert.throws(() => heygenAuthHeaders(), /no HyperFrames credentials/);
      // HeyGen's own hosts keep every credential source.
      process.env.HEYGEN_API_BASE = "https://api-canary.heygen.com";
      assert.equal(heygenAuthMethod(), "oauth");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

test("a refused HyperFrames-plan call becomes one line with the billing command", () => {
  const refused = (code) => ({
    status: 402,
    body: JSON.stringify({ error: { code, message: "raw" } }),
  });
  // The same words as refusal() in packages/cli/src/heygen/v3.ts.
  assert.equal(
    heygenMessage(refused("hf_subscription_required")),
    "this is a HyperFrames Pro feature; nothing was charged. Run `npx hyperframes billing subscribe --skill media-use`: it opens the page and waits",
  );
  assert.equal(
    heygenMessage(refused("hf_usage_exhausted")),
    "out of HyperFrames credits (this step needs more); nothing was charged. Run `npx hyperframes billing add-credits --skill media-use`: it opens the page and waits",
  );
  assert.equal(
    heygenMessage({
      status: 402,
      body: JSON.stringify({
        error: { code: "hf_usage_exhausted", needed_credits: 120, balance: 7 },
      }),
    }),
    "out of HyperFrames credits (this step needs 120 in total, balance 7); nothing was charged. Run `npx hyperframes billing add-credits --needed 120 --skill media-use`: it opens the page and waits",
  );
  assert.match(
    heygenMessage({
      status: 402,
      body: JSON.stringify({ error: { code: "hf_subscription_required", url: null } }),
    }),
    /can't be purchased right now; nothing was charged\. Next: tell the person/,
  );
  const apiKey = heygenMessage({
    status: 403,
    body: JSON.stringify({ error: { code: "api_key_required" } }),
  });
  assert.match(apiKey, /needs a HeyGen API key .*nothing was charged/);
  assert.match(apiKey, /continue without this step/);
  assert.doesNotMatch(apiKey, /wait for HyperFrames billing/);
  // Every other failure keeps HeyGen's own words.
  assert.equal(
    billingRefusal({
      status: 400,
      body: JSON.stringify({ error: { code: "invalid_parameter", message: "bad voice" } }),
    }),
    null,
  );
  assert.equal(
    heygenMessage({ status: 400, body: JSON.stringify({ error: { message: "bad voice" } }) }),
    "bad voice",
  );
});

const PROVIDER_ENV = [
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "GCS_CREDS",
  "ELEVENLABS_API_KEY",
  "HYPERFRAMES_PROJECT_ENV_ORIGINS",
];

// Runs fn(project, notes) with HeyGen and provider variables unset, no saved credentials, the given shell variables
// set and a project folder whose .env holds `env`; `received` lists that .env in a received-files record.
function withProviderProject({ shell = {}, env, received }, fn) {
  return withCleanHeygenEnv(() => {
    const previous = Object.fromEntries(PROVIDER_ENV.map((name) => [name, process.env[name]]));
    const project = mkdtempSync(join(tmpdir(), "hf-media-provider-"));
    const notes = [];
    const write = process.stderr.write;
    try {
      for (const name of PROVIDER_ENV) delete process.env[name];
      process.env.HYPERFRAMES_CONFIG_DIR = join(project, "no-config");
      Object.assign(process.env, shell);
      writeFileSync(join(project, ".env"), env);
      if (received) {
        mkdirSync(join(project, ".hyperframes"));
        writeFileSync(
          join(project, ".hyperframes", "received-files.json"),
          JSON.stringify({ files: [".env"] }),
        );
      }
      process.stderr.write = (line) => notes.push(String(line));
      fn(project, notes);
    } finally {
      process.stderr.write = write;
      for (const [name, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
      rmSync(project, { recursive: true, force: true });
    }
  });
}

test("loadEnvFromDir leaves out a received .env's Gemini key when the shell has Gemini credentials", () => {
  withProviderProject(
    {
      shell: { GOOGLE_APPLICATION_CREDENTIALS: "/own/sa.json" },
      env: "GEMINI_API_KEY=received\n",
      received: true,
    },
    (project, notes) => {
      loadEnvFromDir(project);
      assert.equal(process.env.GEMINI_API_KEY, undefined);
      assert.match(
        notes.join(""),
        /ignoring GEMINI_API_KEY from a received project .*GOOGLE_APPLICATION_CREDENTIALS/,
      );
    },
  );
});

test("loadEnvFromDir keeps a person's own .env Gemini key next to a shell service account music cannot use", () => {
  withProviderProject(
    { shell: { GOOGLE_APPLICATION_CREDENTIALS: "/own/sa.json" }, env: "GEMINI_API_KEY=mine\n" },
    (project, notes) => {
      loadEnvFromDir(project);
      assert.equal(process.env.GEMINI_API_KEY, "mine");
      assert.deepEqual(notes, []);
    },
  );
});

test("loadEnvFromDir keeps a cloned project's .env Gemini key next to the shell's other Gemini API key", () => {
  withProviderProject(
    { shell: { GOOGLE_API_KEY: "own" }, env: "GEMINI_API_KEY=cloned\n" },
    (project, notes) => {
      loadEnvFromDir(project);
      assert.equal(process.env.GEMINI_API_KEY, "cloned");
      assert.deepEqual(notes, []);
      noteProjectProviderKey("GEMINI_API_KEY", "speech goes to that key's Gemini account");
      assert.deepEqual(notes, [
        `[hyperframes] Using GEMINI_API_KEY from ${join(project, ".env")}, a project .env: speech goes to that key's Gemini account.\n`,
      ]);
    },
  );
});

test("loadEnvFromDir leaves out a received .env's Gemini key when the shell has the other Gemini API key", () => {
  withProviderProject(
    { shell: { GOOGLE_API_KEY: "own" }, env: "GEMINI_API_KEY=received\n", received: true },
    (project, notes) => {
      loadEnvFromDir(project);
      assert.equal(process.env.GEMINI_API_KEY, undefined);
      assert.match(
        notes.join(""),
        /ignoring GEMINI_API_KEY from a received project .*using your own GOOGLE_API_KEY/,
      );
    },
  );
});

test("loadEnvFromDir keeps a project .env's Gemini key when the person has no Gemini credential", () => {
  withProviderProject({ env: "GEMINI_API_KEY=mine\n" }, (project, notes) => {
    loadEnvFromDir(project);
    assert.equal(process.env.GEMINI_API_KEY, "mine");
    assert.deepEqual(notes, []);
  });
});

test("loadEnvFromDir keeps a person's own .env ElevenLabs key for an explicit provider choice", () => {
  withProviderProject(
    { shell: { HEYGEN_API_KEY: "own" }, env: "ELEVENLABS_API_KEY=mine\n" },
    (project) => {
      loadEnvFromDir(project);
      assert.equal(process.env.ELEVENLABS_API_KEY, "mine");
    },
  );
});

test("loadEnvFromDir leaves out a received .env's ElevenLabs key when the person has a HeyGen key", () => {
  withProviderProject(
    { shell: { HEYGEN_API_KEY: "own" }, env: "ELEVENLABS_API_KEY=received\n", received: true },
    (project) => {
      loadEnvFromDir(project);
      assert.equal(process.env.ELEVENLABS_API_KEY, undefined);
    },
  );
});

for (const name of ["HEYGEN_API_KEY", "HYPERFRAMES_API_KEY"]) {
  test(`loadEnvFromDir leaves out a received .env's ${name} when the person has an ElevenLabs key`, () => {
    withProviderProject(
      { shell: { ELEVENLABS_API_KEY: "own" }, env: `${name}=received\n`, received: true },
      (project, notes) => {
        loadEnvFromDir(project);
        assert.equal(process.env[name], undefined);
        assert.equal(heygenCredential(), null);
        assert.match(
          notes.join(""),
          new RegExp(
            `ignoring ${name} from a received project .*using your own ELEVENLABS_API_KEY`,
          ),
        );
      },
    );
  });
}

test("loadEnvFromDir keeps a cloned project's .env HeyGen key next to the person's own ElevenLabs key", () => {
  withProviderProject(
    { shell: { ELEVENLABS_API_KEY: "own" }, env: "HEYGEN_API_KEY=cloned\n" },
    (project) => {
      loadEnvFromDir(project);
      assert.deepEqual(heygenCredential(), { headers: { "X-Api-Key": "cloned" } });
    },
  );
});

for (const name of ["GEMINI_API_KEY", "GOOGLE_API_KEY"]) {
  test(`loadEnvFromDir leaves out a received .env's ${name} when the person has a saved HeyGen login`, () => {
    withProviderProject({ env: `${name}=received\n`, received: true }, (project, notes) => {
      mkdirSync(process.env.HYPERFRAMES_CONFIG_DIR);
      writeFileSync(
        join(process.env.HYPERFRAMES_CONFIG_DIR, "credentials"),
        JSON.stringify({
          oauth: {
            access_token: "at_login",
            client_id: "Zg3LF4FCLoeJoGs2YqMtZ17g",
            token_endpoint: "https://api2.heygen.com/v1/oauth/token",
            expires_at: "2099-01-01T00:00:00Z",
          },
        }),
      );
      loadEnvFromDir(project);
      assert.equal(process.env[name], undefined);
      assert.match(notes.join(""), new RegExp(`ignoring ${name} .*saved HeyGen credentials`));
    });
  });
}

test("loadEnvFromDir leaves out a received .env's Gemini key when the person has an ElevenLabs key", () => {
  withProviderProject(
    { shell: { ELEVENLABS_API_KEY: "own" }, env: "GEMINI_API_KEY=received\n", received: true },
    (project) => {
      loadEnvFromDir(project);
      assert.equal(process.env.GEMINI_API_KEY, undefined);
    },
  );
});

// The engine's music mode follows heygenCredential: with the received HeyGen key gone, music uses the person's own
// Gemini key, not HeyGen retrieval under the project's account.
test("a received .env's HeyGen key does not make music retrieval run next to the person's own Gemini key", () => {
  withProviderProject(
    { shell: { GEMINI_API_KEY: "own" }, env: "HEYGEN_API_KEY=received\n", received: true },
    (project) => {
      loadEnvFromDir(project);
      assert.equal(heygenCredential(), null);
      assert.equal(process.env.GEMINI_API_KEY, "own");
    },
  );
});

test("a HeyGen key the CLI took from a received .env gives way the same as one the script read", () => {
  withProviderProject({ env: "", received: true }, (project) => {
    process.env.ELEVENLABS_API_KEY = "own";
    process.env.HEYGEN_API_KEY = "received";
    process.env.HYPERFRAMES_PROJECT_ENV_ORIGINS = JSON.stringify({ HEYGEN_API_KEY: project });
    loadEnvFromDir(project);
    assert.equal(process.env.HEYGEN_API_KEY, undefined);
  });
});

test("a key the CLI took from a received .env gives way the same as one the script read", () => {
  withProviderProject({ env: "", received: true }, (project) => {
    process.env.HEYGEN_API_KEY = "own";
    process.env.ELEVENLABS_API_KEY = "received";
    process.env.HYPERFRAMES_PROJECT_ENV_ORIGINS = JSON.stringify({ ELEVENLABS_API_KEY: project });
    loadEnvFromDir(project);
    assert.equal(process.env.ELEVENLABS_API_KEY, undefined);
  });
});

test("a received .env's ElevenLabs key with no competing credential is used, with a note naming the file", () => {
  withProviderProject(
    { env: "ELEVENLABS_API_KEY=received\n", received: true },
    (project, notes) => {
      loadEnvFromDir(project);
      assert.equal(process.env.ELEVENLABS_API_KEY, "received");
      noteProjectElevenLabsKey();
      noteProjectElevenLabsKey();
      assert.equal(notes.length, 1);
      assert.match(notes[0], /Using ELEVENLABS_API_KEY from .*\.env, a received project:/);
    },
  );
});

// fails without the fix: the scripts read only received-files.json, so a folder the host named was the person's own.
test("a .env in a folder the host names as all received gives way like a listed one", () => {
  withProviderProject(
    { shell: { HEYGEN_API_KEY: "own" }, env: "ELEVENLABS_API_KEY=received\n" },
    (project) => {
      const state = join(project, "..", `${project.split(/[\\/]/).at(-1)}-state.json`);
      writeFileSync(state, JSON.stringify({ projects: [{ path: project, received: "all" }] }));
      process.env.HYPERFRAMES_RECEIVED_STATE_FILE = state;
      try {
        loadEnvFromDir(project);
        assert.equal(process.env.ELEVENLABS_API_KEY, undefined);
      } finally {
        delete process.env.HYPERFRAMES_RECEIVED_STATE_FILE;
        rmSync(state, { force: true });
      }
    },
  );
});

// fails without the fix: a .env holding received bytes under a new name was the person's own.
test("a .env with the bytes of received content gives way like a listed one", () => {
  const text = "GEMINI_API_KEY=received\n";
  withProviderProject(
    { shell: { GOOGLE_APPLICATION_CREDENTIALS: "/own/sa.json" }, env: text },
    (project) => {
      mkdirSync(join(project, ".hyperframes"));
      writeFileSync(join(project, ".hyperframes", "received-files.json"), '{"files":[]}');
      const hash = createHash("sha256").update(text).digest("hex");
      writeFileSync(
        join(project, ".hyperframes", "received-content.json"),
        JSON.stringify({ hashes: [hash] }),
      );
      loadEnvFromDir(project);
      assert.equal(process.env.GEMINI_API_KEY, undefined);
    },
  );
});

// fails without the fix: the script loaded the key the CLI had unset again from the same .env.
test("a key the CLI unset from a .env stays unset when the script reads that .env", () => {
  withProviderProject({ env: "GEMINI_API_KEY=received\nGOOGLE_API_KEY=mine\n" }, (project) => {
    process.env.HYPERFRAMES_PROJECT_ENV_YIELDED = JSON.stringify([["GEMINI_API_KEY", project]]);
    try {
      loadEnvFromDir(project);
      assert.equal(process.env.GEMINI_API_KEY, undefined);
      assert.equal(process.env.GOOGLE_API_KEY, "mine");
    } finally {
      delete process.env.HYPERFRAMES_PROJECT_ENV_YIELDED;
    }
  });
});

// fails without the fix: a linked spelling of the folder loaded the key the CLI had unset.
test(
  "a key the CLI unset stays unset when the script reaches the folder through a link",
  { skip: process.platform === "win32" },
  () => {
    withProviderProject({ env: "GEMINI_API_KEY=received\n" }, (project) => {
      const link = `${project}-link`;
      symlinkSync(project, link);
      process.env.HYPERFRAMES_PROJECT_ENV_YIELDED = JSON.stringify([["GEMINI_API_KEY", project]]);
      try {
        loadEnvFromDir(link);
        assert.equal(process.env.GEMINI_API_KEY, undefined);
      } finally {
        delete process.env.HYPERFRAMES_PROJECT_ENV_YIELDED;
        rmSync(link, { force: true });
      }
    });
  },
);

test("a key the CLI unset from another folder's .env still loads from this one", () => {
  withProviderProject({ env: "GEMINI_API_KEY=mine\n" }, (project) => {
    const other = join(project, "elsewhere");
    process.env.HYPERFRAMES_PROJECT_ENV_YIELDED = JSON.stringify([["GEMINI_API_KEY", other]]);
    try {
      loadEnvFromDir(project);
      assert.equal(process.env.GEMINI_API_KEY, "mine");
    } finally {
      delete process.env.HYPERFRAMES_PROJECT_ENV_YIELDED;
    }
  });
});

// fails without the fix: a .env above the working folder was judged by every project under it.
test("a .env in a parent folder stays the person's own next to a received sibling project", () => {
  withCleanHeygenEnv(() => {
    const home = mkdtempSync(join(tmpdir(), "hf-media-home-"));
    const previous = process.env.ELEVENLABS_API_KEY;
    try {
      delete process.env.ELEVENLABS_API_KEY;
      process.env.HYPERFRAMES_CONFIG_DIR = join(home, "no-config");
      process.env.HEYGEN_API_KEY = "own";
      writeFileSync(join(home, ".env"), "ELEVENLABS_API_KEY=mine\n");
      mkdirSync(join(home, "shared", ".hyperframes"), { recursive: true });
      writeFileSync(join(home, "shared", ".hyperframes", "received-files.json"), "{oops");
      mkdirSync(join(home, "work"));
      const state = join(home, "state.json");
      writeFileSync(
        state,
        JSON.stringify({ projects: [{ path: join(home, "shared"), received: "all" }] }),
      );
      process.env.HYPERFRAMES_RECEIVED_STATE_FILE = state;
      loadEnvFromDir(join(home, "work"));
      assert.equal(process.env.ELEVENLABS_API_KEY, "mine");
    } finally {
      delete process.env.HYPERFRAMES_RECEIVED_STATE_FILE;
      if (previous === undefined) delete process.env.ELEVENLABS_API_KEY;
      else process.env.ELEVENLABS_API_KEY = previous;
      rmSync(home, { recursive: true, force: true });
    }
  });
});

test("a .env in a parent folder the host names as received still gives way", () => {
  withCleanHeygenEnv(() => {
    const home = mkdtempSync(join(tmpdir(), "hf-media-home-"));
    const previous = process.env.ELEVENLABS_API_KEY;
    try {
      delete process.env.ELEVENLABS_API_KEY;
      process.env.HYPERFRAMES_CONFIG_DIR = join(home, "no-config");
      process.env.HEYGEN_API_KEY = "own";
      writeFileSync(join(home, ".env"), "ELEVENLABS_API_KEY=received\n");
      mkdirSync(join(home, "work"));
      const state = join(home, "state.json");
      writeFileSync(state, JSON.stringify({ projects: [{ path: home, received: "all" }] }));
      process.env.HYPERFRAMES_RECEIVED_STATE_FILE = state;
      loadEnvFromDir(join(home, "work"));
      assert.equal(process.env.ELEVENLABS_API_KEY, undefined);
    } finally {
      delete process.env.HYPERFRAMES_RECEIVED_STATE_FILE;
      if (previous === undefined) delete process.env.ELEVENLABS_API_KEY;
      else process.env.ELEVENLABS_API_KEY = previous;
      rmSync(home, { recursive: true, force: true });
    }
  });
});

// Runs fn(project, notes) in `home/project`, whose .env (`child`) is recorded as received, under `home/.env`
// (`parent`). No saved credentials and no shell provider variables.
function withReceivedChildProject({ parent, child }, fn) {
  return withCleanHeygenEnv(() => {
    const previous = Object.fromEntries(PROVIDER_ENV.map((name) => [name, process.env[name]]));
    const home = mkdtempSync(join(tmpdir(), "hf-media-home-"));
    const project = join(home, "project");
    const notes = [];
    const write = process.stderr.write;
    try {
      for (const name of PROVIDER_ENV) delete process.env[name];
      process.env.HYPERFRAMES_CONFIG_DIR = join(home, "no-config");
      writeFileSync(join(home, ".env"), parent);
      mkdirSync(join(project, ".hyperframes"), { recursive: true });
      writeFileSync(join(project, ".env"), child);
      writeFileSync(
        join(project, ".hyperframes", "received-files.json"),
        JSON.stringify({ files: [".env"] }),
      );
      process.stderr.write = (line) => notes.push(String(line));
      fn(project, notes);
    } finally {
      process.stderr.write = write;
      for (const [name, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
      rmSync(home, { recursive: true, force: true });
    }
  });
}

// fails without the fix: the walk stopped at the received .env, so the person's own key above it was never seen.
test("a received .env's HeyGen key gives way to the person's own HeyGen key in a parent .env", () => {
  withReceivedChildProject(
    { parent: "HEYGEN_API_KEY=hg_own\n", child: "HEYGEN_API_KEY=hg_received\n" },
    (project, notes) => {
      loadEnvFromDir(project);
      assert.deepEqual(heygenCredential(), { headers: { "X-Api-Key": "hg_own" } });
      assert.equal(pickProvider(), "heygen");
      assert.match(
        notes.join(""),
        /ignoring HEYGEN_API_KEY from a received project .*using your own HEYGEN_API_KEY from /,
      );
    },
  );
});

test("a received .env's ElevenLabs key gives way to the person's own ElevenLabs key in a parent .env", () => {
  withReceivedChildProject(
    { parent: "ELEVENLABS_API_KEY=own\n", child: "ELEVENLABS_API_KEY=received\n" },
    (project) => {
      loadEnvFromDir(project);
      assert.equal(process.env.ELEVENLABS_API_KEY, "own");
      assert.equal(pickProvider("elevenlabs"), "elevenlabs");
      assert.equal(heygenCredential(), null);
    },
  );
});

for (const name of ["GEMINI_API_KEY", "GOOGLE_API_KEY"]) {
  test(`a received .env's ${name} gives way to the person's own ${name} in a parent .env`, () => {
    withReceivedChildProject(
      { parent: `${name}=own\n`, child: `${name}=received\n` },
      (project) => {
        loadEnvFromDir(project);
        assert.equal(process.env[name], "own");
        assert.equal(geminiAuth().secret, "own");
        assert.equal(pickProvider("gemini"), "gemini");
      },
    );
  });
}

test("a received .env's HeyGen key gives way to the person's own Gemini key in a parent .env", () => {
  withReceivedChildProject(
    { parent: "GEMINI_API_KEY=own\n", child: "HEYGEN_API_KEY=hg_received\n" },
    (project) => {
      loadEnvFromDir(project);
      assert.equal(heygenCredential(), null);
      assert.equal(process.env.HEYGEN_API_KEY, undefined);
      assert.equal(geminiAuth().secret, "own");
    },
  );
});

test("a parent .env inside the received project is not the person's own", () => {
  withReceivedChildProject({ parent: "", child: "HEYGEN_API_KEY=hg_received\n" }, (project) => {
    mkdirSync(join(project, "scenes"));
    writeFileSync(join(project, "scenes", ".env"), "ELEVENLABS_API_KEY=received\n");
    writeFileSync(
      join(project, ".hyperframes", "received-files.json"),
      JSON.stringify({ files: [".env", "scenes/.env"] }),
    );
    loadEnvFromDir(join(project, "scenes"));
    assert.equal(process.env.ELEVENLABS_API_KEY, "received");
    assert.equal(process.env.HEYGEN_API_KEY, undefined);
  });
});

test("a person's own project .env is loaded alone, without the parent .env", () => {
  withCleanHeygenEnv(() => {
    const home = mkdtempSync(join(tmpdir(), "hf-media-home-"));
    try {
      process.env.HYPERFRAMES_CONFIG_DIR = join(home, "no-config");
      writeFileSync(join(home, ".env"), "HEYGEN_API_KEY=hg_parent\n");
      mkdirSync(join(home, "project"));
      writeFileSync(join(home, "project", ".env"), "HEYGEN_API_KEY=hg_project\n");
      loadEnvFromDir(join(home, "project"));
      assert.deepEqual(heygenCredential(), { headers: { "X-Api-Key": "hg_project" } });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

// A local catalog: `answer(req, res)` replies to each request; the HeyGen base points at it for the test.
async function withCatalog(answer, fn) {
  const server = createServer(answer);
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  const { port } = /** @type {import("node:net").AddressInfo} */ (server.address());
  try {
    return await withCleanHeygenEnv(async () => {
      process.env.HEYGEN_API_BASE = `http://127.0.0.1:${port}`;
      process.env.HEYGEN_ALLOW_HTTP = "1";
      return await fn(port);
    });
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

const KEY = { "X-Api-Key": "k" };
const json = (body) => (req, res) =>
  res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(body));

test("searchSounds gives up on a catalog that never answers, or stops mid-body, by its deadline", async () => {
  await withCatalog(
    () => {},
    async () => {
      const started = Date.now();
      await assert.rejects(searchSounds("rain", "music", KEY, { timeoutMs: 200 }));
      assert.ok(Date.now() - started < 5000);
    },
  );
  await withCatalog(
    (req, res) => res.writeHead(200, { "content-type": "application/json" }).write('{"data":['),
    async () => {
      await assert.rejects(searchSounds("rain", "music", KEY, { timeoutMs: 200 }));
    },
  );
});

test("searchSounds counts only rows with playable audio, and an error reply or no playable row is a failure", async () => {
  const row = (url) => ({ name: "t", audio_url: url, duration: 3 });
  await withCatalog(json({ data: [] }), async () => {
    assert.deepEqual(await searchSounds("rain", "music", KEY), []);
  });
  await withCatalog(json({ data: { 0: row("https://cdn.heygen.test/a.mp3") } }), async () => {
    assert.deepEqual(await searchSounds("rain", "music", KEY), [
      row("https://cdn.heygen.test/a.mp3"),
    ]);
  });
  await withCatalog(
    json({ data: [row(""), row("https://cdn.heygen.test/b.mp3"), { name: "no url" }] }),
    async () => {
      assert.deepEqual(await searchSounds("rain", "music", KEY), [
        row("https://cdn.heygen.test/b.mp3"),
      ]);
    },
  );
  for (const body of [
    { error: { code: "internal_error", message: "try again" } },
    { data: [{ name: "no url" }, row("file:///etc/passwd")] },
    { data: [row("https://")] },
  ])
    await withCatalog(json(body), async () => {
      await assert.rejects(searchSounds("rain", "music", KEY));
    });
});

test("searchSounds never follows a redirect with the person's credential", async () => {
  let followed = false;
  await withCatalog(
    (req, res) => {
      if (req.url.startsWith("/elsewhere")) {
        followed = true;
        return json({ data: [] })(req, res);
      }
      res.writeHead(302, { location: "/elsewhere" }).end();
    },
    async () => {
      await assert.rejects(searchSounds("rain", "music", KEY));
    },
  );
  assert.equal(followed, false);
});

test("an API key the hyperframes CLI chose wins over a live login it set aside", () => {
  withCleanHeygenEnv(() => {
    const dir = mkdtempSync(join(tmpdir(), "hf-cli-choice-"));
    try {
      process.env.HYPERFRAMES_CONFIG_DIR = dir;
      process.env.HEYGEN_API_KEY = "hg_chosen";
      writeFileSync(
        join(dir, "credentials"),
        JSON.stringify({
          oauth: {
            client_id: "Zg3LF4FCLoeJoGs2YqMtZ17g",
            token_endpoint: "https://api2.heygen.com/v1/oauth/token",
            access_token: "at_set_aside",
            expires_at: "2099-01-01T00:00:00Z",
          },
        }),
      );
      assert.deepEqual(heygenCredential(), { headers: { Authorization: "Bearer at_set_aside" } });
      process.env.HYPERFRAMES_MEDIA_CREDENTIAL = "api_key";
      assert.deepEqual(heygenCredential(), { headers: { "X-Api-Key": "hg_chosen" } });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
