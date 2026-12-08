import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { fetchChannels } from "./channelFetch.js";
import type { Channel, Chosen } from "./kit.js";

const root = mkdtempSync(join(tmpdir(), "channel-fetch-"));
const source = join(root, "source");
mkdirSync(join(source, "m", "pack", "m-0"), { recursive: true });
writeFileSync(join(source, "m", "pack", "m-0", "effect.json"), '{"id":"m-0"}');
const archive = join(root, "m.tar.gz");
execFileSync("tar", ["-czf", archive, "-C", source, "m"]);
const bytes = readFileSync(archive);
const sha256 = createHash("sha256").update(bytes).digest("hex");

const channel = (sum: string): Channel => ({
  id: "m",
  name: "M",
  videos: 1,
  selectable: true,
  tags: [],
  looks: [],
  style: null,
  archive: { url: "https://example.test/m.tar.gz", sha256: sum },
  components: [],
});
const chosen = {
  kit: {
    main: { id: "m", name: "M" },
    aux: { id: "n", name: "N" },
    borrowed: [],
    of: {},
    kinds: {},
  },
  components: [],
  style: null,
} as unknown as Chosen;

describe("a channel's archive", () => {
  it("is fetched once, checked and unpacked beside the index", async () => {
    const dir = join(root, "channels");
    mkdirSync(dir);
    let calls = 0;
    const fetchImpl = (async () => {
      calls += 1;
      return new Response(bytes);
    }) as unknown as typeof fetch;
    await fetchChannels(dir, [channel(sha256)], chosen, undefined, fetchImpl);
    await fetchChannels(dir, [channel(sha256)], chosen, undefined, fetchImpl);
    expect(existsSync(join(dir, "m", "pack", "m-0", "effect.json"))).toBe(true);
    expect(calls).toBe(1);
  });

  it("is not unpacked when its checksum differs", async () => {
    const dir = join(root, "channels-bad");
    mkdirSync(dir);
    const fetchImpl = (async () => new Response(bytes)) as unknown as typeof fetch;
    await expect(
      fetchChannels(dir, [channel("0".repeat(64))], chosen, undefined, fetchImpl),
    ).rejects.toThrow(/checksum/);
    expect(existsSync(join(dir, "m"))).toBe(false);
  });
});
