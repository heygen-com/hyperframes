import { createHmac } from "node:crypto";
import {
  chmodSync,
  linkSync,
  mkdtempSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import {
  historyReleaseProof,
  historyUndoProof,
  newPreviewNonce,
  previewProof,
  previewToken,
  previewTokenDir,
  previewTokenPath,
  provesPreviewOwner,
  sameDigest,
  STUDIO_KEY_HEADER,
  STUDIO_LINK_LIFETIME_MS,
  studioClientKey,
  studioKeyHeaders,
  studioRequestHeaders,
  studioLinkCode,
  studioLinkCodeState,
  withStudioKey,
} from "./previewProof";

const KNOWN = "a".repeat(64);
const posix = process.platform !== "win32";

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "hf-preview-proof-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const endpoint = { address: "127.0.0.1", port: 3002 };
const config = { isHyperframes: true, projectDir: "/tmp/video", pid: 7 };

describe("preview token", () => {
  it("is made once in a file only this user can read, and kept", () => {
    const dir = tempDir();
    const token = previewToken(dir);

    expect(token).toMatch(/^[0-9a-f]{64}$/);
    expect(previewToken(dir)).toBe(token);
    if (posix) expect(statSync(previewTokenPath(dir)).mode & 0o077).toBe(0);
  });

  it("lives in the user's home, not in a cache folder that may be shared", () => {
    const cache = tempDir();
    vi.stubEnv("HYPERFRAMES_CACHE_DIR", cache);
    onTestFinished(() => vi.unstubAllEnvs());

    expect(previewTokenDir().startsWith(cache)).toBe(false);
  });

  it.runIf(posix)(
    "is refused, never adopted, when the file is a link or others can read it",
    () => {
      const known = join(tempDir(), "known");
      writeFileSync(known, KNOWN, { mode: 0o644 });
      chmodSync(known, 0o644);
      const linked = tempDir();
      symlinkSync(known, previewTokenPath(linked));
      const readable = tempDir();
      writeFileSync(previewTokenPath(readable), KNOWN, { mode: 0o644 });
      chmodSync(previewTokenPath(readable), 0o644);
      const hardLinked = tempDir();
      const privateKnown = join(tempDir(), "private");
      writeFileSync(privateKnown, KNOWN, { mode: 0o600 });
      linkSync(privateKnown, previewTokenPath(hardLinked));

      for (const dir of [linked, readable, hardLinked]) expect(previewToken(dir)).toBeNull();
    },
  );
});

describe("preview proof", () => {
  it("checks out only for the same nonce, endpoint, config and token", () => {
    const token = previewToken(tempDir())!;
    const nonce = newPreviewNonce();
    const answered = { ...config, proof: previewProof(nonce, endpoint, config, token) };

    expect(provesPreviewOwner(nonce, endpoint, answered, token)).toBe(true);
    expect(
      provesPreviewOwner(nonce, { address: "::ffff:127.0.0.1", port: 3002 }, answered, token),
    ).toBe(true);
    expect(provesPreviewOwner(newPreviewNonce(), endpoint, answered, token)).toBe(false);
    expect(provesPreviewOwner(nonce, { ...endpoint, port: 3003 }, answered, token)).toBe(false);
    expect(provesPreviewOwner(nonce, { ...endpoint, address: "::1" }, answered, token)).toBe(false);
    expect(provesPreviewOwner(nonce, endpoint, { ...answered, projectDir: "/forged" }, token)).toBe(
      false,
    );
    expect(provesPreviewOwner(nonce, endpoint, answered, previewToken(tempDir())!)).toBe(false);
    for (const proof of [undefined, "", "0".repeat(64), `${answered.proof}0`]) {
      expect(provesPreviewOwner(nonce, endpoint, { ...config, proof }, token)).toBe(false);
    }
  });

  it("answers no malformed challenge", () => {
    const token = previewToken(tempDir())!;
    for (const nonce of [null, "", "short", "../x", "G".repeat(32)]) {
      expect(previewProof(nonce, endpoint, config, token)).toBeNull();
    }
  });
});

describe("studio key", () => {
  const token = "e".repeat(64);

  it("is the same for one user's token and different for another's", () => {
    const key = studioClientKey(token)!;
    expect(key).toMatch(/^[0-9a-f]{64}$/);
    expect(studioClientKey(token)).toBe(key);
    const other = studioClientKey("f".repeat(64))!;
    expect(other).not.toBe(key);
    expect(studioClientKey(null)).toBeNull();
    expect(studioKeyHeaders(null)).toEqual({});
    expect(studioKeyHeaders("k")).toEqual({ [STUDIO_KEY_HEADER]: "k" });

    expect(studioRequestHeaders(null)).toEqual({});
    const now = Date.UTC(2026, 11, 16, 12);
    const code = studioRequestHeaders(key, now)[STUDIO_KEY_HEADER];
    expect(studioLinkCodeState(code, other, now)).toBe("invalid");
    expect(studioLinkCodeState(code, key, now)).toBe("valid");
    expect(studioLinkCodeState(code, key, now + 29_999)).toBe("valid");
    expect(studioLinkCodeState(code, key, now + 30_000)).toBe("expired");
    const next = studioRequestHeaders(key, now + 30_000)[STUDIO_KEY_HEADER];
    expect(studioLinkCodeState(next, key, now + 30_000)).toBe("valid");
  });

  it("goes into a link before its fragment", () => {
    expect(withStudioKey("http://localhost:3002/#project/demo", "k")).toBe(
      "http://localhost:3002/?hf_key=k#project/demo",
    );
    expect(withStudioKey("http://localhost:3002/thumb?t=2", "k")).toBe(
      "http://localhost:3002/thumb?t=2&hf_key=k",
    );
    expect(withStudioKey("http://localhost:3002/", null)).toBe("http://localhost:3002/");
  });
});

describe("studio link code", () => {
  const key = "e".repeat(64);
  const now = Date.UTC(2026, 11, 16, 12);

  it("holds for an hour, for the key that made it", () => {
    const code = studioLinkCode(key, now);
    expect(code).toMatch(/^\d+\.[0-9a-f]{32}$/);
    expect(code).not.toContain(key);
    expect(studioLinkCodeState(code, key, now)).toBe("valid");
    expect(studioLinkCodeState(code, key, now + STUDIO_LINK_LIFETIME_MS - 1000)).toBe("valid");
    expect(studioLinkCodeState(code, key, now + STUDIO_LINK_LIFETIME_MS + 1000)).toBe("expired");
    expect(studioLinkCodeState(code, "f".repeat(64), now)).toBe("invalid");
  });

  it("refuses a code whose time was moved or that is not one", () => {
    const [expires, mac] = studioLinkCode(key, now).split(".");
    expect(studioLinkCodeState(`${Number(expires) + 3600}.${mac}`, key, now)).toBe("invalid");
    for (const code of [null, "", key, "123.abc", `${expires}.${mac}x`])
      expect(studioLinkCodeState(code, key, now)).toBe("invalid");
  });
});

describe("history release proof", () => {
  const request = { historyId: "h1", holderPid: 7, challenge: "c1" };
  const proof = historyReleaseProof(request, endpoint, KNOWN);

  it("holds for one request, endpoint and token", () => {
    expect(sameDigest(historyReleaseProof({ ...request }, endpoint, KNOWN), proof)).toBe(true);
    for (const other of [
      historyReleaseProof({ ...request, historyId: "h2" }, endpoint, KNOWN),
      historyReleaseProof({ ...request, holderPid: 8 }, endpoint, KNOWN),
      historyReleaseProof({ ...request, challenge: "c2" }, endpoint, KNOWN),
      historyReleaseProof(request, { ...endpoint, port: 3003 }, KNOWN),
      historyReleaseProof(request, endpoint, "b".repeat(64)),
    ])
      expect(sameDigest(other, proof)).toBe(false);
  });

  it("keeps the value the first release carried", () => {
    expect(proof).toBe("c30a5678b3a4b32713e7373322cb4760bff7810178451dfa49ffd37f6f9b4d29");
  });

  it("is made with a key of its own, not with the token the config proof uses", () => {
    const lines = ["release", "127.0.0.1:3002", 7, "h1", "c1"].join("\n");
    expect(proof).not.toBe(createHmac("sha256", KNOWN).update(lines).digest("hex"));
  });

  it("is missing without a token, and a missing proof matches nothing", () => {
    expect(historyReleaseProof(request, endpoint, null)).toBeNull();
    expect(sameDigest(null, proof)).toBe(false);
    expect(sameDigest(proof, undefined)).toBe(false);
    expect(sameDigest(proof, "é".repeat(64))).toBe(false);
  });
});

describe("history undo proof", () => {
  const request = { historyId: "h1", holderPid: 7, entryId: "e1", challenge: "c1" };
  const proof = historyUndoProof(request, endpoint, KNOWN);

  it("holds for one named step, endpoint and token", () => {
    expect(sameDigest(historyUndoProof({ ...request }, endpoint, KNOWN), proof)).toBe(true);
    for (const other of [
      historyUndoProof({ ...request, entryId: "e2" }, endpoint, KNOWN),
      historyUndoProof({ ...request, historyId: "h2" }, endpoint, KNOWN),
      historyUndoProof({ ...request, holderPid: 8 }, endpoint, KNOWN),
      historyUndoProof({ ...request, challenge: "c2" }, endpoint, KNOWN),
      historyUndoProof(request, { ...endpoint, port: 3003 }, KNOWN),
      historyUndoProof(request, endpoint, "b".repeat(64)),
    ])
      expect(sameDigest(other, proof)).toBe(false);
  });

  it("has a value fixed for good", () => {
    expect(proof).toBe("f5fe92b821794501b4f2720a1a216f7bf148755d23c7e7fcd0dae8d8006a2390");
  });

  it("never matches a release proof for the same history, holder and challenge", () => {
    expect(sameDigest(historyReleaseProof(request, endpoint, KNOWN), proof)).toBe(false);
  });
});
